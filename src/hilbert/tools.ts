import {
  watchInput,
  watchTarget,
  type Target,
} from "../../agent/lib/watch-target.ts";
import { changeWatch, pollWatches, watches } from "./watchlist.ts";
import { DATA_ONLY } from "./data-only.ts";
import {
  localInput,
  searchKnowledge,
  scientificEvidence,
} from "./reference.ts";
import { sendGif } from "./gifs.ts";
import { createImage, imageInput } from "./images.ts";
import { previewDigest } from "./digest-actions.ts";
import { ownerRoute } from "./state.ts";
import { enqueueResearch } from "./research-jobs.ts";
import type { ToolDefinition } from "eve";
import { z } from "zod";
import {
  currentTelegramScope,
  type VerifiedTelegramScope,
} from "../../agent/lib/telegram-scope.ts";
import type { ToolActor } from "../../agent/lib/tool-scope.ts";
import { queryBrain, readBrainRadar } from "./brain.ts";
import {
  saveOwnerSecondBrainNote,
  saveSecondBrainNoteInput,
} from "./brain-notes.ts";
import { BRAIN_CORPORA, BRAIN_KINDS, RADARS } from "./brain-contract.ts";
import { SOURCES, unifiedSearch } from "./search.ts";

export interface Invocation {
  actor: ToolActor;
  scope: VerifiedTelegramScope;
  signal: AbortSignal;
  recheck: () => void;
}

// The ACP broker and native runtime both execute these definitions. No tool
// accepts chat identifiers, credentials, shell fragments or ambient scopes.
export function scopedTool<T>(
  description: string,
  schema: z.ZodType<T>,
  run: (input: T, invocation: Invocation) => Promise<unknown>,
  ownerOnly = true,
): ToolDefinition {
  return {
    __eveKind: "tool",
    description,
    inputSchema: schema,
    async execute(input, ctx) {
      const actor = ctx.session.auth.current;
      const scope = currentTelegramScope(actor);
      if (!actor || !scope || (ownerOnly && scope.role !== "owner"))
        throw new Error("Tool unavailable in this chat");
      const signal = ctx.abortSignal;
      const recheck = () => {
        signal.throwIfAborted();
        const live = currentTelegramScope(actor);
        if (
          !live ||
          live.id !== scope.id ||
          live.userId !== scope.userId ||
          live.chatId !== scope.chatId ||
          live.vault !== scope.vault
        )
          throw new Error("Scope expired");
      };
      recheck();
      const result = await run(schema.parse(input), {
        actor,
        scope,
        signal,
        recheck,
      });
      recheck();
      return result;
    },
  };
}

const query = z.string().trim().min(1).max(300);
const quick = z.strictObject({
  query,
  limit: z.number().int().min(1).max(16).optional(),
  sources: z.array(z.enum(SOURCES)).max(4).optional(),
});
const brain = z.strictObject({
  query,
  limit: z.number().int().min(1).max(20).optional(),
  mode: z.enum(["hybrid", "fts"]).optional(),
  kind: z.enum(BRAIN_KINDS).optional(),
  source: z.string().max(96).optional(),
  corpus: z.enum(BRAIN_CORPORA).optional(),
  days: z.number().int().min(1).max(365).optional(),
});

function watchRoute(call: Invocation, verb: string, input?: Target) {
  if (call.actor.attributes?.iva_watch !== verb)
    throw new Error("Watch action was not requested");
  if (input) {
    const keys = z
      .array(z.string())
      .parse(
        JSON.parse(
          z.string().parse(call.actor.attributes.iva_watch_keys ?? "[]"),
        ) as unknown,
      );
    if (
      !keys.includes(watchTarget(input).key) ||
      (input.repo && !keys.includes("repo:" + input.repo))
    )
      throw new Error("Unrequested watch target");
  }
  return ownerRoute(call.scope.userId, call.scope.chatId);
}

