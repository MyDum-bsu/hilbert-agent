import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { activeBrokerStorage } from "eve/core/tool-loop";
import {
  lockedAcpLaunch,
  lockedAcpServers,
  lockedAcpVault,
  mayAllowBrokerCall,
} from "#lib/locked-acp.ts";
import { makeTextModel, readVaultImage, attachVaultImages } from "#provider.ts";

void test("Landlock rejects cross-scope and ambient code grants before spawn", (t) => {
  const root = mkdtempSync("/tmp/iva-acp-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const owner = join(root, "vault");
  const guest = join(root, "scopes", "dm-22");
  mkdirSync(owner);
  mkdirSync(guest, { recursive: true });
  const env = {
    ASSISTANT_VAULT_DIR: owner,
    ASSISTANT_DATA_DIR: join(root, "state"),
  };
  const scope = { role: "guest_dm", id: "dm-22", vault: guest } as const;
  assert.equal(lockedAcpVault({ scope }, env, root), guest);
  for (const key of ["HILBERT_PORTFOLIO_FILE", "SECOND_BRAIN_MCP_TOKEN_FILE"]) {
    assert.throws(() =>
      lockedAcpVault(
        { scope },
        { ...env, [key]: join(root, "scopes", "acp-dm-22", "private") },
        root,
      ),
    );
  }
  assert.throws(() => lockedAcpVault({ scope, cwd: owner }, env, root));
  assert.throws(() =>
    lockedAcpVault({ scope: { ...scope, role: "owner" } }, env, root),
  );
  assert.throws(() =>
    lockedAcpVault({ scope }, { ...env, ASSISTANT_DATA_DIR: guest }, root),
  );
  assert.throws(() =>
    lockedAcpVault(
      { scope },
      { ...env, SECOND_BRAIN_MCP_TOKEN_FILE: join(guest, "credential") },
      root,
    ),
  );
  symlinkSync(guest, join(root, "alias"));
  assert.throws(() =>
    lockedAcpVault({}, { ASSISTANT_VAULT_DIR: join(root, "alias") }, root),
  );
  assert.throws(() =>
    lockedAcpLaunch({ scope, command: join(guest, "agy") }, env),
  );
  assert.throws(
    () => lockedAcpLaunch({ scope }, { ...env, IVA_ROOT: root }),
    /installed Hilbert release/u,
  );
  assert.deepEqual(lockedAcpServers(), []);
  assert.ok(
    mayAllowBrokerCall({
      toolCall: { kind: "other", name: "mcp_iva-tools_todo" },
    }),
  );
  for (const call of [
    { kind: "execute", name: "mcp_iva-tools_todo" },
    { kind: "other", title: "mcp_iva-tools_todo" },
    { kind: "other", name: "mcp_other_todo" },
  ]) {
    assert.ok(!mayAllowBrokerCall({ toolCall: call }));
  }
  assert.throws(
    () =>
      makeTextModel({
        scope: { ...scope, images: [], userId: "22", chatId: "22" },
        provider: "custom",
        chatModelSeesImages: () => Promise.resolve(true),
      }),
    /confined/u,
  );
});

void test("only inbound image references can load bytes and only through the verified scope", (t) => {
  const vault = mkdtempSync("/tmp/iva-attachments-");
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const rel = "attachments/2026-01-01/photo.png";
  const other = "attachments/2026-01-01/other.png";
  mkdirSync(join(vault, "attachments", "2026-01-01"), { recursive: true });
  writeFileSync(join(vault, rel), "ok");
  symlinkSync(join(vault, rel), join(vault, other));
  assert.throws(() => readVaultImage(other, vault));
  const read: string[] = [];
  const prompt = attachVaultImages(
    [{ role: "user", content: [{ type: "text", text: other + " " + rel }] }],
    {
      allowed: [rel],
      readImage: (file) => {
        read.push(file);
        return readVaultImage(file, vault);
      },
    },
  );
  assert.deepEqual(read, [rel]);
  assert.equal(prompt[0].content.length, 2);
  linkSync(join(vault, rel), join(vault, "alias"));
  assert.throws(() => readVaultImage(rel, vault));
});

async function requestPayload(req: IncomingMessage) {
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += String(chunk);
  return JSON.parse(body) as Record<string, unknown>;
}

void test(
  "real Landlock runs the single-file MCP bridge from a noexec-compatible workspace",
  { timeout: 15_000 },
  async (t) => {
    const root = mkdtempSync("/tmp/iva-broker-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "vault"));
    mkdirSync(join(root, "scopes"), { mode: 0o700 });
    const path = "scripts/iva-broker-stdio.ts";
    copyFileSync(path, join(root, path));
    const token = "x".repeat(32);
    const requests: string[] = [];
    const server = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer " + token) {
        res.writeHead(401).end();
        return;
      }
      requests.push(req.url ?? "");
      void requestPayload(req).then((body) => {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(
            body.compact
              ? {
                  tools: [
                    {
                      name: "todo",
                      description: "test",
                      inputSchema: { type: "object" },
                    },
                  ],
                }
              : { output: body.name },
          ),
        );
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const grant = {
      brokerUrl: "http://127.0.0.1:" + String(address.port),
      brokerToken: token,
      sessionId: "s",
      turnId: "t",
      compactionEpoch: 0,
    };
    const servers = activeBrokerStorage.run(grant, () =>
      lockedAcpServers(root),
    );
    assert.equal(servers.length, 1);
    assert.deepEqual(
      servers[0].env.map((e) => e.name),
      ["IVA_BROKER_URL", "IVA_BROKER_TOKEN"],
    );
    assert.throws(() =>
      activeBrokerStorage.run(
        { ...grant, brokerUrl: "https://example.invalid" },
        () => lockedAcpServers(root),
      ),
    );
    const child = spawn(
      "scripts/landlock/hilbert-landlock",
      [
        "--acp-vault",
        join(root, "vault"),
        "--ro",
        join(root, path),
        "--",
        servers[0].command,
        ...servers[0].args,
      ],
      {
        env: Object.fromEntries(servers[0].env.map((e) => [e.name, e.value])),
        signal: t.signal,
      },
    );
    let output = "",
      errors = "";
    child.stdout.on("data", (b: Buffer) => (output += b.toString()));
    child.stderr.on("data", (b: Buffer) => (errors += b.toString()));
    child.stdin.end(
      ["initialize", "tools/list", "tools/call"]
        .map((method, id) =>
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            params: { name: "todo", arguments: {} },
          }),
        )
        .join("\n") + "\n",
    );
    await once(child, "close");
    const status = child.exitCode;
    assert.equal(status, 0, errors);
    assert.deepEqual(requests.sort(), [
      "/iva/v1/broker/tools/call",
      "/iva/v1/broker/tools/list",
    ]);
    assert.equal(output.trim().split("\n").length, 3);
    assert.match(output, /"serverInfo"/u);
    assert.match(output, /"text":"todo"/u);
    assert.ok(!output.includes(token));
  },
);

