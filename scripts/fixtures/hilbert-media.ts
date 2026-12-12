import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  currentTelegramScope,
  scopeEpoch,
  telegramScope,
} from "#lib/telegram-scope.ts";
import type { Invocation } from "../../src/hilbert/tools.ts";

export function mediaSetup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "media-"));
  const saved = process.env;
  process.env = {
    ...saved,
    ASSISTANT_DATA_DIR: join(root, "data"),
    ASSISTANT_VAULT_DIR: join(root, "vault"),
    OWNER_USER_ID: "11",
    TELEGRAM_ALLOWED_USER_IDS: "11",
    TELEGRAM_BOT_TOKEN: "fixture",
    HILBERT_ENABLED: "1",
  };
  t.after(() => {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const vault = telegramScope("owner", "11", "11").vault;
  function turn(id: number, fields: Record<string, string> = {}): Invocation {
    const actor = {
      authenticator: "telegram-webhook",
      attributes: {
        user_id: "11",
        chat_id: "11",
        chat_type: "private",
        message_thread_id: "7",
        message_id: String(id),
        iva_role: "owner",
        iva_scope_id: "owner",
        iva_scope_vault: vault,
        iva_scope_epoch: scopeEpoch("owner"),
        ...fields,
      },
    };
    const scope = currentTelegramScope(actor);
    assert.ok(scope);
    return {
      actor,
      scope,
      signal: new AbortController().signal,
      recheck() {
        if (!currentTelegramScope(actor)) throw new Error("Revoked");
      },
    };
  }
  return { turn, root, vault };
}
