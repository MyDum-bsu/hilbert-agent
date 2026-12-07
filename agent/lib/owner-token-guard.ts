// Shared defense-in-depth guard preventing child processes or public proxy locators from
// inheriting, loading, or aliasing owner-only Second Brain radar bearer files.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const PUBLIC_PROXY_TOKEN = "/run/credentials/hilbert.service/public.token";
export const OWNER_PROXY_TOKEN = "/run/credentials/hilbert.service/owner.token";

export const KNOWN_OWNER_PROXY_TOKENS = [
  OWNER_PROXY_TOKEN,
  "/etc/hilbert/owner.token",
  "/etc/hilbert-proxy/owner.token",
] as const;

export const OWNER_RADAR_TOKEN_ENV_KEYS: ReadonlySet<string> = new Set([
  "OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE",
  "SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE",
]);

export const FORBIDDEN_CHILD_CREDENTIAL_ENV_KEYS: ReadonlySet<string> = new Set([
  ...OWNER_RADAR_TOKEN_ENV_KEYS,
  "CREDENTIALS_DIRECTORY",
]);

export const OWNER_PROXY_TOKEN_HEX = /^[0-9a-f]{64}$/u;
export const PROXY_TOKEN_MAX_BYTES = 4_096;

const SAFE_READ_OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function readFdBoundedUtf8(fd: number, maxBytes: number): string | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(Math.min(maxBytes + 1, 4_096));
  while (true) {
    const bytesRead = readSync(fd, buf, 0, buf.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function fdRealPath(fd: number, fallback: string): string {
  try {
    const target = readlinkSync(`/proc/self/fd/${fd}`);
    return target.endsWith(" (deleted)")
      ? target.slice(0, -" (deleted)".length)
      : target;
  } catch {
    return fallback;
  }
}

export type OpenedRegularTokenFile = {
  readonly realPath: string;
  readonly stat: Stats;
  readonly rawText: string;
};

/**
 * Resolves `rawPath` to its canonical target, opens that target ONCE with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, validates `fstat(fd)` as a bounded regular file,
 * and reads its UTF-8 contents directly from that same open file descriptor.
 */
export function openAndReadRegularTokenFile(
  rawPath: string | undefined,
): OpenedRegularTokenFile | null {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed) return null;
  let realPath: string;
  try {
    realPath = realpathSync(trimmed);
  } catch {
    return null;
  }
  let fd: number;
  try {
    fd = openSync(realPath, SAFE_READ_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > PROXY_TOKEN_MAX_BYTES) return null;
    const rawText = readFdBoundedUtf8(fd, PROXY_TOKEN_MAX_BYTES);
    if (rawText === null) return null;
    return {
      realPath: fdRealPath(fd, realPath),
      stat: st,
      rawText,
    };
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error after reading.
    }
  }
}

/**
 * Collects candidate owner-token file paths from known systemd/host locations,
 * env locators, CREDENTIALS_DIRECTORY, and optional extra paths (e.g. from a `.env` file).
 */
export function ownerProxyTokenCandidates(
  env: Readonly<Record<string, string | undefined>>,
  extraOwnerPaths: readonly string[] = [],
): string[] {
  const paths = new Set<string>(KNOWN_OWNER_PROXY_TOKENS);
  for (const raw of [
    env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE,
    env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE,
    ...extraOwnerPaths,
  ]) {
    const trimmed = raw?.trim();
    if (trimmed) paths.add(trimmed);
  }
  const credDir = env.CREDENTIALS_DIRECTORY?.trim();
  if (credDir) paths.add(join(credDir, "owner.token"));
  return [...paths];
}

/**
 * Extracts owner-token candidate paths from a parsed env record (such as an `.env` file
 * being scanned before discarding its forbidden credential keys).
 */
export function extractOwnerPathsFromRecord(
  record: Readonly<Record<string, string | undefined>>,
): string[] {
  const paths: string[] = [];
  for (const raw of [
    record.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE,
    record.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE,
  ]) {
    const trimmed = raw?.trim();
    if (trimmed) paths.push(trimmed);
  }
  const credDir = record.CREDENTIALS_DIRECTORY?.trim();
  if (credDir) paths.push(join(credDir, "owner.token"));
  return paths;
}

