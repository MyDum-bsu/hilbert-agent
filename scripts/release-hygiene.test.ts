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

function normalizedId(raw: string) {
  return raw.replace(/^-100(?=\d)|^-/, "");
}

function demoId(raw: string) {
  const id = normalizedId(raw);
  return (
    (raw.startsWith("-100") && id.length <= 3) ||
    /^(?:(\d)\1\1)+$/.test(id) ||
    /^(\d)\1+$/.test(id) ||
    "01234567890123456789".includes(id) ||
    "98765432109876543210".includes(id)
  );
}

const publicTelegramServiceIds = new Set(["777000", "1087968824"]);
const upstreamTelegramFixtureIds = new Map<string, RegExp[]>([
  ["633", [/^agent\/lib\/output-privacy-guard\.test\.ts$/]],
  ["85002", [/^scripts\/telegram-reset-mixed\.test\.ts$/]],
  ["777001", [/^scripts\/iva-acp-tools-mcp\.test\.ts$/]],
  ["4102053", [/^scripts\/poller\/wizards\.test\.ts$/]],
  ["7770001", [/^scripts\/cli\/signal\.test\.ts$/]],
  ["429888768", [/^scripts\/telegram-poll-reset\.test\.ts$/]],
  ["7091451031", [/^scripts\/telegram-poll-reset\.test\.ts$/]],
  [
    "4398169447",
    [
      /^agent\/skills\/watch\/SKILL\.md$/,
      /^scripts\/chat-links-skill\.test\.ts$/,
      /^scripts\/proactive\/(?:precheck|tick)\.test\.ts$/,
    ],
  ],
]);

function syntheticTelegramId(raw: string, path: string) {
  const id = normalizedId(raw);
  return (
    publicTelegramServiceIds.has(id) ||
    (upstreamTelegramFixtureIds.get(id) ?? []).some((fixturePath) =>
      fixturePath.test(path),
    )
  );
}

// Excuse a value, never a whole fixture, comment, example file, or line. In
// particular, a placeholder followed by a second live list entry is still red.
function hasAscendingSequence(value: string) {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const compressed = value.toLowerCase().replace(/[^a-z\d]/g, "");
  let ascending = false;
  for (let start = 0; start + 8 <= alphabet.length; start += 1)
    ascending ||= compressed.includes(alphabet.slice(start, start + 8));
  return ascending;
}

const upstreamFixtureKeyDigests = new Set([
  "05f8de76a9d373b9e7aeab413b5a580e623769b4f781043809cab8f72cda9125",
  "229805337b461659139a503d3260b483b27f7572c6bc6ee4093a2213e7d37e62",
  "46501b8c1a7d7d97d05d2a98012f916fdd59bc77c05a1868f9f3511fa542ece7",
  "5744c44df6062eebd58d04984f9515970927c4afe8b72363ec30375821114c72",
  "7166b1d36dbcf0539b2482fa9501e8b1e08763ae3159242a15fad4f0330dac2b",
  "72f904f688c7a72f380d8fa592a2e255b065d961b7629fcd67cc906fe620e710",
  "7ea6a270bf5b352c43555d174755852db255f26f21ea9dbd6f7082610dfeb443",
]);

function upstreamFixtureKey(body: string) {
  return upstreamFixtureKeyDigests.has(
    createHash("sha256").update(body).digest("hex"),
  );
}

