import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { ContextContainer, contextStorage } from "../../node_modules/eve/dist/src/context/container.js";
import { deserializeContext, serializeContext } from "../../node_modules/eve/dist/src/context/serialize.js";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import { appendDaily } from "./vault-daily.ts";
import { TranscriptScopeError } from "./transcript-vault.ts";

await import("../../scripts/lib/ts-esm-hooks.ts");
const core = (await import("../instructions/20-core.ts")).default;
const transcript = (await import("../hooks/transcript.ts")).default;
const owner = join(tempDir("iva-transcript-scope-"), "vault");
process.env.ASSISTANT_VAULT_DIR = owner;
process.env.TELEGRAM_ALLOWED_USER_IDS = "42";

function telegram(uid: string, chat = uid) {
  const role = chat !== uid ? "group" : uid === "42" ? "owner" : "guest_dm";
  const id = role === "group" ? `group-${chat}` : role === "guest_dm" ? `dm-${uid}` : "owner";
  return {
    authenticator: "telegram-webhook",
    attributes: {
      chat_type: role === "group" ? "supergroup" : "private", chat_id: chat, user_id: uid,
      iva_role: role, iva_scope_id: id,
      iva_scope_vault: role === "owner" ? owner : join(dirname(owner), "scopes", id),
    },
  };
}

type Actor = { authenticator: string; attributes: Record<string, string> };
function turn(current: Actor | null, initiator: Actor | null = current, kind = "channel:telegram") {
  return { session: { auth: { current, initiator } }, channel: { kind } };
}
function start(ctx: ReturnType<typeof turn>) {
  return core.events["turn.started"]!({} as never, ctx as never);
}
function reply(ctx: ReturnType<typeof turn>, message: string) {
  return transcript.events!["message.completed"]!({ data: { finishReason: "stop", message } } as never, ctx as never);
}
function entries(root: string) {
  const dir = join(root, "daily");
  return existsSync(dir) ? readdirSync(dir).map(f => readFileSync(join(dir, f), "utf8")).join("") : "";
}

await test("interleaved sessions archive only their own reply across Eve workflow steps", async () => {
  const actors = [telegram("42"), telegram("72"), telegram("73"), telegram("42", "-91"), telegram("72", "-92")];
  // Seed every session before completing any. A process-wide last-seen scope cannot pass.
  const sessions = await Promise.all(actors.map(async actor => {
    const store = new ContextContainer();
    await contextStorage.run(store, () => start(turn(actor)));
    return deserializeContext(structuredClone(serializeContext(store)));
  }));
  await Promise.all(sessions.map((store, i) => contextStorage.run(store, () => reply(turn(actors[i]), `echo-${i}!`))));
  actors.forEach((actor, i) => {
    assert.deepEqual(entries(actor.attributes.iva_scope_vault).match(/echo-\d+!/gu), [`echo-${i}!`]);
  });
});

await test("invalid or missing current scope replaces the previous grant, never the initiator's vault", async () => {
  const previous = telegram("42");
  const guest = telegram("73");
  const forged = { ...guest, attributes: { ...guest.attributes, iva_scope_vault: owner } };
  const store = new ContextContainer();
  await contextStorage.run(store, async () => {
    for (const current of [null, forged]) {
      await start(turn(previous));
      const invalid = turn(current, previous);
      await start(invalid);
      await assert.rejects(async () => reply(invalid, "invalid-reply"), TranscriptScopeError);
    }
  });
  assert.ok(!entries(owner).includes("invalid-reply"));
  assert.ok(!entries(guest.attributes.iva_scope_vault).includes("invalid-reply"));
});

await test("unseeded or malformed managed state denies an implicit root; explicit and standalone writes still return a path", async () => {
  const ctx = turn(telegram("73"));
  const explicit = join(dirname(owner), "explicit");
  for (const state of [{}, { "iva.transcript-vault": { id: "dm-73", vault: owner } }]) {
    const store = await deserializeContext(state);
    await contextStorage.run(store, async () => {
      await assert.rejects(async () => reply(ctx, "unseeded-reply"), TranscriptScopeError);
      assert.match(readFileSync(appendDaily("[iva]", "explicit-reply", explicit), "utf8"), /explicit-reply/u);
    });
  }
  assert.doesNotMatch(entries(owner), /unseeded-reply|explicit-reply/u);
  const path = appendDaily("[iva]", "standalone-reply");
  assert.equal(dirname(path), join(owner, "daily"));
  assert.match(readFileSync(path, "utf8"), /standalone-reply/u);
});

await test("verified owner background turns retain their transcripts", async () => {
  const bearer = { authenticator: "iva-bearer", attributes: { iva_turn: "watch" } };
  for (const kind of ["cli", "http"]) {
    const ctx = turn(bearer, bearer, kind);
    await contextStorage.run(new ContextContainer(), async () => {
      await start(ctx);
      await reply(ctx, `owner-${kind}-watch`);
    });
    assert.ok(entries(owner).includes(`owner-${kind}-watch`));
  }
});