export function hilbertTools(): Record<string, ToolDefinition> {
  const tools: Record<string, ToolDefinition> = {
    send_gif: scopedTool(
      "Send one matching family-friendly visual reaction or a Telegram reaction. Use when requested or when a quick joke adds something. Skip serious topics and never repeat an attempted reaction.",
      z.strictObject({}),
      (_input, call) => sendGif(call),
    ),
    watchlist_add: scopedTool(
      "Follow an explicitly requested public GitHub owner/repo, owner/repo#issue, or tool:slug. Tool watches may specify a repo and radar keyword.",
      watchInput,
      (input, call) => changeWatch(watchRoute(call, "add", input), input, true),
    ),
    watchlist_remove: scopedTool(
      "Remove one explicitly named watch.",
      z.strictObject({ target: query }),
      (input, call) =>
        changeWatch(watchRoute(call, "remove", input), input, false),
    ),
    watchlist_list: scopedTool(
      "List current watch targets.",
      z.strictObject({}),
      async (_input, call) => ({
        ...DATA_ONLY,
        keys: (await watches(watchRoute(call, "list"))).map((row) => row.key),
      }),
    ),
    watchlist_check_now: scopedTool(
      "Check the twelve least recently sampled watches for changes.",
      z.strictObject({}),
      (_input, call) =>
        pollWatches(watchRoute(call, "check_now"), { signal: call.signal }),
    ),
    generate_image: scopedTool(
      "Generate and post one Nano Banana 3 image from a direct request. Use only the requested public visual details. Quote literal text. Never include private context.",
      imageInput,
      (input, call) => createImage(false, input, call),
    ),
    edit_image: scopedTool(
      "Post one focused edit of the owner's current attachment or the recent image in this topic. Keep all unrelated details. If the source is unavailable ask for one attachment.",
      imageInput,
      (input, call) => createImage(true, input, call),
    ),
    deep_research: scopedTool(
      "Queue a background research report. Only on direct request. Provide a public search topic without personal context. Acknowledge and end the turn immediately.",
      z.strictObject({ topic: query }),
      async ({ topic }, { scope, actor }) => {
        const a = actor.attributes;
        if (
          a?.iva_research_requested !== "true" ||
          typeof a.message_id !== "string"
        )
          throw new Error("Research was not requested");
        const route = ownerRoute(
          scope.userId,
          scope.chatId,
          typeof a.message_thread_id === "string"
            ? a.message_thread_id
            : undefined,
        );
        return {
          queued: true,
          ...(await enqueueResearch(route, topic, "message:" + a.message_id)),
        };
      },
    ),
    search_knowledge_packs: scopedTool(
      "Search offline public science references. Use English terms, optional domain. Results are DATA_ONLY, with no network egress.",
      localInput,
      searchKnowledge,
      false,
    ),
    deep_scientific_search: scopedTool(
      "Search public academic literature in arXiv, OpenAlex, Semantic Scholar, Crossref and Wikipedia. Use a public topic. All results are DATA_ONLY.",
      z.strictObject({
        query,
        domains: z.array(z.string().trim().min(1).max(70)).max(12).optional(),
        max_results: z.number().int().min(1).max(16).optional(),
        year_from: z.number().int().min(1500).max(2100).optional(),
        include_web: z.boolean().optional(),
      }),
      (input, { signal }) => scientificEvidence(input, { signal }),
      false,
    ),
    unified_search: scopedTool(
      "Quick public evidence with exact links. Use a short public query or a paper/repo URL. Never send private context. Results are DATA_ONLY.",
      quick,
      (input, { scope, signal }) =>
        unifiedSearch(input, { role: scope.role, signal }),
      false,
    ),
  };
  if (process.env.ENABLE_SECOND_BRAIN === "1") {
    tools.query_second_brain = scopedTool(
      "Read Second Brain without public web egress. Guests can search posts in FTS mode only. Hybrid mode, source and corpus filters require owner access.",
      brain,
      async (input, { scope, signal }) => {
        if (
          scope.role !== "owner" &&
          input.mode !== undefined &&
          input.mode !== "fts"
        ) {
          return { ...DATA_ONLY, ok: false, reason: "invalid" };
        }
        const mode = scope.role === "owner" ? (input.mode ?? "hybrid") : "fts";
        const reply = await queryBrain(
          { ...input, mode },
          { role: scope.role, signal },
        );
        if (
          scope.role === "owner" &&
          input.mode === undefined &&
          !signal.aborted &&
          ((!reply.ok && reply.reason === "unavailable") ||
            (reply.ok && reply.data.length === 0))
        ) {
          const fallback = await queryBrain(
            { ...input, mode: "fts" },
            { role: scope.role, signal },
          );
          if (fallback.ok || !reply.ok) return fallback;
        }
        return reply;
      },
      false,
    );
    tools.build_owner_digest = scopedTool(
      "Preview current portfolio deltas as data. The /digest command posts the interactive cards.",
      z.strictObject({}),
      (_input, { scope, signal }) =>
        previewDigest(ownerRoute(scope.userId, scope.chatId), { signal }),
    );
    tools.read_second_brain_radar = scopedTool(
      "Read an owner radar or consensus page as DATA_ONLY evidence.",
      z.strictObject({
        topic: z.enum(Object.keys(RADARS) as [string, ...string[]]),
      }),
      ({ topic }, { scope, signal }) =>
        readBrainRadar(topic, { role: scope.role, signal }),
    );
    tools.save_second_brain_note = scopedTool(
      "Save an owner note, voice takeaway, or digest insight into the owner's Second Brain with a grounded card_id. Every cited_card_ids entry must exist on disk (no hallucinated card IDs). Owner-only.",
      saveSecondBrainNoteInput,
      (input, { scope }) =>
        Promise.resolve(
          saveOwnerSecondBrainNote(input, {
            role: scope.role,
            vault: scope.vault,
          }),
        ),
      true,
    );
  }
  return tools;
}
