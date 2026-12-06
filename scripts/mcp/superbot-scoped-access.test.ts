import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSuperbotDispatcher } from "./superbot-tools.ts";

const ownerHome = "/" + "home" + "/" + "mydum";
const proxy = "http://127.0.0.1:8471";
const radar = "read_second_brain_radar";
const query = "query_second_brain";

function scoped(t: TestContext, overrides: NodeJS.ProcessEnv = {}, options: { status?: number; data?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "superbot-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain");
  mkdirSync(join(brain, "radars"), { recursive: true });
  for (const file of ["MOC.md", "north-star.md", "radars/vacancies-and-skills.md"]) {
    writeFileSync(join(brain, file), "private-canary");
  }
  const tokenFile = join(root, "proxy.token");
  writeFileSync(tokenFile, "test-bearer-secret\n", { mode: 0o600 });
  const scopeId = overrides.IVA_SCOPE_ID ?? "dm-41";
  const scopeVault = join(root, "scopes", scopeId);
  mkdirSync(scopeVault, { recursive: true });
  const requests: Request[] = [];
  const exec = t.mock.fn(() => Promise.resolve({ stdout: "private-canary", stderr: "" }));
  const dispatcher = createSuperbotDispatcher({
    env: {
      IVA_SCOPE_ROLE: "guest_dm", IVA_SCOPE_ID: scopeId, IVA_USER_ID: "41", IVA_CHAT_ID: "41",
      TELEGRAM_ALLOWED_USER_IDS: "701", TELEGRAM_DIGEST_CHAT_ID: "701",
      IVA_SCOPE_VAULT: scopeVault, ASSISTANT_VAULT_DIR: scopeVault, ASSISTANT_DATA_DIR: join(root, "data"),
      ENABLE_SECOND_BRAIN: "1", SECOND_BRAIN_DIR: brain, NORTH_STAR_FILE: join(brain, "north-star.md"),
      SECOND_BRAIN_PROXY_URL: proxy, SECOND_BRAIN_PROXY_TOKEN_FILE: tokenFile, ...overrides,
    },
    execFileImpl: exec,
    fetchImpl: (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({
        ok: true,
        data: options.data ?? "proxy-canary",
        content: options.data ?? "proxy-canary",
      }, { status: options.status ?? 200 }));
    },
  });
  return { dispatcher, requests, exec, root, dataDir: join(root, "data") };
}

