import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs, {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { format } from "node:util";
import type { Draft, Handoff, transitionHandoff } from "./factory-handoff.ts";

type Decision = Parameters<typeof transitionHandoff>[2];
const preview = { chatId: "1234", messageId: 42 };

const source = new URL("./factory-handoff.ts", import.meta.url);
const draft: Draft = {
  target_topic: "index",
  kind: "spec_draft",
  title: "Refresh the index",
  summary: "Document the new fields.",
  body: "List the fields in storage order.",
};

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "factory-handoff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Import in independent processes, then release both from the same parent barrier.
function contender(t: TestContext, dir: string, token: string, next: Decision) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    const [url, dir, token, next, pin] = process.argv.slice(1);
    const { transitionHandoff } = await import(url);
    process.stdout.write('ready');
    for await (const _ of process.stdin) break;
    try {
      const record = await transitionHandoff(dir, token, next, JSON.parse(pin));
      process.exitCode = record.state === next && record.token === token ? 0 : 2;
    } catch { process.exitCode = 1; }
  `,
      source.href,
      dir,
      token,
      next,
      JSON.stringify(preview),
    ],
    { stdio: ["pipe", "pipe", "inherit"], timeout: 8000 },
  );
  t.after(() => {
    child.kill();
  });
  const closed = once(child, "close").then(([code]) => code as number | null);
  const ready = Promise.race([
    once(child.stdout, "data").then(([chunk]) =>
      assert.equal(String(chunk), "ready"),
    ),
    closed.then((code) => {
      throw new Error(`contender exited before barrier: ${code}`);
    }),
  ]);
  return { ready, go: () => child.stdin.end("go"), closed };
}

void test("factory handoff store and loopback client", async (t) => {
  assert.ok(
    existsSync(source),
    "missing planned module: agent/lib/factory-handoff.ts",
  );
  const api = await import("./factory-handoff.ts");
  const bindCard = (dir: string, token: string) =>
    api.bindHandoffPreview(dir, token, preview.chatId, preview.messageId);

  await t.test(
    "only the exact pending token can make one terminal transition; updates replace a private JSON snapshot",
    async (t) => {
      const tokens = new Set<string>();
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      for (const [i, kind] of (
        ["idea", "spec_draft", "context_note", "cto_brief"] as const
      ).entries()) {
        const next = i % 2 === 0 ? "confirmed" : "canceled";
        const dir = await tempDir(t);
        const file = join(dir, "pending-handoffs.json");
        const snapshot = join(dir, "previous");
        const input = { ...draft, kind };
        const pending = await api.stageHandoff(dir, input);
        assert.match(pending.token, /^hf_[0-9a-f]{32}$/);
        assert.ok(!tokens.has(pending.token));
        tokens.add(pending.token);
        assert.deepEqual(pending, {
          token: pending.token,
          draft: input,
          state: "pending",
          expiresAt: Date.now() + 15 * 60_000,
          payloadSha256: pending.payloadSha256,
        });
        assert.equal((await stat(file)).mode & 0o7777, 0o600);
        await bindCard(dir, pending.token);
        const before = await readFile(file, "utf8");
        const staged = JSON.stringify(JSON.parse(before));
        assert.ok(staged.includes(JSON.stringify(pending.token)));
        assert.ok(staged.includes('"pending"'));
        await link(file, snapshot);
        await assert.rejects(() =>
          api.transitionHandoff(
            dir,
            `hf_${randomBytes(16).toString("hex")}`,
            next,
            preview,
          ),
        );
        t.mock.timers.setTime(pending.expiresAt - 1);
        await assert.rejects(() =>
          api.transitionHandoff(dir, `sub/../${pending.token}`, next, preview),
        );
        const record = await api.transitionHandoff(
          dir,
          pending.token,
          next,
          preview,
        );
        assert.deepEqual(record, { ...pending, preview, state: next });
        assert.equal(
          await readFile(snapshot, "utf8"),
          before,
          "old inode was modified in place",
        );
        assert.equal((await stat(file)).mode & 0o7777, 0o600);
        const after = JSON.stringify(JSON.parse(await readFile(file, "utf8")));
        assert.ok(after.includes(JSON.stringify(next)));
        for (const replay of ["confirmed", "canceled"] as const) {
          await assert.rejects(() =>
            api.transitionHandoff(dir, pending.token, replay, preview),
          );
        }
      }
    },
  );

  await t.test(
    "staging redacts secret-shaped content in every draft field and binds the exact payload SHA-256",
    async (t) => {
      const dir = await tempDir(t);
      const secret = ["s", "k-", "factorysecret", "1234567890", "abcdef"].join(
        "",
      );
      const input = {
        ...draft,
        title: `title with ${secret}`,
        summary: `summary with ${secret}`,
        body: `body with ${secret}`,
        source_refs: [`ref with ${secret}`],
      };
      const pending = await api.stageHandoff(dir, input);
      const serialized = JSON.stringify(pending.draft);
      assert.ok(!serialized.includes(secret));
      assert.ok(serialized.includes("[REDACTED_SECRET]"));
      const canonicalPayload = JSON.stringify({
        target_topic: pending.draft.target_topic,
        kind: pending.draft.kind,
        title: pending.draft.title,
        summary: pending.draft.summary,
        body: pending.draft.body,
        source_refs: pending.draft.source_refs,
        owner_confirmed: true,
        idempotency_key: pending.token,
      });
      assert.equal(
        (pending as { readonly payloadSha256?: string }).payloadSha256,
        createHash("sha256").update(canonicalPayload, "utf8").digest("hex"),
      );
    },
  );

  await t.test(
    "a lock whose recorded holder PID is dead is reclaimed without using its age",
    async (t) => {
      const dir = await tempDir(t);
      const child = spawn(process.execPath, ["-e", "process.exitCode = 0"], {
        stdio: "ignore",
      });
      await once(child, "close");
      assert.ok(child.pid !== undefined && child.pid > 0);
      const lock = join(dir, "pending-handoffs.json.lock");
      await writeFile(lock, JSON.stringify({ pid: child.pid }), {
        mode: 0o600,
      });
      await utimes(lock, new Date(0), new Date(0));
      const pending = await api.stageHandoff(dir, draft);
      assert.equal(pending.state, "pending");
      assert.ok(!existsSync(lock));
    },
  );

  await t.test(
    "a live holder PID is never reclaimed, however old the lock is",
    async (t) => {
      const dir = await tempDir(t);
      const lock = join(dir, "pending-handoffs.json.lock");
      await writeFile(lock, JSON.stringify({ pid: process.pid }), {
        mode: 0o600,
      });
      await utimes(lock, new Date(0), new Date(0));
      await assert.rejects(() => api.stageHandoff(dir, draft), /busy/);
      assert.ok(existsSync(lock));
    },
  );

  await t.test(
    "a payload SHA-256 mismatch blocks both confirmation and delivery",
    async (t) => {
      const dir = await tempDir(t);
      const pending = await api.stageHandoff(dir, draft);
      await bindCard(dir, pending.token);
      const file = join(dir, "pending-handoffs.json");
      const rows = JSON.parse(await readFile(file, "utf8")) as Array<
        Record<string, unknown>
      >;
      (rows[0].draft as Record<string, unknown>).body = "tampered body";
      await writeFile(file, JSON.stringify(rows));
      await assert.rejects(() =>
        api.transitionHandoff(dir, pending.token, "confirmed", preview),
      );
      const network = t.mock.fn(() =>
        Promise.resolve(Response.json({ ok: true })),
      );
      const forged = {
        ...pending,
        state: "confirmed",
        preview,
        draft: { ...pending.draft, body: "delivery was tampered" },
      } as Handoff<"confirmed">;
      await assert.rejects(() =>
        api.deliverConfirmedHandoff(forged, {}, network),
      );
      assert.equal(network.mock.callCount(), 0);
    },
  );

  await t.test(
    "first use creates the missing data directory and a private snapshot",
    async (t) => {
      const dir = join(await tempDir(t), "new", "data");
      const pending = await api.stageHandoff(dir, draft);
      const file = join(dir, "pending-handoffs.json");
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [pending]);
      assert.equal((await stat(file)).mode & 0o7777, 0o600);
    },
  );

  await t.test(
    "an unbound draft can be cleaned up but cannot be confirmed",
    async (t) => {
      const dir = await tempDir(t);
      const { token } = await api.stageHandoff(dir, draft);
      await assert.rejects(api.transitionHandoff(dir, token, "confirmed"));
      for (const next of ["confirmed", "canceled"] as const) {
        await assert.rejects(api.transitionHandoff(dir, token, next, preview));
      }
      assert.equal(
        (await api.transitionHandoff(dir, token, "canceled")).state,
        "canceled",
      );
    },
  );

  await t.test(
    "confirmation requires the actual bound chat and message",
    async (t) => {
      const dir = await tempDir(t);
      const { token } = await api.stageHandoff(dir, draft);
      await bindCard(dir, token);
      await assert.rejects(api.transitionHandoff(dir, token, "confirmed"));
      for (const next of ["confirmed", "canceled"] as const) {
        for (const wrong of [
          { ...preview, chatId: "5678" },
          { ...preview, messageId: 43 },
        ]) {
          await assert.rejects(api.transitionHandoff(dir, token, next, wrong));
        }
      }
      assert.equal(
        (await api.transitionHandoff(dir, token, "confirmed", preview)).state,
        "confirmed",
      );
    },
  );

  await t.test("even an old lock is never taken over", async (t) => {
    const dir = await tempDir(t);
    const pending = await api.stageHandoff(dir, draft);
    const file = join(dir, "pending-handoffs.json");
    const bound = await bindCard(dir, pending.token);
    const lock = `${file}.lock`;
    for (const legacyDirectory of [false, true]) {
      if (legacyDirectory) await mkdir(lock);
      else await writeFile(lock, "", { flag: "wx" });
      await utimes(lock, new Date(0), new Date(0));
      await assert.rejects(
        () => api.transitionHandoff(dir, pending.token, "confirmed", preview),
        /busy/,
      );
      assert.ok(existsSync(lock));
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [bound]);
      await rm(lock, { recursive: true });
    }
  });

  await t.test(
    "corrupt snapshots and filesystem failures reject without exposing drafts or paths",
    async (t) => {
      const dir = await tempDir(t);
      const file = join(dir, "pending-handoffs.json");
      const unavailable = {
        name: "Error",
        message: "Handoff store unavailable",
      };
      for (const contents of [
        draft.body,
        JSON.stringify([{ [draft.body]: true }]),
      ]) {
        await writeFile(file, contents);
        await assert.rejects(() => api.stageHandoff(dir, draft), unavailable);
        assert.equal(await readFile(file, "utf8"), contents);
      }
      await assert.rejects(
        () => api.stageHandoff(join(file, "data"), draft),
        unavailable,
      );
    },
  );

  await t.test(
    "a failed atomic publish never grants a confirmed handoff",
    async (t) => {
      const dir = await tempDir(t);
      const pending = await api.stageHandoff(dir, draft);
      const file = join(dir, "pending-handoffs.json");
      const bound = await bindCard(dir, pending.token);
      const rename = t.mock.method(fs, "rename", () =>
        Promise.reject(new Error(`Cannot publish ${file}`)),
      );
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          () => api.transitionHandoff(dir, pending.token, "confirmed", preview),
          {
            name: "Error",
            message: "Handoff store unavailable",
          },
        );
        assert.equal(rename.mock.callCount(), 1);
        assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [bound]);
      } finally {
        rename.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );

  await t.test(
    "confirm and cancel in separate processes have exactly one winner",
    async (t) => {
      const dir = await tempDir(t);
      const { token } = await api.stageHandoff(dir, draft);
      await bindCard(dir, token);
      const workers = (["confirmed", "canceled"] as const).map((s) =>
        contender(t, dir, token, s),
      );
      await Promise.all(workers.map((w) => w.ready));
      for (const w of workers) w.go();
      assert.deepEqual(
        (await Promise.all(workers.map((w) => w.closed))).sort(),
        [0, 1],
      );
      await assert.rejects(() =>
        api.transitionHandoff(dir, token, "confirmed", preview),
      );
    },
  );

  await t.test(
    "expiry is enforced at the deadline without waiting on a cleanup job",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      for (const next of ["confirmed", "canceled"] as const) {
        const dir = await tempDir(t);
        const pending = await api.stageHandoff(dir, draft);
        await bindCard(dir, pending.token);
        t.mock.timers.setTime(pending.expiresAt);
        await assert.rejects(() =>
          api.transitionHandoff(dir, pending.token, next, preview),
        );
        const stored: unknown = JSON.parse(
          await readFile(join(dir, "pending-handoffs.json"), "utf8"),
        );
        assert.ok(JSON.stringify(stored).includes('"expired"'));
      }
    },
  );

  async function client(t: TestContext) {
    const dir = await tempDir(t);
    const file = join(dir, "token");
    const rotate = async () => {
      const secret = randomBytes(32).toString("hex");
      await writeFile(file, secret + "\n", { mode: 0o600 });
      return secret;
    };
    const secret = await rotate();
    const env = {
      FACTORY_HANDOFF_URL: "http://127.0.0.1:9187",
      FACTORY_HANDOFF_TOKEN_FILE: file,
    };
    const input = { ...draft, source_refs: ["notes/index"] };
    const pending = await api.stageHandoff(dir, input);
    assert.deepEqual(pending.draft, input);
    await bindCard(dir, pending.token);
    const confirmed = await api.transitionHandoff(
      dir,
      pending.token,
      "confirmed",
      preview,
    );
    const deliver = (f: typeof fetch) =>
      api.deliverConfirmedHandoff(confirmed, env, f);
    const status = (f: typeof fetch) => api.fetchFactoryStatus(env, f);
    return { env, file, secret, rotate, input, confirmed, deliver, status };
  }

  await t.test("only bound confirmed rows can send a request", async (t) => {
    const { env, confirmed } = await client(t);
    const network = t.mock.fn(() =>
      Promise.resolve(Response.json({ ok: true })),
    );
    const unbound = { ...confirmed };
    delete unbound.preview;
    await assert.rejects(api.deliverConfirmedHandoff(unbound, env, network));
    for (const state of ["pending", "canceled", "expired"] as const) {
      const invalid = {
        ...confirmed,
        state,
      } as unknown as Handoff<"confirmed">;
      await assert.rejects(() =>
        api.deliverConfirmedHandoff(invalid, env, network),
      );
    }
    assert.equal(network.mock.callCount(), 0);
  });

  await t.test(
    "fixed IPv4 and IPv6 routes use the current bearer and confirmed payload",
    async (t) => {
      const c = await client(t);
      for (const origin of [
        c.env.FACTORY_HANDOFF_URL,
        "http://[::1]:9187",
        "http://127.0.0.1:80",
        "http://[::1]:42317",
        "http://127.0.0.1:1",
        "http://[::1]:65535",
      ]) {
        c.env.FACTORY_HANDOFF_URL = origin;
        const requests: Request[] = [];
        const network: typeof fetch = (input, init) => {
          requests.push(new Request(input, init));
          return Promise.resolve(Response.json({ ok: true }));
        };
        const postSecret = await c.rotate();
        await c.deliver(network);
        const getSecret = await c.rotate();
        assert.deepEqual(await c.status(network), { ok: true });
        assert.deepEqual(
          requests.map((r) => [r.method, r.url]),
          [
            ["POST", new URL("/api/hilbert-handoff", origin).href],
            ["GET", new URL("/api/factory-status", origin).href],
          ],
        );
        assert.deepEqual(await requests[0].json(), {
          ...c.input,
          owner_confirmed: true,
          idempotency_key: c.confirmed.token,
        });
        for (const [i, r] of requests.entries()) {
          const expected = i === 0 ? postSecret : getSecret;
          assert.ok(
            r.headers.get("authorization") === `Bearer ${expected}`,
            "wrong bearer",
          );
          assert.equal(r.redirect, "error");
        }
      }
    },
  );

  await t.test(
    "invalid endpoint or token file fails before fetch",
    async (t) => {
      const c = await client(t);
      const network = t.mock.fn(() =>
        Promise.resolve(Response.json({ ok: true })),
      );
      const denied = async () => {
        for (const send of [c.deliver, c.status])
          await assert.rejects(() => send(network));
        assert.equal(network.mock.callCount(), 0);
      };
      const origin = c.env.FACTORY_HANDOFF_URL;
      const loopbackHex = Buffer.from([127, 0, 0, 1]).toString("hex");
      for (const url of [
        "https://127.0.0.1:9187",
        "http://localhost:9187",
        "http://127.1:9187",
        "http://outside.invalid:9187",
        "http://user:pass@127.0.0.1:9187",
        "http://127.0.0.1",
        "http://127.0.0.1:0",
        "http://[::1]:65536",
        "http://127.0.0.1:+80",
        "http://127.0.0.1:8e1",
        `http://0x${loopbackHex}:80`,
        origin + "\n",
        origin + "/",
        origin + "/other",
        origin + "?route=other",
        origin + "#other",
      ]) {
        c.env.FACTORY_HANDOFF_URL = url;
        await denied();
      }
      c.env.FACTORY_HANDOFF_URL = origin;
      for (const mode of [0o644, 0o400, 0o700]) {
        await chmod(c.file, mode);
        await denied();
      }
      await rm(c.file);
      await denied();
    },
  );

  await t.test(
    "redirect, HTTP and network errors reject without exposing the bearer",
    async (t) => {
      const c = await client(t);
      const logs: string[] = [];
      for (const method of ["debug", "log", "info", "warn", "error"] as const) {
        t.mock.method(console, method, (...args: unknown[]) =>
          logs.push(format(...args)),
        );
      }
      for (const send of [c.deliver, c.status]) {
        await send(() => Promise.resolve(Response.json({ ok: true })));
        const redirect = t.mock.fn(() =>
          Promise.resolve(Response.redirect("https://outside.invalid/", 307)),
        );
        await assert.rejects(() => send(redirect));
        assert.equal(redirect.mock.callCount(), 1);
      }
      // An HTTP 200 is still untrusted, even when an echo is JSON-escaped.
      const escaped = `\\u${c.secret.charCodeAt(0).toString(16).padStart(4, "0")}${c.secret.slice(1)}`;
      for (const json of [
        `{"nested":[{"auth":"Bearer ${escaped}"}]}`,
        `{"${escaped}":true}`,
      ]) {
        await assert.rejects(
          () => c.status(() => Promise.resolve(new Response(json))),
          {
            name: "Error",
            message: "Factory handoff request failed",
          },
        );
      }
      for (const respond of [
        () => Promise.resolve(new Response(c.secret, { status: 503 })),
        () => Promise.reject(new Error(`upstream echoed ${c.secret}`)),
      ]) {
        for (const send of [c.deliver, c.status]) {
          const result = send(respond);
          await result.catch((err: unknown) => {
            assert.ok(
              !format(err).includes(c.secret),
              "bearer exposed in error",
            );
          });
          await assert.rejects(result, {
            name: "Error",
            message: "Factory handoff request failed",
          });
        }
      }
      assert.ok(!logs.some((line) => line.includes(c.secret)), "bearer logged");
    },
  );

  await t.test("in-flight POST aborts at 5s and GET at 3s", async (t) => {
    const c = await client(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // Node's native AbortSignal.timeout bypasses mock timers. Put it on the
    // same clock as implementations that use a timer and an AbortController.
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    for (const [send, ms] of [
      [c.deliver, 5000],
      [c.status, 3000],
    ] as const) {
      let started!: (signal: AbortSignal) => void;
      const fetching = new Promise<AbortSignal>((resolve) => {
        started = resolve;
      });
      const result = send((input, init) => {
        const { signal } = new Request(input, init);
        started(signal);
        return new Promise((_resolve, reject) =>
          signal.addEventListener(
            "abort",
            () => reject(signal.reason as Error),
            {
              once: true,
            },
          ),
        );
      });
      const signal = await Promise.race([
        fetching,
        result.then(() => {
          throw new Error("completed without fetch");
        }),
      ]);
      t.mock.timers.tick(ms - 1);
      assert.equal(signal.aborted, false);
      t.mock.timers.tick(1);
      assert.equal(signal.aborted, true);
      await assert.rejects(result);
    }
  });
});

