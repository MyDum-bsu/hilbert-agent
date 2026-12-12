/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Replay SessionTurn.tla findings against the real core. F11 and F12 are
// regression tests. The other tests document remaining differences from Eve.
// Run with node --test docs/state-machines/findings/session-turn.repro.test.ts
import "../../../scripts/lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "eve/client";
import { startIvaServer } from "eve/core/server";

type FixtureOptions = {
  mode: "stop" | "fatal" | "slow";
  maxSteps?: number;
  throwingInstruction?: "throw" | "reject";
};
type Ev = { type: string; data?: Record<string, unknown> };

// Start the local server with an in-process test model.
async function startFixture(opts: FixtureOptions) {
  const appDir = mkdtempSync(join(tmpdir(), "iva-session-turn-repro-"));
  for (const dir of ["channels", "tools", "instructions"]) {
    mkdirSync(join(appDir, "agent", dir), { recursive: true });
  }
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(appDir, "node_modules"),
  );
  const bearer = "session-turn-repro";
  writeFileSync(
    join(appDir, "agent", "tools", "noop.ts"),
    `import { z } from "zod";
import { defineTool } from "eve/tools";
export default defineTool({
  description: "noop",
  inputSchema: z.object({}),
  async execute() { return { ok: true }; },
});
`,
  );
  writeFileSync(
    join(appDir, "agent", "agent.ts"),
    `import { writeFileSync } from "node:fs";
const mode = ${JSON.stringify(opts.mode)};
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
  });
}
function textStream(text) {
  return new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "t" });
    c.enqueue({ type: "text-delta", id: "t", delta: text });
    c.enqueue({ type: "text-end", id: "t" });
    c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
    c.close();
  } });
}
let calls = 0;
const model = {
  specificationVersion: "v3", provider: "test", modelId: "repro-model", supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(o) {
    const n = calls++;
    // F2 uses a terminal error. Recoverable failures now park the session.
    if (mode === "fatal") {
      await sleep(20, o?.abortSignal);
      throw Object.assign(new Error("invalid prompt"), { statusCode: 400 });
    }
    if (mode === "slow") {
      writeFileSync(${JSON.stringify(join(appDir, "data", "started"))}, "1");
      await sleep(15_000, o?.abortSignal);
    }
    return { stream: textStream("answer " + n) };
  },
};
export default { model, limits: { maxStepsPerTurn: ${String(opts.maxSteps ?? 10)} } };
`,
  );
  // Mirror the Telegram channel with send, reset and a session.waiting handler.
  writeFileSync(
    join(appDir, "agent", "channels", "chat.ts"),
    `import { writeFileSync } from "node:fs";
import { defineChannel } from "eve/channels";
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [
    { method: "POST", path: "/repro/send", async handler(req, args) {
        const s = await args.from("chat-1").send((await req.json()).message);
        return Response.json({ sessionId: s.id });
    } },
    { method: "POST", path: "/repro/reset", async handler(_req, args) {
        return Response.json(await args.from("chat-1").reset());
    } },
  ],
  events: { "session.waiting": () => {
    setImmediate(() => writeFileSync(${JSON.stringify(join(appDir, "data", "settled"))}, "1"));
  } },
});
`,
  );
  if (opts.throwingInstruction) {
    // Fail exactly once before there is a model or a broker grant.
    writeFileSync(
      join(appDir, "agent", "instructions", "boom.ts"),
      `import { defineDynamic } from "eve/instructions";
let calls = 0;
export default defineDynamic({ events: { "turn.started": () => {
  if (calls++ === 0) {
    const err = new Error("sensitive-setup-fixture");
    if (${JSON.stringify(opts.throwingInstruction)} === "reject") return Promise.reject(err);
    throw err;
  }
  return null;
} } });
`,
    );
  }
  writeFileSync(
    join(appDir, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer ${bearer}"
    ? { authenticator: "repro", attributes: {} } : null,
});
`,
  );
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  const dataDir = join(appDir, "data");
  process.env.ASSISTANT_DATA_DIR = dataDir;
  process.env.IVA_HEALTH_PROBE = "1";
  const srv = await startIvaServer({
    rootDir: appDir,
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${String(srv.port)}`;
  return {
    base,
    bearer,
    dataDir,
    client: new Client({ host: base, auth: { bearer } }),
    close: async () => {
      await srv.close();
      if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
      else process.env.ASSISTANT_DATA_DIR = prevData;
      if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
      else process.env.IVA_HEALTH_PROBE = prevProbe;
      rmSync(appDir, { recursive: true, force: true });
    },
  };
}