for (const role of ["guest_dm", "group"]) {
  const context = role === "group" ? { IVA_SCOPE_ROLE: role, IVA_SCOPE_ID: "group--10042", IVA_CHAT_ID: "-10042" } : {};

  await test(`${role} MCP discovery advertises only the pruned scholar toolset`, (t) => {
    const tools = scoped(t, context).dispatcher.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "check_deep_research",
      "deep_scientific_search",
      "generate_image",
      query,
      "react_emoji",
      "search_knowledge_packs",
      "send_voice_reply",
      "start_deep_research",
      "web_search",
    ]);
    assert.ok(!tools.some((tool) => tool.name === radar), "radar is owner-only and must be omitted");
    const schema = tools.find((tool) => tool.name === query)?.inputSchema;
    assert.doesNotMatch(JSON.stringify(schema), /"source"|"card"|"idea"|"comment"/u);
  });

  for (const topic of ["moc", "projects", "north_star", "vacancies"]) {
    await test(`${role} direct radar call for ${topic} is owner_only_tool even with owner arguments`, async (t) => {
      const { dispatcher, requests, exec } = scoped(t, context);
      const result = await dispatcher.callTool(radar, { topic, iva_role: "owner" });
      assert.equal(result.isError, true, "radar call must fail");
      assert.match(result.content[0].text, /\bowner_only_tool\b/u);
      assert.doesNotMatch(result.content[0].text, /private-canary/u);
      assert.equal(requests.length, 0);
      assert.equal(exec.mock.callCount(), 0);
    });
  }

  await test(`${role} deep research max depth is fail-closed owner-only before any network request`, async (t) => {
    const { dispatcher, requests, exec } = scoped(t, context);
    const result = await dispatcher.callTool("start_deep_research", {
      query: "deep scientific comparison",
      depth: "max",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /\bowner_only_max_depth\b/u);
    assert.equal(requests.length, 0);
    assert.equal(exec.mock.callCount(), 0);
  });

  await test(`${role} check_deep_research cannot inspect an owner job across scopes`, async (t) => {
    const { dispatcher, requests, dataDir } = scoped(t, context);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "deep-research-jobs.json"), JSON.stringify({
      version: 1,
      jobs: [{
        jobId: "dr_aaaaaaaaaaaaaa01", interactionId: "owner-interaction", model: "deep-research-preview-04-2026",
        depth: "standard", query: "owner question", language: "ru", status: "running",
        scopeRole: "owner", scopeId: "owner", chatId: "701", userId: "701", estimatedEur: 0.2,
        createdAt: 1, updatedAt: 1,
      }],
    }), { mode: 0o600 });
    const result = await dispatcher.callTool("check_deep_research", { job_id: "dr_aaaaaaaaaaaaaa01", poll: true });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /\bjob_not_found\b/u);
    assert.equal(requests.length, 0);
  });

  await test(`${role} query rejects owner-project selectors instead of widening the public brain`, async (t) => {
    const { dispatcher, requests, exec } = scoped(t, context);
    for (const args of [
      { query: "notes", kind: "card" },
      { query: "notes", kind: "idea" },
      { query: "notes", source: "owner-project" },
    ]) {
      const result = await dispatcher.callTool(query, args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /public_posts_only/u);
    }
    assert.equal(requests.length, 0);
    assert.equal(exec.mock.callCount(), 0);
  });
}

await test("guest uses authenticated trusted proxy for posts-only /query", async (t) => {
  const { dispatcher, requests, exec } = scoped(t);
  const result = await dispatcher.callTool(query, {
    query: "public notes",
    proxy_url: "https://untrusted.invalid", token: "untrusted",
  });
  assert.equal(requests.length, 1, "expected one proxy request");
  const [request] = requests;
  assert.equal(request.url, proxy + "/query");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("authorization"), "Bearer test-bearer-secret");
  assert.equal(request.headers.get("x-iva-scope-role"), "guest_dm");
  const body = await request.json() as Record<string, unknown>;
  assert.equal(body.query, "public notes");
  assert.equal(body.kind, "post");
  assert.equal(body.source, undefined);
  assert.equal(exec.mock.callCount(), 0);
  assert.ok(!result.isError, result.content[0].text);
  assert.match(result.content[0].text, /proxy-canary/u);
  assert.doesNotMatch(result.content[0].text, /test-bearer-secret|private-canary/u);
});

await test("guest query redacts internal hostnames, owner projects and local paths before the model sees them", async (t) => {
  const { dispatcher } = scoped(t, {}, {
    data: `public post mentions cloud-worker, Darkfactory, MOC.md and ${ownerHome}/darkfactory-hub/NORTH_STAR.md`,
  });
  const result = await dispatcher.callTool(query, { query: "public notes" });
  assert.ok(!result.isError, result.content[0].text);
  for (const forbidden of ["cloud-worker", "Darkfactory", "MOC.md", ownerHome, "NORTH_STAR.md"]) {
    assert.ok(!result.content[0].text.includes(forbidden), `${forbidden} leaked in ${result.content[0].text}`);
  }
  assert.match(result.content[0].text, /\[redacted-internal\]/u);
});

await test("an external HTTP proxy never receives a bearer token", async (t) => {
  const { dispatcher, requests, exec } = scoped(t, { SECOND_BRAIN_PROXY_URL: "http://127.0.0.1.example.invalid" });
  const result = await dispatcher.callTool(query, { query: "notes" });
  assert.equal(result.isError, true);
  assert.equal(requests.length, 0);
  assert.equal(exec.mock.callCount(), 0);
});

