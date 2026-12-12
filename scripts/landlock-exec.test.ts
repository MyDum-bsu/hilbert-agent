import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  openSync,
  linkSync,
  symlinkSync,
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import { fileURLToPath } from "node:url";
// The launcher refuses /dev and /run grants even when TMPDIR is a tmpfs there.

const roots: string[] = [];
function tempDir(prefix: string) {
  const root = mkdtempSync(join("/tmp", prefix));
  roots.push(root);
  return root;
}
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const wrapper = fileURLToPath(
  new URL("./landlock/hilbert-landlock", import.meta.url),
);
const python = "python3";
const isolated = ["-I", "-S", "-B"];

type RunOptions = {
  readonly input?: string;
};

function run(
  command: string,
  args: string[],
  cwd: string,
  options: RunOptions = {},
) {
  const child = spawnSync(command, args, {
    cwd,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" },
    encoding: "utf8",
    input: options.input,
    timeout: command === "/usr/bin/cc" ? 60_000 : 10_000,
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
  writeFileSync(
    source,
    `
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
`,
  );
  const build = run(
    "/usr/bin/cc",
    ["-shared", "-fPIC", "-O2", "-o", interposer, source, "-ldl"],
    rw,
  );
  assert.equal(build.status, 0, build.stderr);

  const marker = join(rw, "executed");
  const child = run(
    python,
    [
      ...isolated,
      "-c",
      memfdPreload,
      interposer,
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
  assert.ok(
    unavailable || (Number.isInteger(abi) && abi >= 1),
    `Landlock ABI probe returned ${rawAbi}`,
  );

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
  const child = run(
    wrapper,
    [
      "--rw",
      rw,
      "--ro",
      ro,
      "--ro",
      executable,
      "--ro",
      stdlib,
      "--",
      ...command,
    ],
    rw,
  );
  if (unavailable) {
    assert.equal(child.status, 126, child.stderr);
    assert.match(
      child.stderr,
      new RegExp(`landlock-exec: \\[Errno ${constants.errno.ENOSYS}\\]`, "u"),
    );
    assert.equal(existsSync(marker), false, "refused command must not run");
    t.diagnostic(
      "Native ABI probe returned ENOSYS: refusal verified; kernel EACCES cannot be measured.",
    );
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

await test("ACP keeps every model home outside its read-only memory tree", () => {
  const root = tempDir("landlock-acp-");
  const parent = join(root, "scopes");
  mkdirSync(parent, { mode: 0o700 });
  const ids = ["owner", "dm-22", "group--33"];
  const vault = (id: string) =>
    id === "owner" ? join(root, "vault") : join(parent, id);
  const home = (id: string) => join(parent, "acp-" + id);
  for (const id of ids) {
    const dir = vault(id);
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git/config"), "fixture");
    writeFileSync(join(dir, "note.md"), id);
  }
  const check = `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const [id, vault, home, other] = process.argv.slice(1);
    assert.equal(process.cwd(), vault);
    assert.equal(process.env.ASSISTANT_VAULT_DIR, vault);
    assert.equal(process.env.HOME, home);
    assert.equal(process.env.TMPDIR, home);
    assert.equal(fs.readFileSync("note.md","utf8"), id);
    fs.writeFileSync(home + "/cache", id);
    assert.equal(fs.readFileSync(home + "/cache","utf8"), id);
    for(const operation of [
      () => fs.readFileSync(other + "/note.md"),
      () => fs.writeFileSync(".git/config","changed"),
      () => fs.writeFileSync("new.md","changed"),
      () => fs.unlinkSync("note.md"),
      () => fs.symlinkSync(other, "cards"),
    ]) assert.throws(operation, {code: "EACCES"});
    // A cross-tree hard link would grant write access in the home.
    assert.throws(() => fs.linkSync("note.md", home + "/alias"), {code: "EXDEV"});
    for(const sibling of process.argv.slice(5))
      assert.throws(() => fs.readFileSync(sibling + "/cache"), {code:"EACCES"});
  `;
  for (const [i, id] of [...ids, "owner"].entries()) {
    const result = run(
      wrapper,
      [
        "--acp-vault",
        vault(id),
        "--",
        "/usr/bin/node",
        "-e",
        check,
        id,
        vault(id),
        home(id),
        vault(id === "owner" ? "dm-22" : "owner"),
        ...ids
          .slice(0, i)
          .filter((other) => other !== id)
          .map(home),
      ],
      root,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(vault(id), ".git/config"), "utf8"),
      "fixture",
    );
    assert.equal(readFileSync(join(home(id), "cache"), "utf8"), id);
  }
});

await test("ACP refuses linked or shared homes, linked runtime files and unexpected scopes", () => {
  const root = tempDir("landlock-acp-unsafe-");
  const scopes = join(root, "scopes");
  mkdirSync(scopes, { mode: 0o700 });
  const vault = join(root, "vault");
  mkdirSync(vault);
  const dir = join(scopes, "acp-owner");
  const fail = (scope: string, ...args: string[]) => {
    const result = run(
      wrapper,
      ["--acp-vault", scope, ...args, "--", "/usr/bin/env"],
      root,
    );
    assert.equal(result.status, 126, result.stderr);
    assert.equal(result.stdout, "");
  };
  symlinkSync(vault, dir);
  fail(vault);
  unlinkSync(dir);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o750);
  fail(vault);
  chmodSync(dir, 0o700);
  fail(scopes);
  fail(dir);
  fail(vault, "--ro", vault);
  const source = join(root, "file");
  const alias = join(root, "alias");
  writeFileSync(source, "fixture");
  linkSync(source, alias);
  fail(vault, "--ro", alias);
});

await test("both launch modes close inherited credential descriptors before exec", () => {
  const root = tempDir("landlock-fd-");
  const path = join(root, "fixture");
  const scope = join(root, "vault");
  mkdirSync(scope);
  mkdirSync(join(root, "scopes"));
  writeFileSync(path, "sentinel");
  const fd = openSync(path, "r");
  try {
    const node = "/usr/bin/node";
    const check = [
      "-e",
      'const fs = require("node:fs"); try { const buffer = Buffer.alloc(8); fs.readSync(99,buffer,0,8,0); process.stdout.write(buffer) } catch(e) { process.stdout.write(e.code) }',
    ];
    const invoke = (cmd: string, args: string[]) => {
      const padding: "ignore"[] = Array.from({ length: 96 }, () => "ignore");
      const child = spawnSync(cmd, args, {
        cwd: root,
        env: { PATH: "/usr/bin" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe", ...padding, fd],
        timeout: 10000,
      });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      return child.stdout;
    };
    for (const args of [
      ["--acp-vault", scope],
      ["--schedule", "--deny-file", path],
    ]) {
      assert.equal(invoke(node, check), "sentinel");
      assert.equal(invoke(wrapper, [...args, "--", node, ...check]), "EBADF");
    }
  } finally {
    closeSync(fd);
  }
});
