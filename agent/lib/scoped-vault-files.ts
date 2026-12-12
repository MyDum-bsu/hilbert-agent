import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { basename, join } from "node:path";

// Shared with scoped instruction reads. O_NONBLOCK keeps a FIFO from hanging
// the server before fstat; a multiply linked file can belong to another vault.
// The caller takes ownership of the validated fd, including across awaits.
export function openRegularFile(path: string, flags: number): number {
  const fd = openSync(
    path,
    flags | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error("Not a plain vault file");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function withRegularFile<T>(
  path: string,
  flags: number,
  use: (fd: number) => T,
): T {
  const fd = openRegularFile(path, flags);
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

export function readRegularText(path: string): string {
  return withRegularFile(path, constants.O_RDONLY, (fd) =>
    readFileSync(fd, "utf8"),
  );
}

// Never normalize an untrusted component into a different directory.
export function childPath(dir: string, name: string): string {
  if (!name || name === "." || name === ".." || basename(name) !== name)
    throw new Error("Invalid vault path component");
  return join(dir, name);
}

// Node has no openat. On the server, descend through open directory descriptors:
// checking a pathname and then reopening it would race a rename in the vault.
// The callback is synchronous and must not return an fd-relative path for later I/O.
type DirectoryOperation<T> = (dir: string, fd: number) => T;

export function withDirectory<T>(path: string, use: DirectoryOperation<T>): T {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    return use(
      `${process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"}/${fd}`,
      fd,
    );
  } finally {
    closeSync(fd);
  }
}

export function withVaultDirectory<T>(
  vault: string,
  parts: readonly string[],
  create: boolean,
  use: DirectoryOperation<T>,
): T {
  // The scope resolver owns the root and its ancestors. Only its children are
  // guest-writable. Never pass a guest-controlled suffix to recursive mkdir.
  if (create) mkdirSync(vault, { recursive: true });
  function descend(dir: string, fd: number, depth: number): T {
    if (depth === parts.length) return use(dir, fd);
    const path = childPath(dir, parts[depth]);
    if (create) {
      try {
        mkdirSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return withDirectory(path, (child, childFd) =>
      descend(child, childFd, depth + 1),
    );
  }
  return withDirectory(vault, (dir, fd) => descend(dir, fd, 0));
}
