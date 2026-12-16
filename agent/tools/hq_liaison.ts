import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { dataDir } from "../lib/data-dir.ts";
import { isNonOwnerAuth } from "../lib/hilbert-scope.ts";

const DRAFT_TTL_MS = 30 * 60_000;

const TARGET_TO_DF3_TOPIC: Readonly<Record<string, string>> = {
  cto: "darkfactory",
  optimization: "optimization",
  autoresearcher: "autoresearcher",
  darkfactory: "darkfactory",
  hilbert: "hilbert-agent",
  "lh-interview-coach": "lh-interview-coach",
  armwrestling: "armwrestling-world-model",
};

export interface HqDraft {
  readonly token: string;
  readonly payloadSha256: string;
  readonly target: string;
  readonly route: "both" | "df3" | "bb";
  readonly kind: "idea" | "spec_draft" | "context_note" | "cto_brief";
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly source_refs?: readonly string[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  // Server-side approval stamped ONLY by an authenticated owner UI/Telegram callback
  // (never self-approved by model tool parameters).
  ownerApprovedAtMs?: number;
  ownerApprovedBy?: string;
  status: "pending" | "approved" | "partial" | "sent" | "canceled";
}

function draftPayloadHash(d: {
  readonly target: string;
  readonly route: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly source_refs?: readonly string[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        target: d.target,
        route: d.route,
        kind: d.kind,
        title: d.title,
        summary: d.summary,
        body: d.body,
        source_refs: d.source_refs ?? [],
      }),
      "utf8",
    )
    .digest("hex");
}

function draftsFile(env: NodeJS.ProcessEnv): string {
  const root = env.ASSISTANT_DATA_DIR?.trim()
    ? resolve(process.cwd(), env.ASSISTANT_DATA_DIR.trim())
    : resolve(process.cwd(), dataDir());
  return join(root, "hq-drafts.json");
}

function loadDrafts(env: NodeJS.ProcessEnv): HqDraft[] {
  const file = draftsFile(env);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as HqDraft[]) : [];
  } catch {
    return [];
  }
}

