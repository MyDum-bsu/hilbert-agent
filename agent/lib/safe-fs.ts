import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  constants as C,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function sha256Buffer(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}
export const EMPTY_FILE_SHA256 = sha256Buffer("");

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

// The root is trusted configuration. Refuse symlinks even inside the root
// path (a scope folder may itself be an attacker-controlled directory entry).
export function safePath(root: string, file: string, createParents = false): string {
  root = resolve(root);
  const target = resolve(root, file);
  const rel = relative(root, target);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw new Error("Path outside root");
  if (createParents) {
    // Check existing parents before creating anything beneath them.
    let ancestor = root;
    const missingParents: string[] = [];
    while (true) {
      try {
        const entry = lstatSync(ancestor);
        if (!entry.isDirectory() || realpathSync(ancestor) !== ancestor)
          throw new Error("Unsafe root directory");
        break;
      } catch (error) {
        if (!missing(error) || dirname(ancestor) === ancestor) throw error;
        missingParents.push(ancestor);
        ancestor = dirname(ancestor);
      }
    }
    for (const parent of missingParents.reverse()) {
      try {
        mkdirSync(parent, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(parent).isDirectory())
          throw error;
      }
    }
  }
  if (realpathSync(root) !== root) throw new Error("Symlink in root");
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    const leaf = current === target;
    if (!leaf && createParents) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !(leaf ? stat.isFile() : stat.isDirectory()))
        throw new Error("Unsafe file or symlink");
    } catch (err) {
      if (!leaf || !missing(err)) throw err;
    }
  }
  return target;
}

export function safeReadFileBuffer(root: string, file: string, maxBytes = Infinity): Buffer {
  const fd = openSync(safePath(root, file), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid file size or type");
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) throw new Error("File too large");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function safeReadFileUtf8(root: string, file: string, maxBytes = Infinity): string {
  return safeReadFileBuffer(root, file, maxBytes).toString("utf8");
}

export function safeWriteFileAtomic(root: string, file: string, data: string | Uint8Array): void {
  const target = safePath(root, file, true);
  const temp = target + ".tmp." + randomUUID();
  const fd = openSync(temp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* best effort */
    }
    throw error;
  }
}

type LockOptions = { signal?: AbortSignal; sync?: boolean };
type Lease = { active: boolean; signal?: AbortSignal };
const leases = new AsyncLocalStorage<Map<string, Lease>>();

// flock(2) belongs to the open file description. The helper locks its
// inherited fd 3 and exits. Closing the parent's fd releases the kernel lock.
// Never unlink the lock file: all namespaces must contend on the same inode.
export function withFileLock<T>(
  path: string,
  fn: () => T,
  options: LockOptions & { sync: true },
): T;
export function withFileLock<T>(
  path: string,
  fn: () => T | Promise<T>,
  options?: LockOptions,
): Promise<T>;
export function withFileLock<T>(
  path: string,
  fn: () => T,
  options: LockOptions = {},
): T | Promise<T> {
  const { signal, sync } = options;
  const lock = resolve(path);
  const held = leases.getStore()?.get(lock);
  const acquire = () => {
    signal?.throwIfAborted();
    if (held?.active) {
      held.signal?.throwIfAborted();
      return null;
    }
    return openSync(
      safePath(dirname(lock), lock, true),
      C.O_RDWR | C.O_CREAT | C.O_NOFOLLOW,
      0o600,
    );
  };
  const lease = { active: true, signal };
  const run = () => {
    signal?.throwIfAborted();
    return leases.run(new Map(leases.getStore()).set(lock, lease), fn);
  };
  if (sync) {
    const fd = acquire();
    if (fd === null) return fn();
    try {
      // Legacy synchronous tools can be called inside the broker's async lock.
      const result = spawnSync("/usr/bin/flock", ["-w", "5", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
      });
      if (result.status !== 0) throw result.error ?? new Error("File lock unavailable");
      return run();
    } finally {
      lease.active = false;
      closeSync(fd);
    }
  }
  return (async () => {
    const fd = acquire();
    if (fd === null) return fn();
    try {
      const child = spawn("/usr/bin/flock", ["3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
        signal,
      });
      const [code] = (await once(child, "exit")) as [number | null];
      if (code !== 0) throw new Error("File lock unavailable");
      return await run();
    } finally {
      lease.active = false;
      closeSync(fd);
    }
  })();
}
