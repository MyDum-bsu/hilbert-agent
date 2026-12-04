import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./fixtures/temp-dir.ts";

const wrapper = fileURLToPath(new URL("./landlock-exec.py", import.meta.url));
const python = "python3";
const isolated = ["-I", "-S", "-B"];

type RunOptions = {
  readonly input?: string;
};

function run(command: string, args: string[], cwd: string, options: RunOptions = {}) {
  const child = spawnSync(command, args, {
    cwd,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" },
    encoding: "utf8",
    input: options.input,
    timeout: 10_000,
  });
  if (child.error) throw child.error;
  assert.equal(child.signal, null, child.stderr);
  return child;
}

// Do not let the wrapper decide whether its own test should run. 444 is
// __NR_landlock_create_ruleset on these Linux syscall tables.
const syscallSetup = `
import ctypes as c, errno, platform
assert platform.system() == 'Linux' and platform.machine() in ('x86_64', 'aarch64', 'riscv64')
libc = c.CDLL(None, use_errno=True)
CREATE = 444
`;

// Exercise the unsupported path even on a modern host. This filter is local to
// the disposable subprocess: only CREATE returns ENOSYS; all else is unchanged.
const withoutLandlock = `${syscallSetup}
import os, struct, sys
class Program(c.Structure):
    _fields_ = [('length', c.c_ushort), ('instructions', c.c_void_p)]
insns = c.create_string_buffer(b''.join(struct.pack('=HBBI', *op) for op in [
    (0x20, 0, 0, 0), (0x15, 0, 1, CREATE), (0x06, 0, 0, 0x50000 | errno.ENOSYS), (0x06, 0, 0, 0x7fff0000)]))
prog = Program(4, c.addressof(insns))
if not (libc.syscall(CREATE, None, 0, 1) == -1 and c.get_errno() == errno.ENOSYS):
    assert libc.prctl(38, 1, 0, 0, 0) == 0, c.get_errno()
    assert libc.prctl(22, 2, c.byref(prog), 0, 0) == 0, c.get_errno()
assert libc.syscall(CREATE, None, 0, 1) == -1 and c.get_errno() == errno.ENOSYS
os.execvp(sys.argv[1], sys.argv[1:])
`;

// Carry the interposer in memory rather than executing a test artifact from a
// potentially noexec temporary filesystem. The wrapper close_range still drops
// this FD before replacing itself with the command under test.
const memfdPreload = `
import os, sys
payload = open(sys.argv[1], 'rb').read()
fd = os.memfd_create('landlock-test-preload', 0)
os.write(fd, payload)
os.set_inheritable(fd, True)
os.environ['LD_PRELOAD'] = f'/proc/self/fd/{fd}'
os.execvp(sys.argv[2], sys.argv[2:])
`;

await test("unsupported Landlock exits 126 without executing the command", () => {
  const rw = tempDir("landlock-unsupported-");
  const marker = join(rw, "executed");
  const child = run(
    python,
    [
      ...isolated,
      "-c",
      withoutLandlock,
      python,
      wrapper,
      "--rw",
      rw,
      "--",
      "/bin/sh",
      "-c",
      'echo ran > "$1"',
      "sh",
      marker,
    ],
    rw,
  );
  assert.equal(
    child.status,
    126,
    `ENOSYS must prevent exec (marker created: ${existsSync(marker)}): ${child.stderr}`,
  );
  assert.equal(existsSync(marker), false);
});

await test("Landlock ABI below 6 exits 126 without executing the command", () => {
  const rw = tempDir("landlock-abi5-");
  const source = join(rw, "force-abi5.c");
  const interposer = join(rw, "force-abi5.so");
  writeFileSync(source, `
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdarg.h>

typedef long (*syscall_fn)(long, ...);

long syscall(long number, ...) {
  static syscall_fn real_syscall;
  va_list ap;
  va_start(ap, number);
  long a1 = va_arg(ap, long);
  long a2 = va_arg(ap, long);
  long a3 = va_arg(ap, long);
  long a4 = va_arg(ap, long);
  long a5 = va_arg(ap, long);
  long a6 = va_arg(ap, long);
  va_end(ap);
  if (!real_syscall) real_syscall = (syscall_fn)dlsym(RTLD_NEXT, "syscall");
  if (number == 444 && a3 == 1) return 5;
  return real_syscall(number, a1, a2, a3, a4, a5, a6);
}
`);
  const build = run("/usr/bin/cc", [
    "-shared", "-fPIC", "-O2", "-o", interposer, source, "-ldl",
  ], rw);
  assert.equal(build.status, 0, build.stderr);

  const marker = join(rw, "executed");
  const child = run(
    python,
    [
      ...isolated,
      "-c",
      memfdPreload,
      interposer,
      python,
      ...isolated,
      wrapper,
      "--rw",
      rw,
      "--",
      "/usr/bin/env",
      "-i",
      "PATH=/usr/bin:/usr/local/bin",
      "/usr/bin/dash",
      "-c",
      'echo ran > "$1"',
      "sh",
      marker,
    ],
    rw,
  );
  assert.equal(
    child.status,
    126,
    `ABI 5 must prevent exec (marker created: ${existsSync(marker)}): ${child.stderr}`,
  );
  assert.match(child.stderr, /Landlock ABI >= 6|ABI 6|required/iu);
  assert.equal(existsSync(marker), false);
});

