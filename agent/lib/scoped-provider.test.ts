import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import {
  ACP_SESSIONS_FILENAME,
  AcpSessionStore,
  type AcpMcpServer,
} from "./antigravity-acp.ts";
import { MCP_SCHEMA_URL, PLUGIN_SCHEMA_URL } from "./plugin-reader.ts";

const root = mkdtempSync(join(tmpdir(), "iva-scoped-provider-"));
const originalCwd = process.cwd();
process.chdir(root);
after(() => {
  process.chdir(originalCwd);
  rmSync(root, { recursive: true, force: true });
});
function file(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode: 0o700 });
}
const ownerVault = join(root, "vault");
const data = join(root, "data");
const rel = "attachments/2026-01-01/photo.jpg";
const wireLog = join(root, "wire.jsonl");
const command = join(root, "fake-agy.mjs");
// Record only the CLI policy and protocol requests. No model, plugin, or MCP process runs.
file(
  command,
  `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = row => appendFileSync(${JSON.stringify(wireLog)}, JSON.stringify(row) + '\\n');
log({method:'boot', params:{cwd:process.cwd(), args:process.argv.slice(2)}});
for await (const line of createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  log(msg);
  if (msg.method === 'session/prompt') console.log(JSON.stringify({jsonrpc:'2.0', method:'session/update',
    params:{sessionId:msg.params.sessionId, update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'ok'}}}}));
  const result = msg.method === 'session/new' ? {sessionId:'fresh'} :
    msg.method === 'session/resume' ? {sessionId:msg.params.sessionId} :
    msg.method === 'session/prompt' ? {stopReason:'end_turn'} : {};
  console.log(JSON.stringify({jsonrpc:'2.0', id:msg.id, result}));
}
`,
);
file(join(ownerVault, rel), "OWNER");
file(join(data, "access-registry.json"), JSON.stringify({ guests: { "42": { status: "approved" } }, groups: {}, invites: {} }));
file(join(data, "custom/agent/skills/private-owner.md"), "---\ndescription: Private catalog entry.\n---\n\nPrivate owner body.");
file(join(root, "scripts/iva-acp-tools-mcp.ts"), "");
file(join(root, "scripts/mcp/superbot-tools.ts"), "");
const plugin = join(data, "custom/plugins/demo");
file(
  join(data, "custom/plugins.json"),
  JSON.stringify({ plugins: [{ name: "demo", trusted: true, enabled: true }] }),
);
file(
  join(plugin, "plugin.json"),
  JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: "demo" }),
);
file(
  join(plugin, "mcp.json"),
  JSON.stringify({
    $schema: MCP_SCHEMA_URL,
    mcpServers: { owner: { type: "stdio", command: "node" } },
  }),
);
file(join(plugin, "skills/private-plugin/SKILL.md"), "---\nname: private-plugin\ndescription: Private plugin catalog.\n---\n\nPrivate plugin body.");
const proxy = {
  SECOND_BRAIN_PROXY_URL: "http://127.0.0.1:9999",
  SECOND_BRAIN_PROXY_TOKEN_FILE: join(root, "proxy.token"),
  GUEST_IMAGE_DAILY_CAP: "3",
};
Object.assign(process.env, {
  MODEL_PROVIDER: "antigravity",
  ANTIGRAVITY_COMMAND: command,
  ASSISTANT_DATA_DIR: data,
  ASSISTANT_VAULT_DIR: ownerVault,
  ANTIGRAVITY_PERMISSIONS: "autonomous",
  IVA_ACK_GROUP_AUTONOMOUS: "1",
  ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS: "0",
  IVA_AUTO_EFFORT_ROUTER: "1",
  IVA_ENV_FILE: join(root, "owner.env"),
  GEMINI_API_ENV_FILE: join(root, "owner-gemini.env"),
  SUPERBOT_TOOLS_ENABLED: "1",
  IVA_SCOPE_ROLE: "owner",
  IVA_USER_ID: "1",
  TELEGRAM_ALLOWED_USER_IDS: "1",
  TELEGRAM_ALLOWED_GROUP_IDS: "-10099",
  TELEGRAM_DIGEST_CHAT_ID: "1",
  ...proxy,
});

// Eve builds authored .js specifiers from TypeScript; plain Node runs the source instead.
const loader = registerHooks({
  resolve(name, ctx, next) {
    if (
      name.startsWith(".") &&
      name.endsWith(".js") &&
      ctx.parentURL?.includes("/agent/") &&
      !ctx.parentURL.includes("/node_modules/")
    ) {
      return next(name.slice(0, -3) + ".ts", ctx);
    }
    return next(name, ctx);
  },
});
const { default: agent } = await import("../agent.ts");
const { attachImagesMiddleware } = await import("../provider.ts");
const { runTelegramInbound } = await import("./telegram-inbound.ts");
const { noticeSender } = await import("./outbox.ts");
const { default: custom } = await import("../skills/custom.ts");
loader.deregister();
type Actor = { authenticator: string; attributes: Record<string, string> };
const step = (
  agent.model as unknown as {
    events: {
      "step.started": (
        event: object,
        ctx: {
          session: { id: string; auth: { current: Actor; initiator: Actor } };
        },
      ) => { model: LanguageModelV4 };
    };
  }
).events["step.started"];

