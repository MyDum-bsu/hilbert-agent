import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import {
  needsScheduleLandlock,
  wrapScheduleCommandWithLandlock,
} from "./schedule-landlock.ts";

const WITHOUT_LANDLOCK_SECCOMP = `
import ctypes as c, errno, os, platform, struct, sys
assert platform.system() == 'Linux' and platform.machine() in ('x86_64', 'aarch64', 'riscv64')
libc = c.CDLL(None, use_errno=True)
CREATE = 444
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

void test("schedule-landlock fails closed with exit 126 when kernel Landlock returns ENOSYS", () => {
  const work = tempDir("iva-sched-ll-enosys-");
  const creds = tempDir("iva-sched-ll-enosys-creds-");
  const marker = join(work, "ran");
  const ownerToken = join(creds, "owner.token");
  writeFileSync(ownerToken, `${"a".repeat(64)}\n`, { mode: 0o600 });

  const parentEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    IVA_LANDLOCK_SANDBOX: "1",
    CREDENTIALS_DIRECTORY: creds,
  };
  const wrapped = wrapScheduleCommandWithLandlock(
    process.execPath,
    [
      "-e",
      `import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(marker)}, "ran"))`,
    ],
    parentEnv,
    { PATH: process.env.PATH },
  );
  const python = "/usr/bin/python3";
  const child = spawnSync(
    python,
    [
      "-I",
      "-S",
      "-c",
      WITHOUT_LANDLOCK_SECCOMP,
      wrapped.command,
      ...wrapped.args,
    ],
    {
      cwd: work,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(child.status, 126, child.stderr);
  assert.match(
    child.stderr,
    new RegExp(`schedule-landlock: \\[Errno ${constants.errno.ENOSYS}\\]`, "u"),
  );
  assert.equal(
    existsSync(marker),
    false,
    "child must never execute when Landlock is unavailable",
  );
});

void test("schedule-landlock grants public.token strictly read-only and blocks owner.token and aliased public locators", () => {
  const work = tempDir("iva-sched-ll-work-");
  const creds = tempDir("iva-sched-ll-creds-");
  const ownerToken = "a".repeat(64);
  const publicToken = "b".repeat(64);
  const ownerFile = join(creds, "owner.token");
  const publicFile = join(creds, "public.token");
  writeFileSync(ownerFile, `${ownerToken}\n`, { mode: 0o600 });
  writeFileSync(publicFile, `${publicToken}\n`, { mode: 0o600 });

  const aliasSym = join(work, "alias-sym.token");
  symlinkSync(ownerFile, aliasSym);
  const aliasHard = join(creds, "alias-hard.token");
  linkSync(ownerFile, aliasHard);

  // An aliased SECOND_BRAIN_PROXY_TOKEN_FILE must never receive an --allow-ro grant.
  for (const aliased of [aliasSym, aliasHard, ownerFile]) {
    const wrappedAliased = wrapScheduleCommandWithLandlock(
      process.execPath,
      ["-e", "void 0"],
      { CREDENTIALS_DIRECTORY: creds, SECOND_BRAIN_PROXY_TOKEN_FILE: aliased },
      { SECOND_BRAIN_PROXY_TOKEN_FILE: aliased },
    );
    assert.equal(
      wrappedAliased.args.includes("--allow-ro"),
      false,
      `aliased token ${aliased} must never receive --allow-ro`,
    );
  }

  // Trigger checks.
  assert.equal(needsScheduleLandlock({ IVA_LANDLOCK_SANDBOX: "1" }), true);
  assert.equal(needsScheduleLandlock({ CREDENTIALS_DIRECTORY: creds }), true);
  assert.equal(
    needsScheduleLandlock({ OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE: ownerFile }),
    true,
  );
  assert.equal(needsScheduleLandlock({}), false);

  const probe = spawnSync(
    "/usr/bin/python3",
    [
      "-I",
      "-S",
      "-c",
      "import ctypes as c; libc=c.CDLL(None, use_errno=True); libc.syscall.restype=c.c_long; r=libc.syscall(444, None, 0, 1); print(r if r >= 0 else -c.get_errno())",
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const abi = Number(probe.stdout.trim());
  const subDir = join(work, "sub");
  mkdirSync(subDir, { recursive: true });
  const script = `
