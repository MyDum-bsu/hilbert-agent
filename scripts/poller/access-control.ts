import { tr } from "#lib/i18n.ts";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { saveJsonAtomic } from "#lib/json-store.ts";
import { resolveVaultDir } from "@iva/vault-dir";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import {
  claimInviteToken,
  createInviteToken,
  readAccessRegistry,
  recordPendingGuest,
  recordPendingGroup,
  resolveScopeVaultDir,
  setGuestStatus,
  setGroupStatus,
  type AccessStatus,
} from "#lib/access-registry.ts";
import {
  allowedTelegramUsers,
  extractTelegramCommand,
  isAuthorizedOwnerFactoryGroup,
  isGroupChatType,
  isOwnerFactoryGroupCandidate,
  isOwnerOnlyTelegramCommand,
  isOwnerUserId,
  ownerFactoryGroupId,
} from "#lib/telegram-allowlist.ts";
import {
  addressesGroupBot,
  isReplyToBot,
  replayableCallback,
  type TelegramQueueMessage,
  type TelegramQueueUpdate,
} from "../lib/telegram-queue.ts";
import {
  TELEGRAM_MESSAGE_ENVELOPE_KEYS,
  TELEGRAM_MESSAGE_TEXT_KEYS,
} from "#lib/telegram-parts.ts";
import {
  BOT_USER_ID,
  currentGuests,
  currentGroups,
  DATA_DIR,
  ROOT,
} from "./config.ts";
import { groupMentionUsername, resolveBotUsername, tg } from "./transport.ts";

type Kind = "guests" | "groups";
type Row = { label: string; status: AccessStatus };
type Button = { text: string; callback_data: string };

function notice(chat: string, text: string, buttons: Button[] = []) {
  return {
    chat_id: chat,
    text,
    ...(buttons.length ? { reply_markup: { inline_keyboard: [buttons] } } : {}),
  };
}

type Notice = ReturnType<typeof notice>;
const buttonSchema = z.strictObject({
  text: z.string(),
  callback_data: z.string(),
});
const receiptSchema = z.strictObject({
  id: z.int().nonnegative(),
  remaining: z.array(
    z.strictObject({
      chat_id: z.string().regex(/^[1-9]\d*$/u),
      text: z.string(),
      reply_markup: z
        .strictObject({ inline_keyboard: z.array(z.array(buttonSchema)) })
        .optional(),
    }),
  ),
});

// Only ENOENT means no checkpoint. Leave corrupt data in place: quarantining
// it would make the next poll mistake a parse failure for a fresh action.
async function readReceipt(file: string) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!handle) return;
  try {
    const st = await handle.stat();
    if (!st.isFile() || (st.mode & 0o077) !== 0)
      throw new Error("Unsafe access notice receipt");
    const raw = await handle.readFile("utf8");
    // Do not include JSON parse diagnostics (potential invite secrets) in logs.
    try {
      return receiptSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error("Invalid access notice receipt");
    }
  } finally {
    await handle.close();
  }
}

// getUpdates is serial. Keep one batch per configured bot; an empty suffix
// also checkpoints completion until the next access action replaces it.
async function publish(
  id: number,
  prepare: () => Notice[] | Promise<Notice[]>,
) {
  if (!BOT_USER_ID || !Number.isSafeInteger(id) || id < 0)
    throw new Error("Missing access notice identity");
  const file = join(DATA_DIR, `access-notice-${BOT_USER_ID}.json`);
  const checkpoint = (remaining: Notice[]) =>
    saveJsonAtomic(file, { id, remaining }, { mode: 0o600 });
  const receipt = await readReceipt(file);
  const replay = receipt?.id === id;
  const messages = replay ? receipt.remaining : await prepare();
  if (!replay) await checkpoint(messages);
  while (messages.length) {
    const result = (await tg("sendMessage", messages[0])) as { ok?: boolean };
    if (result.ok !== true)
      throw new Error("Telegram access message not delivered");
    messages.shift();
    await checkpoint(messages);
  }
}

function shortLabel(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/\s+/gu, " ").trim().slice(0, 100)
    : "";
}

