import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AuthPrincipal, SessionAuthContext } from "eve";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import { ToolBroker } from "../../packages/iva-core/src/tool-broker.ts";
import { loadAgentApp, resolveTurnInstructions } from "../../packages/iva-core/src/server.ts";
import { consumeGuestQuota } from "../lib/guest-rate-limit.ts";
import {
  GROUP_ALLOWED_TOOLS, GUEST_DM_ALLOWED_TOOLS, SANDBOX_OWNER_ALLOWED_TOOLS,
  isToolAllowedForHilbertScope, isVerifiedOwnerDmAuth, readAccessRegistry,
  resolveGuestDailyLimit, resolveTelegramAccess,
} from "../lib/hilbert-scope.ts";
import { noticeSender } from "../lib/outbox.ts";
import { runTelegramInbound } from "../lib/telegram-inbound.ts";
import manageAccess from "./manage_access.ts";

const owner: AuthPrincipal = {
  authenticator: "telegram-webhook", principalId: "telegram:1", principalType: "user", issuer: "telegram",
  attributes: {
    hilbert_role: "owner", chat_type: "private", user_id: "1", chat_id: "1",
    hilbert_user_id: "1", hilbert_chat_id: "1",
  },
};
const verified = { initiator: null, current: owner };
const context = (auth: SessionAuthContext) => ({
  abortSignal: new AbortController().signal,
  session: { id: "s", turn: { id: "t" }, auth },
});
const run = (input: Parameters<typeof manageAccess.execute>[0], auth: SessionAuthContext = verified) =>
  manageAccess.execute(input, context(auth));

function fixture(t: TestContext) {
  const root = tempDir("hilbert-manage-access-");
  const previous = process.env;
  process.env = {
    HOME: root, PATH: previous.PATH, ASSISTANT_DATA_DIR: root, ASSISTANT_VAULT_DIR: join(root, "vault"),
    OWNER_USER_ID: "1", TELEGRAM_ALLOWED_USER_IDS: "1,2", HILBERT_GUEST_USER_IDS: "3",
    TELEGRAM_ALLOWED_GROUP_IDS: "-4", OWNER_FACTORY_GROUP_ID: "-5", HILBERT_GUEST_DAILY_LIMIT: "18",
    TELEGRAM_BOT_TOKEN: "9:fixture", GEMINI_API_KEY: randomUUID(),
    IVA_DISABLE_SCHEDULES: "1", IVA_DISABLE_CONNECTIONS: "1", IVA_DISABLE_CATCHUP: "1",
  };
  t.after(() => { process.env = previous; });
  return { root, registry: join(root, "hilbert-access.json"), counters: join(root, "hilbert-guest-limits.json") };
}

