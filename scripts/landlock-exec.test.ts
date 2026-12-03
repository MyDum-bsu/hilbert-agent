import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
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

function run(command: string, args: string[], cwd: string) {
  const child = spawnSync(command, args, {
    cwd,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" },
    encoding: "utf8",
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

await test("unsupported Landlock exits 126 without executing the command", () => {
  const rw = tempDir("landlock-unsupported-");
  const marker = join(rw, "executed");
  // Without the wrapper the base command really runs and leaves a marker.
  const launcher = existsSync(wrapper)
    ? [python, wrapper, "--rw", rw, "--"]
    : [];
  const child = run(
    python,
    [
      ...isolated,
      "-c",
      withoutLandlock,
      ...launcher,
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

await test("Landlock permits scope writes but returns EACCES outside the scope", (t) => {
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
  if (abi === -constants.errno.ENOSYS)
    return t.skip("independent Landlock syscall returned ENOSYS");
  assert.ok(
    Number.isInteger(abi) && abi >= 1,
    `Landlock ABI probe returned ${rawAbi}`,
  );
  t.diagnostic(`independent kernel ABI: ${abi}`);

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
  unlinkSync(join(rw, "result"));
  // At base the control is the observed behavior: compare actual errno values
  // instead of letting a missing script dominate the failure.
  const child = existsSync(wrapper)
    ? run(
        python,
        [
          wrapper,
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
      )
    : base;
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(
    child.stdout.trim().split("\n"),
    Array<string>(3).fill(String(constants.errno.EACCES)),
    "sibling read/unlink and RO write must each return kernel EACCES",
  );
  assert.equal(readFileSync(join(rw, "result"), "utf8"), "ok");
  assert.equal(readFileSync(canary, "utf8"), "private");
});
