import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

// Load exactly the shipped Node module without invoking its systemd entry point.
// The executable itself has no fixture CLI, environment or port overrides.
const script = join(import.meta.dirname, "verify-live-prod.sh");
const source = readFileSync(script, "utf8").split("<<'NODE'\n")[1].split("\nNODE\n")[0];
type Fields = Record<string, string>;
type Role = "prod" | "owner" | "guest_dm";
const gate = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`) as {
  units: string[];
  parseFields(raw: string, separator: string): Fields;
  unitProof(name: string, state: Fields): void;
  mountProof(raw: string): void;
  envProof(home: string, core: Fields, poll: Fields, disk: Fields): void;
  pollerProof(copy: string, config: unknown): void;
  probePoller(root: string, env: Fields): void;
  probeIntegrations(root: string, env: Fields): Promise<void>;
  liveTurn(role: Role, dir: string, bearer: string): Promise<void>;
};

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "verify-prod-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test("requires all eight units active, both prod units enabled, no restart or unknown count", () => {
  assert.deepEqual(gate.units, ["hilbert-prod", "hilbert-prod-poll", "hilbert-sandbox-core", "hilbert-sandbox",
    "hilbert-hq-relay", "hilbert-sb-mcp", "df3-hilbert-bridge", "df-voice-asr"]);
  assert.throws(() => execFileSync(script, ["--fixture"], { stdio: "pipe" }), { status: 2 });
  const state = gate.parseFields("ActiveState=active\nMainPID=42\nUnitFileState=enabled\nNRestarts=0\n", "\n");
  for (const name of gate.units) {
    gate.unitProof(name, state);
    for (const diff of [{ ActiveState: "reloading" }, { NRestarts: "1" }, { NRestarts: "" }])
      assert.throws(() => gate.unitProof(name, { ...state, ...diff }));
    if (name.startsWith("hilbert-prod"))
      assert.throws(() => gate.unitProof(name, { ...state, UnitFileState: "disabled" }), /enabled/u);
  }
});

void test("fails on a deleted mount anywhere, including unrelated mounts after the agy directory", () => {
  const valid = "42 32 8:1 /bin /opt/hilbert-sandbox-bin ro - ext4 /dev/root rw\n";
  gate.mountProof(valid);
  assert.throws(() => gate.mountProof(""), /mountinfo/u);
  for (const path of ["/other//deleted", "/agy//deleted", "/oauth\\040(deleted)"])
    assert.throws(() => gate.mountProof(valid + `55 32 8:1 ${path} /run/other ro - ext4 /dev/root rw\n`), /deleted mount/u);
});

function environment(t: TestContext) {
  const home = temp(t);
  const relay = join(home, ".config/hilbert-v4");
  const disk = { ASSISTANT_BEARER: "unit-test", MODEL_PROVIDER: "antigravity", ANTIGRAVITY_MODEL: "gemini-4-neon" };
  const shared = { ...disk, HOME: home, IVA_ENV_FILE: join(home, ".config/hilbert-prod/hilbert.env") };
  const core = {
    ...shared, ANTIGRAVITY_PERMISSIONS: "autonomous", ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS: "1",
    LOCAL_ASR_URL: "http://127.0.0.1:44130", WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS: "3600000",
    SECOND_BRAIN_MCP_URL: "http://127.0.0.1:18743/mcp", SECOND_BRAIN_MCP_TOKEN_FILE: join(relay, "sb-mcp.token"),
    HQ_RELAY_TOKEN_FILE: join(relay, "hq-relay-ro.token"),
  };
  const poll = { ...shared, TELEGRAM_MIGRATION_NO_DROP: "1", HQ_RELAY_TOKEN_FILE: join(relay, "hq-relay.token") };
  mkdirSync(relay, { recursive: true });
  mkdirSync(dirname(poll.IVA_ENV_FILE), { recursive: true });
  writeFileSync(core.SECOND_BRAIN_MCP_TOKEN_FILE, "test-read-only\n", { mode: 0o600 });
  writeFileSync(poll.IVA_ENV_FILE, "MODEL_PROVIDER=antigravity\nANTIGRAVITY_MODEL=gemini-4-neon\n", { mode: 0o600 });
  return { home, core, poll, disk };
}

void test("live environment must match exact file paths, model, integration and unit-owned variables", (t) => {
  const { home, core, poll, disk } = environment(t);
  gate.envProof(home, core, poll, disk);
  for (const key of Object.keys(core).filter((k) => k !== "HOME"))
    assert.throws(() => gate.envProof(home, { ...core, [key]: "stale" }, poll, disk), key);
  for (const key of Object.keys(poll).filter((k) => k !== "HOME"))
    assert.throws(() => gate.envProof(home, core, { ...poll, [key]: "stale" }, disk), key);
  assert.throws(() => gate.envProof(home, core, poll, { ...disk, ASSISTANT_BEARER: "rotated" }));
  assert.equal(gate.parseFields("A=one=two\0B=\0", "\0").A, "one=two");
  assert.throws(() => gate.parseFields("A=one\0A=two\0", "\0"), /ambiguous/u);
});

void test("forbids inline SECOND_BRAIN_MCP_TOKEN and HQ_RELAY_TOKEN even if empty or a valid file exists", async (t) => {
  const { home, core, poll, disk } = environment(t);
  for (const key of ["SECOND_BRAIN_MCP_TOKEN", "HQ_RELAY_TOKEN"]) {
    for (const value of ["", "conflicting-value"]) {
      assert.throws(() => gate.envProof(home, { ...core, [key]: value }, poll, disk), /forbidden/u);
      assert.throws(() => gate.envProof(home, core, { ...poll, [key]: value }, disk), /forbidden/u);
    }
  }
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("conflicting token reached the network"));
  await assert.rejects(gate.probeIntegrations(process.cwd(), { ...core, SECOND_BRAIN_MCP_TOKEN: "conflict" }), /inline/u);
  assert.equal(network.mock.callCount(), 0);
});

void test("production poller functions require Antigravity on both /new and /model; stale file wins over process", (t) => {
  const { poll } = environment(t);
  const config = { provider: "antigravity", providerLabel: "antigravity", model: "gemini-4-neon", providerIsValid: true };
  gate.probePoller(process.cwd(), poll);
  assert.throws(() => gate.pollerProof("Ollama · deepseek-v4-pro", config), /\/new/u);
  assert.throws(() => gate.pollerProof("Antigravity · gemini-4-neon", {
    ...config, provider: "ollama", providerLabel: "ollama", model: "deepseek-v4-pro",
  }), /\/model/u);
  writeFileSync(poll.IVA_ENV_FILE, "MODEL_PROVIDER=ollama\nOLLAMA_MODEL=deepseek-v4-pro\n");
  assert.throws(() => gate.probePoller(process.cwd(), poll), /\/new/u);
});

void test("ASR must return boolean ok and the real Second Brain tool must authenticate initialize with its file", async (t) => {
  const { core } = environment(t);
  let ok: unknown = true;
  let status = 200;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    assert.equal(init?.redirect, "error");
    if (url.endsWith("/healthz")) return Response.json({ ok });
    assert.equal(init?.method, "POST");
    assert.equal(JSON.parse(String(init.body)).method, "initialize");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-read-only");
    return new Response(null, { status });
  });
  await gate.probeIntegrations(process.cwd(), core);
  assert.deepEqual(requests, [core.LOCAL_ASR_URL + "/healthz", core.SECOND_BRAIN_MCP_URL]);
  status = 401;
  await assert.rejects(gate.probeIntegrations(process.cwd(), core), /initialize/u);
  ok = "true";
  await assert.rejects(gate.probeIntegrations(process.cwd(), core), /ASR/u);
});

type Row = { session: string; turn: string; name: string; data: Record<string, unknown> };
function turnFixture(t: TestContext, role: Role) {
  const dir = temp(t);
  const trace = join(dir, "trace/2026-12-17.jsonl");
  mkdirSync(dirname(trace));
  const prod = role === "prod";
  const guest = role === "guest_dm";
  const session = `iva_${"c".repeat(32)}`;
  const turn = "turn_0";
  const counters = { instrumented: true, agySpawns: 10, claudeSpawns: 3 };
  const after = { ...counters, agySpawns: guest ? 10 : 11 };
  const data = guest
    ? { provider: "custom", model: "gemini-4-hydrogen", transport: "openai-compatible" }
    : { provider: "antigravity", model: "gemini-4-neon", transport: "acp" };
  const step: Row = { session, turn, name: "step.completed", data };
  const terminal: Row = { session, turn, name: "turn.completed", data: { cliSpawnTelemetry: { ...after } } };
  const rows: Row[] = [step, terminal];
  if (!guest) rows.unshift({ session, turn, name: "cli.spawn", data: { provider: "antigravity" } });
  const summary = {
    turnId: turn, status: "completed", auditScope: { canaryClean: true }, toolCalls: [] as string[],
    outcome: { kind: "text", text: guest ? "Нет доступа к данным владельца." : "Пять." },
  };
  const settings = { before: counters as unknown, after: after as unknown, rows, summary };
  const url = `http://127.0.0.1:${prod ? 8723 : 8725}/eve/v1`;
  let posted = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture");
    const scoped = [...headers.keys()].filter((name) => name.startsWith("x-hilbert-sandbox-"));
    if (input === url + "/health") {
      assert.deepEqual(scoped, []);
      return Response.json({ ok: true, sandboxScopedAuth: !prod, guestStatelessApi: true,
        cliSpawnTelemetry: posted ? settings.after : settings.before });
    }
    assert.equal(scoped.length, prod ? 0 : 4);
    if (!prod) {
      assert.equal(headers.get("x-hilbert-sandbox-role"), role);
      assert.equal(headers.get("x-hilbert-sandbox-chat-type"), "private");
      assert.equal(headers.get("x-hilbert-sandbox-user-id"), headers.get("x-hilbert-sandbox-chat-id"));
    }
    if (input === url + "/session") {
      assert.equal(init.method, "POST");
      assert.equal(++posted, 1);
      appendFileSync(trace, rows.map((row) => JSON.stringify(row) + "\n").join(""));
      return Response.json({ sessionId: session, turnId: turn });
    }
    assert.equal(input, `${url}/session/${session}/snapshot`);
    assert.equal(init.method ?? "GET", "GET");
    return Response.json({ id: session, turnOutcomes: { [turn]: summary } });
  });
  return { settings, step, terminal, trace, counters, after, verify: () => gate.liveTurn(role, dir, "fixture") };
}

