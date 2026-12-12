// Parent-only credentials. Validate and read from one fd, including on rotation.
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

type Env = Readonly<Record<string, string | undefined>>;
export const PUBLIC_PROXY_TOKEN =
  "/run/credentials/hilbert.service/public.token";
export const OWNER_PROXY_TOKEN = "/run/credentials/hilbert.service/owner.token";
export const KNOWN_OWNER_PROXY_TOKENS = [
  OWNER_PROXY_TOKEN,
  "/etc/hilbert/owner.token",
  "/etc/hilbert-proxy/owner.token",
] as const;
const privateFiles = [
  "OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE",
  "SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE",
  "SECOND_BRAIN_MCP_TOKEN_FILE",
  "FACTORY_HANDOFF_TOKEN_FILE",
  "GITHUB_TOKEN_FILE",
];
export const FORBIDDEN_CHILD_CREDENTIAL_ENV_KEYS = new Set([
  ...privateFiles,
  "CREDENTIALS_DIRECTORY",
  "SECOND_BRAIN_MCP_URL",
  "SECOND_BRAIN_MCP_COMMAND",
  "SECOND_BRAIN_MCP_DB",
  "SECOND_BRAIN_MCP_PROJECT",
  "SB_MCP_TOKEN",
  "SB_EMBED_KEY",
  "SB_RERANK_KEY",
  "SB_DB",
  "SB_PROJECT",
  "SB_PROJECTS",
  "FACTORY_HANDOFF_URL",
  "KLIPY_API_KEY",
  "TENOR_API_KEY",
  "GIPHY_API_KEY",
  "GEMINI_API_KEY",
  "LOCAL_ASR_API_KEY",
  "LOCAL_ASR_BEARER_TOKEN",
  "DEEPGRAM_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
  "TAVILY_API_KEY",
  "BRAVE_API_KEY",
  "GITHUB_TOKEN",
  "HILBERT_RESEARCH_API_KEY",
]);
export const OWNER_PROXY_TOKEN_HEX = /^[0-9a-f]{64}$/u;
const MAX_BYTES = 4096;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface OpenedRegularTokenFile {
  readonly realPath: string;
  readonly stat: Stats;
  readonly rawText: string;
}