function card(owner: string, kind: Kind, id: string, row: Row) {
  const target = kind === "guests" ? "guest" : "group";
  const label =
    kind === "guests" ? tr("Guest", "Гость") : tr("Group", "Группа");
  const status = tr(
    row.status,
    {
      pending: "ждёт решения",
      approved: "доступ открыт",
      denied: "заявка отклонена",
      revoked: "доступ закрыт",
    }[row.status],
  );
  const button = (text: string, action: string) => ({
    text,
    callback_data: `acc:${action}_${target}:${id}`,
  });
  return notice(
    owner,
    `${label} ${id} ${shortLabel(row.label)} — ${status}`,
    row.status === "pending"
      ? [
          button(tr("Approve", "Разрешить"), "approve"),
          button(tr("Deny", "Отклонить"), "deny"),
        ]
      : row.status === "approved"
        ? [button(tr("Revoke", "Отозвать доступ"), "revoke")]
        : [],
  );
}

function approved(kind: Kind) {
  return kind === "guests" ? currentGuests() : currentGroups();
}

function accessList(owner: string) {
  const registry = readAccessRegistry(DATA_DIR);
  const messages: Notice[] = [];
  for (const kind of ["guests", "groups"] as const) {
    const rows = registry[kind];
    for (const id of approved(kind))
      rows[id] ??= { status: "approved", label: "" };
    for (const [id, row] of Object.entries(rows)) {
      messages.push(card(owner, kind, id, row));
    }
  }
  return messages.length
    ? messages
    : [
        notice(
          owner,
          tr("No guests or groups yet.", "Пока нет ни гостей, ни групп."),
        ),
      ];
}

async function accessTap(data: string, owner: string) {
  const match = /^acc:(approve|deny|revoke)_(guest|group):(-?[1-9]\d*)$/u.exec(
    data,
  );
  if (!match) return [];
  const [, action, target, id] = match;
  const group = target === "group";
  if (group !== id.startsWith("-")) return [];
  const kind = group ? "groups" : "guests";
  const row = readAccessRegistry(DATA_DIR)[kind][id];
  const status =
    action === "approve"
      ? "approved"
      : action === "deny"
        ? "denied"
        : "revoked";
  // An obsolete pending card must not undo a denial or a later revocation.
  if (action === "revoke" ? !approved(kind).has(id) : row?.status !== "pending")
    return [];
  if (status === "approved") await createVault(kind, id);
  await (group ? setGroupStatus : setGuestStatus)(DATA_DIR, id, status);
  const messages = [card(owner, kind, id, { status, label: row?.label ?? "" })];
  if (!group && status === "approved")
    messages.push(
      notice(
        id,
        tr(
          "Welcome! Your access is approved.",
          "Доступ открыт. О чём поговорим?",
        ),
      ),
    );
  return messages;
}

function createVault(kind: Kind, id: string) {
  const scope = kind === "guests" ? `dm-${id}` : `group-${id}`;
  return mkdir(resolveScopeVaultDir(resolveVaultDir(ROOT), scope), {
    recursive: true,
    mode: 0o700,
  });
}

async function pending(kind: Kind, id: string, label: string) {
  const owner = ownerChat();
  if (!/^[1-9]\d*$/u.test(owner)) return [];
  const guest = kind === "guests";
  const first = guest && !readAccessRegistry(DATA_DIR).guests[id];
  const notify = await (guest ? recordPendingGuest : recordPendingGroup)(
    DATA_DIR,
    id,
    label,
  );
  if (!notify) return [];
  const messages = [card(owner, kind, id, { label, status: "pending" })];
  if (first)
    messages.push(
      notice(
        id,
        tr(
          "Your access request is waiting for owner approval.",
          "Заявка у владельца. Напишу, когда откроется доступ.",
        ),
      ),
    );
  return messages;
}

async function invite(owner: string, label: string) {
  const username = await resolveBotUsername();
  if (typeof username !== "string" || !/^\w{5,32}$/u.test(username))
    throw new Error("Cannot resolve Telegram bot username");
  const token = await createInviteToken(DATA_DIR, label);
  return [
    notice(
      owner,
      `${tr("Single-use invite:", "Ссылка на один вход. Действует 48 часов.\n")} https://t.me/${username}?start=${token}`,
    ),
  ];
}

