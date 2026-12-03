import { mkdir } from "node:fs/promises";
import { resolveVaultDir } from "@iva/vault-dir";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import {
  claimInviteToken, createInviteToken, readAccessRegistry, recordPendingGuest,
  recordPendingGroup, resolveScopeVaultDir, setGuestStatus, setGroupStatus,
  type AccessStatus,
} from "#lib/access-registry.ts";
import {
  allowedTelegramGuests, allowedTelegramGroups, allowedTelegramUsers,
  extractTelegramCommand, isGroupChatType, isOwnerOnlyTelegramCommand,
} from "#lib/telegram-allowlist.ts";
import { addressesGroupBot, type TelegramQueueUpdate } from "../lib/telegram-queue.ts";
import { BOT_USERNAME, DATA_DIR, ROOT } from "./config.ts";
import { tg } from "./transport.ts";

type Kind = "guests" | "groups";
type Row = { label: string; status: AccessStatus };
type Button = { text: string; callback_data: string };

function send(chat: string, text: string, buttons: Button[] = []) {
  return tg("sendMessage", { chat_id: chat, text,
    ...(buttons.length ? { reply_markup: { inline_keyboard: [buttons] } } : {}),
  }).then(result => {
    if (!(result as { ok?: boolean })?.ok) throw new Error("Telegram access message not delivered");
  });
}

function shortLabel(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, 100) : "";
}

function card(owner: string, kind: Kind, id: string, row: Row) {
  const target = kind === "guests" ? "guest" : "group";
  const button = (text: string, action: string) => ({ text, callback_data: `acc:${action}_${target}:${id}` });
  return send(owner, `${kind === "guests" ? "Guest" : "Group"} ${id} ${shortLabel(row.label)} — ${row.status}`,
    row.status === "pending" ? [button("Approve", "approve"), button("Deny", "deny")]
    : row.status === "approved" ? [button("Revoke", "revoke")] : []);
}

function approved(kind: Kind) {
  return kind === "guests" ? allowedTelegramGuests() : allowedTelegramGroups();
}

async function accessList(owner: string) {
  const registry = readAccessRegistry(DATA_DIR);
  let count = 0;
  for (const kind of ["guests", "groups"] as const) {
    const rows = registry[kind];
    for (const id of approved(kind)) rows[id] ??= { status: "approved", label: "" };
    for (const [id, row] of Object.entries(rows)) {
      await card(owner, kind, id, row);
      count++;
    }
  }
  if (!count) await send(owner, "No guests or groups yet.");
}

async function accessTap(data: string, owner: string) {
  const match = /^acc:(approve|deny|revoke)_(guest|group):(-?[1-9]\d*)$/u.exec(data);
  if (!match) return;
  const [, action, target, id] = match;
  const group = target === "group";
  if (group !== id.startsWith("-")) return;
  const kind = group ? "groups" : "guests";
  const row = readAccessRegistry(DATA_DIR)[kind][id];
  const status = action === "approve" ? "approved" : action === "deny" ? "denied" : "revoked";
  // An obsolete pending card must not undo a denial or a later revocation.
  if (action === "revoke" ? !approved(kind).has(id) : row?.status !== "pending") return;
  if (status === "approved") await createVault(kind, id);
  await (group ? setGroupStatus : setGuestStatus)(DATA_DIR, id, status);
  await card(owner, kind, id, { status, label: row?.label ?? "" });
  if (!group && status === "approved") await send(id, "Welcome! Your access is approved.");
}

function createVault(kind: Kind, id: string) {
  const scope = kind === "guests" ? `dm-${id}` : `group-${id}`;
  return mkdir(resolveScopeVaultDir(resolveVaultDir(ROOT), scope), { recursive: true, mode: 0o700 });
}