function demoKey(value: string, fixture: boolean) {
  const placeholder =
    /^(?:[\w-]*\.\.\.|(?:[\w-]+-)?your-[a-z-]+|(?:change|replace)[_-]?me|placeholder|redacted)$/i.test(
      value,
    );
  const keylessAdapter = /^(?:[a-z]+-subscription|codex-local-auth)$/.test(
    value,
  );
  const body = value.replace(/^(?:bot)?\d+:/, "");
  const words = body
    .replace(/([a-z\d])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
  const fixtureLabel =
    /(?:^|[-_./:+])(?:dummy|fake|test(?:ing)?|fixture|sentinel|synthetic|example|sample|key|secret|token|bearer|refresh|access|stale|smoke|mock)(?:[-_./:+]|$)/.test(
      words,
    ) ||
    /(?:must[-_]+never[-_]+leak|never[-_]+leak|not[-_]+printed)/.test(words);
  return (
    placeholder ||
    keylessAdapter ||
    /^123e4567-e89b-12d3-a456-426614174000$/i.test(body) ||
    (fixture &&
      (upstreamFixtureKey(body) ||
        /^(.{1,16})\1{2,}$/.test(body) ||
        /^(?:refresh|token)-\d{1,3}$/i.test(body) ||
        fixtureLabel ||
        hasAscendingSequence(body) ||
        /([a-z\d])\1{2}/i.test(body)))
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

function rfc1918(ip: string) {
  const [a, b] = ip.split(".").map(Number);
  return (
    isIP(ip) === 4 &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
  );
}

function tailscaleIP(ip: string) {
  const [a, b] = ip.split(".").map(Number);
  return (
    (isIP(ip) === 4 && a === 100 && b >= 64 && b <= 127) ||
    ip.toLowerCase().startsWith("fd7a:115c:a1e0:")
  );
}

function unitTestPath(path: string) {
  return /\.(?:test|spec)\.[cm]?[jt]s$/i.test(path);
}

function syntheticNetworkTarget(ip: string, path: string) {
  const family = isIP(ip);
  return (
    unitTestPath(path) &&
    !tailscaleIP(ip) &&
    ((family === 4 && rfc1918(ip)) ||
      (family === 6 && /^(?:f[cd]|fe[89ab])/i.test(ip)))
  );
}

function ipv4FromNumericHost(host: string) {
  const value = /^\d+$/.test(host)
    ? Number(host)
    : /^0x[\da-f]+$/i.test(host)
      ? Number(host)
      : Number.NaN;
  const valid =
    Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
  return valid
    ? [
        Math.floor(value / 0x1000000) % 256,
        Math.floor(value / 0x10000) % 256,
        Math.floor(value / 0x100) % 256,
        value % 256,
      ].join(".")
    : undefined;
}

const dnsSuffix = /\.(?:local|lan|internal|corp|home\.arpa|ts\.net)$/i;
function privateHost(host: string) {
  return (
    !/^(?:localhost|example|host|hostname|server|my|box|your[-_][a-z_-]+)$/i.test(
      host,
    ) &&
    !/^(?:eve\.local|cloud-worker)$/i.test(host) &&
    (dnsSuffix.test(host) || !host.includes("."))
  );
}

function onlyQuotedControlNul(line: string, path: string) {
  let valid = unitTestPath(path);
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] !== "\0") continue;
    const quote = line[index - 1];
    valid &&=
      (quote === '"' || quote === "'" || quote === "`") &&
      line[index + 1] === quote;
  }
  return valid;
}

