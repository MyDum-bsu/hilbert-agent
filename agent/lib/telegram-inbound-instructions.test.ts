import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";

const root = tempDir("iva-scope-instructions-");
const base = join(root, "vault");
const data = join(root, "data");
process.env.ASSISTANT_DATA_DIR = data;
process.env.ASSISTANT_VAULT_DIR = base;
process.env.TELEGRAM_ALLOWED_USER_IDS = "42";
mkdirSync(base, { recursive: true });
mkdirSync(data, { recursive: true });
writeFileSync(join(base, "CORE.md"), "private owner core marker");
writeFileSync(join(base, "PERSONA.md"), "private owner persona marker");

function context(role: "guest_dm" | "group" | "owner") {
  const uid = role === "guest_dm" ? "633" : "42";
  const gid = role === "group" ? "-77" : uid;
  const scope = role === "owner" ? "owner" : role === "guest_dm" ? `dm-${uid}` : `group-${gid}`;
  const vault = role === "owner" ? base : join(dirname(base), "scopes", scope);
  const auth = {
    principalType: "user", authenticator: "telegram-webhook",
    principalId: role === "group" ? `telegram:${gid}:${uid}` : `telegram:${uid}`,
    attributes: {
      chat_type: role === "group" ? "supergroup" : "private", user_id: uid, chat_id: gid,
      iva_role: role, iva_scope_id: scope, iva_scope_vault: vault,
    },
  };
  return { session: { auth: { current: auth, initiator: auth } } };
}

async function instruction(name: string, role: Parameters<typeof context>[0]) {
  const { default: source } = await import(`../instructions/${name}.ts`);
  return await source.events["turn.started"]({}, context(role));
}

await test("private instruction files remain available to an owner", async () => {
  assert.match((await instruction("20-core", "owner")).markdown, /private owner core marker/u);
  const persona = (await instruction("25-persona", "owner")).markdown;
  assert.match(persona, /private owner persona marker/u);
  assert.match(persona, /## Telegram editorial style/u);
  assert.match(persona, /Executive takeaway first/u);
  assert.match(persona, /<details><summary>Short title<\/summary>/u);
});

for (const role of ["guest_dm", "group"] as const) {
  await test(`${role} CORE reads only the authenticated scope`, async () => {
    const vault = context(role).session.auth.current.attributes.iva_scope_vault;
    mkdirSync(vault, { recursive: true });
    const empty = await instruction("20-core", role);
    assert.doesNotMatch(empty?.markdown ?? "", /private owner core marker/u, "no owner fallback");
    const marker = `${role} scoped core marker`;
    writeFileSync(join(vault, "CORE.md"), marker);
    const result = await instruction("20-core", role);
    assert.ok(result?.markdown.includes(marker));
    assert.doesNotMatch(result.markdown, /private owner core marker/u);
  });

  await test(`${role} receives nonowner persona guidance instead of the owner's quiz`, async () => {
    const result = await instruction("25-persona", role);
    assert.doesNotMatch(result?.markdown ?? "", /private owner persona marker/u);
    assert.ok(result?.markdown?.trim(), "a nonowner still receives persona guidance");
    assert.match(result.markdown, /David Hilbert/u);
    assert.match(result.markdown, /Wir müssen wissen/iu);
    assert.match(result.markdown, /proven|established/u);
    assert.match(result.markdown, /hypothes|inference/u);
    assert.doesNotMatch(result.markdown, /\bIva\b|background helper/iu);
    assert.match(result.markdown, /## Telegram editorial style/u);
    assert.match(result.markdown, /Executive takeaway first/u);
  });

  for (const name of ["30-owner-rules", "40-open-failures", "41-helper-outcomes"]) {
    await test(`${name} emits no instructions on a ${role} turn`, async () => {
      assert.equal(await instruction(name, role), null);
    });
  }
}