async function pending(kind: Kind, id: string, label: string) {
  const owner = ownerChat();
  if (!/^[1-9]\d*$/u.test(owner)) return;
  const guest = kind === "guests";
  const first = guest && !readAccessRegistry(DATA_DIR).guests[id];
  const notify = await (guest ? recordPendingGuest : recordPendingGroup)(DATA_DIR, id, label);
  if (!notify) return;
  await card(owner, kind, id, { label, status: "pending" });
  if (first) await send(id, "Your access request is waiting for owner approval.");
}

async function invite(owner: string, label: string) {
  let username = process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/u, "");
  if (!username) {
    const me = await tg("getMe", {}) as { result?: { username?: string } };
    username = me.result?.username;
  }
  if (!username || !/^\w{5,32}$/u.test(username)) throw new Error("Cannot resolve Telegram bot username");
  const token = await createInviteToken(DATA_DIR, label);
  await send(owner, `Single-use invite: https://t.me/${username}?start=${token}`);
}

// Only "control" can enter the owner's out-of-band command/wizard dispatcher.
export async function accessIngress(update: TelegramQueueUpdate): Promise<"control" | "inbox" | "consumed"> {
  const owners = allowedTelegramUsers();
  const member = update.my_chat_member;
  if (member) {
    const id = String(member.chat?.id);
    if (isGroupChatType(member.chat?.type) && /^-[1-9]\d*$/u.test(id) &&
      ["member", "administrator"].includes(member.new_chat_member.status) && !allowedTelegramGroups().has(id)) {
      await pending("groups", id, shortLabel(member.chat?.title));
    }
    return "consumed";
  }
  const cb = update.callback_query;
  if (cb) {
    const uid = String(cb.from?.id);
    const owner = !cb.from?.is_bot && owners.has(uid) && cb.message?.chat?.type === "private" && String(cb.message.chat.id) === uid;
    if (cb.data?.startsWith("acc:")) {
      if (owner) {
        await accessTap(cb.data, uid);
        await tg("answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});
      }
      return "consumed";
    }
    return owner ? "control" : "inbox";
  }
  const msg = update.message;
  if (!msg) return "control"; // Native stop has its own authorization.
  const uid = String(msg.from?.id);
  const chat = String(msg.chat?.id);
  if (msg.from?.is_bot || !/^[1-9]\d*$/u.test(uid)) return "consumed";
  const text = (msg.text ?? msg.caption ?? "").trim();
  const cmd = extractTelegramCommand(text);
  const arg = text.replace(/^\S+\s*/u, "");
  if (isGroupChatType(msg.chat?.type)) {
    if (!allowedTelegramGroups().has(chat)) {
      if (/^-[1-9]\d*$/u.test(chat) && addressesGroupBot(msg, BOT_USERNAME)) await pending("groups", chat, shortLabel(msg.chat?.title));
      return "consumed";
    }
    return isOwnerOnlyTelegramCommand(text, msg.chat?.type) ? "consumed" : "inbox";
  }
  if (msg.chat?.type !== "private" || chat !== uid) return "consumed";
  const owner = owners.has(uid);
  if (cmd === "/invite" || cmd === "/access") {
    if (owner && cmd === "/invite") await invite(uid, shortLabel(arg));
    if (owner && cmd === "/access") await accessList(uid);
    return "consumed";
  }
  if (cmd === "/start" && arg) {
    if (!owner && await claimInviteToken(DATA_DIR, arg, uid)) {
      await createVault("guests", uid);
      await send(uid, "Welcome! Your private chat is ready.");
      const admin = ownerChat();
      if (admin) await card(admin, "guests", uid, readAccessRegistry(DATA_DIR).guests[uid]);
    } else await send(uid, "This invite is not available.");
    return "consumed";
  }
  if (owner) return "control";
  if (allowedTelegramGuests().has(uid)) return isOwnerOnlyTelegramCommand(text, "private") ? "consumed" : "inbox";
  await pending("guests", uid, shortLabel(msg.from?.first_name ?? msg.from?.username));
  return "consumed";
}