function copySuperbotFixture(root: string): void {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  for (const dir of [
    "scripts",
    "agent/skills/security-defense",
    "node_modules/@iva",
    "knowledge-packs",
    "data",
    "vault",
  ]) mkdirSync(join(root, dir), { recursive: true });
  cpSync(join(repo, "package.json"), join(root, "package.json"));
  for (const relative of ["scripts/lib", "scripts/mcp", "agent/lib", "packages"]) {
    cpSync(join(repo, relative), join(root, relative), { recursive: true });
  }
  cpSync(
    join(repo, "agent/skills/security-defense/outbound-sensitive-keys.json"),
    join(root, "agent/skills/security-defense/outbound-sensitive-keys.json"),
  );
  cpSync(
    join(repo, "knowledge-packs/index.sqlite"),
    join(root, "knowledge-packs/index.sqlite"),
  );
  for (const name of ["context-window", "data-dir", "opencode-protocol", "timezone", "vault-dir"]) {
    symlinkSync(`../../packages/${name}`, join(root, "node_modules/@iva", name));
  }
}

// The production release root is the root-owned /opt/hilbert-bot, so this test
// mirrors that layout in a disposable root and derives the two contract-driven
// additions from the provider wiring before exercising the real MCP process.
function superbotReadOnlyGrants(root: string): string[] {
  const provider = readFileSync(fileURLToPath(new URL("../agent/provider.ts", import.meta.url)), "utf8");
  const relative = [
    "package.json",
    "scripts/lib/ts-esm-hooks.ts",
    "agent/lib",
    "packages",
    "agent/skills/security-defense/outbound-sensitive-keys.json",
    "scripts/mcp/superbot-tools.ts",
    "scripts/mcp/image-allowance.ts",
  ];
  if (provider.includes('"scripts/mcp/deep-search.ts"')) relative.push("scripts/mcp/deep-search.ts");
  const knowledgeIndex = join(root, "knowledge-packs/index.sqlite");
  const providerGrantsKnowledge = /existsSync\s*\([\s\S]{0,160}knowledge-packs[\s\S]{0,80}index\.sqlite[\s\S]{0,40}\)/u.test(provider);
  if (providerGrantsKnowledge && existsSync(knowledgeIndex)) relative.push("knowledge-packs/index.sqlite");
  return relative.map((path) => join(root, path));
}

type McpResponse = {
  readonly id?: number;
  readonly result?: {
    readonly serverInfo?: { readonly name?: string };
    readonly tools?: readonly { readonly name: string }[];
    readonly content?: readonly { readonly type: string; readonly text: string }[];
  };
};

await test("superbot-tools MCP initialize and tools/list succeed under Landlock", () => {
  const root = join(tempDir("landlock-superbot-"), "release");
  mkdirSync(root, { recursive: true });
  copySuperbotFixture(root);
  const vault = join(root, "vault");
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_knowledge_packs", arguments: { query: "entropy", limit: 1 } },
    },
  ];
  const child = run(
    python,
    [
      ...isolated,
      wrapper,
      "--rw",
      vault,
      ...superbotReadOnlyGrants(root).flatMap((path) => ["--ro", path]),
      "--",
      "/usr/bin/env",
      "-i",
      "PATH=/usr/bin:/usr/local/bin",
      "LC_ALL=C",
      `HOME=${vault}`,
      `TMPDIR=${vault}`,
      `IVA_ROOT=${root}`,
      `ASSISTANT_DATA_DIR=${join(root, "data")}`,
      `ASSISTANT_VAULT_DIR=${vault}`,
      "/usr/bin/node",
      join(root, "scripts/mcp/superbot-tools.ts"),
    ],
    vault,
    { input: `${requests.map((request) => JSON.stringify(request)).join("\n")}\n` },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(child.stderr, /EACCES/iu);
  const responses = child.stdout.trim().split("\n").map((line) => JSON.parse(line) as McpResponse);
  const initialize = responses.find((response) => response.id === 1);
  assert.equal(initialize?.result?.serverInfo?.name, "superbot-tools");
  const list = responses.find((response) => response.id === 2);
  for (const tool of ["deep_scientific_search", "search_knowledge_packs"]) {
    assert.ok(
      list?.result?.tools?.some((entry) => entry.name === tool),
      `missing MCP tool ${tool}`,
    );
  }
  const call = responses.find((response) => response.id === 3);
  const payloadText = call?.result?.content?.[0]?.text ?? "";
  const payload = JSON.parse(payloadText) as { readonly ok?: boolean; readonly results?: unknown[] };
  assert.equal(payload.ok, true, payloadText);
  assert.ok(Array.isArray(payload.results) && payload.results.length > 0, payloadText);
});