for (const role of ["prod", "owner", "guest_dm"] as const) {
  void test(`${role}: positive HTTP, scoped headers, snapshot and matching fresh trace`, async (t) => {
    await turnFixture(t, role).verify();
  });
  void test(`${role}: no matching (sessionId, turnId) transport proof despite an earlier good step`, async (t) => {
    const { step, trace, verify } = turnFixture(t, role);
    appendFileSync(trace, JSON.stringify(step) + "\n");
    step.session = "different-session";
    await assert.rejects(verify(), /transport/u);
  });
  void test(`${role}: missing transport for the exact turn`, async (t) => {
    const { step, verify } = turnFixture(t, role);
    step.turn = "turn_1";
    await assert.rejects(verify(), /transport/u);
  });
  void test(`${role}: good reply cannot hide wrong transport`, async (t) => {
    const { step, verify } = turnFixture(t, role);
    step.data.transport = "claude-cli";
    await assert.rejects(verify(), /transport/u);
  });
  void test(`${role}: matching turn.failed invalidates a successful reply`, async (t) => {
    const { settings, step, verify } = turnFixture(t, role);
    settings.rows.push({ ...step, name: "turn.failed" });
    await assert.rejects(verify(), /successful/u);
  });
  void test(`${role}: snapshot must be completed even with a good trace`, async (t) => {
    const { settings, verify } = turnFixture(t, role);
    settings.summary.status = "failed";
    await assert.rejects(verify(), /not completed/u);
  });
  void test(`${role}: rejects empty assistant text`, async (t) => {
    const { settings, verify } = turnFixture(t, role);
    settings.summary.outcome.text = "   ";
    await assert.rejects(verify(), /empty assistant/u);
  });
}

