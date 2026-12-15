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
import {
  configuredProjectTopics,
  resolveActorProjectTopic,
} from "./project-topics.ts";
import {
  inspectStaffAlertSummary,
  sanitizeDf3StatusForTool,
} from "./staff-alerts.ts";
import { currentTelegramScope } from "./telegram-scope.ts";
import { isAuthorizedOwnerFactoryGroup } from "./telegram-allowlist.ts";
import type { ToolActor } from "./tool-scope.ts";

const statusInputSchema = z.strictObject({
  project: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)
    .optional(),
});

const prepareHandoffToolSchema = draftSchema.extend({
  target_topic: draftSchema.shape.target_topic.optional(),
});

function normalizeTopicSlug(value: string): string {
  return value.trim().replace(/^#/u, "").toLowerCase();
}

function validActorThreadId(
  actor: ToolActor | null | undefined,
): string | undefined {
  const raw = actor?.attributes?.message_thread_id;
  return typeof raw === "string" && /^[1-9]\d*$/u.test(raw) ? raw : undefined;
}

function operatorAction(name: string) {
  const key = name.slice("factory_".length);
  return name.startsWith("factory_") &&
    Object.hasOwn(operatorActionSchemas, key)
    ? (key as OperatorAction)
    : undefined;
}

export function factoryConfigured(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return Boolean(env.FACTORY_HANDOFF_URL && env.FACTORY_HANDOFF_TOKEN_FILE);
}

function allProjectsPaused(status: Record<string, unknown>): boolean {
  if (!Array.isArray(status.projects) || status.projects.length === 0)
    return false;
  return status.projects.every(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { paused?: unknown }).paused === true,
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
  const configured = factoryConfigured();
  if (
    !scope ||
    (!group && scope.role !== "owner") ||
    !OWNER_FACTORY_TOOL_NAMES.some((n) => n === name) ||
    (name !== "read_factory_status" && !configured)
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
  const boundTopic = resolveActorProjectTopic(actor);
  if (name === "read_factory_status") {
    const parsed = statusInputSchema.parse(input ?? {});
    if (
      boundTopic !== null &&
      parsed.project !== undefined &&
      parsed.project !== boundTopic.projectId
    ) {
      throw new Error("Factory status restricted to bound project topic");
    }
    const project = boundTopic?.projectId ?? parsed.project;
    if (!configured) {
      const staffAlerts = inspectStaffAlertSummary({
        status: null,
        dir: dataDir(),
        env: process.env,
      });
      return {
        ok: true,
        trust_level: "DATA_ONLY" as const,
        executable: false as const,
        available: false as const,
        mode: "read_only_draft" as const,
        ...(project ? { project } : {}),
        status: null,
        staff_alerts: staffAlerts,
        reason: "df3_bridge_not_configured" as const,
        message:
          "Darkfactory (df3) loopback bridge is not configured. Operating in read-only / draft mode: continue planning in this topic and send offline HTML plan reports via send_plan_report.",
      };
    }
    try {
      const status = await fetchFactoryStatus(
        process.env,
        undefined,
        project ? { project } : undefined,
      );
      const staffAlerts = inspectStaffAlertSummary({
        status,
        dir: dataDir(),
        env: process.env,
      });
      return {
        ok: true,
        trust_level: "DATA_ONLY" as const,
        executable: false as const,
        available: true as const,
        mode: allProjectsPaused(status)
          ? ("paused_read_only" as const)
          : ("live" as const),
        ...(project ? { project } : {}),
        status: sanitizeDf3StatusForTool(status),
        staff_alerts: staffAlerts,
      };
    } catch {
      const staffAlerts = inspectStaffAlertSummary({
        status: null,
        dir: dataDir(),
        env: process.env,
      });
      return {
        ok: true,
        trust_level: "DATA_ONLY" as const,
        executable: false as const,
        available: false as const,
        mode: "read_only_draft" as const,
        ...(project ? { project } : {}),
        status: null,
        staff_alerts: staffAlerts,
        reason: "df3_bridge_offline" as const,
        message:
          "Darkfactory (df3) loopback bridge is offline or paused. Operating in read-only / draft mode: continue planning in this topic and deliver offline HTML plan reports via send_plan_report.",
      };
    }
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
  const threadId = boundTopic?.threadId ?? validActorThreadId(actor);
  const options = {
    env,
    ownerChatId: chatId,
    ...(threadId ? { threadId } : {}),
  };
  const action = operatorAction(name);
  if (action) {
    let resolvedInput = input;
    if (
      boundTopic !== null &&
      typeof input === "object" &&
      input !== null &&
      !Array.isArray(input)
    ) {
      const record = input as Record<string, unknown>;
      if (record.repo_id === undefined) {
        resolvedInput = { ...record, repo_id: boundTopic.projectId };
      } else if (record.repo_id !== boundTopic.projectId) {
        throw new Error(
          "Factory operator target must match bound project topic",
        );
      }
    }
    const staged = await stageOperatorAction(
      dir,
      action,
      resolvedInput,
      chatId,
    );
    try {
      await sendFactoryOperatorPreview(dir, staged, options);
    } catch {
      await transitionOperatorAction(dir, staged.token, "canceled");
      throw new Error("Unverified preview canceled");
    }
  } else {
    let resolvedInput = input;
    if (
      boundTopic !== null &&
      typeof input === "object" &&
      input !== null &&
      !Array.isArray(input)
    ) {
      const record = input as Record<string, unknown>;
      if (
        record.target_topic === undefined ||
        (typeof record.target_topic === "string" && !record.target_topic.trim())
      ) {
        resolvedInput = { ...record, target_topic: boundTopic.projectId };
      } else if (
        typeof record.target_topic === "string" &&
        normalizeTopicSlug(record.target_topic) !== boundTopic.projectId
      ) {
        throw new Error(
          "Factory handoff target must match bound project topic",
        );
      }
    }
    const staged = await stageHandoff(dir, resolvedInput);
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
  const configured = factoryConfigured();
  const names = configured
    ? OWNER_FACTORY_TOOL_NAMES
    : configuredProjectTopics().size > 0
      ? (["read_factory_status"] as const)
      : ([] as const);
  if (names.length === 0) return {};
  const tools: Record<string, ToolDefinition> = {};
  for (const name of names) {
    const action = operatorAction(name);
    tools[name] = {
      __eveKind: "tool",
      description:
        name === "read_factory_status"
          ? "Read the current factory queue status, auth expiry warnings, and mem-guard health (DATA_ONLY; auto-filtered in project forum topics; degrades cleanly to read-only / draft mode if df3 is offline or paused)."
          : "Stage a factory preview for explicit Telegram confirmation. This does not submit.",
      inputSchema: action
        ? operatorActionSchemas[action]
        : name === "prepare_factory_handoff"
          ? prepareHandoffToolSchema
          : statusInputSchema,
      execute: (input, ctx) =>
        factoryCall(ctx.session.auth.current, name, input),
    };
  }
  return tools;
}