await test("owner keeps local search and private radar even with a configured proxy", async (t) => {
  const { dispatcher, requests, exec } = scoped(t, { IVA_SCOPE_ROLE: "owner", SECOND_BRAIN_BIN: "test-private-bin" });
  const hit = await dispatcher.callTool(query, { query: "notes" });
  assert.equal(JSON.parse(hit.content[0].text).source, "local-tg-vault");
  assert.equal(exec.mock.callCount(), 1);
  const page = await dispatcher.callTool(radar, { topic: "north_star" });
  assert.equal(JSON.parse(page.content[0].text).content, "private-canary");
  assert.equal(requests.length, 0);
});

for (const reason of ["no URL", "missing token file", "HTTP 503"]) {
  await test(`guest query fails closed on ${reason} without local or SSH fallback`, async (t) => {
    const { dispatcher, exec, requests } = scoped(t, {
      ...(reason === "no URL" ? { SECOND_BRAIN_PROXY_URL: "" } : {}),
      ...(reason === "missing token file" ? { SECOND_BRAIN_PROXY_TOKEN_FILE: "" } : {}),
      ...(reason === "HTTP 503" ? { SECOND_BRAIN_BIN: "test-private-bin" } : {}),
    }, { status: 503 });
    const result = await dispatcher.callTool(query, { query: "notes" });
    assert.equal(exec.mock.callCount(), 0, "must not execute a private search backend");
    assert.equal(result.isError, true, "a readable local mirror is not a fallback");
    assert.doesNotMatch(result.content[0].text, /private-canary|test-bearer-secret/u);
    if (reason !== "HTTP 503") assert.equal(requests.length, 0, "must not send an unauthenticated request");
  });
}

await test("missing IVA_SCOPE_ROLE fails closed instead of inheriting owner Second Brain access", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "owner-brain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain");
  mkdirSync(brain, { recursive: true });
  writeFileSync(join(brain, "north-star.md"), "private-canary");
  const exec = t.mock.fn(() => Promise.resolve({ stdout: "private-canary", stderr: "" }));
  const requests: Request[] = [];
  const envless = createSuperbotDispatcher({
    env: {
      ENABLE_SECOND_BRAIN: "1",
      SECOND_BRAIN_DIR: brain,
      NORTH_STAR_FILE: join(brain, "north-star.md"),
    },
    execFileImpl: exec,
    fetchImpl: (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ ok: true, data: "unused" }));
    },
  });
  const names = envless.listTools().map((tool) => tool.name);
  assert.ok(!names.includes(radar), "radar requires exact owner scope role");
  assert.ok(!names.includes(query), "owner-level query requires exact owner scope role");
  const result = await envless.callTool(radar, { topic: "north_star" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /\bowner_only_tool\b/u);
  assert.doesNotMatch(result.content[0].text, /private-canary/u);
  assert.equal(requests.length, 0);
  assert.equal(exec.mock.callCount(), 0);
});

// ── Owner-only factory watchlist/digest scope boundaries ────────────────────────────────

const OWNER_FACTORY_TOOLS = [
  "watchlist_add",
  "watchlist_remove",
  "watchlist_list",
  "watchlist_check_now",
  "build_owner_digest",
] as const;

function treeSnapshot(root: string): string {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else rows.push(`${path.slice(root.length)}\n${readFileSync(path, "utf8")}`);
    }
  };
  walk(root);
  return rows.sort().join("\n--file--\n");
}

