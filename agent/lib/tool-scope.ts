// Tool authority belongs to the current authenticated turn, never the initiator or tool input.
export type ToolAttributes = Readonly<Record<string, unknown>>;
export type ToolActor = {
  readonly authenticator?: string;
  readonly attributes?: ToolAttributes | null;
};

export function toolRole(actor: ToolActor | null | undefined) {
  const a = actor?.attributes;
  if (
    actor?.authenticator === "iva-bearer" ||
    actor?.authenticator === "local-dev"
  ) {
    // Native service/local turns predate scope stamps. Never treat a partial
    // Telegram identity or non-owner scope on such a turn as local authority.
    if (
      a?.chat_id !== undefined ||
      a?.user_id !== undefined ||
      a?.chat_type !== undefined ||
      a?.message_thread_id !== undefined ||
      a?.bot_id !== undefined ||
      a?.message_id !== undefined
    )
      return null;
    if (
      a?.iva_role === undefined &&
      a?.iva_scope_id === undefined &&
      a?.iva_scope_vault === undefined
    )
      return "owner";
    if (
      actor.authenticator === "iva-bearer" &&
      a?.iva_role === "owner" &&
      a.iva_scope_id === "owner" &&
      typeof a.iva_scope_vault === "string" &&
      a.iva_scope_vault
    )
      return "owner";
    return null;
  }
  if (!a || typeof a.iva_scope_vault !== "string" || !a.iva_scope_vault)
    return null;
  if (
    actor?.authenticator !== "telegram-webhook" ||
    typeof a.user_id !== "string" ||
    !/^[1-9]\d*$/u.test(a.user_id)
  )
    return null;
  if (
    a.iva_role === "group" &&
    (a.chat_type === "group" || a.chat_type === "supergroup") &&
    typeof a.chat_id === "string" &&
    /^-[1-9]\d*$/u.test(a.chat_id) &&
    a.iva_scope_id === `group-${a.chat_id}`
  )
    return "group";
  if (a.chat_type !== "private" || a.chat_id !== a.user_id) return null;
  if (a.iva_role === "owner" && a.iva_scope_id === "owner") return "owner";
  if (
    a.iva_role === "guest_dm" &&
    a.iva_scope_id === `dm-${a.user_id}` &&
    !a.message_thread_id
  )
    return "guest_dm";
  return null;
}