function saveDrafts(drafts: HqDraft[], env: NodeJS.ProcessEnv): void {
  const file = draftsFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const trimmed = drafts.slice(-64);
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

function updateDraftByToken(
  env: NodeJS.ProcessEnv,
  token: string,
  updater: (draft: HqDraft) => void,
): HqDraft | null {
  const fresh = loadDrafts(env);
  const found = fresh.find((d) => d.token === token);
  if (!found) return null;
  updater(found);
  saveDrafts(fresh, env);
  return found;
}

const TERMINAL_DRAFT_STATUSES = new Set<HqDraft["status"]>([
  "sent",
  "partial",
  "canceled",
]);

function assertDraftMutable(draft: HqDraft): string | null {
  if (TERMINAL_DRAFT_STATUSES.has(draft.status)) {
    return `Draft is already finalized (status=${draft.status}).`;
  }
  if (Date.now() > draft.expiresAtMs) {
    return "Draft expired; prepare a fresh brief.";
  }
  if (draft.payloadSha256 !== draftPayloadHash(draft)) {
    return "Draft integrity check failed.";
  }
  return null;
}

/**
 * Server-side owner confirmation gate: invoked ONLY by an authenticated owner button
 * callback (Telegram inline button or Sandbox owner button), NEVER by the LLM model.
 */
export function approveHqDraftServerSide(
  draftToken: string,
  ownerUserId: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly draft: HqDraft } | { readonly ok: false; readonly error: string } {
  const all = loadDrafts(env);
  const draft = all.find((d) => d.token === draftToken);
  if (!draft) return { ok: false, error: "Draft token not found." };
  const err = assertDraftMutable(draft);
  if (err) return { ok: false, error: err };
  draft.ownerApprovedAtMs = Date.now();
  draft.ownerApprovedBy = ownerUserId;
  draft.status = "approved";
  saveDrafts(all, env);
  return { ok: true, draft };
}

function readToken(inlineVal: string | undefined, fileVal: string | undefined): string {
  if (inlineVal?.trim()) return inlineVal.trim();
  if (fileVal?.trim() && existsSync(fileVal.trim())) {
    try {
      return readFileSync(fileVal.trim(), "utf8").trim();
    } catch {
      return "";
    }
  }
  return "";
}

function resolveHqEndpoint(env: NodeJS.ProcessEnv): {
  readonly mode: "hq-relay" | "df3-direct" | "unconfigured";
  readonly url: string;
  readonly token: string;
} {
  const relayUrl = (env.HQ_RELAY_URL ?? "").trim();
  const relayTok = readToken(env.HQ_RELAY_TOKEN, env.HQ_RELAY_TOKEN_FILE);
  if (relayUrl && relayTok) {
    return { mode: "hq-relay", url: relayUrl.replace(/\/+$/u, ""), token: relayTok };
  }
  const df3Url = (env.FACTORY_HANDOFF_URL ?? "").trim();
  const df3Tok = readToken(env.FACTORY_HANDOFF_TOKEN, env.FACTORY_HANDOFF_TOKEN_FILE);
  if (df3Url && df3Tok) {
    return { mode: "df3-direct", url: df3Url.replace(/\/+$/u, ""), token: df3Tok };
  }
  return { mode: "unconfigured", url: "", token: "" };
}

export async function executeHqLiaison(
  input: {
    readonly action: "targets" | "status" | "prepare_brief" | "send_brief" | "cancel_brief" | "recent";
    readonly target?: string;
    readonly route?: "both" | "df3" | "bb";
    readonly kind?: "idea" | "spec_draft" | "context_note" | "cto_brief";
    readonly title?: string;
    readonly summary?: string;
    readonly body?: string;
    readonly source_refs?: readonly string[];
    readonly draft_token?: string;
    readonly project?: string;
  },
  options: {
    readonly isOwner: boolean;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<Record<string, unknown>> {
  if (!options.isOwner) {
    return { ok: false, error: "HQ / CTO liaison is restricted to owner chats." };
  }
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoint = resolveHqEndpoint(env);
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);

  if (input.action === "prepare_brief") {
    if (!input.target?.trim() || !input.title?.trim() || !input.summary?.trim()) {
      return {
        ok: false,
        error: "prepare_brief requires target, title, and summary.",
      };
    }
    const now = Date.now();
    const core = {
      target: input.target.trim().toLowerCase(),
      route: input.route ?? ("both" as const),
      kind: input.kind ?? ("cto_brief" as const),
      title: input.title.trim().slice(0, 256),
      summary: input.summary.trim().slice(0, 2048),
      body: (input.body?.trim() || input.summary.trim()).slice(0, 16_000),
      ...(input.source_refs?.length ? { source_refs: input.source_refs.slice(0, 32) } : {}),
    };
    const draft: HqDraft = {
      token: `hf_${randomBytes(16).toString("hex")}`,
      payloadSha256: draftPayloadHash(core),
      ...core,
      createdAtMs: now,
      expiresAtMs: now + DRAFT_TTL_MS,
      status: "pending",
    };
    const all = loadDrafts(env);
    all.push(draft);
    saveDrafts(all, env);
    return {
      ok: true,
      draft_token: draft.token,
      preview: {
        target: draft.target,
        route: draft.route,
        kind: draft.kind,
        title: draft.title,
        summary: draft.summary,
      },
      telegram_buttons: `<tg-button-row><tg-button type="callback_data" data="hq:send:${draft.token}">Отправить в Штаб</tg-button><tg-button type="callback_data" style="danger" data="hq:cancel:${draft.token}">Отмена</tg-button></tg-button-row>`,
      next_step:
        "Show this brief preview to the owner with the exact telegram_buttons markup above. Dispatch executes server-side ONLY when the owner taps the confirmation button in private DM (models cannot self-approve).",
    };
  }

  if (input.action === "cancel_brief") {
    const all = loadDrafts(env);
    const found = all.find((d) => d.token === input.draft_token);
    if (!found) return { ok: false, error: "Draft not found" };
    if (TERMINAL_DRAFT_STATUSES.has(found.status)) {
      return {
        ok: false,
        error: `Cannot cancel finalized draft (status=${found.status}).`,
      };
    }
    found.ownerApprovedAtMs = undefined;
    found.ownerApprovedBy = undefined;
    found.status = "canceled";
    saveDrafts(all, env);
    return { ok: true, canceled: found.token };
  }

  if (input.action === "send_brief") {
    const all = loadDrafts(env);
    const draft = all.find((d) => d.token === input.draft_token);
    if (!draft) return { ok: false, error: "Draft token not found." };
    const stateErr = assertDraftMutable(draft);
    if (stateErr) return { ok: false, error: stateErr };
    if (draft.status !== "approved" || !draft.ownerApprovedAtMs) {
      return {
        ok: false,
        error:
          "Server-side owner confirmation required: brief must be approved by an authenticated owner button click before dispatch (models cannot self-approve).",
      };
    }
    if (endpoint.mode === "unconfigured") {
      return {
        ok: false,
        error:
          "HQ Coordination Center is not configured (set HQ_RELAY_URL + HQ_RELAY_TOKEN, or FACTORY_HANDOFF_URL + FACTORY_HANDOFF_TOKEN_FILE).",
      };
    }
    if (endpoint.mode === "df3-direct" && draft.route !== "df3") {
      return {
        ok: false,
        error: `Route '${draft.route}' requires HQ_RELAY_URL for BB delivery; df3-direct supports only route='df3'.`,
      };
    }

    const postUrl =
      endpoint.mode === "hq-relay"
        ? `${endpoint.url}/api/hq/handoff`
        : `${endpoint.url}/api/hilbert-handoff`;
    const mappedTopic = TARGET_TO_DF3_TOPIC[draft.target] ?? draft.target;
    const body =
      endpoint.mode === "hq-relay"
        ? {
            target: draft.target,
            route: draft.route,
            kind: draft.kind,
            title: draft.title,
            summary: draft.summary,
            body: draft.body,
            ...(draft.source_refs ? { source_refs: draft.source_refs } : {}),
            owner_confirmed: true,
            idempotency_key: draft.token,
          }
        : {
            target_topic: mappedTopic,
            kind: draft.kind,
            title: draft.title,
            summary: draft.summary,
            body: draft.body,
            ...(draft.source_refs ? { source_refs: draft.source_refs } : {}),
            owner_confirmed: true,
            idempotency_key: draft.token,
          };

    try {
      const res = await fetchImpl(postUrl, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.token}`,
        },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const handoffStatus =
        typeof json.handoff === "object" && json.handoff !== null
          ? (json.handoff as { status?: unknown }).status
          : undefined;
      if (!res.ok || json.ok === false) {
        const isPartial = json.partial === true || handoffStatus === "partial";
        const isDelivered = handoffStatus === "delivered";
        if (isPartial || isDelivered) {
          // Re-read fresh drafts from disk so concurrent operations on other drafts are never clobbered.
          updateDraftByToken(env, draft.token, (d) => {
            d.status = isDelivered ? "sent" : "partial";
            d.ownerApprovedAtMs = undefined;
            d.ownerApprovedBy = undefined;
          });
        }
        return {
          ok: false,
          partial: isPartial,
          status: res.status,
          error: `HQ dispatch failed (${res.status}): ${JSON.stringify(json).slice(0, 400)}`,
        };
      }
      // Re-read fresh drafts from disk so concurrent cancel/prepare on other drafts are preserved.
      updateDraftByToken(env, draft.token, (d) => {
        d.status = "sent";
        d.ownerApprovedAtMs = undefined;
        d.ownerApprovedBy = undefined;
      });
      return { ok: true, mode: endpoint.mode, receipt: json };
    } catch (error) {
      return {
        ok: false,
        error: `HQ dispatch network error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (endpoint.mode === "unconfigured") {
    return {
      ok: false,
      error: "HQ Coordination Center not configured (set HQ_RELAY_URL + HQ_RELAY_TOKEN).",
    };
  }

  const path =
    input.action === "targets"
      ? "/api/hq/targets"
      : input.action === "recent"
        ? "/api/hq/handoffs"
        : endpoint.mode === "hq-relay"
          ? `/api/hq/status${input.project ? `?project=${encodeURIComponent(input.project)}` : ""}`
          : `/api/factory-status${input.project ? `?project=${encodeURIComponent(input.project)}` : ""}`;

  try {
    const res = await fetchImpl(`${endpoint.url}${path}`, {
      method: "GET",
      signal,
      headers: { Authorization: `Bearer ${endpoint.token}` },
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HQ API HTTP ${res.status}`, details: json };
    }
    return { ok: true, mode: endpoint.mode, trust_level: "DATA_ONLY", executable: false, data: json };
  } catch (error) {
    return {
      ok: false,
      error: `HQ API unreachable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export default defineTool({
  description:
    "Owner liaison with CTO, D-132 Project Team Leads (BB threads), and Darkfactory (df3). " +
    "Use targets/status/recent to inspect HQ state and prepare_brief to stage a task/request for owner button confirmation.",
  inputSchema: z.object({
    action: z.enum([
      "targets",
      "status",
      "prepare_brief",
      "cancel_brief",
      "recent",
    ]),
    target: z
      .string()
      .optional()
      .describe("Target slug: cto | optimization | autoresearcher | darkfactory | hilbert | lh-interview-coach | armwrestling"),
    route: z.enum(["both", "df3", "bb"]).optional().describe("Delivery channel (default: both)"),
    kind: z.enum(["idea", "spec_draft", "context_note", "cto_brief"]).optional(),
    title: z.string().max(256).optional(),
    summary: z.string().max(2048).optional(),
    body: z.string().max(16_000).optional(),
    source_refs: z.array(z.string().max(512)).max(32).optional(),
    draft_token: z.string().optional().describe("Token returned by prepare_brief"),
    project: z.string().optional().describe("Optional project filter for status"),
  }),
  async execute(input, ctx) {
    return executeHqLiaison(input, {
      isOwner: !isNonOwnerAuth(ctx.session.auth),
      signal: ctx.abortSignal,
    });
  },
});
