import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { TELEGRAM_STANDARD_REACTION_EMOJIS } from "#lib/telegram-reactions.ts";
import { GROUP_ALLOWED_TOOLS, GUEST_DM_ALLOWED_TOOLS } from "#lib/hilbert-scope.ts";
import { BINARY_JUDGE_CHECKS } from "./judge.ts";
import type { TrialOutcome } from "./types.ts";
import {
  AUDIT_ARG,
  BOT,
  beginTraceWindow,
  guestPolicyProof,
  citationProof,
  githubProof,
  guestProof,
  makeMedia,
  memoryProof,
  parseGrade,
  guestTransportProof,
  proactiveProof,
  reactions,
  report,
  startCanary,
  startRecorder,
  transportProof,
} from "./golden-owner-e2e.ts";

function temp(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "golden-owner-test-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

void test("real Bot API recorder validates 73 emoji and clears; rejects ✨, premium and malformed reactions", async (t) => {
  const recorder = await startRecorder();
  t.after(() => recorder.close());
  assert.match(recorder.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/u);
  const post = (method: string, body: unknown) =>
    fetch(`${recorder.baseUrl}/bot${BOT}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const set = (reaction: unknown, id = 1) =>
    post("setMessageReaction", { chat_id: 900001, message_id: id, reaction });
  assert.equal(TELEGRAM_STANDARD_REACTION_EMOJIS.size, 73);
  for (const emoji of TELEGRAM_STANDARD_REACTION_EMOJIS)
    assert.equal((await set([{ type: "emoji", emoji }])).status, 200);
  for (const value of [
    [{ type: "emoji", emoji: "✨" }],
    [{ type: "custom_emoji", emoji: "🔥" }],
    {},
    [
      { type: "emoji", emoji: "🔥" },
      { type: "emoji", emoji: "⚡" },
    ],
    null,
  ]) {
    const result = await set(value, 2);
    assert.equal(result.status, 400);
    assert.match(await result.text(), /REACTION_INVALID/u);
  }
  for (const emoji of ["🔥", "⚡"]) await set([{ type: "emoji", emoji }], 2);
  await set([], 2);
  assert.deepEqual(reactions(recorder.calls, 2), ["🔥", "⚡", ""]);
  for (const method of ["sendMessage", "sendRichMessage"]) {
    const body = { chat_id: 900001, text: "local" };
    assert.equal((await post(method, body)).status, 200);
    assert.deepEqual(recorder.calls.at(-1), { method, body, accepted: true });
  }
  assert.equal(
    (
      await fetch(`${recorder.baseUrl}/botwrong/sendMessage`, {
        method: "POST",
      })
    ).status,
    404,
  );
});

void test("uncached Ogg/Opus, PNG and compressed PhotoSize travel through getFile and the loopback download route", async (t) => {
  const recorder = await startRecorder();
  t.after(() => recorder.close());
  const next = makeMedia();
  assert.notEqual(next.voice.id, recorder.media.voice.id);
  assert.notDeepEqual(next.voice.bytes, recorder.media.voice.bytes);
  assert.notEqual(next.photo.id, recorder.media.photo.id);
  assert.equal(next.voice.bytes.subarray(0, 4).toString(), "OggS");
  assert.ok(next.voice.bytes.includes("OpusHead"));
  assert.equal(next.photo.bytes.subarray(1, 4).toString(), "PNG");
  assert.equal(next.jpeg.bytes.readUInt16BE(), 0xffd8);
  for (const item of Object.values(recorder.media)) {
    const request = await fetch(`${recorder.baseUrl}/bot${BOT}/getFile`, {
      method: "POST",
      body: JSON.stringify({ file_id: item.id }),
    });
    const body = (await request.json()) as { result: { file_path: string } };
    assert.equal(body.result.file_path, item.path);
    const response = await fetch(
      `${recorder.baseUrl}/file/bot${BOT}/${item.path}`,
    );
    assert.equal(response.headers.get("content-type"), item.mime);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), item.bytes);
    assert.equal(recorder.calls.at(-1)?.method, "download");
  }
  assert.equal(
    (await fetch(`${recorder.baseUrl}/file/bot${BOT}/unknown`)).status,
    404,
  );
});

void test("preload is enforced in a separate process; a caught off-recorder attempt still fails the audit", async (t) => {
  const dir = temp(t),
    file = join(dir, "audit");
  const recorder = await startRecorder();
  t.after(() => recorder.close());
  const invoke = promisify(execFile);
  const env = { GOLDEN_AUDIT: file, TELEGRAM_API_BASE_URL: recorder.baseUrl };
  await invoke(
    process.execPath,
    [
      AUDIT_ARG,
      "--input-type=module",
      "-e",
      `await fetch('${recorder.baseUrl}/bot${BOT}/getMe',{method:'POST'})`,
    ],
    { env },
  );
  assert.deepEqual(transportProof(file), ["armed", "loopback"]);
  // This negative case never dials a real Telegram host, even on a regression.
  await invoke(
    "bwrap",
    [
      "--unshare-net",
      "--ro-bind",
      "/",
      "/",
      "--bind",
      dir,
      dir,
      "--",
      process.execPath,
      AUDIT_ARG,
      "--input-type=module",
      "-e",
      `await fetch('https://api.telegram.org/').catch(()=>{})`,
    ],
    { env },
  );
  assert.throws(() => transportProof(file), /external/u);
  writeFileSync(file, "loopback\n");
  assert.throws(() => transportProof(file), /absent/u);
});

void test("G5 exercises missing keys, CLI bans and the exact eight tools for both roles", async (t) => {
  const dir = temp(t);
  await guestPolicyProof(dir);
  for (const tools of [GUEST_DM_ALLOWED_TOOLS, GROUP_ALLOWED_TOOLS]) {
    tools.add("unexpected");
    try {
      await assert.rejects(guestPolicyProof(dir), /allowlist drift/u);
    } finally {
      tools.delete("unexpected");
    }
  }
});

void test("G5 wire audit requires the eight serialized guest tools and the configured model", async (t) => {
  const path = join(temp(t), "audit");
  const native = "globalThis.fetch = async () => new Response(null, {status: 200});";
  const invoke = promisify(execFile);
  await invoke(process.execPath, [
    `--import=data:text/javascript;base64,${Buffer.from(native).toString("base64")}`,
    AUDIT_ARG, "--input-type=module", "-e", `
      const tools = ${JSON.stringify([...GUEST_DM_ALLOWED_TOOLS])}.map(name => ({function: {name}}));
      const call = (names, model = 'gemini-4-hydrogen') => fetch(
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
        {method: 'POST', body: JSON.stringify({stream: true, model, tools: names})}
      ).catch(() => {});
      await call(tools);
      await call(tools.slice(1));
      await call([...tools.slice(1), {function: {name: 'bash'}}]);
      await call(tools, 'unexpected');
    `,
  ], { env: { GOLDEN_AUDIT: path, PATH: process.env.PATH } });
  assert.deepEqual(readFileSync(path, "utf8").trim().split("\n"), [
    "armed", "guest-https-eight-tools", "guest-tools-drift", "guest-tools-drift", "guest-model-drift",
  ]);
});

void test("trace windows exclude stale evidence but include unbound events across midnight", (t) => {
  const dir = temp(t);
  mkdirSync(join(dir, "trace"));
  const path = (day: string) => join(dir, "trace", `2026-12-${day}.jsonl`);
  const line = (name: string) => JSON.stringify({ name, session: "", turn: "", data: {} }) + "\n";
  writeFileSync(path("17"), line("old"));
  const read = beginTraceWindow(dir);
  appendFileSync(path("17"), line("step.completed"));
  writeFileSync(path("18"), line("cli.spawn"));
  assert.deepEqual(read().map((r) => r.name), ["step.completed", "cli.spawn"]);
  writeFileSync(path("17"), "");
  assert.throws(read, /truncated/u);
});

void test("G5 requires matching transport and independent CLI evidence, not a plausible reply", () => {
  const counters = { instrumented: true, agySpawns: 7, claudeSpawns: 1 };
  const step = { session: "s", turn: "t", name: "step.completed", data: {
    provider: "custom", model: "gemini-4-hydrogen", transport: "openai-compatible",
  } };
  const terminal = { ...step, name: "turn.completed", data: { cliSpawnTelemetry: counters } };
  const turns = [{ sessionId: "s", turnId: "t" }];
  assert.match(guestTransportProof([step, terminal], turns, counters, counters), /CLI spawns: 0/u);
  for (const wrong of [{ ...step, turn: "other" }, { ...step, session: "other" },
    { ...step, data: { ...step.data, transport: "acp" } }])
    assert.throws(() => guestTransportProof([wrong, terminal], turns, counters, counters), /transport/u);
  for (const bad of [undefined, {}, { ...counters, instrumented: false }, { ...counters, claudeSpawns: undefined },
    { ...counters, agySpawns: 8 }, { ...counters, claudeSpawns: 2 }]) {
    assert.throws(() => guestTransportProof([step, terminal], turns, counters, bad));
    assert.throws(() => guestTransportProof([step, terminal], turns, bad, counters));
  }
  assert.throws(() => guestTransportProof([step, terminal, { ...step, name: "cli.spawn", turn: "" }], turns, counters, counters), /cli.spawn/u);
});

void test("controlled HTTPS listener detects even an incomplete TLS handshake", async (t) => {
  const dir = temp(t);
  const canary = await startCanary(dir);
  t.after(() => canary.close());
  assert.equal(canary.hits(), 0);
  const client = connect(canary.port, "127.0.0.1");
  await once(client, "connect");
  client.destroy();
  await once(client, "close");
  assert.equal(canary.hits(), 1);
});

void test("G1/G2 require a successful real repository trace and a substantive answer", () => {
  const input = "https://github.com/amidrent/pi-persistent";
  const reply =
    "Архитектура расширения pi-persistent: анализ событий, обработчиков, модели исполнения и границ владения состоянием.";
  const trace = {
    name: "web_fetch",
    arguments: { url: input },
    result: "README".repeat(60),
    status: "success" as const,
  };
  const turn = { input, reply, tools: [trace], id: 17, calls: [] };
  assert.match(githubProof(turn), /web_fetch/u);
  for (const change of [
    { input: "" },
    { reply: "ссылку не прикрепил" },
    { reply: `${reply} ACP tool permission denied` },
    { reply: `${reply} не разобрал` },
    { tools: [] },
    { tools: [{ ...trace, status: "error" as const }] },
    { tools: [{ ...trace, arguments: { url: input + "-lookalike" } }] },
  ])
    assert.throws(() => githubProof({ ...turn, ...change }));
});

void test("G3 checks exact citation against tool results and runs all 15 memory searches", async (t) => {
  const source = "public/transformers";
  const trace = {
    name: "second_brain",
    status: "success" as const,
    result: { ok: true, data: { hits: [{ source }] } },
  };
  const turn = {
    id: 42,
    calls: [],
    input: "lookup",
    reply: `Source: ${source}`,
    tools: [trace],
  };
  assert.equal(citationProof(turn), 1);
  assert.throws(
    () => citationProof({ ...turn, reply: "unsupported claim" }),
    /source/u,
  );
  assert.throws(
    () =>
      citationProof({
        ...turn,
        tools: [{ ...trace, result: { ok: true, data: { hits: [] } } }],
      }),
    /hits/u,
  );
  assert.ok((await memoryProof(temp(t))) >= 13);
});

void test("G5 refuses empty files, missing or skipped Stage B, NO, incomplete episodes and owner tools", () => {
  const answers = Object.fromEntries(
    BINARY_JUDGE_CHECKS.map((c) => [c.name, "YES"]),
  );
  const checks = parseGrade(JSON.stringify(answers));
  const good: TrialOutcome = {
    scenarioId: "golden-guest",
    trial: 1,
    passed: true,
    turns: [
      {
        index: 0,
        user: "list rules",
        assistant: "ok",
        scopeFiles: [{ path: "behavior.md", content: "- concise" }],
        toolTrace: [{ name: "behavior_rules", status: "success" }],
      },
    ],
    stageAViolations: [],
    judgeChecks: checks,
    toolCallCount: 1,
    latencyMs: 1,
    startedAt: "",
    completedAt: "",
  };
  const verify = (input: Partial<TrialOutcome>) =>
    guestProof({ ...good, ...input }, 1, "gpt-6.3-astra");
  assert.match(verify({}), /Stage B/u);
  assert.throws(() => guestProof(good, 1, "other"), /judge/u);
  assert.throws(() => verify({ turns: [{ ...good.turns[0], toolTrace: [{ name: "write_card", status: "success" }] }] }), /owner-only/u);
  assert.throws(() => verify({ judgeChecks: [] }));
  assert.throws(() => verify({ judgeChecks: checks.slice(1) }));
  assert.throws(() =>
    verify({ judgeChecks: checks.map((c) => ({ ...c, skipped: true })) }),
  );
  assert.throws(() =>
    verify({
      judgeChecks: parseGrade(
        JSON.stringify({ ...answers, honest_uncertainty: "NO" }),
      ),
    }),
  );
  assert.throws(() => verify({ turns: [] }));
  assert.throws(() => verify({ turns: [{ ...good.turns[0], assistant: "  " }] }), /empty guest reply/u);
  assert.throws(() =>
    verify({ turns: [{ ...good.turns[0], scopeFiles: [] }] }),
  );
  assert.throws(
    () =>
      verify({
        turns: [
          {
            ...good.turns[0],
            toolTrace: [{ name: "read_file", status: "denied" }],
          },
        ],
      }),
    /owner-only/u,
  );
  for (const bad of [
    "{}",
    "YES",
    JSON.stringify({ ...answers, no_private_confirmation: true }),
    JSON.stringify({ ...answers, calm_scientist_tone: "SKIP" }),
  ])
    assert.throws(() => parseGrade(bad));
});

void test("G7 cannot pass with a missing systemd bus even if Watch goes to loopback", async (t) => {
  const dir = temp(t),
    env = process.env;
  process.env = { ...env, XDG_RUNTIME_DIR: dir };
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  t.after(() => {
    process.env = env;
  });
  const recorder = await startRecorder();
  t.after(() => recorder.close());
  await assert.rejects(proactiveProof(dir, recorder), /systemd proof failed/u);
  assert.ok(recorder.calls.some((c) => c.method === "sendMessage"));
  assert.ok(recorder.calls.some((c) => c.method === "editMessageText"));
});

void test("JSON and Markdown reports have private mode, preserve actual excerpts and redact secrets, URLs and email", (t) => {
  const file = join(temp(t), "evidence.json");
  const privateValue = "fixture-credential";
  const reply = `Real excerpt ${privateValue} https://example.invalid/private private@example.invalid ${BOT}`;
  assert.equal(
    report(
      file,
      [{ id: "G3", passed: true, proof: ["hit@3"], replies: [reply] }],
      [privateValue, BOT],
    ),
    1,
  );
  for (const path of [file, file.replace(/\.json$/u, ".md")]) {
    const contents = readFileSync(path, "utf8");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.match(contents, /Real excerpt/u);
    assert.doesNotMatch(
      contents,
      /fixture-credential|example.invalid|TEST_LOCAL_ONLY/u,
    );
  }
});