// Called only for an authorized owner DM, after the pending-input rules release it.
export async function handleOwnerAccessCommand(
  id: number,
  owner: string,
  text: string,
) {
  const cmd = extractTelegramCommand(text);
  const arg = text.replace(/^\S+\s*/u, "");
  if (cmd === "/access") await publish(id, () => accessList(owner));
  else if (cmd === "/invite")
    await publish(id, () => invite(owner, shortLabel(arg)));
  else if (cmd === "/start" && arg)
    await publish(id, () => [
      notice(
        owner,
        tr(
          "This invite is not available.",
          "Эта ссылка уже не действует. Попроси новую у владельца.",
        ),
      ),
    ]);
  else return false;
  return true;
}

function factoryCommandTargetsBot(text: string, botUsername: unknown): boolean {
  const match = /^\/[A-Za-z0-9_]+(?:@(?<target>[A-Za-z0-9_]+))?(?=\s|$)/u.exec(
    text.trimStart(),
  );
  if (!match) return false;
  const target = match.groups?.target;
  if (target === undefined) return true;
  const username =
    typeof botUsername === "string"
      ? botUsername.trim().replace(/^@/u, "")
      : "";
  return username !== "" && target.toLowerCase() === username.toLowerCase();
}

function factoryMessagePayload(part: TelegramQueueMessage): boolean {
  const text = part.text ?? part.caption ?? "";
  if (text.trim()) return true;
  return Object.keys(part).some(
    (key) =>
      part[key] !== undefined &&
      !TELEGRAM_MESSAGE_ENVELOPE_KEYS.has(key) &&
      !TELEGRAM_MESSAGE_TEXT_KEYS.has(key),
  );
}

export function ownerFactoryGroupAddressed(
  message: TelegramQueueMessage,
  botUsername: unknown,
): boolean {
  const parts = Array.isArray(message.iva_parts)
    ? message.iva_parts
    : [message];
  if (!parts.some(factoryMessagePayload)) return false;
  return parts.some((part) => {
    const text = part?.text ?? part?.caption ?? "";
    if (text.trimStart().startsWith("/"))
      return factoryCommandTargetsBot(text, botUsername);
    return isReplyToBot(message) || addressesGroupBot(part, botUsername);
  });
}

async function verifyOwnerFactoryGroupMembership(options: {
  readonly chatType: string | undefined;
  readonly chatId: string | number | undefined;
  readonly userId: string | number | undefined;
  readonly isBot?: boolean;
  readonly owners: ReadonlySet<string>;
}): Promise<boolean> {
  return isAuthorizedOwnerFactoryGroup({
    ...options,
    allowedUsers: options.owners,
    ttlMs: 0,
    getChatMemberCount: async (chatId) => {
      const response = (await tg("getChatMemberCount", {
        chat_id: chatId,
      })) as {
        result?: unknown;
      };
      return response?.result;
    },
  });
}

export async function authorizedFactoryMessage(
  msg: TelegramQueueMessage | undefined,
) {
  if (
    !msg ||
    String(msg.chat?.id) !== ownerFactoryGroupId() ||
    !ownerFactoryGroupAddressed(msg, await groupMentionUsername(msg))
  )
    return false;
  return verifyOwnerFactoryGroupMembership({
    chatType: msg.chat?.type,
    chatId: msg.chat?.id,
    userId: msg.from?.id,
    isBot: msg.from?.is_bot,
    owners: allowedTelegramUsers(),
  });
}