void test("factory operator actions are signed, single-use, red-stopped and loopback-only", async (t) => {
  const api = await import("./factory-handoff.ts");
  assert.equal(
    typeof api.stageOperatorAction,
    "function",
    "operator staging API is missing",
  );
  assert.equal(
    typeof api.assertAllowedOperatorAction,
    "function",
    "operator red-stop validator is missing",
  );
  assert.equal(api.OPERATOR_ACTION_TTL_MS, 15 * 60_000);

  const ownerChatId = preview.chatId;
  const enqueue = {
    repo_id: "factory-repo",
    channel: "ops/factory",
    title: "Queue a bounded draft",
    summary: "Ask the factory to prepare one draft.",
    brief: "Use the normal drafting lane.",
    priority: "high",
    needs: ["task-1", "task:2"],
  } as const;
  const canonicalPayload = (action: string, params: unknown, token: string) =>
    JSON.stringify({
      action,
      params,
      owner_confirmed: true,
      idempotency_key: token,
    });
  const payloadHash = (action: string, params: unknown, token: string) =>
    createHash("sha256")
      .update(canonicalPayload(action, params, token), "utf8")
      .digest("hex");

  await t.test(
    "staging validates, redacts, signs and persists a private pending action without delivery",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const dir = await tempDir(t);
      const secret = ["s", "k-", "operatorsecret", "1234567890", "abcdef"].join(
        "",
      );
      const input = {
        ...enqueue,
        title: `${enqueue.title} ${secret}`,
        brief: `${enqueue.brief}\n${secret}`,
      };
      const staged = await api.stageOperatorAction(
        dir,
        "enqueue_draft",
        input,
        ownerChatId,
      );
      assert.match(staged.token, /^fa_[0-9a-f]{32}$/u);
      assert.equal(staged.action, "enqueue_draft");
      assert.equal(staged.ownerChatId, ownerChatId);
      assert.equal(staged.state, "pending");
      assert.equal(staged.expiresAt, Date.now() + 15 * 60_000);
      assert.ok(!JSON.stringify(staged.params).includes(secret));
      assert.ok(JSON.stringify(staged.params).includes("[REDACTED_SECRET]"));
      assert.equal(
        staged.payloadSha256,
        payloadHash("enqueue_draft", staged.params, staged.token),
      );
      const key = await readFile(join(dir, "factory-action-hmac.key"));
      assert.equal(key.length, 32);
      assert.equal(
        (await stat(join(dir, "factory-action-hmac.key"))).mode & 0o7777,
        0o600,
      );
      const expectedSignature = createHmac("sha256", key)
        .update(
          `${staged.token}:${staged.expiresAt}:${staged.payloadSha256}:${ownerChatId}`,
          "utf8",
        )
        .digest("hex");
      assert.equal(staged.signature, expectedSignature);
      assert.equal(
        (await stat(join(dir, "pending-factory-actions.json"))).mode & 0o7777,
        0o600,
      );
      const stored = JSON.parse(
        await readFile(join(dir, "pending-factory-actions.json"), "utf8"),
      ) as unknown[];
      assert.equal(stored.length, 1);
      assert.ok(!JSON.stringify(stored).includes(secret));
    },
  );

  await t.test(
    "schema boundaries and every hard red-stop fail closed before staging",
    async (t) => {
      const dir = await tempDir(t);
      for (const bad of [
        { ...enqueue, repo_id: "Bad" },
        { ...enqueue, channel: "ops/../factory" },
        { ...enqueue, channel: "ops/factory/" },
        { ...enqueue, title: " " },
        { ...enqueue, needs: Array.from({ length: 9 }, (_, i) => `task-${i}`) },
        { ...enqueue, extra: true },
      ]) {
        await assert.rejects(
          api.stageOperatorAction(dir, "enqueue_draft", bad, ownerChatId),
        );
      }
      assert.equal(
        await readFile(join(dir, "pending-factory-actions.json"), "utf8").catch(
          () => "missing",
        ),
        "missing",
      );

      const forbidden = [
        "git push",
        "force-push",
        "push --force",
        "push -f",
        "rm -rf",
        "rm -fr",
        "git reset --hard",
        "git clean -fd",
        "git branch -D",
        "drop table",
        "delete from",
        "truncate table",
        "shred ",
        "allowTestDeletion",
        "skip_review",
        "disable_l1",
        "disable_l2",
        "disable_review",
        "override_gate",
        "relax_scope_fence",
        "policy.json",
        "darkfactory-dispatcher",
        "systemctl restart",
        "systemctl stop",
        ".env",
        "token_file",
        "credentials.toml",
        "authorized_keys",
        "FACTORY_HANDOFF_TOKEN_FILE",
        ".env.example",
        "git\npush",
        "systemctl   stop",
        "push -f.",
      ];
      for (const text of forbidden) {
        const params = {
          repo_id: "factory-repo",
          reason: `ordinary words ${text} ordinary words`,
        };
        assert.throws(
          () => api.assertAllowedOperatorAction("pause_slot", params),
          { message: "operator_action_forbidden" },
          text,
        );
        await assert.rejects(
          api.stageOperatorAction(dir, "pause_slot", params, ownerChatId),
          { message: "operator_action_forbidden" },
          text,
        );
      }
      assert.throws(
        () => api.assertAllowedOperatorAction("delete_factory", enqueue),
        { message: "operator_action_forbidden" },
      );
    },
  );

  await t.test(
    "preview binding, confirmation, expiry and replay are atomic and single-use",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const dir = await tempDir(t);
      const staged = await api.stageOperatorAction(
        dir,
        "prioritize",
        {
          repo_id: "factory-repo",
          task_id: "task-42",
          priority: "high",
          reason: "Owner asked for the urgent lane.",
        },
        ownerChatId,
      );
      await assert.rejects(
        api.bindOperatorActionPreview(
          dir,
          staged.token,
          "9999",
          preview.messageId,
        ),
      );
      await api.bindOperatorActionPreview(
        dir,
        staged.token,
        ownerChatId,
        preview.messageId,
      );
      await assert.rejects(
        api.bindOperatorActionPreview(
          dir,
          staged.token,
          ownerChatId,
          preview.messageId + 1,
        ),
      );
      await assert.rejects(
        api.transitionOperatorAction(dir, staged.token, "confirmed", {
          ...preview,
          messageId: preview.messageId + 1,
        }),
      );
      const confirmed = await api.transitionOperatorAction(
        dir,
        staged.token,
        "confirmed",
        preview,
      );
      assert.equal(confirmed.state, "confirmed");
      for (const next of ["confirmed", "canceled"] as const) {
        await assert.rejects(
          api.transitionOperatorAction(dir, staged.token, next, preview),
        );
      }

      const canceledStage = await api.stageOperatorAction(
        dir,
        "pause_slot",
        {
          repo_id: "factory-repo",
          reason: "Pause while the owner reviews the queue.",
        },
        ownerChatId,
      );
      await api.bindOperatorActionPreview(
        dir,
        canceledStage.token,
        ownerChatId,
        preview.messageId,
      );
      assert.equal(
        (
          await api.transitionOperatorAction(
            dir,
            canceledStage.token,
            "canceled",
            preview,
          )
        ).state,
        "canceled",
      );

      const expiring = await api.stageOperatorAction(
        dir,
        "unblock_slot",
        {
          repo_id: "factory-repo",
          task_id: "task-42",
          reason: "The blocker is cleared.",
        },
        ownerChatId,
      );
      await api.bindOperatorActionPreview(
        dir,
        expiring.token,
        ownerChatId,
        preview.messageId,
      );
      t.mock.timers.setTime(expiring.expiresAt);
      await assert.rejects(
        api.transitionOperatorAction(dir, expiring.token, "confirmed", preview),
      );
      assert.match(
        await readFile(join(dir, "pending-factory-actions.json"), "utf8"),
        /"expired"/u,
      );
    },
  );

  await t.test(
    "tampering with params, payload hash, preview or signature cannot be confirmed",
    async (t) => {
      const dir = await tempDir(t);
      const staged = await api.stageOperatorAction(
        dir,
        "pause_slot",
        {
          repo_id: "factory-repo",
          reason: "Pause for review.",
        },
        ownerChatId,
      );
      await api.bindOperatorActionPreview(
        dir,
        staged.token,
        ownerChatId,
        preview.messageId,
      );
      const file = join(dir, "pending-factory-actions.json");
      const original = await readFile(file, "utf8");
      for (const mutate of [
        (row: Record<string, unknown>) => {
          (row.params as Record<string, unknown>).reason = "git push";
        },
        (row: Record<string, unknown>) => {
          row.payloadSha256 = "0".repeat(64);
        },
        (row: Record<string, unknown>) => {
          row.signature = "0".repeat(64);
        },
        (row: Record<string, unknown>) => {
          (row.preview as Record<string, unknown>).messageId =
            preview.messageId + 1;
        },
      ]) {
        const rows = JSON.parse(original) as Array<Record<string, unknown>>;
        mutate(rows[0]);
        await writeFile(file, JSON.stringify(rows), { mode: 0o600 });
        await assert.rejects(
          api.transitionOperatorAction(dir, staged.token, "confirmed", preview),
        );
      }
      await writeFile(file, original, { mode: 0o600 });
      assert.equal(
        (
          await api.transitionOperatorAction(
            dir,
            staged.token,
            "confirmed",
            preview,
          )
        ).state,
        "confirmed",
      );
    },
  );

  await t.test(
    "confirmed delivery posts exactly the signed operator payload to literal loopback",
    async (t) => {
      const dir = await tempDir(t);
      const tokenFile = join(dir, "factory-token");
      const bearer = "operator-test-bearer";
      await writeFile(tokenFile, `${bearer}\n`, { mode: 0o600 });
      const staged = await api.stageOperatorAction(
        dir,
        "enqueue_draft",
        enqueue,
        ownerChatId,
      );
      await api.bindOperatorActionPreview(
        dir,
        staged.token,
        ownerChatId,
        preview.messageId,
      );
      const confirmed = await api.transitionOperatorAction(
        dir,
        staged.token,
        "confirmed",
        preview,
      );
      const env = {
        FACTORY_HANDOFF_URL: "http://127.0.0.1:18741",
        FACTORY_HANDOFF_TOKEN_FILE: tokenFile,
      };
      const requests: Request[] = [];
      const network: typeof fetch = (input, init) => {
        requests.push(new Request(input, init));
        return Promise.resolve(Response.json({ ok: true }));
      };
      await api.deliverConfirmedOperatorAction(confirmed, env, network);
      assert.equal(requests.length, 1);
      const request = requests[0];
      assert.equal(request.method, "POST");
      assert.equal(
        request.url,
        "http://127.0.0.1:18741/api/factory-operator-action",
      );
      assert.equal(request.redirect, "error");
      assert.equal(request.headers.get("authorization"), `Bearer ${bearer}`);
      assert.deepEqual(await request.json(), {
        action: "enqueue_draft",
        params: enqueue,
        owner_confirmed: true,
        idempotency_key: staged.token,
        payload_sha256: staged.payloadSha256,
      });

      for (const badUrl of [
        "https://127.0.0.1:18741",
        "http://localhost:18741",
        "http://" + [10, 0, 0, 8].join(".") + ":18741",
      ]) {
        await assert.rejects(
          api.deliverConfirmedOperatorAction(
            confirmed,
            { ...env, FACTORY_HANDOFF_URL: badUrl },
            network,
          ),
        );
      }
      assert.equal(
        requests.length,
        1,
        "non-loopback origins must not produce a request",
      );

      const unavailable: typeof fetch = () =>
        Promise.resolve(new Response("missing", { status: 404 }));
      await assert.rejects(
        api.deliverConfirmedOperatorAction(confirmed, env, unavailable),
        { message: "Factory operator endpoint unavailable" },
      );

      const forbiddenParams = {
        ...enqueue,
        brief: "please rm -rf the checkout",
      };
      const forged = {
        ...confirmed,
        params: forbiddenParams,
        payloadSha256: payloadHash(
          "enqueue_draft",
          forbiddenParams,
          staged.token,
        ),
      } as unknown as typeof confirmed;
      const forbiddenNetwork = (() => {
        assert.fail("forbidden operator action reached transport");
      }) as typeof fetch;
      await assert.rejects(
        api.deliverConfirmedOperatorAction(forged, env, forbiddenNetwork),
        { message: "operator_action_forbidden" },
      );
    },
  );
});
