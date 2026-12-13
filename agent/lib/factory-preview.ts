import { tr } from "./i18n.ts";
import {
  bindHandoffPreview,
  bindOperatorActionPreview,
  deliverConfirmedHandoff,
  deliverConfirmedOperatorAction,
  redactFactoryHandoffText,
  transitionHandoff,
  transitionOperatorAction,
  type Handoff,
  type OperatorActionRecord,
} from "./factory-handoff.ts";
import {
  allowedTelegramUsers,
  isGroupChatType,
  isOwnerUserId,
  ownerFactoryGroupId,
} from "./telegram-allowlist.ts";
import { redactNotice } from "./outbox.ts";

// Keep each model-authored field on its own labeled line. In particular,
// embedded newlines and bidi overrides cannot rearrange the confirmation UI.
function field(value: string, max: number): string {
  const chars = Array.from(value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim());
  return chars.length > max
    ? chars.slice(0, max).join("") + "…"
    : chars.join("");
}

// Called in the trusted prepare process (also by the locked turn's parent).
// Do not import poller config here: its bot token belongs to a different process.
function verifiedFactoryPreviewAccess(
  env: NodeJS.ProcessEnv,
  ownerChatId: string,
) {
  const pinnedDm =
    /^[1-9]\d*$/u.test(ownerChatId) && env.IVA_USER_ID === ownerChatId;
  const ownerFactoryGroup =
    env.IVA_OWNER_FACTORY_GROUP === "1" &&
    ownerChatId === ownerFactoryGroupId(env);
  if (
    env.IVA_SCOPE_ROLE !== "owner" ||
    env.IVA_SCOPE_ID !== "owner" ||
    !env.IVA_SCOPE_VAULT ||
    env.IVA_SCOPE_VAULT !== env.ASSISTANT_VAULT_DIR ||
    env.IVA_CHAT_ID !== ownerChatId ||
    (!pinnedDm && !ownerFactoryGroup) ||
    !isOwnerUserId(env.IVA_USER_ID, env, allowedTelegramUsers(env))
  )
    throw new Error("Pinned owner chat required");
  const botToken = env.TELEGRAM_BOT_TOKEN ?? "";
  const bot = /^([1-9]\d*):[\w-]+$/u.exec(botToken);
  if (!bot || (env.IVA_BOT_ID !== undefined && env.IVA_BOT_ID !== bot[1]))
    throw new Error("Invalid Telegram bot configuration");
  return { botToken, ownerFactoryGroup };
}

// Called in the trusted prepare process (also by the locked turn's parent).
// Do not import poller config here: its bot token belongs to a different process.
export async function sendFactoryHandoffPreview(
  dataDir: string,
  record: Handoff<"pending">,
  {
    env,
    ownerChatId,
    threadId,
    fetchImpl = fetch,
  }: {
    env: NodeJS.ProcessEnv;
    ownerChatId: string;
    threadId?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<void> {
  const { botToken, ownerFactoryGroup } = verifiedFactoryPreviewAccess(
    env,
    ownerChatId,
  );
  const { draft, token } = record;
  if (
    record.state !== "pending" ||
    record.expiresAt <= Date.now() ||
    !/^hf_[0-9a-f]{32}$/u.test(token)
  )
    throw new Error("Handoff unavailable");

  const validThread =
    ownerFactoryGroup &&
    typeof threadId === "string" &&
    /^[1-9]\d*$/u.test(threadId)
      ? Number(threadId)
      : undefined;
  const body = {
    chat_id: ownerChatId,
    ...(validThread !== undefined ? { message_thread_id: validThread } : {}),
    text: [
      tr("Proposed factory handoff", "Передать задачу в работу?"),
      `${tr("Topic:", "Раздел ·")} #${field(draft.target_topic, 128)}`,
      `${tr("Kind:", "Тип ·")} ${draft.kind}`,
      `${tr("Title:", "Задача ·")} ${field(draft.title, 180)}`,
      `${tr("Summary:", "Суть ·")} ${field(draft.summary, 420)}`,
      `${tr("Body:", "Фрагмент ·")} ${field(redactFactoryHandoffText(draft.body), 80)}`,
      `SHA-256${tr(":", " ·")} ${record.payloadSha256}`,
    ].join("\n"),
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: tr("Confirm Send", "Отправить"),
            callback_data: `hf:confirm:${token}`,
          },
          { text: tr("Cancel", "Отмена"), callback_data: `hf:cancel:${token}` },
        ],
      ],
    },
  };
  body.text = redactNotice(body.text);
  try {
    const response = await fetchImpl(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok || response.redirected) throw new Error();
    const result = (await response.json()) as {
      ok?: boolean;
      result?: { message_id?: number; chat?: { id?: number; type?: string } };
    };
    const { message_id: id, chat } = result.result ?? {};
    const receiptChatType = ownerFactoryGroup
      ? isGroupChatType(chat?.type)
      : chat?.type === "private";
    if (
      result.ok !== true ||
      id === undefined ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !receiptChatType ||
      !Number.isSafeInteger(chat?.id) ||
      String(chat?.id) !== ownerChatId
    )
      throw new Error("Invalid preview receipt");
    await bindHandoffPreview(dataDir, token, ownerChatId, id);
  } catch {
    // Never reflect Telegram errors/URLs. An unbound card is not authority.
    throw new Error(
      "Could not verify handoff preview delivery and binding; check the owner chat.",
    );
  }
}

