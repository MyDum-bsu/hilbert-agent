import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  bindHandoffPreview,
  fetchFactoryStatus,
  stageHandoff,
  transitionHandoff,
} from "./factory-handoff.ts";

async function listen(t: TestContext, server: Server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const secret = "local-transport-fixture";
async function config(t: TestContext, origin: string) {
  const dir = await mkdtemp(join(tmpdir(), "factory-transport-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "bearer");
  await writeFile(file, secret, { mode: 0o600 });
  return { FACTORY_HANDOFF_URL: origin, FACTORY_HANDOFF_TOKEN_FILE: file };
}

void test("default delivery and broker status connect directly despite process-wide proxy settings", async (t) => {
  let connections = 0;
  const canary = createServer().on("connection", (socket) => {
    connections++;
    socket.destroy(); // Neither proxy requests nor redirected requests are allowed.
  });
  const proxy = await listen(t, canary);
  const draft = {
    target_topic: "index",
    kind: "idea",
    title: "Review",
    summary: "Summary",
    body: "Private draft",
  };
  const requests: unknown[] = [];
  const factory = createServer((req, res) => {
    void text(req).then(
      (body) => {
        requests.push([
          req.method,
          req.url,
          req.headers.authorization,
          req.headers["content-type"],
          body,
        ]);
        if (requests.length === 3)
          res.writeHead(307, { location: proxy + "/redirected" }).end();
        else if (req.method === "GET") res.end('{"queued":2}');
        else res.writeHead(202).end("ignored receipt");
      },
      () => res.destroy(),
    );
  });
  const env = await config(t, await listen(t, factory));
  const dir = dirname(env.FACTORY_HANDOFF_TOKEN_FILE);
  const { token } = await stageHandoff(dir, draft);
  const preview = { chatId: "42", messageId: 71 };
  await bindHandoffPreview(dir, token, preview.chatId, preview.messageId);
  const record = await transitionHandoff(dir, token, "confirmed", preview);
  // Node initializes its global HTTP agents and Fetch dispatcher from the environment at startup.
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from 'node:assert/strict';
    import { deliverConfirmedHandoff, fetchFactoryStatus } from ${JSON.stringify(new URL("./factory-handoff.ts", import.meta.url).href)};
    const deliver = () => deliverConfirmedHandoff(${JSON.stringify(record)});
    assert.deepEqual(await deliver(), { ok: true });
    assert.deepEqual(await fetchFactoryStatus(), {queued:2});
    await assert.rejects(deliver, { message: 'Factory handoff request failed' });
  `,
    ],
    {
      env: {
        ...env,
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        NO_PROXY: "",
        IVA_SCOPE_ROLE: "owner",
        IVA_SCOPE_ID: "owner",
        IVA_SCOPE_VAULT: "/fixture",
        ASSISTANT_VAULT_DIR: "/fixture",
        IVA_USER_ID: "42",
        IVA_CHAT_ID: "42",
        TELEGRAM_ALLOWED_USER_IDS: "42",
      },
    },
  );
  assert.equal(connections, 0);
  const post = [
    "POST",
    "/api/hilbert-handoff",
    `Bearer ${secret}`,
    "application/json",
    JSON.stringify({ ...draft, owner_confirmed: true, idempotency_key: token }),
  ];
  assert.deepEqual(requests, [
    post,
    ["GET", "/api/factory-status", `Bearer ${secret}`, undefined, ""],
    post,
  ]);
});

void test("status accepts loopback ports that Fetch forbids", async (t) => {
  let origin: string | undefined;
  for (const port of [6000, 6666, 6667, 6668, 6669, 6697, 10080]) {
    try {
      origin = await listen(
        t,
        createServer((_req, res) => res.end("{}")),
        port,
      );
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  assert.ok(origin, "No unoccupied Fetch-forbidden loopback port");
  assert.deepEqual(await fetchFactoryStatus(await config(t, origin)), {});
});

void test("status bounds the streamed body even without Content-Length or EOF", async (t) => {
  const factory = createServer((_req, res) => {
    res.write(" ".repeat(4096) + "{");
  });
  const env = await config(t, await listen(t, factory));
  const deadline = new AbortController();
  // No deadline to rescue an unbounded read; the size check itself must close the connection.
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const guard = setTimeout(() => deadline.abort(), 3000);
  try {
    await assert.rejects(fetchFactoryStatus(env), {
      message: "Factory handoff request failed",
    });
    assert.equal(deadline.signal.aborted, false);
  } finally {
    clearTimeout(guard);
  }
});