void test("both authorization gates require the complete current Telegram owner DM proof", async (t) => {
  const { registry } = fixture(t);
  for (const set of [GUEST_DM_ALLOWED_TOOLS, GROUP_ALLOWED_TOOLS, SANDBOX_OWNER_ALLOWED_TOOLS])
    assert.ok(!set.has("manage_access"));
  assert.equal(isVerifiedOwnerDmAuth(null), false);
  assert.equal(isVerifiedOwnerDmAuth(undefined), false);
  assert.equal(isVerifiedOwnerDmAuth(verified, {}), false);
  assert.equal(isVerifiedOwnerDmAuth(verified, { TELEGRAM_ALLOWED_USER_IDS: "1,2" }), true);
  assert.equal(isVerifiedOwnerDmAuth({ initiator: owner, current: null }), true);
  const withAttrs = (attrs: Record<string, string>) => ({ ...owner, attributes: { ...owner.attributes, ...attrs } });
  const primary = { current: withAttrs({ bot_id: "9" }), initiator: null };
  assert.equal(isVerifiedOwnerDmAuth(primary), true);
  assert.equal(isVerifiedOwnerDmAuth(primary, { OWNER_USER_ID: "1" }), false);
  assert.equal(isToolAllowedForHilbertScope("manage_access", verified, "channel:telegram"), true);
  const invalid: AuthPrincipal[] = [
    { ...owner, authenticator: "iva-bearer" }, { ...owner, authenticator: "hilbert-sandbox" },
    { ...owner, principalType: "service" }, { ...owner, principalId: "telegram:2" },
    { ...owner, issuer: "telegram:-4" }, { ...owner, issuer: undefined }, { ...owner, attributes: {} },
    withAttrs({ hilbert_role: "guest_dm" }), withAttrs({ hilbert_role: "group" }),
    withAttrs({ chat_type: "group" }), withAttrs({ chat_type: "supergroup" }),
    withAttrs({ peer_bot_id: "9" }), withAttrs({ iva_turn: "helper" }), withAttrs({ iva_helper: "" }),
    withAttrs({ bot_id: "8" }), withAttrs({ bot_id: "" }),
  ];
  for (const key of Object.keys(owner.attributes)) {
    const attributes = { ...owner.attributes };
    delete attributes[key];
    invalid.push({ ...owner, attributes }, withAttrs({ [key]: "2" }));
  }
  const deny = async (auth: SessionAuthContext) => {
    assert.equal(isVerifiedOwnerDmAuth(auth), false);
    for (const kind of ["http", "channel:telegram", "channel:tg-sim", "other"])
      assert.equal(isToolAllowedForHilbertScope("manage_access", auth, kind), false);
    for (const action of ["list", "grant_guest"] as const) {
      assert.deepEqual(await run({ action, userId: "6" }, auth), {
        ok: false, error: "Access management is strictly restricted to verified owner private DM.",
      });
    }
  };
  for (const current of invalid) await deny({ current, initiator: owner });
  await deny({ current: null, initiator: null });
  process.env.HILBERT_SANDBOX_SCOPED_AUTH = "1";
  await deny(verified);
  assert.equal(existsSync(registry), false);
});

void test("real Telegram inbound proof exposes manage_access to the owner in the prompt and broker, not to bearer or guests", async (t) => {
  const { root } = fixture(t);
  const app = await loadAgentApp(process.cwd());
  assert.equal(app.tools.get("manage_access"), manageAccess);
  const broker = new ToolBroker({ spillDir: join(root, "spills") });
  broker.registerTool("manage_access", manageAccess);
  const unexpected = () => assert.fail("unexpected media or network work");
  const real = await runTelegramInbound({
    chat: { id: "1", type: "private" }, from: { id: "1", isBot: false }, messageId: "7",
    text: "access", raw: { message_id: 7, text: "access" }, caption: "", attachments: [],
  }, {
    startTyping: async () => {}, onAccepted: async () => {}, onAbandoned: unexpected,
    consumeCancelledMark: () => false, request: unexpected, describeImage: unexpected,
    transcribe: unexpected, chatModelSeesImages: unexpected, sendMessage: noticeSender(unexpected),
  });
  assert.ok(real?.auth);
  const guest = { ...owner, principalId: "telegram:2", attributes: {
    ...owner.attributes, user_id: "2", chat_id: "2", hilbert_user_id: "2", hilbert_chat_id: "2", hilbert_role: "guest_dm",
  } };
  const group = { ...guest, attributes: { ...guest.attributes, chat_type: "group", hilbert_role: "group", hilbert_chat_id: "-4" } };
  for (const principal of [real.auth, { ...owner, authenticator: "iva-bearer" }, guest, group]) {
    const auth = { initiator: principal, current: principal };
    const expected: boolean = principal === real.auth;
    const channelKind = principal.authenticator === "iva-bearer" ? "http" : "channel:telegram";
    const { systemParts } = await resolveTurnInstructions(app, {
      type: "turn.started", data: { turnId: "t", sessionId: "s" },
    }, { session: context(auth).session, channel: { kind: channelKind }, getSandbox: unexpected });
    const prompt = systemParts.join("\n");
    assert.equal(prompt.includes("manage_access"), expected);
    if (principal === guest || principal === group)
      assert.doesNotMatch(prompt, /write_card|generate_image|send_voice|agent-browser|widgets/u);
    const grant = broker.issueGrant({
      sessionId: "s", turnId: "t", auth, channelKind, abortController: new AbortController(),
      skills: new Map(), emit: () => {},
    });
    const tools = await broker.listTools({ grant });
    assert.equal(tools.some((tool) => tool.name === "manage_access"), expected);
    const result = await broker.executeTool(grant, "manage_access", { action: "grant_guest", userId: "6" });
    assert.equal(result.isError, !expected);
    broker.revokeGrant(grant.token);
  }
  assert.ok(readAccessRegistry().guests["6"]);
});