async function waitForMarker(fx: Fixture, name: string) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(join(fx.dataDir, name))) {
    assert.ok(Date.now() < deadline, `missing ${name} marker`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function drain(stream: AsyncIterable<Ev>): Promise<Ev[]> {
  const out: Ev[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

type Fixture = Awaited<ReturnType<typeof startFixture>>;

async function snapshot(
  fx: Fixture,
  sessionId: string,
): Promise<{ events: Ev[]; status: string }> {
  const res = await fetch(`${fx.base}/eve/v1/session/${sessionId}/snapshot`, {
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${fx.bearer}` },
  });
  return (await res.json()) as { events: Ev[]; status: string };
}

const types = (evs: readonly Ev[]) => evs.map((e) => e.type);
const data = (e: Ev | undefined): Record<string, unknown> => e?.data ?? {};

test("F1 F3: terminal model failure gives turn.failed + session.failed without step.failed, and the session runs the next turn", async () => {
  const fx = await startFixture({ mode: "fatal" });
  try {
    const created = await fx.client.sessions.create({ message: "turn 1" });
    const first = await drain(created.response);
    // F1. The old event stream included step.failed before turn.failed.
    assert.ok(
      !types(first).includes("step.failed"),
      JSON.stringify(types(first)),
    );
    assert.deepEqual(types(first).slice(-2), ["turn.failed", "session.failed"]);
    // F3. The session accepts and executes a turn after session.failed.
    const again = await created.session.send("turn 2");
    const second = await drain(again);
    const failedAt = types(second).indexOf("session.failed");
    const startedAfter = types(second).lastIndexOf("turn.started");
    assert.ok(
      failedAt >= 0 && startedAfter > failedAt,
      JSON.stringify(types(second)),
    );
  } finally {
    await fx.close();
  }
});

test("F6 F7 F8: no session.started, no message.received, turn_0 carries sequence 1", async () => {
  const fx = await startFixture({ mode: "stop" });
  try {
    const created = await fx.client.sessions.create({ message: "hi" });
    const evs = await drain(created.response);
    assert.equal(types(evs)[0], "turn.started"); // F6
    assert.ok(!types(evs).includes("session.started")); // F6
    assert.ok(!types(evs).includes("message.received")); // F7
    const started = evs[0];
    assert.equal(data(started).turnId, "turn_0"); // F8
    assert.equal(data(started).sequence, 1); // F8
  } finally {
    await fx.close();
  }
});

test("F9: the stream of the second send replays the first turn", async () => {
  const fx = await startFixture({ mode: "stop" });
  try {
    const created = await fx.client.sessions.create({ message: "turn 1" });
    await drain(created.response);
    const second = await created.session.send("turn 2");
    const evs = await drain(second);
    const turnIds = new Set(evs.map((e) => data(e).turnId).filter(Boolean));
    assert.deepEqual([...turnIds].sort(), ["turn_0", "turn_1"]);
    assert.equal(types(evs).filter((t) => t === "session.waiting").length, 2);
  } finally {
    await fx.close();
  }
});

test("F10: cancel of a live turn answers cancelling, not accepted", async () => {
  const fx = await startFixture({ mode: "slow" });
  try {
    const created = await fx.client.sessions.create({ message: "slow" });
    await waitForMarker(fx, "started");
    const res = await fetch(
      `${fx.base}/eve/v1/session/${created.response.sessionId}/cancel`,
      {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bearer ${fx.bearer}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    const body = (await res.json()) as { status: string };
    // F10 records the public cancellation response.
    assert.equal(body.status, "cancelling");
    await drain(created.response);
  } finally {
    await fx.close();
  }
});

for (const throwingInstruction of ["throw", "reject"] as const) {
  test(
    `F11: setup ${throwingInstruction} closes its own turn and keeps the next turn usable`,
    { timeout: 20_000 },
    async (t) => {
      const logs: string[] = [];
      t.mock.method(console, "error", (...args: unknown[]) =>
        logs.push(args.map(String).join(" ")),
      );
      const fx = await startFixture({ mode: "stop", throwingInstruction });
      try {
        const created = await fx.client.sessions.create({ message: "hi" });
        const first = await drain(created.response);
        const snap = await snapshot(fx, created.response.sessionId);
        assert.deepEqual(types(first), [
          "turn.started",
          "turn.failed",
          "session.waiting",
        ]);
        assert.ok(first.every((event) => data(event).turnId === "turn_0"));
        assert.equal(data(first[1]).code, "TURN_SETUP_FAILED");
        assert.equal(data(first[1]).recoverable, true);
        assert.equal(snap.status, "idle");
        assert.deepEqual(types(snap.events), types(first));
        assert.doesNotMatch(
          JSON.stringify({ first, snap, logs }),
          /sensitive-setup-fixture/u,
        );
        const next = (await drain(await created.session.send("turn 2"))).filter(
          (event) => data(event).turnId === "turn_1",
        );
        assert.equal(next[0]?.type, "turn.started");
        assert.deepEqual(types(next).slice(-2), [
          "turn.completed",
          "session.waiting",
        ]);
        assert.equal(data(next.at(-2)).output, "answer 0");
      } finally {
        await fx.close();
      }
    },
  );
}

test("F12: reset during a model call keeps the file deleted after the channel epilogue", async () => {
  const fx = await startFixture({ mode: "slow" });
  try {
    const post = (path: string, body: object) =>
      fetch(`${fx.base}${path}`, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then(
        (r) => r.json() as Promise<{ sessionId: string; status: string }>,
      );
    const { sessionId } = await post("/repro/send", { message: "slow" });
    await waitForMarker(fx, "started");
    const file = join(fx.dataDir, "sessions", `${sessionId}.json`);
    assert.ok(existsSync(file), "the running turn has a durable session");
    assert.equal((await post("/repro/reset", {})).status, "reset");
    assert.equal(existsSync(file), false);
    await waitForMarker(fx, "settled");
    assert.equal(
      existsSync(file),
      false,
      "a late save must never resurrect a reset session",
    );
  } finally {
    await fx.close();
  }
});