void test("file delivery cannot leave a private vault via a link or an absolute path", async (t) => {
  const { readScopeDeliveryFile } = await import("../agent/tools/send_file.ts");
  const dir = mkdtempSync("/tmp/iva-file-delivery-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = join(dir, "vault");
  mkdirSync(vault);
  writeFileSync(join(dir, "outside"), "private");
  writeFileSync(join(vault, "report.txt"), "public");
  symlinkSync(dir, join(vault, "link"));
  linkSync(join(dir, "outside"), join(vault, "alias"));
  for (const path of [
    join(dir, "outside"),
    "../outside",
    "link/outside",
    "alias",
    ".env",
  ]) {
    const out = await readScopeDeliveryFile(path, vault, 100);
    assert.ok("ok" in out && !out.ok);
  }
  const result = await readScopeDeliveryFile("report.txt", vault, 100);
  assert.ok("data" in result && result.data.toString() === "public");
  const file = join(vault, "changing.bin");
  const size = 1024 * 1024;
  writeFileSync(file, Buffer.alloc(size, 42));
  const inFlight = readScopeDeliveryFile("changing.bin", vault, size);
  // The descriptor was pinned before the first asynchronous read.
  writeFileSync(file, "different");
  const changed = await inFlight;
  assert.ok("ok" in changed && !changed.ok);
  const abort = await readScopeDeliveryFile(
    "changing.bin",
    vault,
    size,
    AbortSignal.abort(),
  );
  assert.ok("ok" in abort && !abort.ok);
});

void test("the Hilbert runtime admits only reviewed conversational models", () => {
  const create = (model: string) =>
    makeTextModel({
      provider: "antigravity",
      model,
      env: { HILBERT_ENABLED: "1" },
      chatModelSeesImages: () => Promise.resolve(true),
    });
  for (const model of [
    "",
    "stale-alias",
    "gemini-4-neon-unreviewed",
    "gemini-4-neon\nalias",
  ])
    assert.throws(() => create(model), /unapproved Hilbert/i);
  for (const model of ["gemini-4-neon", "gemini-4-neon-medium"])
    assert.doesNotThrow(() => create(model));
});
