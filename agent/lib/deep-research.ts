// Asynchronous Google Gemini Deep Research interactions: creation, durable scoped job
// accounting, polling, sanitization and one-shot Telegram delivery. The API key is
// transported only in the x-goog-api-key header and is scrubbed from every persisted or
// user-visible value.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  acquireFileLockSync,
  releaseFileLock,
  writeFileAtomicSync,
} from "./fs-atomic.ts";
import { sanitizeNonOwnerOutput } from "./output-privacy-guard.ts";
import { sanitizeInbound, scanOutbound } from "./security-gate.ts";

export const DEFAULT_DEEP_RESEARCH_MODEL = "deep-research-preview-04-2026";
export const MAX_DEEP_RESEARCH_MODEL = "deep-research-max-preview-04-2026";
export const DEEP_RESEARCH_STORE_FILE = "deep-research-jobs.json";
export const DEEP_RESEARCH_MAX_JOBS = 100;
export const DEEP_RESEARCH_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const DEEP_RESEARCH_DEFAULT_JOB_TIMEOUT_MS = 25 * 60_000;
export const DEEP_RESEARCH_INTERACTION_TIMEOUT_MS = 30_000;
export const DEEP_RESEARCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEEP_RESEARCH_COST_EUR = { standard: 0.2, max: 0.5 } as const;

const GOOGLE_INTERACTIONS_ORIGIN = "https://generativelanguage.googleapis.com";
const INTERACTION_ID_RE = /^[A-Za-z0-9_./:-]{4,256}$/u;
const JOB_ID_RE = /^dr_[0-9a-f]{16}$/u;
const STORE_VERSION = 1;
const BLOCKED_UNTRUSTED_SNIPPET = "[BLOCKED_UNTRUSTED_SNIPPET]";

export type DeepResearchDepth = keyof typeof DEEP_RESEARCH_COST_EUR;
export type DeepResearchLanguage = "ru" | "en";
export type DeepResearchScopeRole = "owner" | "guest_dm" | "group";
export type DeepResearchJobStatus =
  "running" | "completed" | "failed" | "timed_out";
export type DeepResearchInteractionStatus = "running" | "completed" | "failed";

export interface DeepResearchJob {
  readonly jobId: string;
  readonly interactionId: string;
  readonly model: string;
  readonly depth: DeepResearchDepth;
  readonly query: string;
  readonly language: DeepResearchLanguage;
  readonly status: DeepResearchJobStatus;
  readonly scopeRole: DeepResearchScopeRole;
  readonly scopeId: string;
  readonly chatId: string;
  readonly threadId?: string;
  readonly userId?: string;
  readonly estimatedEur: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly deliveredAt?: number;
  readonly summaryText?: string;
  readonly htmlFilename?: string;
  readonly errorCode?: string;
}

export type DeepResearchScopeIdentity =
  | {
      readonly role: DeepResearchScopeRole;
      readonly id: string;
      readonly chatId: string;
      readonly threadId?: string;
      readonly userId?: string;
    }
  | {
      readonly scopeRole: DeepResearchScopeRole;
      readonly scopeId: string;
      readonly chatId: string;
      readonly threadId?: string;
      readonly userId?: string;
    };

export interface DeepResearchCitation {
  readonly title: string;
  readonly url: string;
}

export interface DeepResearchInteractionResult {
  readonly status: DeepResearchInteractionStatus;
  readonly reportText: string;
  readonly citations: readonly DeepResearchCitation[];
  readonly errorCode?: string;
}

export interface DeepResearchDelivery {
  readonly summaryText: string;
  readonly html: string;
  /** Alias kept for callers that name the artifact rather than the payload. */
  readonly htmlReport: string;
  readonly htmlFilename: string;
  /** Alias of htmlFilename for delivery integrations. */
  readonly filename: string;
}

export interface DeepResearchPollResult {
  readonly checked: number;
  readonly completed: number;
  readonly failed: number;
  readonly timedOut: number;
  readonly delivered: number;
}

export interface DeepResearchDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export interface PollDeepResearchJobsDeps extends DeepResearchDeps {
  readonly dataDir: string;
  readonly sendMessage?: (
    job: DeepResearchJob,
    text: string,
  ) => Promise<unknown>;
  readonly sendDocument?: (
    job: DeepResearchJob,
    filePath: string,
    filename: string,
  ) => Promise<unknown>;
  readonly log?: (line: string) => void;
}

export class DeepResearchError extends Error {
  readonly code: string;

  constructor(code: string, message = code) {
    super(message);
    this.name = "DeepResearchError";
    this.code = code;
  }
}

type Store = {
  readonly version: typeof STORE_VERSION;
  readonly jobs: DeepResearchJob[];
};

// security-gate owns the shared redaction pass (and the installation inventory). The
// exact-value forms below mirror the shared secret rule for the per-request key material
// that is not necessarily present in process.env inside an injected test environment.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function percentEscapePattern(hex: string): string {
  return `[${hex.toLowerCase()}${hex.toUpperCase()}]`;
}

function secretFormPattern(form: string): string {
  const raw = escapeRegExp(form).replace(
    /%([0-9A-Fa-f]{2})/gu,
    (_match, hex: string) => `%${[...hex].map(percentEscapePattern).join("")}`,
  );
  return form.length < 4 ? `(?<![\\p{L}\\p{N}])${raw}(?![\\p{L}\\p{N}])` : raw;
}