function withSiblingOwner(dir: string, list: readonly string[]): string[] {
  const sibling = join(dir, "owner.token");
  return list.includes(sibling) ? [...list] : [...list, sibling];
}

function matchesOwnerTokenPath(
  resolvedPath: string,
  ownerPaths: readonly string[],
): boolean {
  if (basename(resolvedPath) === "owner.token") return true;
  for (const ownerPath of ownerPaths) {
    if (resolvedPath === resolve(ownerPath)) return true;
    try {
      if (resolvedPath === realpathSync(ownerPath)) return true;
    } catch {
      // Unreachable or absent owner paths cannot match via realpath.
    }
  }
  return false;
}

function matchesOwnerTokenStatOrContent(
  candidateStat: Stats | null,
  candidateRawText: string | null,
  ownerPaths: readonly string[],
): boolean {
  if (candidateStat === null && candidateRawText === null) return false;
  const candidateLine =
    candidateRawText !== null ? candidateRawText.replace(/\r?\n$/u, "") : "";
  const candidateTrimmed =
    candidateRawText !== null ? candidateRawText.trim() : "";
  for (const ownerPath of ownerPaths) {
    if (candidateStat !== null) {
      try {
        const ownerStat = statSync(ownerPath);
        if (
          candidateStat.dev === ownerStat.dev &&
          candidateStat.ino === ownerStat.ino
        ) {
          return true;
        }
      } catch {
        // Unreachable or absent owner paths cannot share a verifiable inode.
      }
    }
    const ownerOpened = openAndReadRegularTokenFile(ownerPath);
    if (ownerOpened !== null) {
      if (
        candidateStat !== null &&
        candidateStat.dev === ownerOpened.stat.dev &&
        candidateStat.ino === ownerOpened.stat.ino
      ) {
        return true;
      }
      if (candidateRawText !== null) {
        const ownerLine = ownerOpened.rawText.replace(/\r?\n$/u, "");
        const ownerTrimmed = ownerOpened.rawText.trim();
        if (ownerLine.length > 0 && ownerLine === candidateLine) return true;
        if (ownerTrimmed.length > 0 && ownerTrimmed === candidateTrimmed) {
          return true;
        }
      }
    }
  }
  return false;
}

export type SafeProxyTokenOptions = {
  readonly requireResolvable: boolean;
  readonly extraOwnerPaths?: readonly string[];
};

export type ReadSafePublicProxyTokenOptions = {
  readonly extraOwnerPaths?: readonly string[];
  readonly tokenPattern?: RegExp;
  readonly trimMode?: "trailing-newline" | "all";
};

/**
 * Atomically opens, validates, and reads `SECOND_BRAIN_PROXY_TOKEN_FILE` from ONE
 * pinned file descriptor (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`), guaranteeing that the
 * returned bearer bytes come from the exact regular file inode that passed the
 * owner-token path, realpath, `/proc/self/fd`, inode, and content checks.
 */
export function readSafePublicProxyTokenFile(
  candidatePath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  options: ReadSafePublicProxyTokenOptions = {},
): string | null {
  const trimmed = candidatePath?.trim() ?? "";
  if (!trimmed) return null;
  const normalized = resolve(trimmed);
  const ownerPaths = ownerProxyTokenCandidates(env, options.extraOwnerPaths);
  const initialOwnerPaths = withSiblingOwner(dirname(normalized), ownerPaths);
  if (matchesOwnerTokenPath(normalized, initialOwnerPaths)) return null;

  let realCandidate: string;
  try {
    realCandidate = realpathSync(trimmed);
  } catch {
    return null;
  }
  const resolvedOwnerPaths = withSiblingOwner(
    dirname(realCandidate),
    initialOwnerPaths,
  );
  if (matchesOwnerTokenPath(realCandidate, resolvedOwnerPaths)) return null;

  let fd: number;
  try {
    fd = openSync(realCandidate, SAFE_READ_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size > PROXY_TOKEN_MAX_BYTES) return null;
    const actualPath = fdRealPath(fd, realCandidate);
    const finalOwnerPaths = withSiblingOwner(
      dirname(actualPath),
      resolvedOwnerPaths,
    );
    if (matchesOwnerTokenPath(actualPath, finalOwnerPaths)) return null;

    const rawText = readFdBoundedUtf8(fd, PROXY_TOKEN_MAX_BYTES);
    if (rawText === null) return null;
    if (matchesOwnerTokenStatOrContent(fdStat, rawText, finalOwnerPaths)) {
      return null;
    }

    const token =
      options.trimMode === "all"
        ? rawText.trim()
        : rawText.replace(/\r?\n$/u, "");
    if (token === "") return null;
    if (options.tokenPattern && !options.tokenPattern.test(token)) return null;
    return token;
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error after reading.
    }
  }
}

