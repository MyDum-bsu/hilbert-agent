import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "iva-provider-policy-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.MODEL_PROVIDER = "antigravity";
process.env.ASSISTANT_DATA_DIR = join(root, "data");
const vault = join(root, "vault");
mkdirSync(vault);
process.env.ASSISTANT_VAULT_DIR = vault;

// Inspect the real provider's decision at the ACP boundary. Never construct
// an ACP client, resolve plugins, or start agy (even when the policy is red).
const acp = import.meta.resolve("./antigravity-acp.ts");
const hook = registerHooks({
  load(url, context, next) {
    if (url !== acp) return next(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: `export function makeAntigravityAcpModel(_, { permissions, disableDefaultCustomizations }) {
        return { permissions, disableDefaultCustomizations };
      }`,
    };
  },
});
const { makeAntigravityModel } = await import("../provider.ts");
hook.deregister();

function policy(vars: NodeJS.ProcessEnv = {}) {
  return makeAntigravityModel("gemini-4-neon", {
    env: { ASSISTANT_VAULT_DIR: vault, ...vars },
    withTools: false,
  }) as unknown as { permissions: string; disableDefaultCustomizations: boolean };
}

const group = { TELEGRAM_ALLOWED_GROUP_IDS: "-1001234567890" };
const autonomous = { ANTIGRAVITY_PERMISSIONS: "autonomous" };

for (const [label, env] of [["private", {}], ["group", group]] as const) {
  void test(`Antigravity ${label} defaults: sandbox, no host customizations`, () => {
    assert.deepEqual(policy(env), {
      permissions: "sandbox",
      disableDefaultCustomizations: true,
    });
  });
}

for (const ack of [undefined, "0", "true"]) {
  void test(`Antigravity refuses group autonomy with ACK=${ack ?? "unset"}`, () => {
    const env = { ...group, ...autonomous, ...(ack && { IVA_ACK_GROUP_AUTONOMOUS: ack }) };
    let effective;
    try {
      effective = policy(env);
    } catch (error) {
      // Refusing the configuration outright is as safe as forcing sandbox.
      assert.match(String(error), /group|autonomous|IVA_ACK_GROUP_AUTONOMOUS/iu);
      return;
    }
    assert.equal(effective.permissions, "sandbox");
  });
}

void test("Antigravity honors explicit autonomy privately or in acknowledged groups", () => {
  assert.equal(policy(autonomous).permissions, "autonomous");
  assert.equal(policy({ ...group, ...autonomous, IVA_ACK_GROUP_AUTONOMOUS: "1" }).permissions, "autonomous");
  assert.equal(policy({ ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS: "0" }).disableDefaultCustomizations, false);
});