import { openSync, readFileSync } from "node:fs";
const out = {};
out.pubRead = readFileSync(${JSON.stringify(publicFile)}, "utf8").trim();
for (const [k, fn] of [
  ["pubWrite", () => openSync(${JSON.stringify(publicFile)}, "a")],
  ["ownerRead", () => readFileSync(${JSON.stringify(ownerFile)}, "utf8")],
  ["aliasSymRead", () => readFileSync(${JSON.stringify(aliasSym)}, "utf8")],
  ["aliasHardRead", () => readFileSync(${JSON.stringify(aliasHard)}, "utf8")],
]) {
  try { fn(); out[k] = "OK"; }
  catch (err) { out[k] = err.code; }
}
process.stdout.write(JSON.stringify(out));
`;
  const wrapped = wrapScheduleCommandWithLandlock(
    process.execPath,
    ["--input-type=module", "-e", script],
    { CREDENTIALS_DIRECTORY: creds, SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
    { SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
  );
  const run = spawnSync(wrapped.command, [...wrapped.args], {
    cwd: work,
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 10_000,
  });
  if (Number.isInteger(abi) && abi >= 1) {
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      pubRead: publicToken,
      pubWrite: "EACCES",
      ownerRead: "EACCES",
      aliasSymRead: "EACCES",
      aliasHardRead: "EACCES",
    });
  } else {
    assert.equal(run.status, 126, run.stderr);
    assert.equal(run.stdout, "");
  }
});

void test("schedule-landlock blocks pre-existing owner.token hardlinks inside recursively granted sibling directories", () => {
  const work = tempDir("iva-sched-ll-sib-work-");
  const creds = tempDir("iva-sched-ll-sib-creds-");
  const ownerToken = "a".repeat(64);
  const publicToken = "b".repeat(64);
  const ownerFile = join(creds, "owner.token");
  const publicFile = join(creds, "public.token");
  writeFileSync(ownerFile, `${ownerToken}\n`, { mode: 0o600 });
  writeFileSync(publicFile, `${publicToken}\n`, { mode: 0o600 });

  const nestedDir = join(work, "nested", "dir");
  mkdirSync(nestedDir, { recursive: true });
  const benignSiblingFile = join(nestedDir, "benign.txt");
  writeFileSync(benignSiblingFile, "benign-ok\n", { mode: 0o600 });
  const hardInSiblingDir = join(nestedDir, "alias-hard.token");
  linkSync(ownerFile, hardInSiblingDir);

  const probe = spawnSync(
    "/usr/bin/python3",
    [
      "-I",
      "-S",
      "-c",
      "import ctypes as c; libc=c.CDLL(None, use_errno=True); libc.syscall.restype=c.c_long; r=libc.syscall(444, None, 0, 1); print(r if r >= 0 else -c.get_errno())",
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const abi = Number(probe.stdout.trim());

  const script = `
import { readFileSync } from "node:fs";
const out = {};
for (const [k, path] of [
  ["pubRead", ${JSON.stringify(publicFile)}],
  ["benignRead", ${JSON.stringify(benignSiblingFile)}],
  ["ownerRead", ${JSON.stringify(ownerFile)}],
  ["hardSiblingRead", ${JSON.stringify(hardInSiblingDir)}],
]) {
  try { out[k] = readFileSync(path, "utf8").trim(); }
  catch (err) { out[k] = err.code; }
}
process.stdout.write(JSON.stringify(out));
`;
  const wrapped = wrapScheduleCommandWithLandlock(
    process.execPath,
    ["--input-type=module", "-e", script],
    { CREDENTIALS_DIRECTORY: creds, SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
    { SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
  );
  const run = spawnSync(wrapped.command, [...wrapped.args], {
    cwd: work,
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 10_000,
  });

  if (Number.isInteger(abi) && abi >= 1) {
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      pubRead: publicToken,
      benignRead: "benign-ok",
      ownerRead: "EACCES",
      hardSiblingRead: "EACCES",
    });
  } else {
    assert.equal(run.status, 126, run.stderr);
    assert.equal(run.stdout, "");
  }
});

void test("schedule-landlock blocks or fails closed when owner.token has a hardlink in an unrelated sibling directory outside cwd", () => {
  const work = tempDir("iva-sched-ll-out-work-");
  const creds = tempDir("iva-sched-ll-out-creds-");
  const unrelatedSibling = tempDir("iva-sched-ll-outside-");
  const outsideNested = join(unrelatedSibling, "deep");
  mkdirSync(outsideNested, { recursive: true });

  const ownerToken = "c".repeat(64);
  const publicToken = "d".repeat(64);
  const ownerFile = join(creds, "owner.token");
  const publicFile = join(creds, "public.token");
  writeFileSync(ownerFile, `${ownerToken}\n`, { mode: 0o600 });
  writeFileSync(publicFile, `${publicToken}\n`, { mode: 0o600 });

  const hardOutside = join(outsideNested, "escaped-alias.token");
  linkSync(ownerFile, hardOutside);

  const script = `
