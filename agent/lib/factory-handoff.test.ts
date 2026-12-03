import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { format } from "node:util";

type Draft = {
  target_topic: string;
  kind: "idea" | "spec_draft" | "context_note" | "cto_brief";
  title: string;
  summary: string;
  body: string;
  source_refs?: string[];
};
type Decision = "confirmed" | "canceled";
type Handoff<S extends Decision | "pending" | "expired"> = {
  token: string;
  state: S;
  draft: Draft;
  expiresAt: number; // Unix milliseconds; exclusive
};
interface FactoryHandoff {
  stageHandoff(dir: string, draft: Draft): Promise<Handoff<"pending">>;
  transitionHandoff<S extends Decision>(
    dir: string,
    token: string,
    next: S,
  ): Promise<Handoff<S>>;
  deliverConfirmedHandoff(
    record: Handoff<"confirmed">,
    env?: NodeJS.ProcessEnv,
    fetchImpl?: typeof fetch,
  ): Promise<unknown>;
  fetchFactoryStatus(
    env?: NodeJS.ProcessEnv,
    fetchImpl?: typeof fetch,
  ): Promise<unknown>;
}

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
    const [url, dir, token, next] = process.argv.slice(1);
    const { transitionHandoff } = await import(url);
    process.stdout.write('ready');
    for await (const _ of process.stdin) break;
    try {
      const record = await transitionHandoff(dir, token, next);
      process.exitCode = record.state === next && record.token === token ? 0 : 2;
    } catch { process.exitCode = 1; }
  `,
      source.href,
      dir,
      token,
      next,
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
  const api: FactoryHandoff = await import(source.href);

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
        });
        assert.equal((await stat(file)).mode & 0o7777, 0o600);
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
          ),
        );
        t.mock.timers.setTime(pending.expiresAt - 1);
        await assert.rejects(() =>
          api.transitionHandoff(dir, `sub/../${pending.token}`, next),
        );
        const record = await api.transitionHandoff(dir, pending.token, next);
        assert.deepEqual(record, { ...pending, state: next });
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
            api.transitionHandoff(dir, pending.token, replay),
          );
        }
      }
    },
  );

  await t.test(
    "confirm and cancel in separate processes have exactly one winner",
    async (t) => {
      const dir = await tempDir(t);
      const { token } = await api.stageHandoff(dir, draft);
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
        api.transitionHandoff(dir, token, "confirmed"),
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
        t.mock.timers.setTime(pending.expiresAt);
        await assert.rejects(() =>
          api.transitionHandoff(dir, pending.token, next),
        );
        const stored = JSON.parse(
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
    const confirmed = await api.transitionHandoff(
      dir,
      pending.token,
      "confirmed",
    );
    const deliver = (f: typeof fetch) =>
      api.deliverConfirmedHandoff(confirmed, env, f);
    const status = (f: typeof fetch) => api.fetchFactoryStatus(env, f);
    return { env, file, secret, rotate, input, confirmed, deliver, status };
  }

  await t.test("non-confirmed states cannot send a request", async (t) => {
    const { env, confirmed } = await client(t);
    const network = t.mock.fn(async () => Response.json({ ok: true }));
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
      for (const origin of [c.env.FACTORY_HANDOFF_URL, "http://[::1]:9187"]) {
        c.env.FACTORY_HANDOFF_URL = origin;
        const requests: Request[] = [];
        const network: typeof fetch = async (input, init) => {
          requests.push(new Request(input, init));
          return Response.json({ ok: true });
        };
        const postSecret = await c.rotate();
        await c.deliver(network);
        const getSecret = await c.rotate();
        assert.deepEqual(await c.status(network), { ok: true });
        assert.deepEqual(
          requests.map((r) => [r.method, r.url]),
          [
            ["POST", `${origin}/api/hilbert-handoff`],
            ["GET", `${origin}/api/factory-status`],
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
          assert.notEqual(r.redirect, "follow");
        }
      }
    },
  );

  await t.test(
    "invalid endpoint or token file fails before fetch",
    async (t) => {
      const c = await client(t);
      const network = t.mock.fn(async () => Response.json({ ok: true }));
      const denied = async () => {
        for (const send of [c.deliver, c.status])
          await assert.rejects(() => send(network));
        assert.equal(network.mock.callCount(), 0);
      };
      const origin = c.env.FACTORY_HANDOFF_URL;
      for (const url of [
        "https://127.0.0.1:9187",
        "http://localhost:9187",
        "http://127.1:9187",
        "http://outside.invalid:9187",
        "http://user:pass@127.0.0.1:9187",
        "http://127.0.0.1",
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
        await send(async () => Response.json({ ok: true }));
        const redirect = t.mock.fn(async () =>
          Response.redirect("https://outside.invalid/", 307),
        );
        await assert.rejects(() => send(redirect));
        assert.equal(redirect.mock.callCount(), 1);
      }
      for (const respond of [
        () => new Response(c.secret, { status: 503 }),
        () => {
          throw new Error(`upstream echoed ${c.secret}`);
        },
      ]) {
        for (const send of [c.deliver, c.status]) {
          await assert.rejects(
            () => send(async () => respond()),
            (err: unknown) => {
              assert.ok(
                !format(err).includes(c.secret),
                "bearer exposed in error",
              );
              return true;
            },
          );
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
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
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