/**
 * Throws fail-closed if `candidatePath` (intended for `SECOND_BRAIN_PROXY_TOKEN_FILE`)
 * names, symlinks to, hardlinks to, or copies `owner.token` or any configured owner bearer,
 * or is a dangling/unresolvable symlink or non-regular file.
 */
export function assertSafeScopedProxyTokenFile(
  candidatePath: string,
  env: Readonly<Record<string, string | undefined>>,
  options: SafeProxyTokenOptions,
): void {
  const trimmed = candidatePath.trim();
  if (!trimmed) throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE is empty");
  const normalized = resolve(trimmed);
  const ownerPaths = ownerProxyTokenCandidates(env, options.extraOwnerPaths);
  const initialOwnerPaths = withSiblingOwner(dirname(normalized), ownerPaths);
  if (matchesOwnerTokenPath(normalized, initialOwnerPaths)) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must not alias owner.token");
  }

  let existsOnDisk = false;
  try {
    lstatSync(trimmed);
    existsOnDisk = true;
  } catch (error) {
    if (!isEnoent(error)) {
      throw new Error(
        "SECOND_BRAIN_PROXY_TOKEN_FILE could not be canonically resolved",
        { cause: error },
      );
    }
  }

  if (!existsOnDisk) {
    const parent = dirname(trimmed);
    let parentExists = false;
    try {
      lstatSync(parent);
      parentExists = true;
    } catch (error) {
      if (!isEnoent(error)) {
        throw new Error(
          "SECOND_BRAIN_PROXY_TOKEN_FILE parent could not be canonically resolved",
          { cause: error },
        );
      }
    }
    if (parentExists) {
      let realParent: string;
      try {
        realParent = realpathSync(parent);
      } catch (error) {
        throw new Error(
          "SECOND_BRAIN_PROXY_TOKEN_FILE parent symlink resolution failed",
          { cause: error },
        );
      }
      if (
        matchesOwnerTokenPath(
          join(realParent, basename(trimmed)),
          withSiblingOwner(realParent, initialOwnerPaths),
        )
      ) {
        throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must not alias owner.token");
      }
    }
    if (options.requireResolvable) {
      throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE could not be canonically resolved");
    }
    return;
  }

  let realCandidate: string;
  try {
    realCandidate = realpathSync(trimmed);
  } catch (error) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE symlink resolution failed", {
      cause: error,
    });
  }
  const resolvedOwnerPaths = withSiblingOwner(
    dirname(realCandidate),
    initialOwnerPaths,
  );
  if (matchesOwnerTokenPath(realCandidate, resolvedOwnerPaths)) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must not alias owner.token");
  }

  let fd: number | null = null;
  try {
    fd = openSync(realCandidate, SAFE_READ_OPEN_FLAGS);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "EACCES" && code !== "EPERM") {
      throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE symlink resolution failed", {
        cause: error,
      });
    }
  }

  if (fd !== null) {
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) {
        throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must be a regular file");
      }
      const actualPath = fdRealPath(fd, realCandidate);
      const finalOwnerPaths = withSiblingOwner(
        dirname(actualPath),
        resolvedOwnerPaths,
      );
      if (matchesOwnerTokenPath(actualPath, finalOwnerPaths)) {
        throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must not alias owner.token");
      }
      const rawText =
        fdStat.size <= PROXY_TOKEN_MAX_BYTES
          ? readFdBoundedUtf8(fd, PROXY_TOKEN_MAX_BYTES)
          : null;
      if (matchesOwnerTokenStatOrContent(fdStat, rawText, finalOwnerPaths)) {
        throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must not alias owner.token");
      }
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error after validation.
      }
    }
    return;
  }

  let candidateStat: Stats;
  try {
    candidateStat = lstatSync(realCandidate);
  } catch (error) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE symlink resolution failed", {
      cause: error,
    });
  }
  if (!candidateStat.isFile()) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must be a regular file");
  }
  if (matchesOwnerTokenStatOrContent(candidateStat, null, resolvedOwnerPaths)) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must not alias owner.token");
  }
}

