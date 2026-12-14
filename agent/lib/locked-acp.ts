import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getActiveBrokerEnv } from "eve/core/tool-loop";
import type {
  AcpMcpServer,
  AntigravityAcpModelOptions,
} from "./antigravity-acp.ts";
import { resolveScopeVaultDir } from "./access-registry.ts";
import { dataDir, resolveDataDir } from "./data-dir.ts";

const RELEASE = "/opt/hilbert-bot";

function within(path: string, dir: string) {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

function overlaps(a: string, b: string) {
  return within(a, b) || within(b, a);
}

function checkedCode(path: string, executable = false) {
  const info = statSync(path);
  if (!info.isFile() || info.nlink !== 1 || realpathSync(path) !== path)
    throw new Error("Unsafe ACP runtime file");
  if (executable || within(path, RELEASE)) {
    // Service code and runtime binaries are installed by root. An immutable
    // leaf alone is insufficient if a writable parent can replace it.
    for (let current = path; ; current = dirname(current)) {
      const stat = current === path ? info : statSync(current);
      if (stat.uid !== 0 || stat.mode & 0o6022)
        throw new Error("Mutable ACP runtime path");
      if (current === sep) break;
    }
  }
  accessSync(path, executable ? constants.X_OK : constants.R_OK);
  return path;
}

function runtime(name: string, configured = name) {
  const trusted = ["/usr/bin", "/usr/local/bin"].map((dir) => join(dir, name));
  const path =
    configured === name
      ? trusted.find((file) =>
          statSync(file, { throwIfNoEntry: false })?.isFile(),
        )
      : configured;
  if (!path || !trusted.includes(path))
    throw new Error("Install a canonical system " + name + " executable");
  return checkedCode(path, true);
}

export function lockedAcpServers(root = process.cwd()): AcpMcpServer[] {
  const broker = getActiveBrokerEnv();
  if (!broker) return [];
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(broker.brokerUrl) ||
    !/^[\w-]{32}$/u.test(broker.brokerToken)
  )
    throw new Error("Invalid ACP broker capability");
  return [
    {
      name: "iva-tools",
      command: runtime("node"),
      args: [checkedCode(join(root, "scripts", "iva-broker-stdio.ts"))],
      env: [
        { name: "IVA_BROKER_URL", value: broker.brokerUrl },
        { name: "IVA_BROKER_TOKEN", value: broker.brokerToken },
      ],
    },
  ];
}

export function lockedAcpVault(
  options: AntigravityAcpModelOptions,
  env: NodeJS.ProcessEnv,
  root = process.cwd(),
) {
  const raw = env.ASSISTANT_VAULT_DIR ?? "vault";
  if (!raw || raw !== raw.trim()) throw new Error("Invalid configured vault");
  const owner = resolveScopeVaultDir(resolve(root, raw), "owner");
  const scope = options.scope;
  const id = scope?.id ?? "owner";
  const valid =
    !scope ||
    (scope.role === "owner" && id === "owner") ||
    (scope.role === "guest_dm" && id.startsWith("dm-")) ||
    (scope.role === "group" && id.startsWith("group--"));
  const cwd = resolveScopeVaultDir(owner, id);
  if (
    !valid ||
    (options.cwd !== undefined && options.cwd !== cwd) ||
    (scope && scope.vault !== cwd) ||
    basename(owner) === "scopes"
  )
    throw new Error("ACP cwd and vault scope must agree");
  const protectedPaths = [
    dataDir(),
    resolveDataDir(root, env.ASSISTANT_DATA_DIR),
  ];
  for (const path of [
    homedir(),
    env.HOME,
    env.CREDENTIALS_DIRECTORY,
    options.dataDir,
    ...Object.entries(env)
      .filter(([k]) => k.endsWith("_FILE"))
      .map(([, v]) => v),
  ]) {
    if (path && isAbsolute(path) && resolve(path) !== sep)
      protectedPaths.push(resolve(path));
  }
  for (const path of [...protectedPaths]) {
    if (statSync(path, { throwIfNoEntry: false }))
      protectedPaths.push(realpathSync(path));
  }
  const home = join(dirname(owner), "scopes", "acp-" + id);
  for (const vault of [owner, cwd, home]) {
    if (
      dirname(vault) === sep ||
      within(root, vault) ||
      (within(vault, root) &&
        vault !== join(root, "vault") &&
        vault !== join(root, "scopes", id) &&
        vault !== join(root, "scopes", "acp-" + id)) ||
      /^\/(?:home|root|usr|etc|run|boot|proc|sys|dev|bin|sbin|lib|lib64)(?:\/|$)/u.test(
        vault,
      ) ||
      /^\/var\/(?:lib|tmp|log|cache|spool)$/u.test(vault) ||
      protectedPaths.some((path) => overlaps(path, vault))
    )
      throw new Error("Unsafe ACP vault directory");
  }
  if (!statSync(cwd).isDirectory()) throw new Error("Unprovisioned ACP scope");
  return cwd;
}

export function lockedAcpLaunch(
  options: AntigravityAcpModelOptions,
  env: NodeJS.ProcessEnv,
) {
  // Never start the launcher or grant broker code from an arbitrary
  // checkout, even if the current vault itself is safe.
  if (process.cwd() !== RELEASE || (env.IVA_ROOT && env.IVA_ROOT !== RELEASE))
    throw new Error("Confined ACP requires the installed Hilbert release");
  if (env.ASSISTANT_VAULT_DIR !== "/var/lib/hilbert/vault")
    throw new Error("Confined ACP requires the installed vault layout");
  const cwd = lockedAcpVault(options, env);
  const cli = runtime(
    "agy",
    options.command ?? env.ANTIGRAVITY_COMMAND ?? env.AGY_COMMAND,
  );
  const wrapper = checkedCode(
    join(RELEASE, "scripts/landlock/hilbert-landlock"),
    true,
  );
  const mcpServers = options.brokerTools ? lockedAcpServers() : [];
  // Node 24 native TypeScript execution walks up to RELEASE/package.json to check
  // `"type": "module"` before running scripts/iva-broker-stdio.ts; without this
  // read-only grant Landlock aborts the MCP broker on startup (ERR_INVALID_PACKAGE_CONFIG).
  const grants = [
    cli,
    ...mcpServers.flatMap((server) => server.args),
    ...(mcpServers.length > 0
      ? [checkedCode(join(RELEASE, "package.json"))]
      : []),
  ];
  return {
    command: wrapper,
    args: [
      "--acp-vault",
      cwd,
      ...grants.flatMap((file) => ["--ro", file]),
      "--",
      cli,
      "acp",
      "--sandbox",
      "--disable-telemetry",
      "--include-default-customizations=false",
    ],
    cwd,
    // The launcher pins the vault and its disjoint, scope-specific HOME.
    env: { PATH: "/usr/bin:/usr/local/bin" },
    mcpServers,
  };
}

export function mayAllowBrokerCall(request: unknown) {
  const call = (
    request as { toolCall?: { kind?: unknown; name?: unknown } } | null
  )?.toolCall;
  return (
    call?.kind === "other" &&
    typeof call.name === "string" &&
    /^mcp_iva-tools_[a-zA-Z0-9_-]{1,50}$/u.test(call.name)
  );
}