// Only "control" can enter the owner's out-of-band command/wizard dispatcher.
export async function accessIngress(
  update: TelegramQueueUpdate,
): Promise<"control" | "inbox" | "consumed"> {
  // Telegram sends exactly one event. Never authorize one envelope and then
  // dispatch a different event from a malformed update.
  if (
    [
      update.message,
      update.callback_query,
      update.my_chat_member,
      update.stopped_message_generation,
    ].filter(Boolean).length > 1
  )
    return "consumed";
  const owners = new Set(
    [...allowedTelegramUsers()].filter((id) => isOwnerUserId(id)),
  );
  if (update.managed_bot) return "consumed";
  const member = update.my_chat_member;
  if (member) {
    const id = String(member.chat?.id);
    if (
      isGroupChatType(member.chat?.type) &&
      /^-[1-9]\d*$/u.test(id) &&
      ["member", "administrator"].includes(member.new_chat_member.status) &&
      !currentGroups().has(id)
    ) {
      await publish(update.update_id, () =>
        pending("groups", id, shortLabel(member.chat?.title)),
      );
    }
    return "consumed";
  }
  const cb = update.callback_query;
  if (cb) {
    const uid = String(cb.from?.id);
    const owner =
      !cb.from?.is_bot &&
      /^[1-9]\d*$/u.test(uid) &&
      owners.has(uid) &&
      cb.message?.chat?.type === "private" &&
      String(cb.message.chat.id) === uid;
    if (cb.data?.startsWith("hf:")) {
      const messageId = cb.message?.message_id;
      if (
        cb.inline_message_id !== undefined ||
        messageId === undefined ||
        !Number.isSafeInteger(messageId) ||
        messageId <= 0
      )
        return "consumed";
      let preview: { chatId: string; messageId: number } | null = null;
      if (owner && cb.from?.is_bot === false) {
        preview = { chatId: uid, messageId };
      } else if (cb.message?.chat) {
        const chatId = String(cb.message.chat.id);
        const factoryTap =
          cb.from?.is_bot === false &&
          isOwnerUserId(uid, process.env, owners) &&
          (await verifyOwnerFactoryGroupMembership({
            chatType: cb.message.chat.type,
            chatId,
            userId: uid,
            isBot: cb.from.is_bot,
            owners,
          }));
        if (factoryTap) preview = { chatId, messageId };
      }
      if (!preview) return "consumed";
      const previewTools = await import("#lib/factory-preview.ts").catch(
        () => null,
      );
      if (!previewTools) return "consumed";
      const text = await previewTools
        .decideFactoryHandoff(DATA_DIR, cb.data, preview)
        .catch(() => undefined); // stale, expired, wrong card, or store unavailable
      if (text) {
        await tg("editMessageText", {
          chat_id: preview.chatId,
          message_id: messageId,
          text,
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
      }
      // An edit failure must not schedule another send. The tap can still report the outcome.
      await tg("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: text ?? tr("Handoff unavailable.", "Не удалось передать задачу."),
      }).catch(() => {});
      return "consumed";
    }
    if (cb.data?.startsWith("fa:")) {
      const messageId = cb.message?.message_id;
      if (
        cb.inline_message_id !== undefined ||
        messageId === undefined ||
        !Number.isSafeInteger(messageId) ||
        messageId <= 0
      )
        return "consumed";
      let preview: { chatId: string; messageId: number } | null = null;
      if (owner && cb.from?.is_bot === false) {
        preview = { chatId: uid, messageId };
      } else if (cb.message?.chat) {
        const chatId = String(cb.message.chat.id);
        const factoryTap =
          cb.from?.is_bot === false &&
          isOwnerUserId(uid, process.env, owners) &&
          (await verifyOwnerFactoryGroupMembership({
            chatType: cb.message.chat.type,
            chatId,
            userId: uid,
            isBot: cb.from.is_bot,
            owners,
          }));
        if (factoryTap) preview = { chatId, messageId };
      }
      if (!preview) return "consumed";
      const previewTools = await import("#lib/factory-preview.ts").catch(
        () => null,
      );
      if (!previewTools) return "consumed";
      const text = await previewTools
        .decideFactoryOperatorAction(DATA_DIR, cb.data, preview)
        .catch(() => undefined); // stale, expired, wrong card, or store unavailable
      if (text) {
        await tg("editMessageText", {
          chat_id: preview.chatId,
          message_id: messageId,
          text,
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
      }
      await tg("answerCallbackQuery", {
        callback_query_id: cb.id,
        text:
          text ?? tr("Operator action unavailable.", "Действие недоступно."),
      }).catch(() => {});
      return "consumed";
    }
    if (cb.data?.startsWith("acc:")) {
      if (owner) {
        const data = cb.data;
        await publish(update.update_id, () => accessTap(data, uid));
        await tg("answerCallbackQuery", { callback_query_id: cb.id }).catch(
          () => {},
        );
      }
      return "consumed";
    }
    return owner
      ? "control"
      : replayableCallback(cb, owners)
        ? "inbox"
        : "consumed";
  }
  const msg = update.message;
  if (!msg) return "control"; // Native stop has its own authorization.
  const uid = String(msg.from?.id);
  if (
    process.env.IVA_LANDLOCK_SANDBOX !== "1" &&
    (!owners.has(uid) || msg.chat?.type !== "private")
  )
    return "consumed";
  const chat = String(msg.chat?.id);
  if (msg.from?.is_bot || !/^[1-9]\d*$/u.test(uid)) return "consumed";
  const text = (msg.text ?? msg.caption ?? "").trim();
  if (isGroupChatType(msg.chat?.type)) {
    if (chat === ownerFactoryGroupId()) {
      const username = await groupMentionUsername(msg);
      const ownerCandidate = isOwnerFactoryGroupCandidate({
        chatType: msg.chat?.type,
        chatId: chat,
        userId: uid,
        isBot: msg.from?.is_bot,
        allowedUsers: owners,
      });
      if (
        ownerCandidate &&
        ownerFactoryGroupAddressed(msg, username) &&
        (await verifyOwnerFactoryGroupMembership({
          chatType: msg.chat?.type,
          chatId: chat,
          userId: uid,
          isBot: msg.from?.is_bot,
          owners,
        }))
      )
        return "inbox";
      if (!currentGroups().has(chat)) return "consumed";
    }
    if (!currentGroups().has(chat)) {
      if (
        /^-[1-9]\d*$/u.test(chat) &&
        addressesGroupBot(msg, await groupMentionUsername(msg))
      )
        await publish(update.update_id, () =>
          pending("groups", chat, shortLabel(msg.chat?.title)),
        );
      return "consumed";
    }
    // /crons reaches control so the server-side group denial is an explicit reply
    // instead of a silent drop; every other owner-only command stays consumed.
    if (extractTelegramCommand(text) === "/crons") return "control";
    return isOwnerOnlyTelegramCommand(text, msg.chat?.type)
      ? "consumed"
      : "inbox";
  }
  if (msg.chat?.type !== "private" || chat !== uid) return "consumed";
  if (owners.has(uid)) return "control";
  const cmd = extractTelegramCommand(text);
  const arg = text.replace(/^\S+\s*/u, "");
  if (cmd === "/invite" || cmd === "/access") return "consumed";
  if (cmd === "/start" && arg) {
    await publish(update.update_id, async () => {
      if (
        !(await claimInviteToken(DATA_DIR, arg, uid, undefined, () =>
          createVault("guests", uid),
        ))
      )
        return [
          notice(
            uid,
            tr(
              "This invite is not available.",
              "Эта ссылка уже не действует. Попроси новую у владельца.",
            ),
          ),
        ];
      const messages = [
        notice(
          uid,
          tr(
            "Welcome! Your private chat is ready.",
            "Привет, я Гильберт. Это твой личный чат.",
          ),
        ),
      ];
      const admin = ownerChat();
      if (admin)
        messages.push(
          card(admin, "guests", uid, readAccessRegistry(DATA_DIR).guests[uid]),
        );
      return messages;
    });
    return "consumed";
  }
  if (currentGuests().has(uid)) {
    // Guests manage their own capped /crons subscriptions out-of-band; the command
    // handler recomputes the role from authenticated attributes before touching anything.
    if (extractTelegramCommand(text) === "/crons") return "control";
    return isOwnerOnlyTelegramCommand(text, "private") ? "consumed" : "inbox";
  }
  await publish(update.update_id, () =>
    pending(
      "guests",
      uid,
      shortLabel(msg.from?.first_name ?? msg.from?.username),
    ),
  );
  return "consumed";
}