// Keep rule names, never matched values, in diagnostics.
function sensitiveRules(line: string, path: string) {
  const rules = new Set<string>();
  if (line.includes("\0") && !onlyQuotedControlNul(line, path))
    rules.add("text-nul");
  const fixture =
    /(?:\.test\.|\/test_|\/(?:__tests__|fixtures|tests|smoke)\/)/.test(path);
  const doc = /\.(?:md|txt|rst|html?)$/i.test(path);
  for (const m of line.matchAll(/\bscopes\/(?:dm-(\d+)|group-(-\d+))\b/g))
    if (!demoId(m[1] ?? m[2]) && !syntheticTelegramId(m[1] ?? m[2], path))
      rules.add("telegram-id");
  for (const m of line.matchAll(idContext)) {
    for (const [id] of m[1].matchAll(/-?\d{5,16}(?!\d)/g))
      if (!demoId(id) && !syntheticTelegramId(id, path))
        rules.add("telegram-id");
  }
  for (const [id] of line.matchAll(/(?<!\w)-100\d{8,13}\b/g))
    if (!demoId(id) && !syntheticTelegramId(id, path)) rules.add("telegram-id");

  for (const m of line.matchAll(
    /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):[\da-f:]+/gi,
  )) {
    const ip = m[0];
    const subnet =
      /\.0\.0$|::$/.test(ip) && line.includes(`addSubnet("${ip}",`);
    const networkPrefix = /^\/\d{1,3}\b/.test(
      line.slice((m.index ?? 0) + ip.length),
    );
    const dockerBridgeExample =
      ip === "172.17.0.1" && /(?:^|\/)\.env\.example$/.test(path);
    if (
      privateIP(ip) &&
      ip !== "169.254.169.254" &&
      !subnet &&
      !networkPrefix &&
      !dockerBridgeExample &&
      !syntheticNetworkTarget(ip, path)
    )
      rules.add("private-ip");
  }
  // A short SSH alias can leak even without a DNS suffix (including in a
  // nullish-coalescing default). Do not mistake JS member access for DNS.
  for (const m of line.matchAll(
    /(?:\b[A-Z_]*HOST(?:NAME)?["']?\s*(?:[:=]|\?\?|\|\|)\s*(?:["'`]([a-z\d-]+(?:\.[a-z\d-]+)*)["'`]|([a-z\d-]+(?:\.[a-z\d-]+)*)(?=\s*(?:#|$)))|(?:\bssh\s+[\w.-]+@|(?:^\s*|[`$]\s*)ssh\s+)([a-zA-Z\d][\w.-]*)(?=[\s`'";]|$))/g,
  )) {
    const host = m[1] ?? m[2] ?? m[3];
    if (m[3] !== "iva" && !isIP(host) && privateHost(host))
      rules.add("private-host");
  }
  // Require the entire single-label HTTP authority (not a DNS prefix or userinfo).
  for (const m of line.matchAll(
    /\bhttps?:\/\/([a-z\d][a-z\d-]*)(?::\d+)?(?=[/?#\s"'`)\]]|$)/gi,
  )) {
    const host = m[1].toLowerCase();
    const numericIp = ipv4FromNumericHost(host);
    if (numericIp) {
      if (privateIP(numericIp) && !syntheticNetworkTarget(numericIp, path))
        rules.add("private-ip");
      continue;
    }
    const fixtureHost =
      fixture && (/^(?:local|fixture|h|x)$/.test(host) || /^[a-z]$/.test(host));
    const malformedLookalike =
      unitTestPath(path) && host === "sparkmailappxcom";
    const composeService =
      doc && line.toLowerCase().includes(`compose service \`${host}\``);
    if (
      privateHost(host) &&
      !/^(?:invalid|test)$/.test(host) &&
      !fixtureHost &&
      !malformedLookalike &&
      !composeService
    )
      rules.add("private-host");
  }
  for (const m of line.matchAll(/(?:\/\/|@|\bssh\s+)([\w-]+(?:\.[\w-]+)+)/gi)) {
    if (
      dnsSuffix.test(m[1]) &&
      m[1].toLowerCase() !== "eve.local" &&
      !(unitTestPath(path) && m[1].toLowerCase() === "my.internal") &&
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

  const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(line);
  if (privateKey) {
    const inlineBody = line.match(/PRIVATE KEY-----\\n([^"'`]+)/)?.[1] ?? "";
    const quoted = /["'`][^"'`]*PRIVATE KEY-----/.test(line);
    const syntheticFixtureKey =
      fixture &&
      ((inlineBody !== "" && inlineBody.length < 64) ||
        (inlineBody === "" &&
          quoted &&
          path === "agent/lib/inbound-secret-filter.test.ts"));
    if (!syntheticFixtureKey) rules.add("private-key");
  }
  for (const [key] of line.matchAll(keyShape))
    if (!demoKey(key, fixture)) rules.add("credential");
  // Only the adjacent default cell, never the Notes column or a prose fragment.
  if (/\.md$/i.test(path)) {
    for (const m of line.matchAll(
      /\|\s*`?[\w-]*api[_-]?key`?\s*\|\s*`?([\w+/.=~-]{8,})`?\s*(?=\||$)/gi,
    )) {
      if (
        !/^(?:optional|required|generated)$/i.test(m[1]) &&
        !demoKey(m[1], fixture)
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
      /(?:^|\/)\.env(?:\.|$)|\.(?:sh|ya?ml|service|conf|cfg|toml|ini|env|example|txt|md|sqlite3?|db)$/i.test(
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
      !demoKey(m[1], fixture)
    )
      rules.add("credential");
  }
  for (const m of line.matchAll(/\bBearer\s+([\w.+/~=-]{16,})/gi))
    if (!demoKey(m[1], fixture)) rules.add("credential");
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

function printableDatabaseText(source: string) {
  let normalized = "";
  for (const char of source) {
    const code = char.codePointAt(0) ?? 0;
    const structural =
      code <= 8 ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127;
    normalized += structural ? "\n" : char;
  }
  return normalized;
}

function scanBytes(path: string, bytes: Buffer) {
  const locations: string[] = [];
  const binaryImage = /\.(?:ico|jpe?g|png|webp)$/i.test(path);
  const binaryDatabase = /\.(?:sqlite3?|db)$/i.test(path);
  if (!binaryImage) {
    const source = bytes.toString("utf8");
    const lines = binaryDatabase
      ? printableDatabaseText(source).split("\n")
      : source.split("\n");
    lines.forEach((line, i) => {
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

test("binary databases scan printable strings without structural NUL noise", () => {
  const path = "knowledge-packs/index.sqlite";
  const bytes = Buffer.concat([
    Buffer.from("SQLite format 3\0"),
    Buffer.from([0, 1, 2, 3, 4]),
    Buffer.from(`CUSTOM_API_KEY=${opaque}\0`),
  ]);
  const locations = scanBytes(path, bytes);
  assert.equal(
    locations.some((location) => location.includes("[text-nul]")),
    false,
  );
  assert.ok(
    locations.some((location) => location.includes("[credential]")),
    "printable database strings are still scanned",
  );
  for (const asset of [
    "docs/iva-hero.webp",
    "docs/favicon.ico",
    "docs/brand/mark-512.png",
    "docs/iva-og.jpg",
  ])
    assert.equal(
      scanBytes(asset, bytes).some((location) =>
        location.includes("[text-nul]"),
      ),
      false,
    );
});

test("intentional security fixtures stay narrow while real private values stay red", () => {
  const ssrfPath = "scripts/mcp/deep-search.test.ts";
  const rfc1918Target = `http://${[10, 0, 0, 5].join(".")}/x`;
  const tailscaleTarget = `http://${[100, 64, 0, 1].join(".")}/x`;
  assert.equal(sensitiveRules(rfc1918Target, ssrfPath).size, 0);
  assert.deepEqual(
    sensitiveRules(tailscaleTarget, ssrfPath),
    new Set(["private-ip"]),
  );

  const upstreamChannel = [439, 816, 9447].join("");
  const upstreamPath = "scripts/proactive/precheck.test.ts";
  assert.equal(
    sensitiveRules(`https://t.me/c/${upstreamChannel}/40`, upstreamPath).size,
    0,
  );
  assert.ok(
    sensitiveRules(`https://t.me/c/${id}/40`, upstreamPath).has("telegram-id"),
  );
  assert.ok(
    sensitiveRules(
      `https://t.me/c/${upstreamChannel}/40`,
      "docs/config.md",
    ).has("telegram-id"),
  );

  const controlFixture = Buffer.from('  "\0",');
  assert.equal(
    scanBytes(
      "agent/lib/security-gate-inbound.property.test.ts",
      controlFixture,
    ).some((location) => location.includes("[text-nul]")),
    false,
  );
  assert.deepEqual(scanBytes("scripts/probe.ts", controlFixture), [
    "scripts/probe.ts:1 [text-nul]",
  ]);
});

test("tracked release text contains no private identifiers, hosts or credentials", () => {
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
  if (!names.includes("smixs") || !names.includes("Dmitry Mayorov (MyDum-bsu)"))
    locations.push("LICENSE:3 [attributions]");
  if (
    header.replace(copyright, "").trim() !== "MIT License" ||
    license.slice(header.length).trim().replace(/\s+/g, " ") !==
      mit.replace(/\s+/g, " ")
  )
    locations.push("LICENSE:1 [mit-license]");
  report(locations);
});

test("release notices credit smixs/iva-agent under MIT and the community", () => {
  const path = "THIRD_PARTY_NOTICES.md";
  const notice = tracked.has(path) ? text(path) : "";
  assert.ok(
    /\bsmixs\/iva-agent\b/i.test(notice) &&
      /\bMIT\b/.test(notice) &&
      /\bcommunity\b/i.test(notice),
    `${path}:1 [upstream-notice]`,
  );
});

test("package identifies the Hilbert fork and ships Hilbert and compatibility CLI aliases", () => {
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
    /^(?:(?:git\+)?https:\/\/github\.com\/|git@github\.com:|git\+ssh:\/\/git@github\.com\/|github:)?MyDum-bsu\/hilbert-agent(?:\.git)?\/?$/;
  const url = "https://github.com/MyDum-bsu/hilbert-agent";
  const repo =
    typeof pkg.repository === "string"
      ? pkg.repository
      : record(pkg.repository).url;
  check(pkg.name === "hilbert-agent", "name");
  check(typeof repo === "string" && repository.test(repo), "repository");
  check(pkg.homepage === url || pkg.homepage === `${url}#readme`, "homepage");
  check(
    (typeof pkg.bugs === "string" ? pkg.bugs : record(pkg.bugs).url) ===
      `${url}/issues`,
    "bugs",
  );
  check(
    typeof pkg.description === "string" &&
      /\bHilbert\b/i.test(pkg.description) &&
      pkg.description.trim().split(/\s+/).length > 1,
    "description",
  );
  check(pkg.license === "MIT", "license");
  const { hilbert, iva } = record(pkg.bin);
  check(
    typeof hilbert === "string" &&
      hilbert === iva &&
      tracked.has(hilbert.replace(/^\.\//, "")) &&
      lstatSync(join(root, hilbert)).isFile(),
    "bin",
  );
  report(locations);
});