function secretForms(secret: string): string[] {
  return [
    secret,
    ...secret
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret, "utf8").toString("base64"),
    Buffer.from(secret, "utf8").toString("base64url"),
  ];
}

function redactDeepResearchSecrets(
  text: string,
  secrets: readonly string[],
): string {
  const forms = new Set<string>();
  for (const secret of secrets)
    for (const form of secretForms(secret))
      if (form.length > 0) forms.add(form);
  const ordered = [...forms].sort((left, right) => right.length - left.length);
  const exact =
    ordered.length > 0
      ? text.replace(
          new RegExp(ordered.map(secretFormPattern).join("|"), "gu"),
          "<redacted>",
        )
      : text;
  return scanOutbound(exact).text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envOf(
  deps: DeepResearchDeps | undefined,
): Readonly<Record<string, string | undefined>> {
  return deps?.env ?? process.env;
}

function fetchOf(deps: DeepResearchDeps | undefined): typeof fetch {
  return deps?.fetchImpl ?? globalThis.fetch;
}

function nowOf(deps: DeepResearchDeps | undefined): number {
  return deps?.now?.() ?? Date.now();
}

function cleanErrorMessage(error: unknown, secrets: readonly string[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactDeepResearchSecrets(raw, secrets).slice(0, 300);
}

function asDeepResearchError(
  error: unknown,
  secrets: readonly string[],
): DeepResearchError {
  if (error instanceof DeepResearchError) {
    return new DeepResearchError(error.code, cleanErrorMessage(error, secrets));
  }
  return new DeepResearchError(
    "interaction_request_failed",
    cleanErrorMessage(error, secrets),
  );
}

export function resolveGeminiApiKey(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const direct = (env.GEMINI_API_KEY ?? "").trim();
  if (direct) return direct;
  const file = (env.GEMINI_API_ENV_FILE ?? "").trim();
  if (!file) return "";
  try {
    const parsed = parseEnv(readFileSync(file, "utf8"));
    return (parsed.GEMINI_API_KEY ?? "").trim();
  } catch {
    return "";
  }
}

export function resolveDeepResearchBaseUrl(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const raw =
    (env.GEMINI_API_BASE_URL ?? "").trim() || GOOGLE_INTERACTIONS_ORIGIN;
  if (/^https:\/\/generativelanguage\.googleapis\.com\/?$/iu.test(raw))
    return GOOGLE_INTERACTIONS_ORIGIN;
  const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):(\d{1,5})\/?$/u.exec(
    raw,
  );
  if (!loopback) throw new DeepResearchError("invalid_base_url");
  const port = Number(loopback[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new DeepResearchError("invalid_base_url");
  return new URL(raw).origin;
}

function requiredApiKey(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const key = resolveGeminiApiKey(env);
  if (!key) throw new DeepResearchError("missing_api_key");
  return key;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return (
    isRecord(value) &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === "function"
  );
}

async function boundedResponseText(response: Response): Promise<string> {
  const body = (response as unknown as { body?: unknown }).body;
  if (isAsyncIterable(body)) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > DEEP_RESEARCH_MAX_RESPONSE_BYTES)
        throw new DeepResearchError("interaction_response_too_large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > DEEP_RESEARCH_MAX_RESPONSE_BYTES)
    throw new DeepResearchError("interaction_response_too_large");
  return text;
}

async function interactionJson(
  response: Response,
  secrets: readonly string[],
): Promise<Record<string, unknown>> {
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await boundedResponseText(response)).slice(0, 200);
    } catch {
      // The status alone is still an honest, secret-free failure.
    }
    throw new DeepResearchError(
      `interaction_http_${response.status}`,
      redactDeepResearchSecrets(
        `HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        secrets,
      ),
    );
  }
  const text = await boundedResponseText(response);
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new DeepResearchError("invalid_interaction_response");
  }
}

function validInteractionId(value: unknown): value is string {
  return typeof value === "string" && INTERACTION_ID_RE.test(value);
}

export async function startDeepResearchInteraction(
  input: { readonly prompt: string; readonly model: string },
  deps: DeepResearchDeps = {},
): Promise<{ readonly interactionId: string }> {
  const env = envOf(deps);
  const apiKey = requiredApiKey(env);
  const secrets = [apiKey];
  try {
    const baseUrl = resolveDeepResearchBaseUrl(env);
    const response = await fetchOf(deps)(`${baseUrl}/v1beta/interactions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        model: input.model,
        input: input.prompt,
        background: true,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(DEEP_RESEARCH_INTERACTION_TIMEOUT_MS),
    });
    const payload = await interactionJson(response, secrets);
    const interactionId = payload.id ?? payload.name;
    if (!validInteractionId(interactionId))
      throw new DeepResearchError("invalid_interaction_id");
    return { interactionId };
  } catch (error) {
    throw asDeepResearchError(error, secrets);
  }
}

function normalizeInteractionStatus(
  value: unknown,
): DeepResearchInteractionStatus {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (["completed", "succeeded", "success", "done"].includes(raw))
    return "completed";
  if (["failed", "cancelled", "canceled", "error"].includes(raw))
    return "failed";
  return "running";
}