import { readFileSync } from "node:fs";
try {
  process.stdout.write(JSON.stringify({ ok: true, value: readFileSync(${JSON.stringify(hardOutside)}, "utf8").trim() }));
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, code: err.code }));
}
`;
  const wrapped = wrapScheduleCommandWithLandlock(
    process.execPath,
    ["--input-type=module", "-e", script],
    { CREDENTIALS_DIRECTORY: creds, SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
    { SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
  );
  const run = spawnSync(wrapped.command, [...wrapped.args], {
    cwd: work,
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 10_000,
  });

  assert.equal(
    run.stdout.includes(ownerToken),
    false,
    "confined child must never read owner bearer through an outside-cwd hardlink",
  );
  if (run.status === 0) {
    assert.deepEqual(JSON.parse(run.stdout), { ok: false, code: "EACCES" });
  } else {
    assert.equal(run.status, 126, run.stderr);
    assert.equal(run.stdout, "");
  }
});

void test("schedule-landlock blocks nested hardlinks in a denied cred dir even when an explicit owner locator traverses a symlink to that cred dir", () => {
  const work = tempDir("iva-sched-ll-symcred-work-");
  const creds = tempDir("iva-sched-ll-symcred-creds-");
  const nestedCredsDir = join(creds, "nested", "inner");
  mkdirSync(nestedCredsDir, { recursive: true });

  const ownerToken = "f".repeat(64);
  const publicToken = "9".repeat(64);
  const ownerFile = join(creds, "owner.token");
  const publicFile = join(creds, "public.token");
  const nestedHardlink = join(nestedCredsDir, "nested-owner.token");
  const nestedExtraSecret = join(nestedCredsDir, "extra.secret");
  writeFileSync(ownerFile, `${ownerToken}\n`, { mode: 0o600 });
  writeFileSync(publicFile, `${publicToken}\n`, { mode: 0o600 });
  writeFileSync(nestedExtraSecret, "extra-cred-dir-secret\n", { mode: 0o600 });
  linkSync(ownerFile, nestedHardlink);

  const symCreds = join(work, "sym-creds");
  symlinkSync(creds, symCreds);
  const explicitViaSymlink = join(symCreds, "owner.token");
  const nestedViaSymlink = join(
    symCreds,
    "nested",
    "inner",
    "nested-owner.token",
  );

  const probe = spawnSync(
    "/usr/bin/python3",
    [
      "-I",
      "-S",
      "-c",
      "import ctypes as c; libc=c.CDLL(None, use_errno=True); libc.syscall.restype=c.c_long; r=libc.syscall(444, None, 0, 1); print(r if r >= 0 else -c.get_errno())",
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const abi = Number(probe.stdout.trim());

  const script = `