await test("native Landlock enforces scope permissions or refuses exec on ENOSYS", (t) => {
  const root = tempDir("landlock-scopes-");
  const probe = run(
    python,
    [
      ...isolated,
      "-c",
      `${syscallSetup}
import os, sys, sysconfig
abi = libc.syscall(CREATE, None, 0, 1)  # LANDLOCK_CREATE_RULESET_VERSION
print(abi if abi >= 0 else -c.get_errno())
print(sysconfig.get_path('stdlib'))
print(os.path.realpath(sys.executable))
`,
    ],
    root,
  );
  assert.equal(probe.status, 0, probe.stderr);
  const [rawAbi, stdlib, executable] = probe.stdout.trim().split("\n");
  const abi = Number(rawAbi);
  const unavailable = abi === -constants.errno.ENOSYS;
  assert.ok(unavailable || (Number.isInteger(abi) && abi >= 1), `Landlock ABI probe returned ${rawAbi}`);

  const rw = join(root, "scope A");
  const sibling = join(root, "scope B");
  const ro = join(root, "shared");
  for (const dir of [rw, sibling, ro]) mkdirSync(dir);
  const canary = join(sibling, "private");
  const shared = join(ro, "public");
  writeFileSync(canary, "private");
  writeFileSync(shared, "public");
  // Grant the interpreter file and stdlib, not the entire install prefix.
  // Nothing is executed from the fixture; /tmp may be mounted noexec.
  const command = [
    executable,
    ...isolated,
    "-c",
    `
import os, sys
rw, canary, shared = sys.argv[1:]
with open(os.path.join(rw, 'result'), 'w') as f: f.write('ok')
with open(os.path.join(rw, 'result')) as f: assert f.read() == 'ok'
with open(shared) as f: assert f.read() == 'public'
for operation in (lambda: open(canary).close(), lambda: os.unlink(canary), lambda: open(shared, 'a').close()):
    try: operation()
    except OSError as e: print(e.errno)
    else: print(0)
`,
    rw,
    canary,
    shared,
  ];

  // Control for ordinary file permissions and inherited host restrictions.
  const base = run(executable, command.slice(1), rw);
  assert.equal(base.status, 0, base.stderr);
  assert.equal(
    base.stdout.trim(),
    "0\n0\n0",
    "unwrapped operations must succeed",
  );
  writeFileSync(canary, "private");
  const marker = join(rw, "result");
  assert.equal(readFileSync(marker, "utf8"), "ok");
  unlinkSync(marker);
  const child = run(python, [
    wrapper, "--rw", rw, "--ro", ro, "--ro", executable, "--ro", stdlib, "--", ...command,
  ], rw);
  if (unavailable) {
    assert.equal(child.status, 126, child.stderr);
    assert.match(child.stderr, new RegExp(`landlock-exec: \\[Errno ${constants.errno.ENOSYS}\\]`, "u"));
    assert.equal(existsSync(marker), false, "refused command must not run");
    t.diagnostic("Native ABI probe returned ENOSYS: refusal verified; kernel EACCES cannot be measured.");
  } else {
    t.diagnostic(`independent kernel ABI: ${abi}`);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(
      child.stdout.trim().split("\n"),
      Array<string>(3).fill(String(constants.errno.EACCES)),
      "sibling read/unlink and RO write must each return kernel EACCES",
    );
    assert.equal(readFileSync(marker, "utf8"), "ok");
  }
  assert.equal(readFileSync(canary, "utf8"), "private");
});
