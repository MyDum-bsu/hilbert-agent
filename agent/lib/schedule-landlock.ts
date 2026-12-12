// Kernel Landlock isolation for scheduled jobs and detached wake children spawned by
// agent/lib/schedule-runner.ts. Blocks read/list/exec/link/rename access to systemd
// credential mounts (e.g. /run/credentials/hilbert.service/owner.token), /etc/hilbert,
// /etc/hilbert-proxy, CREDENTIALS_DIRECTORY, explicit owner token paths, and any
// hardlinks to those owner-token inodes while granting read-only access ONLY to a
// validated public.token regular file.
import {
  accessSync,
  constants,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  isSafePublicProxyTokenFile,
  KNOWN_OWNER_PROXY_TOKENS,
} from "./owner-token-guard.ts";

const DEFAULT_DENY_DIRS = [
  "/run/credentials",
  "/etc/hilbert",
  "/etc/hilbert-proxy",
] as const;

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExistsOnDisk(candidate: string | undefined): boolean {
  const trimmed = candidate?.trim();
  if (!trimmed) return false;
  try {
    lstatSync(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true whenever a scheduled or wake child must run inside a Landlock domain that
 * blocks owner-only credentials: always under IVA_LANDLOCK_SANDBOX=1, whenever systemd
 * CREDENTIALS_DIRECTORY is present (in parent env or release `.env`), or whenever any
 * configured or well-known owner token file exists on disk (including paths discovered
 * from release `.env`).
 */
export function needsScheduleLandlock(
  env: Readonly<Record<string, string | undefined>>,
  extraOwnerPaths: readonly string[] = [],
  extraCredDirs: readonly string[] = [],
): boolean {
  if (env.IVA_LANDLOCK_SANDBOX === "1") return true;
  if ((env.CREDENTIALS_DIRECTORY ?? "").trim() !== "") return true;
  if (extraCredDirs.some((dir) => dir.trim() !== "")) return true;
  if (KNOWN_OWNER_PROXY_TOKENS.some((path) => pathExistsOnDisk(path)))
    return true;
  return (
    Boolean(
      env.SECOND_BRAIN_MCP_TOKEN_FILE?.trim() ||
      env.FACTORY_HANDOFF_TOKEN_FILE?.trim() ||
      env.GITHUB_TOKEN_FILE?.trim(),
    ) ||
    pathExistsOnDisk(env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE) ||
    pathExistsOnDisk(env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE) ||
    extraOwnerPaths.some((path) => pathExistsOnDisk(path))
  );
}

export function resolveTrustedPython3(): string {
  const python = ["/usr/bin/python3", "/usr/local/bin/python3"].find((path) => {
    if (!isExecutableFile(path)) return false;
    const target = realpathSync(path);
    return (
      dirname(target) === dirname(path) &&
      /^python3(?:\.\d+)?$/u.test(basename(target))
    );
  });
  if (!python) {
    throw new Error("Trusted python3 not found for schedule Landlock launch");
  }
  return python;
}

export function wrapScheduleCommandWithLandlock(
  command: string,
  args: readonly string[],
  parentEnv: Readonly<Record<string, string | undefined>>,
  cleanChildEnv: Readonly<Record<string, string | undefined>>,
  extraOwnerPaths: readonly string[] = [],
  extraDenyDirs: readonly string[] = [],
): { readonly command: string; readonly args: readonly string[] } {
  const python = resolveTrustedPython3();

  const denyDirs = new Set<string>(DEFAULT_DENY_DIRS);
  const denyFiles = new Set<string>(KNOWN_OWNER_PROXY_TOKENS);
  for (const rawDir of [parentEnv.CREDENTIALS_DIRECTORY, ...extraDenyDirs]) {
    const trimmedDir = rawDir?.trim();
    if (trimmedDir) {
      const resolvedDir = resolve(trimmedDir);
      denyDirs.add(resolvedDir);
      denyFiles.add(join(resolvedDir, "owner.token"));
    }
  }
  for (const raw of [
    parentEnv.SECOND_BRAIN_MCP_TOKEN_FILE,
    parentEnv.FACTORY_HANDOFF_TOKEN_FILE,
    parentEnv.GITHUB_TOKEN_FILE,
    parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE,
    parentEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE,
    ...extraOwnerPaths,
  ]) {
    const trimmed = raw?.trim();
    if (trimmed) denyFiles.add(resolve(trimmed));
  }

  const allowRoFiles = new Set<string>();
  const publicTokenPath = cleanChildEnv.SECOND_BRAIN_PROXY_TOKEN_FILE?.trim();
  if (
    publicTokenPath &&
    isSafePublicProxyTokenFile(publicTokenPath, parentEnv, {
      requireResolvable: true,
      extraOwnerPaths: [...denyFiles],
    })
  ) {
    try {
      allowRoFiles.add(realpathSync(publicTokenPath));
    } catch {
      // Unresolvable file is not granted.
    }
  }

  const wrapperArgs: string[] = [
    "-I",
    "-S",
    join(import.meta.dirname, "schedule-landlock.py"),
    ...[...denyDirs].flatMap((dir) => ["--deny-dir", dir]),
    ...[...denyFiles].flatMap((file) => ["--deny-file", file]),
    ...[...allowRoFiles].flatMap((file) => ["--allow-ro", file]),
    "--",
    command,
    ...args,
  ];
  return { command: python, args: wrapperArgs };
}