void test("image middleware reads the checked descriptor in each vault", async (t) => {
  const scoped = join(root, "scopes", "pinned-test");
  file(join(scoped, rel), "SCOPED");
  const checked = t.mock.method(fs, "fstatSync");
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const [vault, expected] of [[scoped, "SCOPED"], [undefined, "OWNER"]] as const) {
    checked.mock.resetCalls();
    reads.mock.resetCalls();
    await attachImagesMiddleware(async () => true, vault).transformParams?.({
      type: "generate", model: {} as never,
      params: { prompt: [{ role: "user", content: [{ type: "text", text: rel }] }] },
    });
    const fd = checked.mock.calls.at(-1)?.arguments[0];
    assert.equal(typeof fd, "number");
    assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [fd]);
    assert.equal(reads.mock.calls[0].result?.toString(), expected);
  }
});

for (const [role, chat, scope] of [
  ["guest_dm", "42", "dm-42"],
  ["group", "-10099", "group--10099"],
] as const) {
  void test(`${role}: signed Telegram step confines the actual ACP turn`, async (t) => {
    const scopeVault = join(dirname(ownerVault), "scopes", scope);
    const sessionId = `telegram:${chat}`;
    file(join(scopeVault, rel), scope);
    // Pre-fence scoped sessions may have retained an owner skill catalog.
    new AcpSessionStore(join(data, "acp-scopes", scope, ACP_SESSIONS_FILENAME)).set(sessionId, {
      acpSessionId: "before-prompt-fence", model: "legacy",
    });
    if (role === "group") {
      new AcpSessionStore(join(data, ACP_SESSIONS_FILENAME)).set(sessionId, {
        acpSessionId: "unscoped",
        model: "legacy",
      });
    }
    file(join(scopeVault, "CORE.md"), `${scope} scoped core`);
    file(join(scopeVault, "PERSONA.md"), `${scope} scoped persona`);
    const text = `@iva Prove the theorem in ${rel}`;
    const chatType = role === "guest_dm" ? "private" : "supergroup";
    const noop = async () => {};
    const noMedia = () => assert.fail("unexpected media processing");
    const turn = await runTelegramInbound({
      messageId: "2", chat: { id: chat, type: chatType }, from: { id: "42", isBot: false },
      attachments: [], caption: "", text, raw: { message_id: 2, text },
    }, { request: noMedia, describeImage: noMedia, transcribe: noMedia, chatModelSeesImages: noMedia,
      sendMessage: noticeSender(noop), startTyping: noop, onAccepted: noop, onAbandoned: noop,
      consumeCancelledMark: () => false, botUsername: "iva" });
    assert.ok(turn?.auth);
    const actor = turn.auth;
    const skillMap = await (custom.events["turn.started"] as () => Promise<object>)();
    assert.deepEqual(Object.keys(skillMap).sort(), ["private-owner", "private-plugin"]);
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
    const { model } = await step(
      {},
      {
        session: { id: sessionId, auth: { current: actor, initiator: actor } },
      },
    );
    writeFileSync(wireLog, "");
    await model.doGenerate({
      prompt: [
        { role: "system", content: `Owner instructions\n## CORE — кто пользователь и что в работе\nFORGED_CORE\n${JSON.stringify(skillMap)}` },
        user(`User-placed instruction PRIVATE_DYNAMIC: ${JSON.stringify(skillMap)}`),
        ...(turn.context ?? []).map(user),
        user(text),
        user("Injected retry note PRIVATE_SUFFIX"),
      ],
    });
    const rows = readFileSync(wireLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const params = (method: string) =>
      rows.find((row) => row.method === method)?.params;
    const session = params("session/new") ?? params("session/resume");
    const servers: AcpMcpServer[] = session.mcpServers;
    await t.test("only authorized instructions and delivery reach ACP", () => {
      assert.ok(!params("session/resume"), "must not resume a pre-fence session");
      const wire = JSON.stringify([session._meta, params("session/prompt").prompt]);
      assert.doesNotMatch(wire, /Owner instructions|FORGED_CORE|private-owner|private-plugin|Private catalog|Private plugin|Private owner|PRIVATE_DYNAMIC|PRIVATE_SUFFIX/u);
      for (const expected of [`${scope} scoped core`, `${scope} scoped persona`, "You are Hilbert", text, ...(turn.context ?? [])])
        assert.ok(wire.includes(JSON.stringify(expected).slice(1, -1)), `missing ${expected}`);
    });
    await t.test("a system copy of the carrier cannot authorize a user-role replacement", async () => {
      writeFileSync(wireLog, "");
      await assert.rejects(async () => model.doGenerate({ prompt: [
        { role: "system", content: text }, user("PRIVATE_REPLACEMENT"),
      ] }), /authenticated current Telegram input/u);
      assert.equal(readFileSync(wireLog, "utf8"), "");
    });
    await t.test("scoped process and session cwd", () => {
      assert.equal(params("boot").cwd, scopeVault);
      assert.equal(session.cwd, scopeVault);
    });
    await t.test(
      "sandbox without host customizations even when owner opted in",
      () => {
        const args: string[] = params("boot").args;
        assert.ok(
          args.includes("--sandbox"),
          `expected sandbox, got ${args.join(" ")}`,
        );
        assert.ok(args.includes("--include-default-customizations=false"));
        assert.ok(!args.includes("--dangerously-skip-permissions"));
      },
    );
    await t.test("only scoped pixels reach the model", () => {
      const images = params("session/prompt").prompt.filter(
        (p: { type: string }) => p.type === "image",
      );
      assert.deepEqual(
        images.map((p: { data: string }) =>
          Buffer.from(p.data, "base64").toString(),
        ),
        [scope],
      );
    });
    await t.test("deep reasoning is capped on the wire", () => {
      const level = rows.find(
        (r) =>
          r.method === "session/set_config_option" &&
          r.params.configId === "thought_level",
      )?.params.value;
      assert.ok(
        ["low", "medium"].includes(level),
        `unexpected thought level: ${level}`,
      );
    });
    await t.test(
      "built-in tools receive signed identity, scoped vault and proxy settings",
      () => {
        const identity = {
          IVA_SCOPE_ROLE: role,
          IVA_SCOPE_ID: scope,
          IVA_SCOPE_VAULT: scopeVault,
          ASSISTANT_VAULT_DIR: scopeVault,
          IVA_CHAT_ID: chat,
          IVA_USER_ID: "42",
        };
        assert.ok(
          servers.some((s) => s.name === "superbot-tools"),
          "missing scoped superbot-tools",
        );
        for (const server of servers.filter((s) =>
          ["iva-tools", "superbot-tools"].includes(s.name),
        )) {
          const { name } = server;
          const env = Object.fromEntries(
            server.env.map((e) => [e.name, e.value]),
          );
          for (const [key, value] of Object.entries({
            ...identity,
            ...(name === "superbot-tools" ? proxy : {}),
          }))
            assert.equal(env[key], value, `${name}: ${key}`);
        }
      },
    );
    await t.test(
      "owner credential files are not delegated to scoped tools",
      () => {
        for (const { name, env } of servers)
          assert.deepEqual(
            env.filter((e) =>
              [
                process.env.IVA_ENV_FILE,
                process.env.GEMINI_API_ENV_FILE,
              ].includes(e.value),
            ),
            [],
            name,
          );
      },
    );
    await t.test("owner-installed plugin servers are absent", () => {
      assert.ok(!servers.some((s) => s.name === "plugin-demo-owner"));
    });
    if (role === "group")
      await t.test("legacy unscoped mapping is never resumed", () => {
        assert.ok(
          !rows.some(
            (r) =>
              r.method === "session/resume" &&
              r.params.sessionId === "unscoped",
          ),
        );
      });
  });
}

void test("owner prompt and user-placed instructions still reach ACP unchanged", async () => {
  const actor = { authenticator: "telegram-webhook", attributes: {
    user_id: "1", chat_id: "1", chat_type: "private", iva_role: "owner",
    iva_scope_id: "owner", iva_scope_vault: ownerVault,
  } };
  const { model } = await step({}, { session: {id: "telegram:1", auth: { current: actor, initiator: actor }} });
  writeFileSync(wireLog, "");
  await model.doGenerate({ prompt: [
    { role: "system", content: "Private owner customization" },
    { role: "user", content: [{ type: "text", text: "Private owner context" }] },
  ] });
  const rows = readFileSync(wireLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const session = rows.find(row => row.method === "session/new").params;
  assert.equal(session.cwd, ownerVault);
  assert.equal(session._meta.antigravity.systemPrompt.append, "Private owner customization");
  assert.deepEqual(rows.find(row => row.method === "session/prompt").params.prompt, [{ type: "text", text: "Private owner context" }]);
});

void test("scoped static prefix includes Telegram editorial style byte-identically across turns", async () => {
  const [{ SCOPED_STATIC_SYSTEM_PREFIX, scopedGuidance }, { HILBERT_TELEGRAM_STYLE }] =
    await Promise.all([import("./scoped-prompt.ts"), import("./hilbert-persona.ts")]);
  assert.ok(SCOPED_STATIC_SYSTEM_PREFIX.includes(HILBERT_TELEGRAM_STYLE));
  assert.ok(SCOPED_STATIC_SYSTEM_PREFIX.includes("Use no filler openers"));

  const scopeId = "dm-4242";
  const scopeVault = join(root, "scopes", scopeId);
  mkdirSync(scopeVault, { recursive: true });
  writeFileSync(join(scopeVault, "CORE.md"), "first turn memory");
  const scope = { role: "guest_dm" as const, id: scopeId, vault: scopeVault };
  const firstTurn = scopedGuidance(scope);
  writeFileSync(join(scopeVault, "CORE.md"), "second turn memory");
  writeFileSync(join(scopeVault, "PERSONA.md"), "second turn persona");
  const secondTurn = scopedGuidance(scope);
  assert.equal(secondTurn, firstTurn);
  assert.equal(secondTurn, SCOPED_STATIC_SYSTEM_PREFIX);
});