function textFromOutputs(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const chunks: string[] = [];
  for (const output of value) {
    if (typeof output === "string" && output.trim()) chunks.push(output);
    if (
      isRecord(output) &&
      typeof output.text === "string" &&
      output.text.trim()
    )
      chunks.push(output.text);
  }
  return chunks.join("\n\n").trim();
}

function extractReportText(payload: Record<string, unknown>): string {
  const outputs = textFromOutputs(payload.outputs);
  if (outputs) return outputs;
  for (const key of ["output", "response", "result"] as const) {
    const value = payload[key];
    if (isRecord(value) && typeof value.text === "string" && value.text.trim())
      return value.text;
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function validHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function citationFrom(value: unknown): DeepResearchCitation | null {
  if (typeof value === "string" && validHttpUrl(value))
    return { title: value, url: value };
  if (!isRecord(value)) return null;
  const web = isRecord(value.web) ? value.web : undefined;
  const url = [
    value.url,
    value.uri,
    value.link,
    value.sourceUrl,
    web?.uri,
    web?.url,
  ].find(validHttpUrl);
  if (!url) return null;
  const title = [value.title, value.name, value.label, web?.title].find(
    (candidate): candidate is string =>
      typeof candidate === "string" && !!candidate.trim(),
  );
  return { title: title?.trim() || url, url };
}

function collectCitations(
  value: unknown,
  found: DeepResearchCitation[],
  seen: Set<unknown>,
  depth = 0,
): void {
  if (
    depth > 6 ||
    value === null ||
    typeof value !== "object" ||
    seen.has(value)
  )
    return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const citation = citationFrom(item);
      if (citation) found.push(citation);
      else collectCitations(item, found, seen, depth + 1);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.citations)) {
    for (const item of record.citations) {
      const citation = citationFrom(item);
      if (citation) found.push(citation);
    }
  }
  const grounding = isRecord(record.groundingMetadata)
    ? record.groundingMetadata
    : undefined;
  if (grounding && Array.isArray(grounding.groundingChunks)) {
    for (const item of grounding.groundingChunks) {
      const citation = citationFrom(item);
      if (citation) found.push(citation);
    }
  }
  for (const nested of Object.values(record))
    collectCitations(nested, found, seen, depth + 1);
}

function extractCitations(
  payload: Record<string, unknown>,
  reportText: string,
): DeepResearchCitation[] {
  const found: DeepResearchCitation[] = [];
  collectCitations(payload, found, new Set());
  const markdown = /\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/gu;
  for (const match of reportText.matchAll(markdown)) {
    if (validHttpUrl(match[2]))
      found.push({ title: match[1].trim() || match[2], url: match[2] });
  }
  const byUrl = new Map<string, DeepResearchCitation>();
  for (const citation of found) {
    if (!byUrl.has(citation.url)) byUrl.set(citation.url, citation);
    if (byUrl.size >= 50) break;
  }
  return [...byUrl.values()];
}

export async function pollDeepResearchInteraction(
  interactionId: string,
  deps: DeepResearchDeps = {},
): Promise<DeepResearchInteractionResult> {
  const env = envOf(deps);
  const apiKey = requiredApiKey(env);
  const secrets = [apiKey];
  try {
    if (!validInteractionId(interactionId))
      throw new DeepResearchError("invalid_interaction_id");
    const baseUrl = resolveDeepResearchBaseUrl(env);
    const response = await fetchOf(deps)(
      `${baseUrl}/v1beta/interactions/${encodeURIComponent(interactionId)}`,
      {
        method: "GET",
        headers: { "x-goog-api-key": apiKey },
        redirect: "error",
        signal: AbortSignal.timeout(DEEP_RESEARCH_INTERACTION_TIMEOUT_MS),
      },
    );
    const payload = await interactionJson(response, secrets);
    const nested = isRecord(payload.interaction)
      ? payload.interaction
      : undefined;
    const status = normalizeInteractionStatus(
      payload.status ?? payload.state ?? nested?.status,
    );
    const reportText = extractReportText(payload);
    const errorValue = isRecord(payload.error) ? payload.error : undefined;
    const errorCodeRaw =
      errorValue?.code ?? errorValue?.message ?? payload.errorCode;
    const errorCode =
      typeof errorCodeRaw === "string" && errorCodeRaw.trim()
        ? redactDeepResearchSecrets(errorCodeRaw, secrets).slice(0, 120)
        : undefined;
    return {
      status,
      reportText,
      citations: extractCitations(payload, reportText),
      ...(errorCode ? { errorCode } : {}),
    };
  } catch (error) {
    throw asDeepResearchError(error, secrets);
  }
}

function storePath(dataDir: string): string {
  return join(dataDir, DEEP_RESEARCH_STORE_FILE);
}