// Called only after poller admission of a human owner tapping in their own DM.
// Return text for an edit only if this exact card won the terminal transition.
export async function decideFactoryHandoff(
  dataDir: string,
  data: string,
  preview: { chatId: string; messageId: number },
): Promise<string | undefined> {
  const match = /^hf:(confirm|cancel):(hf_[0-9a-f]{32})$/u.exec(data);
  if (!match) return;
  const [, action, token] = match;
  if (action === "cancel") {
    await transitionHandoff(dataDir, token, "canceled", preview);
    return tr("Canceled", "Отменено");
  }
  const record = await transitionHandoff(dataDir, token, "confirmed", preview);
  try {
    await deliverConfirmedHandoff(record);
    return `${tr("Sent to", "Отправлено в")} #${field(record.draft.target_topic, 128)}`;
  } catch {
    return tr(
      "Delivery uncertain. Check the factory before preparing another handoff.",
      "Нет подтверждения отправки. Проверь очередь перед повтором.",
    );
  }
}

function operatorTarget(record: OperatorActionRecord<"pending">): string {
  const params = record.params;
  if (record.action === "enqueue_draft" && "channel" in params)
    return `${params.repo_id}/${params.channel}`;
  if ("task_id" in params && params.task_id)
    return `${params.repo_id}/${params.task_id}`;
  return params.repo_id;
}

function operatorSummary(
  record: OperatorActionRecord<"pending">,
): readonly [string, string] {
  const params = record.params;
  if (record.action === "enqueue_draft" && "summary" in params)
    return [tr("Summary", "Суть"), params.summary];
  if ("reason" in params) return [tr("Reason", "Причина"), params.reason];
  return [tr("Summary", "Суть"), ""];
}

// Rendered only in the already verified owner DM or verified owner factory group.
export async function sendFactoryOperatorPreview(
  dataDir: string,
  record: OperatorActionRecord<"pending">,
  {
    env,
    ownerChatId,
    threadId,
    fetchImpl = fetch,
  }: {
    env: NodeJS.ProcessEnv;
    ownerChatId: string;
    threadId?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<void> {
  const { botToken, ownerFactoryGroup } = verifiedFactoryPreviewAccess(
    env,
    ownerChatId,
  );
  const { token } = record;
  if (
    record.state !== "pending" ||
    record.expiresAt <= Date.now() ||
    !/^fa_[0-9a-f]{32}$/u.test(token) ||
    record.ownerChatId !== ownerChatId
  )
    throw new Error("Operator action unavailable");
  const [summaryLabel, summary] = operatorSummary(record);
  const validThread =
    ownerFactoryGroup &&
    typeof threadId === "string" &&
    /^[1-9]\d*$/u.test(threadId)
      ? Number(threadId)
      : undefined;
  const body = {
    chat_id: ownerChatId,
    ...(validThread !== undefined ? { message_thread_id: validThread } : {}),
    text: [
      tr("Factory operator action", "Подтверди действие"),
      `${tr("Action:", "Действие ·")} ${field(record.action, 64)}`,
      `${tr("Target:", "Объект ·")} ${field(redactFactoryHandoffText(operatorTarget(record)), 180)}`,
      `${summaryLabel}${tr(":", " ·")} ${field(redactFactoryHandoffText(summary), 420)}`,
      `SHA-256${tr(":", " ·")} ${record.payloadSha256.slice(0, 16)}`,
      tr("TTL: 15m", "Подтверждение действует 15 минут."),
    ].join("\n"),
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: tr("✅ Execute", "✅ Выполнить"),
            callback_data: `fa:confirm:${token}`,
          },
          {
            text: tr("❌ Cancel", "❌ Отмена"),
            callback_data: `fa:cancel:${token}`,
          },
        ],
      ],
    },
  };
  body.text = redactNotice(body.text);
  try {
    const response = await fetchImpl(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok || response.redirected) throw new Error();
    const result = (await response.json()) as {
      ok?: boolean;
      result?: { message_id?: number; chat?: { id?: number; type?: string } };
    };
    const { message_id: id, chat } = result.result ?? {};
    const receiptChatType = ownerFactoryGroup
      ? isGroupChatType(chat?.type)
      : chat?.type === "private";
    if (
      result.ok !== true ||
      id === undefined ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !receiptChatType ||
      !Number.isSafeInteger(chat?.id) ||
      String(chat?.id) !== ownerChatId
    )
      throw new Error("Invalid preview receipt");
    await bindOperatorActionPreview(dataDir, token, ownerChatId, id);
  } catch {
    throw new Error(
      "Could not verify operator action preview delivery and binding; check the owner chat.",
    );
  }
}

// Called only after poller admission of a human owner tapping the exact bound card.
export async function decideFactoryOperatorAction(
  dataDir: string,
  data: string,
  preview: { chatId: string; messageId: number },
  env = process.env,
  fetchImpl?: typeof fetch,
): Promise<string | undefined> {
  const match = /^fa:(confirm|cancel):(fa_[0-9a-f]{32})$/u.exec(data);
  if (!match) return;
  const [, decision, token] = match;
  if (decision === "cancel") {
    await transitionOperatorAction(dataDir, token, "canceled", preview);
    return tr("Canceled", "Отменено");
  }
  const record = await transitionOperatorAction(
    dataDir,
    token,
    "confirmed",
    preview,
  );
  try {
    await deliverConfirmedOperatorAction(record, env, fetchImpl);
    return `${tr("Executed", "Выполнено")} ${field(record.action, 64)}`;
  } catch {
    return tr(
      "Delivery uncertain. Check the factory before preparing another operator action.",
      "Нет подтверждения выполнения. Перед повтором проверь статус действия.",
    );
  }
}