void test("list merges live env and registry, reports usage and never returns installation secrets", async (t) => {
  const { registry, counters } = fixture(t);
  const secret = process.env.GEMINI_API_KEY!;
  const initial = await run({ action: "list" });
  assert.ok("guests" in initial);
  assert.equal(initial.ownerUserId, "1");
  assert.equal(initial.defaultGuestDailyLimit, 18);
  assert.deepEqual(initial.guests.map((g) => g.userId), ["2", "3"]);
  assert.deepEqual(initial.groups.map((g) => g.chatId), ["-4", "-5"]);
  assert.equal(initial.limitsStoreCorrupt, false);
  assert.equal(existsSync(registry) || existsSync(counters), false);
  const grant = { action: "grant_guest", userId: "6", label: "  Test\n guest  ", dailyLimit: 2 } as const;
  assert.deepEqual(await run(grant), { ...grant, label: "Test guest", ok: true, immediate: true });
  assert.equal(statSync(registry).mode & 0o777, 0o600);
  const addedAt = readAccessRegistry().guests["6"].addedAt;
  await run({ action: "grant_guest", userId: "6", label: "x".repeat(100) });
  assert.deepEqual(readAccessRegistry().guests["6"], { addedAt, dailyLimit: 2, label: "x".repeat(80) });
  await run({ action: "grant_group", chatId: "-7", title: "Test\nGroup" });
  await run({ action: "grant_guest", userId: "8", label: secret });
  await consumeGuestQuota("6");
  const result = await run({ action: "list" });
  assert.ok("guests" in result);
  const row = result.guests.find((g) => g.userId === "6")!;
  assert.deepEqual([row.used, row.dailyLimit, row.remaining, row.corrupt], [1, 2, 1, false]);
  assert.equal(result.groups.find((g) => g.chatId === "-7")?.title, "Test Group");
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!readFileSync(registry, "utf8").includes(secret));
  writeFileSync(counters, "{");
  const corrupt = await run({ action: "list" });
  assert.ok("guests" in corrupt && corrupt.limitsStoreCorrupt);
  assert.ok(corrupt.guests.every((g) => g.corrupt && g.remaining === 0));
  assert.equal(readFileSync(counters, "utf8"), "{");
});

void test("set or clear default and registered guest limits without granting an env-only or revoked guest", async (t) => {
  const { registry } = fixture(t);
  const set = { action: "set_guest_limit", dailyLimit: 12 } as const;
  assert.equal((await run({ ...set, userId: "2" })).ok, false);
  assert.equal(existsSync(registry), false);
  assert.ok((await run({ ...set, applyDefault: true })).ok);
  assert.equal(resolveGuestDailyLimit("2"), 12);
  await run({ action: "grant_guest", userId: "6", label: "Test" });
  const original = readAccessRegistry().guests["6"];
  assert.ok((await run({ ...set, userId: "6", dailyLimit: 1 })).ok);
  assert.equal(resolveGuestDailyLimit("6"), 1);
  await run({ ...set, userId: "6", dailyLimit: null });
  assert.deepEqual(readAccessRegistry().guests["6"], original);
  assert.equal(resolveGuestDailyLimit("6"), 12);
  await run({ ...set, applyDefault: true, dailyLimit: null });
  assert.ok(!Object.hasOwn(readAccessRegistry(), "defaultGuestDailyLimit"));
  assert.equal(resolveGuestDailyLimit("6"), 18);
  await run({ action: "revoke_guest", userId: "6" });
  assert.equal((await run({ ...set, userId: "6" })).ok, false);
  assert.ok(!readAccessRegistry().guests["6"]);
});

