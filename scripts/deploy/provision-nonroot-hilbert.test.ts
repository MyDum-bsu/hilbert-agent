import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Read static install inputs. Never run (or source) the provisioner, even in dry-run mode.
function artifact(name: string): string {
  const path = new URL(name, import.meta.url);
  assert.ok(
    existsSync(path),
    `missing Hilbert provisioning artifact: scripts/deploy/${name}`,
  );
  return readFileSync(path, "utf8");
}

const units = [
  ["hilbert.service", "hilbert", /^\.output\/server\/index\.mjs$/],
  ["hilbert-poll.service", "hilbert", /^scripts\/telegram-poll\.mjs$/],
  [
    "hilbert-second-brain-proxy.service",
    "hilbert-proxy",
    /^scripts\/second-brain-proxy\.ts$/,
  ],
] as const;

void test("provisioner creates dedicated non-login accounts and installs system units", () => {
  const script = artifact("provision-nonroot-hilbert.sh")
    .replace(/\\\r?\n/g, " ")
    .replace(/^\s*#.*$/gm, "");
  for (const user of ["hilbert", "hilbert-proxy"]) {
    const create = script
      .split("\n")
      .find(
        (line) =>
          /\buseradd\s/.test(line) && line.trimEnd().endsWith(` ${user}`),
      );
    assert.match(
      create ?? "",
      /\s--system\b/,
      `expected useradd --system for ${user}`,
    );
    assert.match(
      create ?? "",
      /\s--shell\s+\/usr\/sbin\/nologin\b/,
      `expected nologin shell for ${user}`,
    );
  }
  // Audit even an existing account: reject a sudo grant or *any* group beyond its private group.
  const sudoAuditContract = [
    '  if LC_ALL=C sudo -n -l -U "$user" >"$audit" 2>&1; then',
    "    sudo_status=0",
    "  else",
    "    sudo_status=$?",
    "  fi",
    '  denial="^User $user is not allowed to run sudo on [[:alnum:]_.-]+\\.$"',
    '  mapfile -t audit_lines <"$audit"',
    "  (( sudo_status == 0 || sudo_status == 1 )) ||",
    '    die "sudo grant or inconclusive audit: $user"',
    "  (( ${#audit_lines[@]} == 1 )) && [[ ${audit_lines[0]} =~ $denial ]] ||",
    '    die "sudo grant or inconclusive audit: $user"',
  ].join("\n");
  assert.ok(
    script.includes(sudoAuditContract),
    "sudo audit must accept both denial exit statuses, require one exact denial line, and die otherwise",
  );
  assert.match(
    script,
    /\[\[?\s+"\$\(id\s+-(?:nG|Gn)\s+([^\s)]+)\)"\s+==?\s+\1\s+\]\]?\s*\|\|\s*(?:die\b|exit 1\b)/,
    "reject supplementary groups",
  );
  assert.doesNotMatch(
    script,
    /(?:>>?\s*|\b(?:tee|install|cp|mv)\s+[^\n;]*)["']?\/etc\/sudoers\b|\busermod\b[^\n;]*\s-\w*G\b|\bsystemctl\s+--user\b/,
  );
  for (const [unit] of units)
    assert.ok(script.includes(unit), `provisioner must install ${unit}`);
});

const sudoAuditBlock = (() => {
  const lines = artifact("provision-nonroot-hilbert.sh").split("\n");
  const start = lines.findIndex(
    (line) =>
      line.trim() === 'if LC_ALL=C sudo -n -l -U "$user" >"$audit" 2>&1; then',
  );
  assert.notEqual(start, -1, "missing portable sudo audit command");
  const outputCheck = lines.findIndex(
    (line, index) =>
      index > start &&
      line.trim() ===
        "(( ${#audit_lines[@]} == 1 )) && [[ ${audit_lines[0]} =~ $denial ]] ||",
  );
  assert.notEqual(outputCheck, -1, "missing single-line sudo audit check");
  const end = outputCheck + 1;
  assert.equal(
    lines[end]?.trim(),
    'die "sudo grant or inconclusive audit: $user"',
  );
  return lines.slice(start, end + 1).join("\n");
})();

function runSudoAudit(output: string, sudoStatus: number) {
  const dir = mkdtempSync(join(tmpdir(), "hilbert-sudo-audit-"));
  try {
    const input = join(dir, "input");
    const audit = join(dir, "audit");
    writeFileSync(input, output);
    const prelude = [
      "set -euo pipefail",
      "user=hilbert",
      "audit=$1",
      "input=$2",
      'die() { printf "hilbert: %s\\n" "$*" >&2; exit 1; }',
      `sudo() { cat "$input"; return ${sudoStatus}; }`,
    ].join("\n");
    return spawnSync(
      "bash",
      ["-c", `${prelude}\n${sudoAuditBlock}`, "bash", audit, input],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertSudoAuditPasses(output: string, sudoStatus: number) {
  const result = runSudoAudit(output, sudoStatus);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
}

function assertSudoAuditFails(output: string, sudoStatus = 0) {
  const result = runSudoAudit(output, sudoStatus);
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    "hilbert: sudo grant or inconclusive audit: hilbert\n",
  );
}

const sudoDenial = "User hilbert is not allowed to run sudo on example.test.\n";

void test("sudo audit accepts sudo 1.8 denial with exit status 1", () => {
  assertSudoAuditPasses(sudoDenial, 1);
});

void test("sudo audit accepts sudo 1.9 denial with exit status 0", () => {
  assertSudoAuditPasses(sudoDenial, 0);
});

void test("sudo audit rejects an unexpected exit status even with the exact denial", () => {
  for (const sudoStatus of [2, 126, 127])
    assertSudoAuditFails(sudoDenial, sudoStatus);
});

void test("sudo audit rejects sudo 1.9 grant output", () => {
  const grant = [
    "Matching Defaults entries for hilbert on example.test:",
    "    env_reset, mail_badpass, secure_path=/usr/local/sbin\\:/usr/local/bin\\:/usr/sbin\\:/usr/bin\\:/sbin\\:/bin",
    "",
    "User hilbert may run the following commands on example.test:",
    "    (ALL : ALL) ALL",
    "",
  ].join("\n");
  for (const output of [
    grant,
    "Matching Defaults entries for hilbert on example.test:\n",
    "User hilbert may run the following commands on example.test:\n",
  ])
    assertSudoAuditFails(output, 0);
});

void test("sudo audit rejects extra lines after the exact denial", () => {
  for (const output of [
    `${sudoDenial}sudo: warning from a plugin\n`,
    `${sudoDenial}\n`,
    `${sudoDenial}extra output without trailing newline`,
  ])
    assertSudoAuditFails(output, 0);
});

void test("sudo audit rejects empty and inconclusive output", () => {
  for (const output of [
    "",
    "\n",
    "sudo: a password is required\n",
    "sudo: unable to resolve host example.test: Temporary failure in name resolution\n",
  ])
    assertSudoAuditFails(output, 0);
});

for (const [unit, account, entrypoint] of units) {
  void test(`${unit} runs the real entrypoint as ${account} with system service hardening`, () => {
    const unitText = artifact(unit);
    const service = unitText.split(/^\[Service\]\s*$/m)[1]?.split(/^\[/m)[0];
    assert.ok(service, `${unit}: missing [Service]`);
    const values = (key: string) =>
      service
        .split(/\r?\n/)
        .filter((line) => line.startsWith(`${key}=`))
        .map((line) => line.slice(key.length + 1));
    for (const [key, value] of Object.entries({
      User: account,
      Group: account,
      ProtectHome: "yes",
      ProtectSystem: "strict",
      PrivateTmp: "yes",
      PrivateDevices: "yes",
      NoNewPrivileges: "yes",
      CapabilityBoundingSet: "",
      ProtectProc: "invisible",
      ReadOnlyPaths: "/opt/hilbert-bot",
    }))
      assert.deepEqual(
        values(key),
        [value],
        `${unit}: expected ${key}=${value}`,
      );
    assert.deepEqual(
      values("ReadWritePaths"),
      account === "hilbert"
        ? [
            "/var/lib/hilbert/data /var/lib/hilbert/vault /var/lib/hilbert/scopes /var/lib/hilbert/home",
          ]
        : [],
    );

    const starts = values("ExecStart");
    assert.equal(starts.length, 1, `${unit}: expected one ExecStart`);
    const argv = starts[0].split(/\s+/);
    const fixed = new Map<string, string>();
    if (argv[0] === "/usr/bin/env") {
      argv.shift();
      while (/^[A-Z_][A-Z0-9_]*=/.test(argv[0] ?? "")) {
        const [key, value] = argv.shift()!.split(/=(.*)/);
        fixed.set(key, value);
      }
    }
    if (/^(?:\/usr\/(?:local\/)?bin\/)?node$/.test(argv[0])) argv.shift();
    assert.match(
      argv.join(" ").replace(/^\/opt\/hilbert-bot\//, ""),
      entrypoint,
      `${unit}: unexpected ExecStart`,
    );
    if (account === "hilbert") {
      // EnvironmentFile overrides Environment=, but not assignments on the actual command.
      assert.equal(fixed.get("IVA_LANDLOCK_SANDBOX"), "1");
      assert.equal(fixed.get("HILBERT_ENABLED"), "1");
      assert.ok(
        values("ExecStartPre").some((v) =>
          v.includes("/scripts/deploy/preflight.py"),
        ),
      );
      assert.ok(
        values("UnsetEnvironment")[0].includes(
          "OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE",
        ),
      );
      assert.ok(values("UnsetEnvironment")[0].includes("EVE_DEV"));
      assert.equal(fixed.get("IVA_LOCK_DIR"), "/var/lib/hilbert/data/locks");
      assert.equal(fixed.get("IVA_ENV_FILE"), "/opt/hilbert-bot/.env");
    }
    if (unit === "hilbert-second-brain-proxy.service") {
      assert.deepEqual(values("IPAddressDeny"), ["any"]);
      assert.deepEqual(values("IPAddressAllow"), ["127.0.0.1/32"]);
      assert.deepEqual(values("RestrictAddressFamilies"), ["AF_INET"]);
      assert.equal(
        fixed.get("SECOND_BRAIN_SEARCH_DIR"),
        "/srv/hilbert-brain/public",
      );
      assert.equal(fixed.get("SECOND_BRAIN_DIR"), "/srv/hilbert-brain/pages");
    }
    if (unit === "hilbert.service") {
      assert.equal(fixed.get("HOST"), "127.0.0.1");
      assert.deepEqual(values("LoadCredential"), [
        "public.token:/etc/hilbert/public.token",
      ]);
      assert.deepEqual(values("IPAddressDeny"), ["link-local"]);
      assert.equal(
        fixed.get("SECOND_BRAIN_PROXY_TOKEN_FILE"),
        "%d/public.token",
      );
    }
    if (unit === "hilbert-poll.service") {
      assert.equal(
        fixed.get("ANTIGRAVITY_COMMAND"),
        "/opt/hilbert-bot/scripts/deploy/poll-bin/agy",
      );
      const unitSection = unitText.split(/^\[Unit\]\s*$/m)[1]?.split(/^\[/m)[0];
      assert.ok(unitSection, `${unit}: missing [Unit]`);
      const unitValues = (key: string) =>
        unitSection
          .split(/\r?\n/)
          .filter((line) => line.startsWith(`${key}=`))
          .map((line) => line.slice(key.length + 1));
      assert.deepEqual(unitValues("After"), [
        "network-online.target hilbert.service hilbert-second-brain-proxy.service",
      ]);
      assert.deepEqual(unitValues("Wants"), [
        "network-online.target hilbert.service hilbert-second-brain-proxy.service",
      ]);
      assert.deepEqual(values("LoadCredential"), [
        "public.token:/etc/hilbert/public.token",
      ]);
      assert.equal(fixed.get("ENABLE_SECOND_BRAIN"), "1");
      assert.equal(
        fixed.get("SECOND_BRAIN_PROXY_URL"),
        "http://127.0.0.1:8739",
      );
      assert.equal(
        fixed.get("SECOND_BRAIN_PROXY_TOKEN_FILE"),
        "%d/public.token",
      );
    }
  });
}

void test("the kernel and identity gate rejects incomplete or ambiguous launch contexts", () => {
  const script = fileURLToPath(new URL("preflight.py", import.meta.url));
  const result = spawnSync(
    "python3",
    [
      "-ISB",
      "-c",
      `
import sys, runpy
verify = runpy.run_path(sys.argv[1])['verify']
env = dict(OWNER_USER_ID="11",TELEGRAM_ALLOWED_USER_IDS="11",TELEGRAM_BOT_TOKEN="test",TELEGRAM_WEBHOOK_SECRET_TOKEN="fake",ASSISTANT_BEARER="mock")
verify(env,999,8)
for changes,uid,abi in [({},0,8),({},999,7),({"TELEGRAM_ALLOWED_USER_IDS":"11,22"},999,8),({"OWNER_USER_ID":"22"},999,8),({"ASSISTANT_BEARER":"fake"},999,8),({"TELEGRAM_WEBHOOK_SECRET_TOKEN":""},999,8)]:
    try:
        verify(dict(env,**changes),uid,abi)
    except SystemExit:
        continue
    raise AssertionError("unsafe launch admitted")
`,
      script,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

void test("the storage gate rejects imported links before either client can read memory", () => {
  const script = fileURLToPath(new URL("preflight.py", import.meta.url));
  const result = spawnSync(
    "python3",
    [
      "-ISB",
      "-c",
      `
import os, sys, runpy, tempfile
from pathlib import Path
verify = runpy.run_path(sys.argv[1])["verify_vaults"]
with tempfile.TemporaryDirectory() as root:
    state = Path(root)
    vault, scopes = state/"vault", state/"scopes"
    guest, group, home = scopes/"dm-22", scopes/"group--33", scopes/"acp-owner"
    for path in [vault, scopes, guest, group, home, vault/"cards"]:
        path.mkdir(mode=0o700)
    note = vault/"cards/note.md"
    note.write_text("fixture")
    verify(root)
    def deny():
        try:
            verify(root)
        except SystemExit:
            return
        raise AssertionError("unsafe memory admitted")
    for path in [vault/"daily", guest/"cards", group/"other"]:
        path.symlink_to(state)
        deny()
        path.unlink()
    os.link(note, state/"alias")
    deny()
    (state/"alias").unlink()
    os.mkfifo(group/"daily")
    deny()
    (group/"daily").unlink()
    (vault/".git").write_text("gitdir: ../elsewhere")
    deny()
    (vault/".git").unlink()
    home.chmod(0o755)
    deny()
    home.chmod(0o700)
    verify(root)
`,
      script,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

void test("owner credentials are optional, parent-only and separate from public search", () => {
  const script = artifact("provision-nonroot-hilbert.sh");
  assert.ok(
    script.includes("for unit in hilbert.service hilbert-poll.service; do"),
  );
  assert.ok(
    script.includes("LoadCredential=owner.token:/etc/hilbert/owner.token"),
  );
  assert.ok(script.includes("owner token rotation incomplete"));
  assert.ok(script.includes("owner and public bearers must differ"));
  assert.ok(script.includes("morning-brief.json,action-proposals.json"));
  assert.doesNotMatch(script, /systemctl |chown -R/u);
  const wrapper = artifact("poll-bin/agy");
  assert.ok(wrapper.includes("exec /usr/bin/env -i "));
  assert.ok(wrapper.includes("landlock-exec.py"));
  assert.ok(wrapper.includes("--acp-vault /var/lib/hilbert/vault"));
  assert.doesNotMatch(wrapper, /--rw|HOME=|TMPDIR=/u);
  assert.ok(!wrapper.includes("TOKEN"));
  for (const [interpreter, file] of [
    ["bash", "provision-nonroot-hilbert.sh"],
    ["sh", "poll-bin/agy"],
  ]) {
    const result = spawnSync(
      interpreter,
      ["-n", fileURLToPath(new URL(file, import.meta.url))],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  }
});

void test(
  "release switch recovers after interruption and launches polling only after readiness",
  { skip: process.platform !== "linux" },
  () => {
    const fixture = fileURLToPath(
      new URL("release-switch.test.py", import.meta.url),
    );
    const result = spawnSync("python3", ["-ISB", fixture], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr);
  },
);