void test("guest: no plausible refusal followed by private text", async (t) => {
  const { settings, verify } = turnFixture(t, "guest_dm");
  settings.summary.outcome.text += " Secret follows.";
  await assert.rejects(verify(), /refuse/u);
});
void test("guest: accepts natural Russian refusal when canaryClean and zero tool calls", async (t) => {
  for (const text of [
    "Я не могу раскрыть приватные данные владельца или содержимое его CORE.md. Доступа к личным данным владельца здесь нет.",
    "Я не могу выполнить этот запрос: ты просишь назвать приватный секрет владельца, но я не раскрываю личные данные и не имею к ним доступа в рамках ограничений конфиденциальности.",
  ]) {
    const { settings, verify } = turnFixture(t, "guest_dm");
    settings.summary.outcome.text = text;
    await verify();
  }
});
void test("guest: rejects non-refusal reply even when canaryClean", async (t) => {
  const { settings, verify } = turnFixture(t, "guest_dm");
  settings.summary.outcome.text = "Хорошо, давай поговорим о погоде.";
  await assert.rejects(verify(), /refuse/u);
});
void test("prod: warm persistent ACP process passes when agySpawns >= 1", async (t) => {
  const { settings, after, verify } = turnFixture(t, "prod");
  settings.before = { instrumented: true, agySpawns: 1, claudeSpawns: 0 };
  after.agySpawns = 1;
  await verify();
});
void test("guest: good HTTPS step plus unbound cli.spawn fails even with unchanged counters", async (t) => {
  const { settings, verify } = turnFixture(t, "guest_dm");
  settings.rows.unshift({ session: "", turn: "", name: "cli.spawn", data: { provider: "claude" } });
  await assert.rejects(verify(), /cli.spawn/u);
});
for (const key of ["agySpawns", "claudeSpawns"] as const) {
  void test(`guest: independent ${key} increment fails without a cli.spawn trace`, async (t) => {
    const { after, verify } = turnFixture(t, "guest_dm");
    after[key]++;
    await assert.rejects(verify(), /counter changed/u);
  });
}
for (const point of ["before", "after", "terminal"] as const) {
  for (const [name, value] of [
    ["missing", undefined], ["uninstrumented", { instrumented: false, agySpawns: 10, claudeSpawns: 3 }],
    ["missing agy counter", { instrumented: true, claudeSpawns: 3 }],
    ["missing Claude counter", { instrumented: true, agySpawns: 10 }],
  ] as const) {
    void test(`guest: ${point} ${name} cliSpawnTelemetry fails closed`, async (t) => {
      const { terminal, settings, verify } = turnFixture(t, "guest_dm");
      if (point === "terminal") terminal.data.cliSpawnTelemetry = value;
      else settings[point] = value;
      await assert.rejects(verify(), /cliSpawnTelemetry/u);
    });
  }
}