export function openAndReadRegularTokenFile(
  path?: string,
): OpenedRegularTokenFile | null {
  if (!path?.trim()) return null;
  let fd: number | undefined;
  try {
    const canonical = realpathSync.native(path.trim());
    fd = openSync(canonical, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES || !stat.nlink) return null;
    // Linux gives us the actual dentry selected by open, even across parent swaps.
    const realPath =
      process.platform === "linux"
        ? readlinkSync("/proc/self/fd/" + fd)
        : canonical;
    if (canonical !== realPath) return null;
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length <= MAX_BYTES) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    const end = fstatSync(fd);
    if (
      length !== stat.size ||
      stat.ctimeMs !== end.ctimeMs ||
      end.nlink !== stat.nlink
    )
      return null;
    return { realPath, stat, rawText: bytes.toString("utf8", 0, length) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Systemd credentials have no corresponding secret value in process.env.
// Resolve their current contents for each outbound check, including rotations.
export function credentialFileValues(env: Env): string[] {
  const values: string[] = [];
  const paths = new Set(
    Object.entries(env)
      .filter(([key]) =>
        /(?:TOKEN|PASSWORD|SECRET|CREDENTIAL|KEY)_FILE$/iu.test(key),
      )
      .map(([, path]) => path),
  );
  if (env.CREDENTIALS_DIRECTORY) {
    for (const name of ["owner.token", "public.token"])
      paths.add(join(env.CREDENTIALS_DIRECTORY, name));
  }
  for (const path of paths) {
    const file = openAndReadRegularTokenFile(path);
    if (file)
      values.push(
        ...file.rawText
          .trim()
          .split(/\r?\n/u)
          .filter((s) => s.length >= 8),
      );
  }
  return [...new Set(values)];
}

export function extractOwnerPathsFromRecord(env: Env): string[] {
  const paths = privateFiles
    .map((key) => env[key]?.trim() ?? "")
    .filter(Boolean);
  const dir = env.CREDENTIALS_DIRECTORY?.trim();
  if (dir) paths.push(join(dir, "owner.token"));
  return paths;
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function aliases(token: OpenedRegularTokenFile, path: string) {
  if (token.realPath === resolve(path)) return true;
  try {
    if (sameFile(token.stat, statSync(path))) return true;
  } catch {
    // Source paths in /etc may be hidden by systemd even from the parent.
  }
  const other = openAndReadRegularTokenFile(path);
  return (
    other &&
    (sameFile(token.stat, other.stat) ||
      token.rawText.trim() === other.rawText.trim())
  );
}

interface TokenOptions {
  readonly extraOwnerPaths?: readonly string[];
  readonly tokenPattern?: RegExp;
  readonly trimMode?: "trailing-newline" | "all";
}

export function readSafePublicProxyTokenFile(
  path: string | undefined,
  env: Env,
  options: TokenOptions = {},
): string | null {
  const raw = path?.trim();
  if (!raw || basename(raw) === "owner.token") return null;
  const token = openAndReadRegularTokenFile(raw);
  if (
    !token ||
    token.stat.nlink !== 1 ||
    basename(token.realPath) === "owner.token"
  )
    return null;
  const denied = new Set([
    ...KNOWN_OWNER_PROXY_TOKENS,
    ...extractOwnerPathsFromRecord(env),
    ...(options.extraOwnerPaths ?? []),
    join(dirname(resolve(raw)), "owner.token"),
    join(dirname(token.realPath), "owner.token"),
  ]);
  for (const owner of denied) if (aliases(token, owner)) return null;
  const value =
    options.trimMode === "all"
      ? token.rawText.trim()
      : token.rawText.replace(/\r?\n$/u, "");
  return value &&
    (options.tokenPattern ?? /^[A-Za-z0-9._~+/-]+=*$/u).test(value)
    ? value
    : null;
}

/** Only the trusted parent can use the owner bearer, and only if it differs from the public one. */
export function readOwnerProxyToken(env: Env): string | null {
  const path =
    env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE?.trim() ||
    env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE?.trim() ||
    (env.CREDENTIALS_DIRECTORY &&
      join(env.CREDENTIALS_DIRECTORY, "owner.token"));
  const token = openAndReadRegularTokenFile(path);
  if (!token || token.stat.nlink !== 1) return null;
  const value = token.rawText.replace(/\r?\n$/u, "");
  const guest =
    env.SECOND_BRAIN_PROXY_TOKEN_FILE?.trim() ||
    join(dirname(token.realPath), "public.token");
  if (!OWNER_PROXY_TOKEN_HEX.test(value) || aliases(token, guest)) return null;
  return value;
}

export function isSafePublicProxyTokenFile(
  path: string | undefined,
  env: Env,
  options: TokenOptions & { readonly requireResolvable: boolean },
): boolean {
  if (!path?.trim()) return false;
  // An as-yet unmounted credential may be named, never granted or used.
  if (!options.requireResolvable && path === PUBLIC_PROXY_TOKEN) {
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        return ![
          ...extractOwnerPathsFromRecord(env),
          ...(options.extraOwnerPaths ?? []),
        ].some((p) => resolve(p) === path);
      }
    } catch {
      return false;
    }
  }
  return readSafePublicProxyTokenFile(path, env, options) !== null;
}

export function scrubChildCredentialEnv(
  env: NodeJS.ProcessEnv,
  extra: readonly string[] = [],
): string[] {
  const discovered = [...extractOwnerPathsFromRecord(env), ...extra];
  const path = env.SECOND_BRAIN_PROXY_TOKEN_FILE;
  if (
    path !== undefined &&
    !isSafePublicProxyTokenFile(path, env, {
      requireResolvable: false,
      extraOwnerPaths: extra,
    })
  ) {
    delete env.SECOND_BRAIN_PROXY_TOKEN_FILE;
  }
  for (const key of FORBIDDEN_CHILD_CREDENTIAL_ENV_KEYS) delete env[key];
  return discovered;
}
