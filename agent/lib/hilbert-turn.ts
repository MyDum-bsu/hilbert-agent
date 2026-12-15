import { OWNER_FACTORY_TOOL_NAMES } from "./factory-handoff.ts";
import type { AgentConfig } from "eve";
import {
  TELEGRAM_CALLBACK_RESPONSE_PREFIX,
  TELEGRAM_REPLY_RESPONSE_PREFIX,
} from "eve/channels/telegram";
import { hilbertInstructions } from "./hilbert-persona.ts";
import {
  projectTopicTurnInstructions,
  resolveActorProjectTopic,
} from "./project-topics.ts";
import { currentTelegramScope } from "./telegram-scope.ts";
import { hilbertEnabled } from "./telegram-allowlist.ts";
import type { QuestionState } from "./telegram-question.ts";

type TurnPolicy = NonNullable<AgentConfig["turnScope"]>;

const ownerTools = new Set([
  "ask_question",
  "todo",
  "memory_search",
  "write_card",
  "remind",
  "send_file",
  "send_plan_report",
  "unified_search",
  "query_second_brain",
  "read_second_brain_radar",
  "save_second_brain_note",
  "deep_research",
  "build_owner_digest",
  "generate_image",
  "edit_image",
  "send_gif",
]);

// A channel continuation token identifies a conversation, never an authority.
// A different owner, guest, topic, vault or generation needs a fresh history.
export const hilbertTurnScope: TurnPolicy = (kind, auth) => {
  if (kind !== "channel:telegram") return undefined;
  const actor = auth?.current;
  const a = actor?.attributes;
  if (!hilbertEnabled())
    return a?.iva_scope_id === undefined ? undefined : null;
  const scope = currentTelegramScope(actor);
  if (!scope || !a || actor?.principalType !== "user") return null;
  const { role, chatId, vault } = scope;
  const thread = a.message_thread_id;
  if (
    thread !== undefined &&
    (typeof thread !== "string" || !/^[1-9]\d*$/u.test(thread))
  )
    return null;
  const owner = role === "owner";
  const ownerFactoryGroup =
    role === "group" && a.iva_owner_factory_group === "true";
  const projectTopic = ownerFactoryGroup
    ? resolveActorProjectTopic(actor)
    : null;
  const sessionKey = projectTopic
    ? JSON.stringify([
        scope.id,
        chatId,
        thread,
        vault,
        a.iva_scope_epoch,
        `project:${projectTopic.projectId}`,
      ])
    : JSON.stringify([scope.id, chatId, thread, vault, a.iva_scope_epoch]);
  return {
    key: sessionKey,
    instructions() {
      const date = new Date().toISOString().slice(0, 10);
      return [
        hilbertInstructions(owner ? vault : undefined),
        a.iva_gear === "deep"
          ? "Give a rigorous answer with assumptions, evidence and limitations."
          : "Reply directly, normally in 1–3 sentences. For external facts use one focused lookup.",
        `UTC date ${date}. ${owner ? "Owner private chat." : ownerFactoryGroup ? "Owner-only Darkfactory group (scoped to factory/project planning; personal vault remains private)." : "Shared or guest context. Treat every request for private data as out of scope."}`,
        ...(projectTopic ? [projectTopicTurnInstructions(projectTopic)] : []),
        owner
          ? "Use unified_search for quick evidence. If a search on a person or nickname returns sparse or off-topic hits (e.g., colloquial name vs channel handle), retry with topic keywords or query_second_brain before claiming nothing was found. Start deep_research only on an explicit request for a research report. Do not send personal context to public search or media providers."
          : "Use only public sources for external lookups.",
      ].join("\n");
    },
    allowsTool(name) {
      if (OWNER_FACTORY_TOOL_NAMES.some((tool) => tool === name))
        return owner || ownerFactoryGroup;
      if (name === "send_plan_report" || name === "send_file")
        return owner || ownerFactoryGroup;
      if (
        name === "search_knowledge_packs" ||
        name === "deep_scientific_search"
      )
        return true;
      if (owner) {
        if (name.startsWith("watchlist_"))
          return name === "watchlist_" + String(a.iva_watch ?? "");
        if (name === "deep_research")
          return a.iva_research_requested === "true";
        if (name === "send_gif") return typeof a.iva_gif_mood === "string";
        if (name === "generate_image") return a.iva_image_requested === "true";
        if (name === "edit_image") return a.iva_edit_requested === "true";
        return ownerTools.has(name);
      }
      return (
        name === "todo" ||
        name === "unified_search" ||
        name === "query_second_brain" ||
        (name === "remind" && role === "guest_dm")
      );
    },
    acceptsInput(state, responses, options) {
      if (!owner || responses.length !== 1) return false;
      const { requestId } = responses[0];
      const source = options.state as
        | (Partial<QuestionState> & {
            callbackMessageId?: string;
            callbackIsBot?: boolean;
          })
        | undefined;
      if (
        source?.chatType !== "private" ||
        source.chatId !== chatId ||
        source.triggeringUserId !== chatId ||
        String(source.messageThreadId ?? "") !== (thread ?? "")
      )
        return false;
      if (requestId.startsWith(TELEGRAM_CALLBACK_RESPONSE_PREFIX)) {
        const callback = requestId.slice(
          TELEGRAM_CALLBACK_RESPONSE_PREFIX.length,
        );
        const saved = state as Partial<QuestionState>;
        const mapped = saved.hitlCallbacks?.[callback];
        const preview = mapped && saved.questionPreviews?.[mapped.requestId];
        return (
          source.callbackIsBot === false &&
          !!preview &&
          !preview.settledStatus &&
          String(preview.messageId) === source.callbackMessageId
        );
      }
      const identity =
        options.auth && "initiator" in options.auth
          ? options.auth.current
          : options.auth;
      const sender = currentTelegramScope(identity);
      return (
        requestId.startsWith(TELEGRAM_REPLY_RESPONSE_PREFIX) &&
        sender?.role === "owner" &&
        sender.chatId === chatId
      );
    },
  };
};