function isJob(value: unknown): value is DeepResearchJob {
  if (!isRecord(value)) return false;
  return (
    typeof value.jobId === "string" &&
    typeof value.interactionId === "string" &&
    typeof value.model === "string" &&
    (value.depth === "standard" || value.depth === "max") &&
    typeof value.query === "string" &&
    (value.language === "ru" || value.language === "en") &&
    ["running", "completed", "failed", "timed_out"].includes(
      String(value.status),
    ) &&
    ["owner", "guest_dm", "group"].includes(String(value.scopeRole)) &&
    typeof value.scopeId === "string" &&
    typeof value.chatId === "string" &&
    typeof value.estimatedEur === "number" &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

function readStore(dataDir: string): Store {
  const path = storePath(dataDir);
  if (!existsSync(path)) return { version: STORE_VERSION, jobs: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new DeepResearchError("store_corrupt");
  }
  const rawJobs = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.jobs)
      ? parsed.jobs
      : null;
  if (!rawJobs) throw new DeepResearchError("store_corrupt");
  return {
    version: STORE_VERSION,
    jobs: rawJobs.filter(isJob).map((job) => ({ ...job })),
  };
}

function pruneJobs(
  jobs: readonly DeepResearchJob[],
  now: number,
): DeepResearchJob[] {
  const fresh = jobs.filter(
    (job) =>
      job.status === "running" ||
      now - job.updatedAt <= DEEP_RESEARCH_TERMINAL_RETENTION_MS,
  );
  const running = fresh.filter((job) => job.status === "running");
  const terminal = fresh
    .filter((job) => job.status !== "running")
    .sort((left, right) => right.updatedAt - left.updatedAt);
  const keptTerminal = terminal.slice(
    0,
    Math.max(0, DEEP_RESEARCH_MAX_JOBS - running.length),
  );
  return [...running, ...keptTerminal].sort(
    (left, right) => right.createdAt - left.createdAt,
  );
}

function writeStore(
  dataDir: string,
  jobs: readonly DeepResearchJob[],
  now: number,
): void {
  writeFileAtomicSync(
    storePath(dataDir),
    JSON.stringify(
      { version: STORE_VERSION, jobs: pruneJobs(jobs, now) },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

function mutateStore<T>(
  dataDir: string,
  now: number,
  mutate: (jobs: DeepResearchJob[]) => T,
): T {
  const path = storePath(dataDir);
  const lock = acquireFileLockSync(`${path}.lock`, {
    timeoutMs: 1_000,
    staleMs: 30_000,
    mode: 0o600,
  });
  if (!lock) throw new DeepResearchError("store_lock_unavailable");
  try {
    const store = readStore(dataDir);
    const jobs = store.jobs.map((job) => ({ ...job }));
    const result = mutate(jobs);
    writeStore(dataDir, jobs, now);
    return result;
  } finally {
    releaseFileLock(lock);
  }
}

function removeJob(dataDir: string, jobId: string, now: number): void {
  mutateStore(dataDir, now, (jobs) => {
    const index = jobs.findIndex((job) => job.jobId === jobId);
    if (index >= 0) jobs.splice(index, 1);
  });
}

function updateJob(
  dataDir: string,
  jobId: string,
  now: number,
  update: (job: DeepResearchJob) => Partial<DeepResearchJob> | null,
): DeepResearchJob | null {
  return mutateStore(dataDir, now, (jobs) => {
    const index = jobs.findIndex((job) => job.jobId === jobId);
    if (index < 0) return null;
    const patch = update(jobs[index]);
    if (!patch) return null;
    const next = {
      ...jobs[index],
      ...patch,
      updatedAt: now,
    } as DeepResearchJob;
    jobs[index] = next;
    return { ...next };
  });
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function configNumber(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed))
    throw new DeepResearchError("invalid_config", `${name} is invalid`);
  return Math.min(max, Math.max(min, parsed));
}

function budgetConfig(env: Readonly<Record<string, string | undefined>>) {
  const globalCap = configNumber(
    env,
    "DEEP_RESEARCH_DAILY_BUDGET_EUR",
    3,
    0,
    10,
  );
  return {
    globalCap,
    guestCap: Math.min(
      globalCap,
      configNumber(env, "DEEP_RESEARCH_GUEST_BUDGET_EUR", 0.5, 0, 10),
    ),
    ownerDailyCap: Math.floor(
      configNumber(env, "DEEP_RESEARCH_OWNER_DAILY_CAP", 10, 0, 10_000),
    ),
    guestDailyCap: Math.floor(
      configNumber(env, "DEEP_RESEARCH_GUEST_DAILY_CAP", 1, 0, 10_000),
    ),
  };
}

function jobTimeoutMs(
  env: Readonly<Record<string, string | undefined>>,
): number {
  return Math.floor(
    configNumber(
      env,
      "DEEP_RESEARCH_JOB_TIMEOUT_MS",
      DEEP_RESEARCH_DEFAULT_JOB_TIMEOUT_MS,
      1_000,
      24 * 60 * 60_000,
    ),
  );
}

function moneySpent(jobs: readonly DeepResearchJob[], day: string): number {
  const sum = jobs
    .filter((job) => utcDay(job.createdAt) === day)
    .reduce((total, job) => total + job.estimatedEur, 0);
  return Math.round(sum * 10_000) / 10_000;
}

function enforceQuotas(
  jobs: readonly DeepResearchJob[],
  input: {
    readonly depth: DeepResearchDepth;
    readonly scopeRole: DeepResearchScopeRole;
    readonly scopeId: string;
    readonly cost: number;
  },
  env: Readonly<Record<string, string | undefined>>,
  now: number,
): void {
  if (input.depth === "max" && input.scopeRole !== "owner")
    throw new DeepResearchError("owner_only_max_depth");
  const config = budgetConfig(env);
  const day = utcDay(now);
  const epsilon = 0.000_001;
  if (moneySpent(jobs, day) + input.cost > config.globalCap + epsilon)
    throw new DeepResearchError("global_daily_budget_exceeded");
  if (input.scopeRole === "owner") {
    const ownerToday = jobs.filter(
      (job) => job.scopeRole === "owner" && utcDay(job.createdAt) === day,
    ).length;
    if (ownerToday + 1 > config.ownerDailyCap)
      throw new DeepResearchError("owner_daily_cap_exceeded");
  } else {
    const guestJobs = jobs.filter((job) => job.scopeRole !== "owner");
    if (moneySpent(guestJobs, day) + input.cost > config.guestCap + epsilon)
      throw new DeepResearchError("guest_daily_budget_exceeded");
    const scopeToday = jobs.filter(
      (job) => job.scopeId === input.scopeId && utcDay(job.createdAt) === day,
    ).length;
    if (scopeToday + 1 > config.guestDailyCap)
      throw new DeepResearchError("guest_daily_cap_exceeded");
    if (
      jobs.some(
        (job) => job.status === "running" && job.scopeId === input.scopeId,
      )
    )
      throw new DeepResearchError("scope_concurrency_exceeded");
  }
  if (jobs.filter((job) => job.status === "running").length >= 3)
    throw new DeepResearchError("global_concurrency_exceeded");
}

function normalizeScope(scope: DeepResearchScopeIdentity): {
  readonly role: DeepResearchScopeRole;
  readonly id: string;
  readonly chatId: string;
  readonly threadId?: string;
  readonly userId?: string;
} {
  const role = "role" in scope ? scope.role : scope.scopeRole;
  const id = "id" in scope ? scope.id : scope.scopeId;
  if (
    !["owner", "guest_dm", "group"].includes(role) ||
    !id.trim() ||
    !scope.chatId.trim()
  )
    throw new DeepResearchError("invalid_scope");
  return {
    role,
    id: id.trim(),
    chatId: scope.chatId.trim(),
    ...(scope.threadId?.trim() ? { threadId: scope.threadId.trim() } : {}),
    ...(scope.userId?.trim() ? { userId: scope.userId.trim() } : {}),
  };
}

export interface StartDeepResearchJobInput {
  readonly query: string;
  readonly depth?: DeepResearchDepth;
  readonly language?: DeepResearchLanguage;
  readonly scopeRole?: DeepResearchScopeRole;
  readonly scopeId?: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly userId?: string;
  readonly scope?: DeepResearchScopeIdentity;
}

function startInputScope(
  input: StartDeepResearchJobInput,
): ReturnType<typeof normalizeScope> {
  if (input.scope) return normalizeScope(input.scope);
  return normalizeScope({
    scopeRole: input.scopeRole as DeepResearchScopeRole,
    scopeId: input.scopeId ?? "",
    chatId: input.chatId ?? "",
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.userId ? { userId: input.userId } : {}),
  });
}

export async function startDeepResearchJob(
  dataDir: string,
  input: StartDeepResearchJobInput,
  deps: DeepResearchDeps = {},
): Promise<DeepResearchJob> {
  const env = envOf(deps);
  const query = input.query.trim();
  if (!query || query.length > 2_000)
    throw new DeepResearchError("invalid_query");
  const depth = input.depth ?? "standard";
  if (depth !== "standard" && depth !== "max")
    throw new DeepResearchError("invalid_depth");
  const language = input.language ?? "ru";
  if (language !== "ru" && language !== "en")
    throw new DeepResearchError("invalid_language");
  const scope = startInputScope(input);
  if (depth === "max" && scope.role !== "owner")
    throw new DeepResearchError("owner_only_max_depth");
  const apiKey = requiredApiKey(env);
  const now = nowOf(deps);
  const cost = DEEP_RESEARCH_COST_EUR[depth];
  const model =
    depth === "max" ? MAX_DEEP_RESEARCH_MODEL : DEFAULT_DEEP_RESEARCH_MODEL;
  const jobId = `dr_${randomBytes(8).toString("hex")}`;
  if (!JOB_ID_RE.test(jobId))
    throw new DeepResearchError("job_id_generation_failed");
  const safeQuery = redactDeepResearchSecrets(query, [apiKey]).slice(0, 2_000);

  const reservation: DeepResearchJob = {
    jobId,
    interactionId: "",
    model,
    depth,
    query: safeQuery,
    language,
    status: "running",
    scopeRole: scope.role,
    scopeId: scope.id,
    chatId: scope.chatId,
    ...(scope.threadId ? { threadId: scope.threadId } : {}),
    ...(scope.userId ? { userId: scope.userId } : {}),
    estimatedEur: cost,
    createdAt: now,
    updatedAt: now,
  };
  mutateStore(dataDir, now, (jobs) => {
    enforceQuotas(
      jobs,
      { depth, scopeRole: scope.role, scopeId: scope.id, cost },
      env,
      now,
    );
    jobs.unshift(reservation);
  });

  try {
    const started = await startDeepResearchInteraction(
      { prompt: query, model },
      { ...deps, env },
    );
    const updated = updateJob(dataDir, jobId, nowOf(deps), (job) =>
      job.status === "running"
        ? { interactionId: started.interactionId }
        : null,
    );
    if (!updated) throw new DeepResearchError("job_reservation_lost");
    return updated;
  } catch (error) {
    try {
      removeJob(dataDir, jobId, nowOf(deps));
    } catch {
      // The original start failure is the actionable error.
    }
    throw error;
  }
}

function sameOwnership(
  job: DeepResearchJob,
  caller: ReturnType<typeof normalizeScope>,
): boolean {
  if (
    job.scopeRole === "owner" &&
    job.scopeId === "owner" &&
    caller.role === "owner" &&
    caller.id === "owner"
  )
    return true;
  return (
    job.scopeRole === caller.role &&
    job.scopeId === caller.id &&
    job.chatId === caller.chatId
  );
}

export function getDeepResearchJob(
  dataDir: string,
  jobId: string,
  callerScope: DeepResearchScopeIdentity,
): DeepResearchJob | null {
  const caller = normalizeScope(callerScope);
  const job = readStore(dataDir).jobs.find(
    (candidate) => candidate.jobId === jobId,
  );
  if (!job || !sameOwnership(job, caller)) return null;
  return { ...job };
}

export function listDeepResearchJobs(
  dataDir: string,
  callerScope: DeepResearchScopeIdentity,
  limit = 10,
): DeepResearchJob[] {
  const caller = normalizeScope(callerScope);
  return readStore(dataDir)
    .jobs.filter((job) => sameOwnership(job, caller))
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, Math.max(0, limit))
    .map((job) => ({ ...job }));
}

function sanitizeCitation(
  citation: DeepResearchCitation,
  secrets: readonly string[],
  nonOwner: boolean,
): DeepResearchCitation | null {
  const redactedTitle = redactDeepResearchSecrets(citation.title, secrets);
  const redactedUrl = redactDeepResearchSecrets(citation.url, secrets);
  if (!validHttpUrl(redactedUrl)) return null;
  const inbound = sanitizeInbound(redactedTitle, 1_000, { surface: "web" });
  let title = inbound.blocked ? BLOCKED_UNTRUSTED_SNIPPET : inbound.text;
  if (nonOwner) title = sanitizeNonOwnerOutput(title).text;
  return { title: title.trim() || redactedUrl, url: redactedUrl };
}

export function sanitizeDeepResearchReport(
  reportText: string,
  citations: readonly DeepResearchCitation[],
  options: {
    readonly secrets?: readonly string[];
    readonly scopeRole?: DeepResearchScopeRole;
  } = {},
): {
  readonly text: string;
  readonly citations: DeepResearchCitation[];
  readonly blocked: boolean;
  readonly flags: readonly string[];
} {
  const secrets = options.secrets ?? [];
  const nonOwner =
    options.scopeRole !== undefined && options.scopeRole !== "owner";
  const redacted = redactDeepResearchSecrets(reportText, secrets);
  const inbound = sanitizeInbound(redacted, 200_000, { surface: "web" });
  let text = inbound.blocked ? BLOCKED_UNTRUSTED_SNIPPET : inbound.text;
  if (nonOwner) text = sanitizeNonOwnerOutput(text).text;
  const cleanCitations = citations
    .map((citation) => sanitizeCitation(citation, secrets, nonOwner))
    .filter((citation): citation is DeepResearchCitation => citation !== null)
    .slice(0, 50);
  return {
    text,
    citations: cleanCitations,
    blocked: inbound.blocked,
    flags: inbound.flags,
  };
}

function stripInlineMarkdown(value: string): string {
  return value
    .replace(/\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/gu, "$1")
    .replace(/[*_`~]+/gu, "")
    .replace(/<[^>]+>/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function capText(value: string, maxChars: number): string {
  return value.slice(0, maxChars);
}

function reportTitle(text: string, fallback: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const heading = lines.find((line) => /^#{1,6}\s+/u.test(line));
  const source =
    heading ??
    lines.find((line) => !/^\s*(?:[-*•]|\d+[.)])\s+/u.test(line)) ??
    fallback;
  return capText(
    stripInlineMarkdown(source.replace(/^#{1,6}\s+/u, "")) || "Deep Research",
    180,
  );
}

function findingCandidates(
  text: string,
  citations: readonly DeepResearchCitation[],
): string[] {
  const lines = text.split(/\r?\n/u);
  const findings: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const clean = capText(stripInlineMarkdown(value), 240);
    if (clean.length < 18 || seen.has(clean)) return;
    if (/^(?:источники|references?|links?)\b/iu.test(clean)) return;
    seen.add(clean);
    findings.push(clean);
  };
  for (const line of lines) {
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/u.exec(line);
    if (bullet) push(bullet[1]);
  }
  if (findings.length >= 3) return findings.slice(0, 5);
  const prose = lines
    .filter((line) => !/^\s*(?:[-*•]|\d+[.)]|#{1,6})\s+/u.test(line))
    .join(" ")
    .replace(/<script\b[\s\S]*?<\/script>/giu, " ");
  for (const sentence of prose.split(/(?<=[.!?])\s+/u)) {
    if (!/^https?:\/\//u.test(sentence.trim())) push(sentence);
    if (findings.length >= 5) break;
  }
  if (findings.length < 3) {
    for (const line of lines) {
      if (!/^\s*(?:[-*•]|\d+[.)]|#{1,6})\s+/u.test(line)) push(line);
      if (findings.length >= 3) break;
    }
  }
  if (findings.length < 3) {
    for (const citation of citations) {
      push(`Источник: ${citation.title}`);
      if (findings.length >= 3) break;
    }
  }
  return findings.slice(0, 5);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function linkify(text: string): string {
  const urlRe = /https?:\/\/[^\s<>"'`]+/gu;
  let out = "";
  let offset = 0;
  for (const match of text.matchAll(urlRe)) {
    const index = match.index ?? 0;
    out += escapeHtml(text.slice(offset, index));
    let url = match[0];
    let trailing = "";
    while (/[.,;:!?]$/u.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    if (validHttpUrl(url)) {
      out += `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>${escapeHtml(trailing)}`;
    } else {
      out += escapeHtml(match[0]);
    }
    offset = index + match[0].length;
  }
  out += escapeHtml(text.slice(offset));
  return out;
}

function renderReportHtml(text: string): string {
  const lines = text.split(/\r?\n/u);
  const html: string[] = [];
  let listOpen = false;
  const closeList = () => {
    if (listOpen) html.push("</ul>");
    listOpen = false;
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(trimmed);
    if (heading) {
      closeList();
      html.push(`<h2>${linkify(stripInlineMarkdown(heading[2]))}</h2>`);
      continue;
    }
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/u.exec(trimmed);
    if (bullet) {
      if (!listOpen) html.push("<ul>");
      listOpen = true;
      html.push(`<li>${linkify(bullet[1])}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${linkify(trimmed)}</p>`);
  }
  closeList();
  return html.join("\n");
}

export function formatDeepResearchDelivery(
  job: DeepResearchJob,
  reportText: string,
  citations: readonly DeepResearchCitation[],
): DeepResearchDelivery {
  const clean = sanitizeDeepResearchReport(reportText, citations, {
    scopeRole: job.scopeRole,
  });
  const title = reportTitle(clean.text, job.query);
  const findings = findingCandidates(clean.text, clean.citations);
  const topCitations = clean.citations.slice(0, 5);
  const summaryParts = [
    `Тема: ${title}`,
    "",
    "Ключевые выводы:",
    ...findings.map((finding) => `- ${finding}`),
  ];
  if (topCitations.length > 0) {
    summaryParts.push("", "Источники:");
    topCitations.forEach((citation, index) => {
      summaryParts.push(
        `${index + 1}. ${stripInlineMarkdown(citation.title)} — ${citation.url}`,
      );
    });
  }
  const summaryText = capText(summaryParts.join("\n"), 1_200);

  const citationHtml = clean.citations.length
    ? `<section><h2>Источники</h2><ol>${clean.citations
        .slice(0, 20)
        .map(
          (citation) =>
            `<li><a href="${escapeHtml(citation.url)}">${escapeHtml(citation.title)}</a></li>`,
        )
        .join("")}</ol></section>`
    : "";
  const created = new Date(job.createdAt).toISOString();
  const htmlFilename = `deep-research-${job.jobId}.html`;
  const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;padding:24px;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#17202a;background:#fff}
main{max-width:760px;margin:0 auto}h1{font-size:1.55rem;line-height:1.25}h2{font-size:1.15rem;margin-top:1.5em}p,li{overflow-wrap:anywhere}a{color:#075ebb}.meta{color:#5b6570;font-size:.9rem}section{border-top:1px solid #e3e6ea;margin-top:24px;padding-top:12px}
</style>
</head>
<body><main>
<h1>${escapeHtml(title)}</h1>
<p class="meta">Deep Research · ${escapeHtml(job.model)} · ${escapeHtml(created)}</p>
<p class="meta">Запрос: ${escapeHtml(job.query)}</p>
${renderReportHtml(clean.text)}
${citationHtml}
</main></body>
</html>`;
  return {
    summaryText,
    html,
    htmlReport: html,
    htmlFilename,
    filename: htmlFilename,
  };
}

async function ensureTelegramOk(
  response: Response,
  secrets: readonly string[],
): Promise<void> {
  const payload = (await response.json().catch(() => null)) as {
    ok?: unknown;
    description?: unknown;
  } | null;
  if (!response.ok || payload?.ok !== true) {
    const detail =
      typeof payload?.description === "string"
        ? payload.description
        : `HTTP ${response.status}`;
    throw new DeepResearchError(
      "telegram_delivery_failed",
      redactDeepResearchSecrets(detail, secrets),
    );
  }
}

async function sendMessage(
  job: DeepResearchJob,
  text: string,
  deps: PollDeepResearchJobsDeps,
  secrets: readonly string[],
): Promise<void> {
  if (deps.sendMessage) {
    const result = await deps.sendMessage(job, text);
    if (result === false)
      throw new DeepResearchError("telegram_delivery_failed");
    return;
  }
  const token = (envOf(deps).TELEGRAM_BOT_TOKEN ?? "").trim();
  if (!token) throw new DeepResearchError("telegram_not_configured");
  const response = await fetchOf(deps)(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: job.chatId,
        ...(job.threadId ? { message_thread_id: job.threadId } : {}),
        text,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
  );
  await ensureTelegramOk(response, [...secrets, token]);
}

async function sendDocument(
  job: DeepResearchJob,
  filePath: string,
  filename: string,
  deps: PollDeepResearchJobsDeps,
  secrets: readonly string[],
): Promise<void> {
  if (deps.sendDocument) {
    const result = await deps.sendDocument(job, filePath, filename);
    if (result === false)
      throw new DeepResearchError("telegram_delivery_failed");
    return;
  }
  const token = (envOf(deps).TELEGRAM_BOT_TOKEN ?? "").trim();
  if (!token) throw new DeepResearchError("telegram_not_configured");
  const bytes = readFileSync(filePath);
  const form = new FormData();
  form.append("chat_id", job.chatId);
  if (job.threadId) form.append("message_thread_id", job.threadId);
  form.append("caption", "Полный HTML-отчёт Deep Research");
  form.append(
    "document",
    new Blob([new Uint8Array(bytes)], { type: "text/html" }),
    filename,
  );
  const response = await fetchOf(deps)(
    `https://api.telegram.org/bot${token}/sendDocument`,
    {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
  );
  await ensureTelegramOk(response, [...secrets, token]);
}

async function sendNoticeSafely(
  job: DeepResearchJob,
  text: string,
  deps: PollDeepResearchJobsDeps,
  secrets: readonly string[],
): Promise<void> {
  try {
    await sendMessage(job, text, deps, secrets);
  } catch (error) {
    deps.log?.(
      `deep-research: notice not delivered for ${job.jobId}: ${cleanErrorMessage(error, secrets)}`,
    );
  }
}

function timeoutNotice(job: DeepResearchJob, timeoutMs: number): string {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  return `Deep Research по запросу «${capText(job.query, 120)}» не завершился за отведённые ${minutes} мин. Задача остановлена по таймауту; попробуйте более узкий запрос.`;
}

function failureNotice(job: DeepResearchJob): string {
  return `Deep Research по запросу «${capText(job.query, 120)}» завершился с ошибкой. Попробуйте переформулировать запрос или повторить позже.`;
}

export async function pollDeepResearchJobs(
  deps: PollDeepResearchJobsDeps,
): Promise<DeepResearchPollResult> {
  const dataDir = deps.dataDir;
  const env = envOf(deps);
  const running = readStore(dataDir).jobs.filter(
    (job) => job.status === "running",
  );
  if (running.length === 0)
    return { checked: 0, completed: 0, failed: 0, timedOut: 0, delivered: 0 };
  const apiKey = resolveGeminiApiKey(env);
  const telegramToken = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const secrets = [apiKey, telegramToken].filter((value) => value.length > 0);

  const result = {
    checked: running.length,
    completed: 0,
    failed: 0,
    timedOut: 0,
    delivered: 0,
  };
  const timeoutMs = jobTimeoutMs(env);
  for (const job of running) {
    const currentNow = nowOf(deps);
    if (currentNow - job.createdAt > timeoutMs) {
      const transitioned = updateJob(
        dataDir,
        job.jobId,
        currentNow,
        (candidate) =>
          candidate.status === "running"
            ? { status: "timed_out" as const, errorCode: "job_timeout" }
            : null,
      );
      if (transitioned) {
        result.timedOut += 1;
        await sendNoticeSafely(
          job,
          timeoutNotice(job, timeoutMs),
          deps,
          secrets,
        );
      }
      continue;
    }

    let interaction: DeepResearchInteractionResult;
    try {
      interaction = await pollDeepResearchInteraction(job.interactionId, {
        ...deps,
        env,
      });
    } catch (error) {
      deps.log?.(
        `deep-research: poll failed for ${job.jobId}: ${cleanErrorMessage(error, secrets)}`,
      );
      continue;
    }
    if (interaction.status === "running") continue;

    if (interaction.status === "failed") {
      const transitioned = updateJob(
        dataDir,
        job.jobId,
        nowOf(deps),
        (candidate) =>
          candidate.status === "running"
            ? {
                status: "failed" as const,
                completedAt: nowOf(deps),
                ...(interaction.errorCode
                  ? { errorCode: interaction.errorCode }
                  : { errorCode: "interaction_failed" }),
              }
            : null,
      );
      if (transitioned) {
        result.failed += 1;
        await sendNoticeSafely(job, failureNotice(job), deps, secrets);
      }
      continue;
    }

    const redactedText = redactDeepResearchSecrets(
      interaction.reportText,
      secrets,
    );
    const redactedCitations = interaction.citations.map((citation) => ({
      title: redactDeepResearchSecrets(citation.title, secrets),
      url: redactDeepResearchSecrets(citation.url, secrets),
    }));
    const delivery = formatDeepResearchDelivery(
      job,
      redactedText,
      redactedCitations,
    );
    const scratchDir = join(dataDir, "superbot-scratch");
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    const filePath = join(scratchDir, delivery.htmlFilename);
    writeFileAtomicSync(filePath, delivery.html, { mode: 0o600 });
    let delivered = false;
    try {
      await sendMessage(job, delivery.summaryText, deps, secrets);
      await sendDocument(job, filePath, delivery.htmlFilename, deps, secrets);
      delivered = true;
    } catch (error) {
      deps.log?.(
        `deep-research: delivery failed for ${job.jobId}: ${cleanErrorMessage(error, secrets)}`,
      );
    } finally {
      rmSync(filePath, { force: true });
    }
    if (!delivered) continue;
    const persisted = updateJob(dataDir, job.jobId, nowOf(deps), (candidate) =>
      candidate.status === "running" && candidate.deliveredAt === undefined
        ? {
            status: "completed" as const,
            completedAt: nowOf(deps),
            deliveredAt: nowOf(deps),
            summaryText: delivery.summaryText,
            htmlFilename: delivery.htmlFilename,
          }
        : null,
    );
    if (persisted) {
      result.completed += 1;
      result.delivered += 1;
    }
  }
  return result;
}