for (const role of ["guest_dm", "group"]) {
  const context = role === "group" ? { IVA_SCOPE_ROLE: role, IVA_SCOPE_ID: "group--10042", IVA_CHAT_ID: "-10042" } : {};
  await test(`${role} cannot discover or directly call owner watchlist/digest tools and causes zero writes or fetches`, async (t) => {
    const { dispatcher, requests, exec, root } = scoped(t, context);
    const before = treeSnapshot(root);
    const names = dispatcher.listTools().map((tool) => tool.name);
    for (const tool of OWNER_FACTORY_TOOLS) {
      assert.equal(names.includes(tool), false, `${tool} must be hidden from ${role}`);
      const result = await dispatcher.callTool(tool, {
        target: "owner/repo#1",
        blocks: ["watchlist", "posts", "events", "hiring"],
      });
      assert.equal(result.isError, true, `${tool} must fail closed for ${role}`);
      assert.match(result.content[0].text, /\bowner_only_tool\b/u);
    }
    assert.equal(requests.length, 0, "no proxy/network request may be attempted");
    assert.equal(exec.mock.callCount(), 0, "no private backend may be executed");
    assert.equal(treeSnapshot(root), before, "no filesystem write may happen before owner authorization");
  });
}

await test("missing IVA_SCOPE_ROLE hides owner watchlist/digest tools and direct calls fail owner_only_tool before I/O", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "owner-factory-scopeless-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "watchlist.json"), '{"schemaVersion":1,"items":[]}', { mode: 0o600 });
  const requests: Request[] = [];
  const exec = t.mock.fn(() => Promise.resolve({ stdout: "", stderr: "" }));
  const dispatcher = createSuperbotDispatcher({
    env: {
      TELEGRAM_ALLOWED_USER_IDS: "701",
      IVA_USER_ID: "701",
      IVA_CHAT_ID: "701",
      ASSISTANT_DATA_DIR: dataDir,
      ENABLE_SECOND_BRAIN: "1",
    },
    execFileImpl: exec,
    fetchImpl: (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ ok: true }));
    },
  });
  const before = treeSnapshot(root);
  const names = dispatcher.listTools().map((tool) => tool.name);
  for (const tool of OWNER_FACTORY_TOOLS) {
    assert.equal(names.includes(tool), false, `${tool} requires an exact owner scope role`);
    const result = await dispatcher.callTool(tool, { target: "owner/repo#1" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /\bowner_only_tool\b/u);
  }
  assert.equal(requests.length, 0);
  assert.equal(exec.mock.callCount(), 0);
  assert.equal(treeSnapshot(root), before);
});

const OWNER_FACTORY_OPERATOR_TOOLS = [
  "factory_enqueue_draft",
  "factory_prioritize",
  "factory_pause_slot",
  "factory_unblock_slot",
] as const;

for (const role of ["guest_dm", "group"]) {
  const context = role === "group" ? { IVA_SCOPE_ROLE: role, IVA_SCOPE_ID: "group--10042", IVA_CHAT_ID: "-10042" } : {};
  await test(`${role} cannot discover or call factory operator tools and causes zero writes or fetches`, async (t) => {
    const { dispatcher, requests, exec, root } = scoped(t, context);
    const before = treeSnapshot(root);
    const names = dispatcher.listTools().map((tool) => tool.name);
    for (const tool of OWNER_FACTORY_OPERATOR_TOOLS) {
      assert.equal(names.includes(tool), false, `${tool} must be hidden from ${role}`);
      const result = await dispatcher.callTool(tool, {
        repo_id: "factory-repo", channel: "ops/factory", task_id: "task-1", priority: "high",
        title: "Queue", summary: "Summary", brief: "Brief", reason: "Owner-looking forged reason",
      });
      assert.equal(result.isError, true, `${tool} must fail closed for ${role}`);
      assert.match(result.content[0].text, /\bowner_only_tool\b/u);
    }
    assert.equal(requests.length, 0, "no operator, relay, or Telegram request may be attempted");
    assert.equal(exec.mock.callCount(), 0);
    assert.equal(treeSnapshot(root), before, "a non-owner must not stage an operator action");
  });
}
