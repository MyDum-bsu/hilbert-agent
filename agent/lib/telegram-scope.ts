import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveScopeVaultDir, readAccessRegistry } from "./access-registry.ts";
import { dataDir } from "./data-dir.ts";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import { resolveVaultToolRoot } from "./vault-file-search.ts";
import {
  allowedTelegramGuests,
  allowedTelegramGroups,
  isOwnerUserId,
  ownerFactoryGroupId,
} from "./telegram-allowlist.ts";
import { toolRole, type ToolActor } from "./tool-scope.ts";

export type TelegramRole = "owner" | "guest_dm" | "group";

export function telegramScope(
  role: TelegramRole,
  uid: string,
  chatId: string,
  base = resolveVaultToolRoot(),
) {
  if (
    !/^[1-9]\d*$/u.test(uid) ||
    (role === "group" ? !/^-[1-9]\d*$/u.test(chatId) : chatId !== uid)
  ) {
    throw new Error("Invalid Telegram identity");
  }
  const id =
    role === "owner"
      ? "owner"
      : role === "guest_dm"
        ? "dm-" + uid
        : "group-" + chatId;
  return { role, id, vault: resolveScopeVaultDir(base, id) };
}

function epochPath(id: string) {
  if (!/^(?:owner|(?:dm-|group--)[1-9]\d*)$/u.test(id))
    throw new Error("Invalid scope");
  return join(dataDir(), "session-epochs", id);
}

// The generation lives in trusted state. A guest can write to their vault but
// cannot roll back /forget_me or reconnect a parked turn from a previous epoch.
export function scopeEpoch(id: string) {
  try {
    const epoch = readFileSync(epochPath(id), "utf8");
    if (!/^[0-9a-f-]{36}$/u.test(epoch))
      throw new Error("Invalid scope generation");
    return epoch;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "0";
  }
}

export function forgetScope(id: string) {
  writeFileAtomicSync(epochPath(id), randomUUID(), { mode: 0o600 });
}

export function currentTelegramScope(actor: ToolActor | null | undefined) {
  const role = toolRole(actor);
  const a = actor?.attributes;
  if (
    !role ||
    actor?.authenticator !== "telegram-webhook" ||
    !a ||
    a.peer_bot_id ||
    a.bot_id ||
    typeof a.chat_id !== "string" ||
    typeof a.user_id !== "string"
  )
    return null;
  try {
    const scope = telegramScope(role, a.user_id, a.chat_id);
    if (
      a.iva_scope_id !== scope.id ||
      a.iva_scope_vault !== scope.vault ||
      a.iva_scope_epoch !== scopeEpoch(scope.id)
    )
      return null;
    if (role === "owner") {
      if (!isOwnerUserId(a.user_id)) return null;
    } else {
      if (process.env.IVA_LANDLOCK_SANDBOX !== "1") return null;
      if (role === "guest_dm") {
        if (isOwnerUserId(a.user_id) || !allowedTelegramGuests().has(a.user_id))
          return null;
      } else if (a.iva_owner_factory_group === "true") {
        if (a.chat_id !== ownerFactoryGroupId() || !isOwnerUserId(a.user_id))
          return null;
        const row = readAccessRegistry(dataDir()).groups[a.chat_id];
        if (row && row.status !== "approved") return null;
      } else if (!allowedTelegramGroups().has(a.chat_id)) return null;
    }
    const images: unknown =
      typeof a.iva_images === "string" ? JSON.parse(a.iva_images) : [];
    if (
      !Array.isArray(images) ||
      images.length > 10 ||
      !images.every(
        (x) =>
          typeof x === "string" &&
          /^attachments\/\d{4}-\d{2}-\d{2}\/[a-z0-9._-]+$/iu.test(x),
      )
    )
      return null;
    return {
      ...scope,
      chatId: a.chat_id,
      userId: a.user_id,
      images: images as string[],
    };
  } catch {
    return null;
  }
}

export function requireOwnerDM(actor: ToolActor | null | undefined) {
  const scope = currentTelegramScope(actor);
  if (!scope || scope.role !== "owner")
    throw new Error("Owner private chat required");
  return scope;
}

export type VerifiedTelegramScope = NonNullable<
  ReturnType<typeof currentTelegramScope>
>;
