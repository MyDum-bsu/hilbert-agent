// Shared defense-in-depth guard preventing child processes or public proxy locators from
// inheriting, loading, or aliasing owner-only Second Brain radar bearer files.
import {
  lstatSync,
  readFileSync,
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

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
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

function matchesOwnerTokenTarget(
  resolvedPath: string,
  candidateStat: Stats | null,
  ownerPaths: readonly string[],
): boolean {
  if (basename(resolvedPath) === "owner.token") return true;
  let candidateToken: string | null | undefined;
  const readCandidateToken = (): string | null => {
    if (candidateToken !== undefined) return candidateToken;
    if (
      candidateStat === null ||
      !candidateStat.isFile() ||
      candidateStat.size > PROXY_TOKEN_MAX_BYTES
    ) {
      candidateToken = null;
      return null;
    }
    try {
      const text = readFileSync(resolvedPath, "utf8").replace(/\r?\n$/u, "");
      candidateToken = text.length > 0 ? text : null;
    } catch {
      candidateToken = null;
    }
    return candidateToken;
  };
  for (const ownerPath of ownerPaths) {
    if (resolvedPath === resolve(ownerPath)) return true;
    try {
      if (resolvedPath === realpathSync(ownerPath)) return true;
    } catch {
      // Unreachable or absent owner paths cannot match via realpath.
    }
    if (candidateStat !== null) {
      try {
        const ownerStat = statSync(ownerPath);
        if (candidateStat.dev === ownerStat.dev && candidateStat.ino === ownerStat.ino) {
          return true;
        }
        if (ownerStat.isFile() && ownerStat.size <= PROXY_TOKEN_MAX_BYTES) {
          const cand = readCandidateToken();
          if (cand !== null) {
            const ownerText = readFileSync(ownerPath, "utf8").replace(/\r?\n$/u, "");
            if (ownerText.length > 0 && ownerText === cand) return true;
          }
        }
      } catch {
        // Unreachable or absent owner paths cannot share a verifiable inode or token value.
      }
    }
  }
  return false;
}

export type SafeProxyTokenOptions = {
  readonly requireResolvable: boolean;
  readonly extraOwnerPaths?: readonly string[];
};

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
  const withSibling = (dir: string, list: readonly string[]): string[] => {
    const sibling = join(dir, "owner.token");
    return list.includes(sibling) ? [...list] : [...list, sibling];
  };
  const initialOwnerPaths = withSibling(dirname(normalized), ownerPaths);
  if (matchesOwnerTokenTarget(normalized, null, initialOwnerPaths)) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must not alias owner.token");
  }

  let existsOnDisk = false;
  try {
    lstatSync(trimmed);
    existsOnDisk = true;
  } catch (error) {
    if (!isEnoent(error)) {
      throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE could not be canonically resolved", {
        cause: error,
      });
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
        throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE parent could not be canonically resolved", {
          cause: error,
        });
      }
    }
    if (parentExists) {
      let realParent: string;
      try {
        realParent = realpathSync(parent);
      } catch (error) {
        throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE parent symlink resolution failed", {
          cause: error,
        });
      }
      if (
        matchesOwnerTokenTarget(
          join(realParent, basename(trimmed)),
          null,
          withSibling(realParent, initialOwnerPaths),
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
  let candidateStat: Stats;
  try {
    realCandidate = realpathSync(trimmed);
    candidateStat = statSync(trimmed);
  } catch (error) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE symlink resolution failed", {
      cause: error,
    });
  }
  if (!candidateStat.isFile()) {
    throw new Error("SECOND_BRAIN_PROXY_TOKEN_FILE must be a regular file");
  }
  const resolvedOwnerPaths = withSibling(dirname(realCandidate), initialOwnerPaths);
  if (matchesOwnerTokenTarget(realCandidate, candidateStat, resolvedOwnerPaths)) {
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
  let realOwner: string;
  let ownerStat: Stats;
  let ownerToken: string;
  try {
    realOwner = realpathSync(trimmed);
    ownerStat = statSync(trimmed);
    if (!ownerStat.isFile() || ownerStat.size > PROXY_TOKEN_MAX_BYTES) return false;
    ownerToken = readFileSync(trimmed, "utf8").replace(/\r?\n$/u, "");
  } catch {
    return false;
  }
  if (!OWNER_PROXY_TOKEN_HEX.test(ownerToken)) return false;

  const publicTrimmed = publicTokenPath?.trim();
  if (publicTrimmed) {
    if (resolve(trimmed) === resolve(publicTrimmed)) return false;
    try {
      if (realOwner === realpathSync(publicTrimmed)) return false;
    } catch {
      // Ignore unreachable public path for realpath check.
    }
    try {
      const publicStat = statSync(publicTrimmed);
      if (ownerStat.dev === publicStat.dev && ownerStat.ino === publicStat.ino) {
        return false;
      }
      if (publicStat.isFile() && publicStat.size <= PROXY_TOKEN_MAX_BYTES) {
        const publicToken = readFileSync(publicTrimmed, "utf8").replace(/\r?\n$/u, "");
        if (publicToken === ownerToken) return false;
      }
    } catch {
      // Ignore missing or unreadable public file when validating an isolated owner token.
    }
  }
  return true;
}
