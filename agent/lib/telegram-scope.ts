import { resolveScopeVaultDir } from "./access-registry.ts";
import {
  allowedTelegramUsers,
  isGroupChatType,
  isOwnerUserId,
  ownerFactoryGroupId,
} from "./telegram-allowlist.ts";
import { resolveVaultToolRoot } from "./vault-file-search.ts";
import { deliveryStampScopeId } from "./scoped-prompt.ts";

export type TelegramRole = "owner" | "guest_dm" | "group";

export function telegramScope(
  role: TelegramRole,
  uid: string,
  chatId: string,
  base = resolveVaultToolRoot(),
) {
  if (!/^[1-9]\d*$/u.test(uid) || (role === "guest_dm" && chatId !== uid)) {
    throw new Error("Invalid Telegram identity");
  }
  const id =
    role === "owner"
      ? "owner"
      : role === "guest_dm"
        ? `dm-${uid}`
        : `group-${chatId}`;
  return { role, id, vault: resolveScopeVaultDir(base, id) };
}

type Actor = {
  authenticator: string;
  attributes?: Readonly<Record<string, unknown>> | null;
};
type Context = {
  session?: {
    auth?: { current?: Actor | null; initiator?: Actor | null } | null;
  } | null;
};

// Never select a file using a path from the turn. Recompute it and check that
// the authenticated stamp matches, including on a resumed conversation.
export function instructionScope(ctx: Context | undefined, base: string) {
  const auth = ctx?.session?.auth;
  const actor = auth?.current;
  if (
    actor?.authenticator === "iva-bearer" &&
    auth?.initiator?.authenticator !== "telegram-webhook"
  ) {
    return { role: "owner" as const, id: "owner", vault: base };
  }
  const a = actor?.attributes;
  if (
    actor?.authenticator !== "telegram-webhook" ||
    !a ||
    typeof a.chat_id !== "string" ||
    typeof a.user_id !== "string"
  )
    return null;
  const factoryStamp = a.iva_owner_factory_group === "true";
  const role = isGroupChatType(String(a.chat_type))
    ? factoryStamp
      ? a.chat_id === ownerFactoryGroupId() && isOwnerUserId(a.user_id)
        ? "owner"
        : null
      : "group"
    : a.chat_type !== "private" || factoryStamp
      ? null
      : allowedTelegramUsers().has(a.user_id)
        ? "owner"
        : "guest_dm";
  if (!role || role !== a.iva_role) return null;
  try {
    const scope = telegramScope(role, a.user_id, a.chat_id, base);
    if (scope.id !== a.iva_scope_id || scope.vault !== a.iva_scope_vault)
      return null;
    if (role !== "owner" && typeof a.iva_delivery_stamp === "string") {
      const stampedScope = deliveryStampScopeId(a.iva_delivery_stamp);
      if (stampedScope !== undefined && stampedScope !== scope.id) return null;
      return { ...scope, deliveryStamp: a.iva_delivery_stamp };
    }
    return scope;
  } catch {
    return null;
  }
}

export function ownerInstructionTurn(ctx?: Context) {
  return instructionScope(ctx, resolveVaultToolRoot())?.role === "owner";
}