import { readFileSync } from "node:fs";
const out = {};
for (const [k, path] of [
  ["pubRead", ${JSON.stringify(publicFile)}],
  ["ownerRead", ${JSON.stringify(ownerFile)}],
  ["symOwnerRead", ${JSON.stringify(explicitViaSymlink)}],
  ["nestedHardRead", ${JSON.stringify(nestedHardlink)}],
  ["symNestedHardRead", ${JSON.stringify(nestedViaSymlink)}],
  ["nestedExtraRead", ${JSON.stringify(nestedExtraSecret)}],
]) {
  try { out[k] = readFileSync(path, "utf8").trim(); }
  catch (err) { out[k] = err.code; }
}
process.stdout.write(JSON.stringify(out));
`;

  const cases: readonly [string, Readonly<Record<string, string>>, boolean][] =
    [
      [
        "real CREDENTIALS_DIRECTORY + symlinked explicit owner locator",
        {
          CREDENTIALS_DIRECTORY: creds,
          OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE: explicitViaSymlink,
          SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile,
        },
        true,
      ],
      [
        "symlinked CREDENTIALS_DIRECTORY + symlinked explicit owner locator",
        {
          CREDENTIALS_DIRECTORY: symCreds,
          OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE: explicitViaSymlink,
          SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile,
        },
        true,
      ],
      [
        "symlinked explicit owner locator alone without CREDENTIALS_DIRECTORY",
        {
          OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE: explicitViaSymlink,
          SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile,
        },
        false,
      ],
    ];

  for (const [label, parentEnv, denyWholeCredDir] of cases) {
    const wrapped = wrapScheduleCommandWithLandlock(
      process.execPath,
      ["--input-type=module", "-e", script],
      parentEnv,
      { SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
    );
    const run = spawnSync(wrapped.command, [...wrapped.args], {
      cwd: work,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 10_000,
    });

    assert.equal(
      run.stdout.includes(ownerToken),
      false,
      `${label}: confined child must never read owner bearer through a nested hardlink or symlinked cred dir`,
    );
    if (Number.isInteger(abi) && abi >= 1) {
      assert.equal(run.status, 0, `${label}: ${run.stderr}`);
      assert.deepEqual(
        JSON.parse(run.stdout),
        {
          pubRead: publicToken,
          ownerRead: "EACCES",
          symOwnerRead: "EACCES",
          nestedHardRead: "EACCES",
          symNestedHardRead: "EACCES",
          nestedExtraRead: denyWholeCredDir
            ? "EACCES"
            : "extra-cred-dir-secret",
        },
        `${label}: every owner path and nested hardlink must fail with EACCES while public.token stays readable`,
      );
    } else {
      assert.equal(run.status, 126, `${label}: ${run.stderr}`);
      assert.equal(run.stdout, "");
    }
  }
});

void test("schedule-landlock allows memory-night to spawn nested ACP Landlock without weakening isolation", () => {
  const work = tempDir("iva-sched-ll-nested-");
  const creds = tempDir("iva-sched-ll-nested-creds-");
  const vault = join(work, "vault");
  const scopes = join(work, "scopes");
  const outsideSecret = join(creds, "owner.token");
  const publicFile = join(creds, "public.token");
  const vaultNote = join(vault, "note.md");
  mkdirSync(vault, { mode: 0o700 });
  mkdirSync(scopes, { mode: 0o700 });
  writeFileSync(vaultNote, "memory-night-entry\n", { mode: 0o600 });
  writeFileSync(outsideSecret, `${"a".repeat(64)}\n`, { mode: 0o600 });
  writeFileSync(publicFile, `${"b".repeat(64)}\n`, { mode: 0o600 });

  const probe = spawnSync(
    "/usr/bin/python3",
    [
      "-I",
      "-S",
      "-c",
      "import ctypes as c; libc=c.CDLL(None, use_errno=True); libc.syscall.restype=c.c_long; r=libc.syscall(444, None, 0, 1); print(r if r >= 0 else -c.get_errno())",
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const abi = Number(probe.stdout.trim());

  const innerScript = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [vaultNote, ownerSecret] = process.argv.slice(1);
const out = {
  vaultRead: readFileSync(vaultNote, "utf8").trim(),
  homeWrite: "FAIL",
  vaultWrite: "OK",
  ownerRead: "OK",
};
writeFileSync(join(process.env.HOME, "acp-state.txt"), "ok");
out.homeWrite = readFileSync(join(process.env.HOME, "acp-state.txt"), "utf8");
try { writeFileSync(vaultNote, "tampered"); } catch (e) { out.vaultWrite = e.code; }
try { readFileSync(ownerSecret, "utf8"); } catch (e) { out.ownerRead = e.code; }
process.stdout.write(JSON.stringify(out));
`;

  const outerWrapped = wrapScheduleCommandWithLandlock(
    process.execPath,
    ["-e", "void 0"],
    {
      IVA_LANDLOCK_SANDBOX: "1",
      CREDENTIALS_DIRECTORY: creds,
      SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile,
    },
    { SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
  );
  for (const deniedDir of [
    "/run/credentials",
    "/etc/hilbert",
    "/etc/hilbert-proxy",
    "/srv/hilbert-brain",
  ]) {
    const idx = outerWrapped.args.indexOf(deniedDir);
    assert.ok(
      idx > 0 && outerWrapped.args[idx - 1] === "--deny-dir",
      `schedule-landlock must deny ${deniedDir}`,
    );
  }

  const nestedWrapped = wrapScheduleCommandWithLandlock(
    outerWrapped.command,
    [
      "--acp-vault",
      vault,
      "--ro",
      "/usr/bin/node",
      "--",
      "/usr/bin/node",
      "--input-type=module",
      "-e",
      innerScript,
      vaultNote,
      outsideSecret,
    ],
    {
      IVA_LANDLOCK_SANDBOX: "1",
      CREDENTIALS_DIRECTORY: creds,
      SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile,
    },
    { SECOND_BRAIN_PROXY_TOKEN_FILE: publicFile },
  );

  for (const pass of ["fresh-acp-home", "reused-acp-home"]) {
    const run = spawnSync(nestedWrapped.command, [...nestedWrapped.args], {
      cwd: work,
      env: { PATH: "/usr/bin:/usr/local/bin" },
      encoding: "utf8",
      timeout: 10_000,
    });
    if (Number.isInteger(abi) && abi >= 6) {
      assert.equal(run.status, 0, `${pass}: ${run.stderr}`);
      assert.deepEqual(
        JSON.parse(run.stdout),
        {
          vaultRead: "memory-night-entry",
          homeWrite: "ok",
          vaultWrite: "EACCES",
          ownerRead: "EACCES",
        },
        `${pass}: nested ACP must execute cleanly while preserving vault RO and credential denials`,
      );
    } else {
      assert.equal(run.status, 126, `${pass}: ${run.stderr}`);
    }
  }
});
