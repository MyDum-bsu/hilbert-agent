import type { ToolDefinition } from "eve";
import { z } from "zod";
import { dataDir } from "./data-dir.ts";
import {
  draftSchema,
  fetchFactoryStatus,
  operatorActionSchemas,
  OWNER_FACTORY_TOOL_NAMES,
  stageHandoff,
  stageOperatorAction,
  transitionHandoff,
  transitionOperatorAction,
  type OperatorAction,
} from "./factory-handoff.ts";
import {
  sendFactoryHandoffPreview,
  sendFactoryOperatorPreview,
} from "./factory-preview.ts";
import { currentTelegramScope } from "./telegram-scope.ts";
import { isAuthorizedOwnerFactoryGroup } from "./telegram-allowlist.ts";
import type { ToolActor } from "./tool-scope.ts";

function operatorAction(name: string) {
  const key = name.slice("factory_".length);
  return name.startsWith("factory_") &&
    Object.hasOwn(operatorActionSchemas, key)
    ? (key as OperatorAction)
    : undefined;
}

export function factoryConfigured() {
  return Boolean(
    process.env.FACTORY_HANDOFF_URL && process.env.FACTORY_HANDOFF_TOKEN_FILE,
  );
}

// A tool can only stage a preview. The separately authenticated poller owns submission.
export async function factoryCall(
  actor: ToolActor | null | undefined,
  name: string,
  input: unknown,
) {
  const scope = currentTelegramScope(actor);
  const group =
    scope?.role === "group" &&
    actor?.attributes?.iva_owner_factory_group === "true";
  if (
    !scope ||
    (!group && scope.role !== "owner") ||
    !factoryConfigured() ||
    !OWNER_FACTORY_TOOL_NAMES.some((n) => n === name)
  )
    throw new Error("Factory tool unavailable");
  const { chatId, userId } = scope;
  if (
    group &&
    !(await isAuthorizedOwnerFactoryGroup({
      chatId,
      chatType: "supergroup",
      userId,
      isBot: false,
      ttlMs: 0,
      getChatMemberCount: async () => {
        const r = await fetch(
          `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getChatMemberCount`,
          {
            method: "POST",
            body: JSON.stringify({ chat_id: chatId }),
            headers: { "content-type": "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(4000),
          },
        );
        const result = (await r.json()) as { ok?: boolean; result?: unknown };
        return r.ok && result.ok === true ? result.result : undefined;
      },
    }))
  )
    throw new Error("Factory chat unavailable");
  if (name === "read_factory_status") {
    z.strictObject({}).parse(input);
    return { ok: true, status: await fetchFactoryStatus() };
  }
  // Derive preview routing here, never from a model-supplied field.
  const env = {
    ...process.env,
    IVA_SCOPE_ROLE: "owner",
    IVA_SCOPE_ID: "owner",
    IVA_SCOPE_VAULT: scope.vault,
    ASSISTANT_VAULT_DIR: scope.vault,
    IVA_CHAT_ID: chatId,
    IVA_USER_ID: userId,
    IVA_OWNER_FACTORY_GROUP: group ? "1" : "0",
  };
  const dir = dataDir();
  const options = { env, ownerChatId: chatId };
  const action = operatorAction(name);
  if (action) {
    const staged = await stageOperatorAction(dir, action, input, chatId);
    try {
      await sendFactoryOperatorPreview(dir, staged, options);
    } catch {
      await transitionOperatorAction(dir, staged.token, "canceled");
      throw new Error("Unverified preview canceled");
    }
  } else {
    const staged = await stageHandoff(dir, input);
    try {
      await sendFactoryHandoffPreview(dir, staged, options);
    } catch {
      await transitionHandoff(dir, staged.token, "canceled");
      throw new Error("Unverified preview canceled");
    }
  }
  return { ok: true, pendingConfirmation: true };
}

export function factoryTools(): Record<string, ToolDefinition> {
  if (!factoryConfigured()) return {};
  const tools: Record<string, ToolDefinition> = {};
  for (const name of OWNER_FACTORY_TOOL_NAMES) {
    const action = operatorAction(name);
    tools[name] = {
      __eveKind: "tool",
      description:
        name === "read_factory_status"
          ? "Read the current factory queue status."
          : "Stage a factory preview for explicit Telegram confirmation. This does not submit.",
      inputSchema: action
        ? operatorActionSchemas[action]
        : name === "prepare_factory_handoff"
          ? draftSchema
          : z.strictObject({}),
      execute: (input, ctx) =>
        factoryCall(ctx.session.auth.current, name, input),
    };
  }
  return tools;
}