export function isSafePublicProxyTokenFile(
  candidatePath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  options: SafeProxyTokenOptions,
): boolean {
  if (!candidatePath || !candidatePath.trim()) return false;
  try {
    assertSafeScopedProxyTokenFile(candidatePath, env, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Scrubs forbidden owner-token locators and `CREDENTIALS_DIRECTORY` from a child env object,
 * and removes `SECOND_BRAIN_PROXY_TOKEN_FILE` if it aliases `owner.token` or any owner bearer.
 * Returns any owner-token paths discovered before scrubbing so callers loading `.env` files
 * can also guard against aliases pointing at them.
 */
export function scrubChildCredentialEnv(
  targetEnv: NodeJS.ProcessEnv,
  extraOwnerPaths: readonly string[] = [],
): string[] {
  const discovered = [
    ...extractOwnerPathsFromRecord(targetEnv),
    ...extraOwnerPaths,
  ];
  delete targetEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
  delete targetEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE;
  delete targetEnv.CREDENTIALS_DIRECTORY;
  const existingPublic = targetEnv.SECOND_BRAIN_PROXY_TOKEN_FILE;
  if (
    existingPublic !== undefined &&
    existingPublic.trim() !== "" &&
    !isSafePublicProxyTokenFile(existingPublic, targetEnv, {
      requireResolvable: false,
      extraOwnerPaths: discovered,
    })
  ) {
    delete targetEnv.SECOND_BRAIN_PROXY_TOKEN_FILE;
  }
  return discovered;
}

/**
 * Validates that an owner proxy token file exists as a regular file containing a strict
 * 64-char lowercase hex bearer distinct from `publicTokenPath` by path, realpath, inode,
 * and token content.
 */
export function isValidOwnerProxyTokenFile(
  ownerTokenPath: string,
  publicTokenPath: string | undefined,
): boolean {
  const trimmed = ownerTokenPath.trim();
  if (!trimmed) return false;
  const ownerOpened = openAndReadRegularTokenFile(trimmed);
  if (ownerOpened === null) return false;
  const ownerToken = ownerOpened.rawText.replace(/\r?\n$/u, "");
  if (!OWNER_PROXY_TOKEN_HEX.test(ownerToken)) return false;

  const publicTrimmed = publicTokenPath?.trim();
  if (publicTrimmed) {
    if (resolve(trimmed) === resolve(publicTrimmed)) return false;
    try {
      if (ownerOpened.realPath === realpathSync(publicTrimmed)) return false;
    } catch {
      // Ignore unreachable public path for realpath check.
    }
    try {
      const publicStat = statSync(publicTrimmed);
      if (
        ownerOpened.stat.dev === publicStat.dev &&
        ownerOpened.stat.ino === publicStat.ino
      ) {
        return false;
      }
    } catch {
      // Ignore missing or unreadable public file when validating an isolated owner token.
    }
    const publicOpened = openAndReadRegularTokenFile(publicTrimmed);
    if (publicOpened !== null) {
      if (
        ownerOpened.realPath === publicOpened.realPath ||
        (ownerOpened.stat.dev === publicOpened.stat.dev &&
          ownerOpened.stat.ino === publicOpened.stat.ino)
      ) {
        return false;
      }
      const publicToken = publicOpened.rawText.replace(/\r?\n$/u, "");
      if (publicToken === ownerToken) return false;
    }
  }
  return true;
}
