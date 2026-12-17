/* eslint-disable @typescript-eslint/no-floating-promises -- node:test owns registrations. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const tracked = new Set(
  execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean),
);
function trackedBytes(path: string) {
  const file = join(root, path);
  // lstat on the leaf alone still follows symlinks in ancestor directories.
  if (realpathSync(dirname(file)) !== dirname(file))
    assert.fail(`${path}:1 [symlink-parent]`);
  return lstatSync(file).isSymbolicLink()
    ? Buffer.from(readlinkSync(file))
    : readFileSync(file);
}
const text = (path: string) => trackedBytes(path).toString("utf8");

// Never include source text, captured values, or a JSON parser's input excerpt in TAP.
function report(locations: string[]) {
  assert.ok(locations.length === 0, [...new Set(locations)].join("\n"));
}

const idContext =
  /(?:\b(?:[a-z_]*(?:chat|user|group|owner|admin|telegram)[ _-]?ids?|tg|chat|from|user|owner|chat_id|TELEGRAM_ALLOWLIST)\b["'`]?\s*(?:[=:|]|\bis\b)\s*|\btg:\/\/user\?id=|\bt\.me\/c\/)([\s["'`]*(?:(?:<[^>\s]+>|\$\{[\w]+\})[\s,"'`]+)*-?\d+(?:[\s,"'`]+-?\d+)*)/gi;
const keyShape =
  /(?<![\w-])(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abprs]-[\w-]{10,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)|(?:bot)?\d{5,16}:[\w-]{20,}/g;
const secretField =
  /\b(?:[a-z\d_]*(?:api[_-]?key|api[_-]?hash|(?:access|bot|auth|secret|refresh)[_-]?token|_token|_bearer)|token|bearer)["'`]?\s*(?:[:=]|\?\?|\|\|)\s*["'`]?([\w+/:.=~-]+)/gi;

const lockedSpec = "docs/specs/HILBERT_0_2_B_PROD_READINESS_AND_D134.md";
const retiredLogin = ["MyDum", "bsu"].join("-");

// The lean tree retains upstream redaction vectors and historical examples.
// Pin the individual value to its original file, not the line or the whole
// fixture. Never copy a historical identifier or key-shaped sample into TAP.
const upstreamSamples: Record<string, readonly string[]> = {
  "agent/lib/claude-auth-rotation.test.ts": ["1daf0ef83212cb8f0754"],
  "agent/lib/job-facts.test.ts": [
    "b77e25bfc7b5ffeeec0c",
    "5744c44df6062eebd58d",
    "231a04fc961f8e6d5a60",
  ],
  "agent/lib/schedule-runner-facts.test.ts": ["ece31b00e77cf3ff4618"],
  "agent/lib/security-gate-installation.test.ts": [
    "5e0ee79238f0c7817cfc",
    "ebf7fd666cea55d7a9c7",
    "9b74757ccab94c1d7bcf",
    "e886c328796935b388ad",
    "c1517cf9ad6048fcee0d",
    "53fc160fa773490e56d1",
  ],
  "agent/lib/security-gate.test.ts": [
    "df6d8fb9adb38675de1f",
    "de973c919e8d2f874a1a",
    "f1c7b7a1eaa5b5025376",
    "bfcd7b9879cc00a8a865",
    "46501b8c1a7d7d97d05d",
    "7166b1d36dbcf0539b24",
  ],
  "agent/lib/telegram-draft-frame.test.ts": ["0bf245c7abbd87326a22"],
  "agent/lib/telegram-inbound.test.ts": ["986c0dc956dc822b5d8f"],
  "agent/skills/watch/SKILL.md": [
    "e4c0aeb0648265858ad8",
    "ea52e528a434bb376406",
  ],
  "docs/state-machines/RECONCILE.md": ["86954ca791f90675aa68"],
  "docs/state-machines/findings/session-turn.repro.test.ts": [
    "880eeb8d22f196e367af",
  ],
  "scripts/chat-links-skill.test.ts": ["ea52e528a434bb376406"],
  "scripts/cli/diagnose-redact.test.ts": [
    "0e5416e6fce90d8961ec",
    "3a64261cad7d7f0bd3e2",
  ],
  "scripts/cli/diagnose.test.ts": [
    "0e5416e6fce90d8961ec",
    "46eb9e4aa90716ef090f",
  ],
  "scripts/cli/doctor.test.ts": ["9c3384385ef6a0c91441"],
  "scripts/cli/signal.test.ts": ["7941ac3f358f113004bb"],
  "scripts/colleague-hire.test.ts": ["c55c92cc367a4160b0d4"],
  "scripts/env-runtime-agreement.test.ts": [
    "9f9f5111f7b27a781f1f",
    "229805337b461659139a",
  ],
  "scripts/iva-acp-tools-mcp.test.ts": ["78d74341e10d1caabf21"],
  "scripts/iva-ambition-goals.test.ts": ["86954ca791f90675aa68"],
  "scripts/iva-core-model-failure-details.test.ts": ["c1eb675f0cf771667091"],
  "scripts/lib/menu/plugins.test.ts": ["72f904f688c7a72f380d"],
  "scripts/lib/notice.test.ts": ["f1c7b7a1eaa5b5025376"],
  "scripts/poller/control.test.ts": ["457da978f6eee3af2fe0"],
  "scripts/poller/ingress-chaos-deepseek-3-3.property.test.ts": [
    "db8450ab594f24cf74e0",
  ],
  "scripts/poller/wizards.test.ts": ["3633f9881389002224a5"],
  "scripts/proactive/precheck.test.ts": [
    "e4c0aeb0648265858ad8",
    "ea52e528a434bb376406",
  ],
  "scripts/proactive/tick.test.ts": [
    "e4c0aeb0648265858ad8",
    "ea52e528a434bb376406",
  ],
  "scripts/reminders/command-repair.test.ts": ["406616a747d7ae58156d"],
  "scripts/send-file-repair.test.ts": [
    "53fc160fa773490e56d1",
    "0926fd83f5299cd9df51",
    "5ffd650c3efbb195494d",
    "f7949307e5fd9a7db3dd",
    "605e898031ed49ff51a0",
  ],
  "scripts/telegram-poll-reset.test.ts": [
    "86954ca791f90675aa68",
    "a6b0ab894353b8c141dd",
  ],
  "scripts/telegram-reset-mixed.test.ts": ["4fb50c3f88d33c9a3adc"],
  "services/hq-relay/relay_test.go": [
    "7d6ff3b77521af7e1645",
    "bb04d65aaa7c12a815e6",
  ],
  "services/mcp-proxy/proxy.test.ts": ["05f8de76a9d373b9e7ae"],
};

function upstreamSample(path: string, value: string) {
  return upstreamSamples[path]?.includes(
    createHash("sha256").update(value).digest("hex").slice(0, 20),
  );
}

function demoId(raw: string, path: string) {
  const id = raw.replace(/^-100(?=\d)|^-/, "");
  const staging =
    path === lockedSpec || /^scripts\/(?:sandbox|evals)\//.test(path);
  return (
    (staging && /^90000[123]$/.test(id)) ||
    upstreamSample(path, raw) ||
    (raw.startsWith("-100") && id.length <= 3) ||
    /^(?:(\d)\1\1)+$/.test(id) ||
    /^(\d)\1+$/.test(id) ||
    "01234567890123456789".includes(id) ||
    "98765432109876543210".includes(id)
  );
}

// Excuse a value, never a whole fixture, comment, example file, or line. In
// particular, a placeholder followed by a second live list entry is still red.
function demoKey(value: string, fixture: boolean, path: string) {
  if (upstreamSample(path, value)) return true;
  if (path === "scripts/smoke/harness.ts" && value === "smoke-bearer-")
    return true;
  const placeholder =
    /^(?:[\w-]*\.\.\.|(?:[\w-]+-)?your-[a-z-]+|(?:change|replace)[_-]?me|placeholder|redacted)$/i.test(
      value,
    );
  const keylessAdapter = /^(?:[a-z]+-subscription|codex-local-auth)$/.test(
    value,
  );
  const body = value.replace(/^(?:bot)?\d+:/, "");
  const fixtureLabel =
    /^[a-z]+(?:[-_][a-z]+)+(?:[-_]?(?:\d|123456))?$/i.test(body) &&
    /(?:^|[-_])(?:dummy|fake|test|fixture|sentinel|key|secret|token|bearer|refresh|access|stale|smoke|mock)(?:[-_]|$)/i.test(
      body,
    );
  return (
    placeholder ||
    keylessAdapter ||
    (fixture &&
      (/^(.{1,16})\1{2,}$/.test(body) ||
        /^(?:refresh|token)-\d{1,3}$/i.test(body) ||
        fixtureLabel))
  );
}

function privateIP(ip: string) {
  const family = isIP(ip);
  const [a, b] = ip.split(".").map(Number);
  return (
    (family === 6 && /^(?:f[cd]|fe[89ab])/i.test(ip)) ||
    (family === 4 &&
      (a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254)))
  );
}

const dnsSuffix = /\.(?:local|lan|internal|corp|home\.arpa|ts\.net)$/i;
function privateHost(host: string) {
  return (
    !/^(?:localhost|example|host|hostname|server|your[-_][a-z_-]+)$/i.test(
      host,
    ) &&
    (dnsSuffix.test(host) || !host.includes("."))
  );
}

// Keep rule names, never matched values, in diagnostics.
function sensitiveRules(line: string, path: string) {
  const rules = new Set<string>();
  // The locked migration spec names the old login in two historical clauses.
  const releaseText =
    path === lockedSpec
      ? line
          .replace(`\`${retiredLogin} -> amidrent\``, "")
          .replace(`\`0\` \`${retiredLogin}\` leaks`, "")
      : line;
  if (releaseText.toLowerCase().includes(retiredLogin.toLowerCase()))
    rules.add("retired-login");
  if (
    line.includes("\0") &&
    !(
      path === "agent/lib/security-gate-inbound.property.test.ts" &&
      line.trim() === '"\0",'
    )
  )
    rules.add("text-nul");
  const fixture =
    /(?:\.test\.|\/test_|\/(?:__tests__|fixtures|tests|smoke)\/)/.test(path);
  const doc = /\.(?:md|txt|rst|html?)$/i.test(path);
  for (const m of line.matchAll(/\bscopes\/(?:dm-(\d+)|group-(-\d+))\b/g))
    if (!demoId(m[1] ?? m[2], path)) rules.add("telegram-id");
  for (const m of line.matchAll(idContext)) {
    for (const [id] of m[1].matchAll(/-?\d{5,16}(?!\d)/g))
      if (!demoId(id, path)) rules.add("telegram-id");
  }
  for (const [id] of line.matchAll(/(?<!\w)-100\d{8,13}\b/g))
    if (!demoId(id, path)) rules.add("telegram-id");

  for (const [ip] of line.matchAll(
    /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):[\da-f:]+/gi,
  )) {
    const subnet =
      (/\.0\.0$|::$/.test(ip) && line.includes(`addSubnet("${ip}",`)) ||
      (path === "agent/lib/antigravity-acp.ts" &&
        /\.0\.0$/.test(ip) &&
        line.includes(`["${ip}",`));
    const example =
      (path === ".env.example" &&
        ip === [172, 17, 0, 1].join(".") &&
        line.startsWith("# TELEGRAM_WATCH_URL=")) ||
      ((path === lockedSpec || fixture || path.startsWith("scripts/evals/")) &&
        ["10.0.0.1", "100.64.0.0", "169.254.0.0", "fc00::", "fe80::"].includes(
          ip,
        )) ||
      (path === "agent/lib/antigravity-acp.test.ts" &&
        [
          [10, 0, 0, 1].join("."),
          [100, 64, 0, 1].join("."),
          [172, 31, 255, 255].join("."),
          [192, 168, 0, 1].join("."),
          [192, 168, 1, 1].join("."),
          ["fc00", "", "1"].join(":"),
          ["fd12", "", "1"].join(":"),
          ["fe80", "", "1"].join(":"),
        ].includes(ip));
    if (privateIP(ip) && ip !== "169.254.169.254" && !subnet && !example)
      rules.add("private-ip");
  }
  // A short SSH alias can leak even without a DNS suffix (including in a
  // nullish-coalescing default). Do not mistake JS member access for DNS.
  for (const m of line.matchAll(
    /(?:\b[A-Z_]*HOST(?:NAME)?["']?\s*(?:[:=]|\?\?|\|\|)\s*(?:["'`]([a-z\d-]+(?:\.[a-z\d-]+)*)["'`]|([a-z\d-]+(?:\.[a-z\d-]+)*)(?=\s*(?:#|$)))|(?:\bssh\s+[\w.-]+@|(?:^\s*|[`$]\s*)ssh\s+)([a-zA-Z\d][\w.-]*)(?=[\s`'";]|$))/g,
  )) {
    const host = m[1] ?? m[2] ?? m[3];
    if (m[3] === "c1" && path.startsWith("docs/state-machines/")) continue;
    if (m[3] !== "iva" && !isIP(host) && privateHost(host))
      rules.add("private-host");
  }
  // Require the entire single-label HTTP authority (not a DNS prefix or userinfo).
  for (const m of line.matchAll(
    /\bhttps?:\/\/([a-z\d][a-z\d-]*)(?::\d+)?(?=[/?#\s"'`)\]]|$)/gi,
  )) {
    const host = m[1].toLowerCase();
    const fixtureHost =
      (fixture && /^(?:local|fixture|h|x|0x7f000001)$/.test(host)) ||
      (path === "agent/lib/security-gate.test.ts" &&
        host === "sparkmailappxcom") ||
      (path === "agent/tools/web_fetch.test.ts" && host === "2130706433") ||
      (path === "scripts/lib/roll-call.test.ts" && host === "box");
    const composeService =
      doc && line.toLowerCase().includes(`compose service \`${host}\``);
    if (
      privateHost(host) &&
      !/^(?:invalid|test)$/.test(host) &&
      !fixtureHost &&
      !composeService
    )
      rules.add("private-host");
  }
  for (const m of line.matchAll(/(?:\/\/|@|\bssh\s+)([\w-]+(?:\.[\w-]+)+)/gi)) {
    if (
      dnsSuffix.test(m[1]) &&
      !(path === "scripts/lib/roll-call.test.ts" && m[1] === "my.internal") &&
      !(fixture && /^(?:test|db|cache|proxy)\.(?:local|internal)$/.test(m[1]))
    )
      rules.add("private-host");
  }
  if (
    doc &&
    /(?<![\w./${-])[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|corp|home\.arpa|ts\.net)\b/i.test(
      line,
    )
  )
    rules.add("private-host");

  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(line))
    rules.add("private-key");
  for (const [key] of line.matchAll(keyShape))
    if (!demoKey(key, fixture, path)) rules.add("credential");
  // Only the adjacent default cell, never the Notes column or a prose fragment.
  if (/\.md$/i.test(path)) {
    for (const m of line.matchAll(
      /\|\s*`?[\w-]*api[_-]?key`?\s*\|\s*`?([\w+/.=~-]{8,})`?\s*(?=\||$)/gi,
    )) {
      if (
        !/^(?:optional|required|generated)$/i.test(m[1]) &&
        !demoKey(m[1], fixture, path)
      )
        rules.add("credential");
    }
  }
  for (const m of line.matchAll(secretField)) {
    // In code an unquoted identifier/expression is not a literal. In dotenv,
    // shell, YAML and documentation an unquoted literal is quite normal.
    const quote = m[0].at(-m[1].length - 1);
    const quoted = quote === '"' || quote === "'" || quote === "`";
    const config =
      /(?:^|\/)\.env(?:\.|$)|\.(?:sh|ya?ml|service|conf|cfg|toml|ini|env|example|txt|md)$/i.test(
        path,
      );
    // Cloudflare's browser beacon identifies a public site; it is not an API token.
    const publicBeacon =
      /data-cf-beacon=['"]\{\s*"$/.test(line.slice(0, m.index)) &&
      /^token"\s*:/.test(m[0]);
    const templatePrefix =
      quote === "`" && line.slice(m.index + m[0].length).startsWith("${");
    // In fixtures, the secret-field check skips labels under 16 characters made of
    // lowercase words separated by '-' or '_', optionally followed by either separator
    // and 1–3 digits. The provider-key shape check above runs independently.
    const fixtureLabel =
      fixture &&
      /^[a-z]+(?:[-_][a-z]+)*(?:[-_]\d{1,3})?$/.test(m[1]) &&
      m[1].length < 16;
    if (
      !publicBeacon &&
      !templatePrefix &&
      !fixtureLabel &&
      (quoted || config) &&
      /^[\w+/=~-]{8,}$/.test(m[1]) &&
      !demoKey(m[1], fixture, path)
    )
      rules.add("credential");
  }
  for (const m of line.matchAll(/\bBearer\s+([\w.+/~=-]{16,})/gi))
    if (!demoKey(m[1], fixture, path)) rules.add("credential");
  return rules;
}

const id = [76, 214, 859].join("");
const opaque = ["q7Vn", "2Lp9", "Cs4M", "x8Rz"].join("");

test("detectors flag plausible private values, even beside a placeholder or inside a fixture", () => {
  for (const sample of [
    `TELEGRAM_ALLOWED_USER_IDS="123456789,${id}"`,
    `TELEGRAM_ALLOWED_USER_IDS=<owner>,${id}`,
    `Telegram user ID: ${id}`,
    `tg:-100${id}`,
    `https://t.me/c/${id}/1`,
    `{"chatId": "${id}"}`,
    `tg://user?id=${id}`,
    `CUSTOM_API_KEY=${opaque}`,
    `https://api.telegram.org/bot${id}:${opaque.repeat(2)}/getMe`,
    `key: ${"sk-" + opaque.repeat(2)}`,
    `apiKey: "${opaque}"`,
    `GH_TOKEN=${"ghp_" + opaque.repeat(2)}`,
    `ssh ${["node", "03"].join("-")}`,
    `Authorization: Bearer ${opaque}`,
    `https://${[172, 31, 51, 7].join(".")}/`,
    `https://[${["fd35", "", "8"].join(":")}]/`,
    `https://rack-5.${"internal"}/`,
    `deps.env.SSH_HOST ?? "${["rack", "five"].join("-")}"`,
    `refresh_token: "rt-${opaque}"`,
    `apiKey: "ABCDEF${opaque}"`,
  ])
    assert.ok(sensitiveRules(sample, "scripts/fixtures/probe.env").size > 0);
});

for (const [label, sample, path, rule] of [
  ["DM vault", `scopes/dm-${id}/notes.md`, "docs/vault.md", "telegram-id"],
  ["group vault", `scopes/group--${id}/`, "scripts/probe.ts", "telegram-id"],
  [
    "Markdown key cell",
    `| \`OLLAMA_API_KEY\` | \`${opaque}\` | Notes |`,
    "docs/config.md",
    "credential",
  ],
  [
    "short URL host",
    `ASSISTANT_HOST=http://${["rack", "five"].join("-")}:8080`,
    ".env.example",
    "private-host",
  ],
  [
    "private key header",
    ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
    "deploy/probe.conf",
    "private-key",
  ],
  [
    "NUL in documentation",
    "apparently benign\0text",
    "docs/guide.md",
    "text-nul",
  ],
]) {
  test(`detectors flag ${label}`, () =>
    assert.deepEqual(sensitiveRules(sample, path), new Set([rule])));
}

test("detectors accept references, synthetic IDs, reserved examples and loopback", () => {
  const service = "ollama";
  for (const sample of [
    "TELEGRAM_ALLOWED_USER_IDS=123456789",
    "chat_id=<telegram-id>",
    "timeout=76492581",
    'API_KEY="${PROVIDER_KEY}"',
    'BOT_TOKEN="<redacted>"',
    "CUSTOM_API_KEY=your-api-key",
    "scopes/dm-123456789/notes.md",
    "scopes/group-<group-id>/notes.md",
    "| `OLLAMA_API_KEY` | _(empty)_ | Key from the provider. |",
    "| `OLLAMA_API_KEY` | — | `generated` by the provider. |",
    "| `OLLAMA_API_KEY` | See provider documentation | Notes |",
    "| `OLLAMA_API_KEY` | Optional | Notes |",
    "ASSISTANT_HOST=http://localhost:8080",
    "ASSISTANT_HOST=https://service.example:8080",
    `The Compose service \`${service}\` listens at \`http://${service}:11434\`.`,
    "endpoint=http://localhost:8080",
    "endpoint=http://127.0.0.1",
    "endpoint=https://192.0.2.1",
    "ssh -L 8000:localhost:8000 <host>",
    "ssh root@<IP>",
    "ssh user@example.org",
    "endpoint=http://[::1]",
    ".env.local",
    "${credentials.local}",
  ])
    assert.equal(sensitiveRules(sample, "docs/config.md").size, 0);
  assert.equal(
    sensitiveRules('apiKey: "fake-test-token"', "scripts/fixtures/setup.ts")
      .size,
    0,
  );
});

function scanBytes(path: string, bytes: Buffer) {
  const locations: string[] = [];
  const binaryImage =
    bytes.includes(0) && /\.(?:ico|jpe?g|png|webp)$/i.test(path);
  if (!binaryImage) {
    bytes
      .toString("utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const rule of sensitiveRules(line, path))
          locations.push(`${path}:${i + 1} [${rule}]`);
      });
  }
  return locations;
}

test("NUL does not mask credentials elsewhere in a text file", () => {
  const bytes = Buffer.from(`note\0\nCUSTOM_API_KEY=${opaque}`);
  for (const path of ["docs/guide.md", "scripts/setup.sh", ".env.example"])
    assert.deepEqual(scanBytes(path, bytes), [
      `${path}:1 [text-nul]`,
      `${path}:2 [credential]`,
    ]);
});

test("one line reports each distinct rule, including after a NUL", () => {
  const path = "docs/guide.md";
  const bytes = Buffer.from(
    `note\0 scopes/dm-${id}/ CUSTOM_API_KEY=${opaque} Bearer ${opaque}`,
  );
  assert.deepEqual(scanBytes(path, bytes), [
    `${path}:1 [text-nul]`,
    `${path}:1 [telegram-id]`,
    `${path}:1 [credential]`,
  ]);
});

test("tracked release text rejects new private identifiers, hosts, credentials and the retired login", () => {
  const locations: string[] = [];
  for (const path of tracked)
    locations.push(...scanBytes(path, trackedBytes(path)));
  report(locations);
});

const mit = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

test("MIT grant, conditions, disclaimer and both 2026 attributions are intact", () => {
  const license = tracked.has("LICENSE") ? text("LICENSE").trim() : "";
  const header = license.split(/\s+Permission is hereby granted,/)[0];
  const copyright = /^Copyright\s+(?:(?:\(c\)|©)\s*)?2026\s+(.+?)\s*$/gim;
  const names = [...header.matchAll(copyright)].map((m) => m[1]);
  const locations: string[] = [];
  if (!names.includes("smixs") || !names.includes("Dmitry Mayorov (amidrent)"))
    locations.push("LICENSE:3 [attributions]");
  if (
    header.replace(copyright, "").trim() !== "MIT License" ||
    license.slice(header.length).trim().replace(/\s+/g, " ") !==
      mit.replace(/\s+/g, " ")
  )
    locations.push("LICENSE:1 [mit-license]");
  report(locations);
});

test("both READMEs credit upstream Iva and the Hilbert fork under MIT", () => {
  for (const path of ["README.md", "README.ru.md"]) {
    const notice = tracked.has(path) ? text(path) : "";
    assert.ok(
      notice.includes("https://github.com/smixs/iva-agent") &&
        notice.includes("https://github.com/amidrent/hilbert-agent") &&
        notice.includes("[MIT](LICENSE)") &&
        notice.includes("2026 smixs") &&
        notice.includes("2026 Dmitry Mayorov (amidrent)"),
      `${path}:1 [attributions]`,
    );
  }
});

test("a historical sample cannot exempt another value, path or retired login", () => {
  const path = "agent/lib/telegram-inbound.test.ts";
  const sample = `token = "${["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-")}"`;
  assert.equal(sensitiveRules(sample, path).size, 0);
  assert.ok(sensitiveRules(sample, "README.md").has("credential"));
  assert.ok(
    sensitiveRules(`${sample}; CUSTOM_API_KEY="${opaque}"`, path).has(
      "credential",
    ),
  );
  assert.ok(
    sensitiveRules(retiredLogin.toLowerCase(), "README.md").has(
      "retired-login",
    ),
  );
});

test("package identifies the Hilbert fork and preserves the v0.5.17 CLI", () => {
  const path = "package.json";
  const source = tracked.has(path) ? text(path) : "";
  const record = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  let pkg: Record<string, unknown>;
  try {
    pkg = record(JSON.parse(source));
  } catch {
    assert.fail(`${path}:1 [json]`);
  }
  const locations: string[] = [];
  function check(ok: boolean, field: string) {
    if (!ok)
      locations.push(
        `${path}:${Math.max(1, source.split("\n").findIndex((l) => l.includes(`"${field}"`)) + 1)} [${field}]`,
      );
  }
  const repository =
    /^(?:(?:git\+)?https:\/\/github\.com\/|git@github\.com:|git\+ssh:\/\/git@github\.com\/|github:)?amidrent\/hilbert-agent(?:\.git)?\/?$/;
  const url = "https://github.com/amidrent/hilbert-agent";
  const repo =
    typeof pkg.repository === "string"
      ? pkg.repository
      : record(pkg.repository).url;
  check(pkg.name === "iva", "name");
  check(typeof repo === "string" && repository.test(repo), "repository");
  check(pkg.homepage === url || pkg.homepage === `${url}#readme`, "homepage");
  check(
    (typeof pkg.bugs === "string" ? pkg.bugs : record(pkg.bugs).url) ===
      `${url}/issues`,
    "bugs",
  );
  const author = record(pkg.author);
  check(
    author.name === "Dmitry Mayorov (amidrent)" &&
      author.email === "mydum.bsu@gmail.com" &&
      author.url === url,
    "author",
  );
  const scripts = record(pkg.scripts);
  check(scripts.evals === "node scripts/evals/cli.ts", "evals");
  check(
    scripts["evals:golden"] === "node scripts/evals/golden-owner-e2e.ts",
    "evals:golden",
  );
  const { iva } = record(pkg.bin);
  check(
    iva === "bin/iva.mjs" &&
      tracked.has(iva) &&
      lstatSync(join(root, iva)).isFile(),
    "bin",
  );
  report(locations);
});