void test("env and registry guest/group revocation is immediate, survives listing and clears on regrant", async (t) => {
  fixture(t);
  await run({ action: "grant_guest", userId: "6" });
  await run({ action: "grant_group", chatId: "-7", title: "Test" });
  for (const userId of ["2", "3", "6"]) {
    const check = () => resolveTelegramAccess({ userId, chatId: userId, chatType: "private" });
    assert.equal(check()?.role, "guest_dm");
    assert.deepEqual(await run({ action: "revoke_guest", userId }), {
      ok: true, action: "revoke_guest", userId, revokedImmediately: true, stillInEnv: userId !== "6",
    });
    assert.equal(check(), null);
  }
  for (const chatId of ["-4", "-5", "-7"]) {
    const check = () => resolveTelegramAccess({ userId: "1", chatId, chatType: "supergroup" });
    assert.equal(check()?.role, "group");
    assert.deepEqual(await run({ action: "revoke_group", chatId }), {
      ok: true, action: "revoke_group", chatId, revokedImmediately: true, stillInEnv: chatId !== "-7",
    });
    assert.equal(check(), null);
  }
  const result = await run({ action: "list" });
  assert.ok("guests" in result);
  assert.deepEqual(result.guests, []);
  assert.deepEqual(result.groups, []);
  assert.deepEqual(Object.keys(result.revokedGuests), ["2", "3", "6"]);
  assert.deepEqual(Object.keys(result.revokedGroups), ["-4", "-5", "-7"]);
  await Promise.all([
    run({ action: "grant_guest", userId: "2" }), run({ action: "grant_group", chatId: "-4" }),
    run({ action: "set_guest_limit", applyDefault: true, dailyLimit: 10_000 }),
  ]);
  const reg = readAccessRegistry();
  assert.ok(reg.guests["2"] && reg.groups["-4"]);
  assert.ok(!reg.revokedGuests?.["2"] && !reg.revokedGroups?.["-4"]);
  assert.ok(reg.revokedGuests?.["6"] && reg.revokedGroups?.["-7"]);
  assert.equal(reg.defaultGuestDailyLimit, 10_000);
});

void test("invalid IDs, ambiguous limit requests and out-of-range limits never write the registry", async (t) => {
  const { registry } = fixture(t);
  for (const userId of [undefined, "", "1", "0", "02", "-2", " 2", "2.1", "9".repeat(25)]) {
    for (const action of ["grant_guest", "revoke_guest", "set_guest_limit"] as const)
      assert.equal((await run({ action, userId, dailyLimit: 1 })).ok, false);
  }
  for (const chatId of [undefined, "", "0", "-0", "-02", "2", " -2", "-" + "9".repeat(25)]) {
    for (const action of ["grant_group", "revoke_group"] as const)
      assert.equal((await run({ action, chatId })).ok, false);
  }
  for (const dailyLimit of [0, -1, 1.5, 10001, NaN, Infinity]) {
    assert.equal((await run({ action: "grant_guest", userId: "6", dailyLimit })).ok, false);
    assert.equal((await run({ action: "set_guest_limit", applyDefault: true, dailyLimit })).ok, false);
  }
  assert.equal((await run({ action: "set_guest_limit", applyDefault: true, userId: "6", dailyLimit: 1 })).ok, false);
  assert.equal((await run({ action: "set_guest_limit", applyDefault: true })).ok, false);
  assert.equal((await run({ action: "grant_guest", userId: "6", dailyLimit: null })).ok, false);
  assert.equal(existsSync(registry), false);
});

void test("the tool reports registry corruption without leaking paths, contents or replacing a symlink", async (t) => {
  const { registry, root } = fixture(t);
  const target = join(root, "target");
  writeFileSync(target, "{");
  symlinkSync(target, registry);
  for (const action of ["list", "grant_guest", "revoke_guest"] as const) {
    const failed = await run({ action, userId: "6" });
    assert.equal(failed.ok, false);
    assert.ok(!JSON.stringify(failed).includes(root));
    assert.equal(readFileSync(registry, "utf8"), "{");
  }
});
