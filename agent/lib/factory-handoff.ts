import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, unlink, writeFile } from "node:fs/promises";
import {
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { join } from "node:path";
import { z } from "zod";
const MAX_HANDOFF_ENVELOPE_BYTES = 64 * 1024;
import { writeFileAtomic } from "./fs-atomic.ts";
import { scanAndRedactInboundSecrets } from "./inbound-secret-filter.ts";
import { scanOutbound } from "./security-gate.ts";
export const OWNER_FACTORY_TOOL_NAMES = Object.freeze([
  "prepare_factory_handoff",
  "read_factory_status",
  "factory_enqueue_draft",
  "factory_prioritize",
  "factory_pause_slot",
  "factory_unblock_slot",
] as const);

const TTL = 15 * 60_000;
const MAX_RECORDS = 256;
// Per row: <36 Ki UTF-16 units across draft, refs and chatId, up to six
// JSON bytes per escaped unit, plus 1 KiB for keys, punctuation and metadata.
const MAX_STORE_BYTES = MAX_RECORDS * (36 * 1024 * 6 + 1024);
const MAX_STATUS_BYTES = 4096;
const text = (max: number) => z.string().max(max).regex(/\S/u);
export const draftSchema = z.strictObject({
  target_topic: text(128).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
  kind: z.enum(["idea", "spec_draft", "context_note", "cto_brief"]),
  title: text(256),
  summary: text(2048),
  body: text(16_384),
  source_refs: z.array(text(512)).max(32).optional(),
});
const previewSchema = z.strictObject({
  chatId: text(128),
  messageId: z.int().positive(),
});
const recordSchema = z.strictObject({
  token: z.string().regex(/^hf_[0-9a-f]{32}$/u),
  draft: draftSchema,
  expiresAt: z.int().positive(),
  state: z.enum(["pending", "confirmed", "canceled", "expired"]),
  payloadSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  preview: previewSchema.optional(),
});
const storeSchema = z.array(recordSchema).max(MAX_RECORDS);
export type Draft = z.infer<typeof draftSchema>;
type Row = z.infer<typeof recordSchema>;
type State = Row["state"];
type Decision = "confirmed" | "canceled";
type Preview = z.infer<typeof previewSchema>;
export type Handoff<S extends State> = Omit<Row, "state"> & { state: S };

export function redactFactoryHandoffText(value: string): string {
  return scanOutbound(scanAndRedactInboundSecrets(value).redactedText).text;
}

function redactDraft(draft: Draft): Draft {
  return {
    target_topic: redactFactoryHandoffText(draft.target_topic),
    kind: draft.kind,
    title: redactFactoryHandoffText(draft.title),
    summary: redactFactoryHandoffText(draft.summary),
    body: redactFactoryHandoffText(draft.body),
    ...(draft.source_refs === undefined
      ? {}
      : { source_refs: draft.source_refs.map(redactFactoryHandoffText) }),
  };
}

function canonicalDeliveryPayload(draft: Draft, token: string): string {
  return JSON.stringify({
    target_topic: draft.target_topic,
    kind: draft.kind,
    title: draft.title,
    summary: draft.summary,
    body: draft.body,
    ...(draft.source_refs === undefined
      ? {}
      : { source_refs: draft.source_refs }),
    owner_confirmed: true,
    idempotency_key: token,
  });
}

function deliveryPayloadSha256(draft: Draft, token: string): string {
  return createHash("sha256")
    .update(canonicalDeliveryPayload(draft, token), "utf8")
    .digest("hex");
}

function payloadBound(
  row: Pick<Row, "draft" | "token" | "payloadSha256">,
): boolean {
  return row.payloadSha256 === deliveryPayloadSha256(row.draft, row.token);
}

function storeFailure(): never {
  // Filesystem and parser diagnostics may contain private paths or draft text.
  throw new Error("Handoff store unavailable");
}

async function load(file: string): Promise<Row[]> {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const st = await handle.stat();
    if (
      !st.isFile() ||
      (st.mode & 0o7777) !== 0o600 ||
      st.size < 1 ||
      st.size > MAX_STORE_BYTES
    )
      storeFailure();
    // Read at most one byte past the checked size, even if the inode grows.
    const bytes = Buffer.alloc(st.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        size,
        bytes.length - size,
        size,
      );
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== st.size) storeFailure();
    const contents = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes.subarray(0, size));
    return storeSchema.parse(JSON.parse(contents));
  } finally {
    await handle.close();
  }
}

type LockHolder = {
  readonly raw: string;
  readonly pid: number;
};

async function readLockHolder(lock: string): Promise<LockHolder | undefined> {
  let handle;
  try {
    handle = await open(
      lock,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    return undefined;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 1024) return undefined;
    const bytes = Buffer.alloc(stat.size);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        size,
        bytes.length - size,
        size,
      );
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) return undefined;
    const raw = bytes.toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return undefined;
    const pid = (parsed as { pid?: unknown }).pid;
    if (!Number.isSafeInteger(pid) || (pid as number) < 1) return undefined;
    return { raw, pid: pid as number };
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function lockHolderIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function acquireStoreLock(
  lock: string,
  failure: () => never = storeFailure,
  busyMessage = "Handoff store busy",
): Promise<void> {
  const metadata = `${JSON.stringify({
    pid: process.pid,
    createdAt: new Date().toISOString(),
  })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lock, metadata, { flag: "wx", mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") failure();
    }
    const holder = await readLockHolder(lock);
    if (holder !== undefined && lockHolderIsDead(holder.pid)) {
      const unchanged = await readLockHolder(lock);
      if (unchanged?.raw === holder.raw) {
        try {
          await unlink(lock);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") failure();
        }
        continue;
      }
    }
    throw new Error(busyMessage);
  }
  throw new Error(busyMessage);
}

// The decision, its preview check, expiry, and publication share one lock.
async function update<S extends State>(
  dir: string,
  token: string,
  change: (row: Row | undefined, now: number) => Handoff<S> | undefined,
): Promise<Handoff<S>> {
  const file = join(dir, "pending-handoffs.json");
  // Empty and legacy locks are never reclaimed by age. Only metadata whose
  // recorded holder PID is provably dead may be removed below.
  const lock = `${file}.lock`;
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(storeFailure);
  await acquireStoreLock(lock);
  try {
    const stored = await load(file).catch(storeFailure);
    const now = Date.now();
    // Keep terminal snapshots for one additional TTL; never evict a live draft.
    const rows = stored.filter((r) => r.expiresAt + TTL > now);
    let dirty = rows.length !== stored.length;
    for (const row of rows) {
      if (row.state === "pending" && row.expiresAt <= now) {
        row.state = "expired";
        dirty = true;
      }
    }
    const index = rows.findIndex((r) => r.token === token);
    const updated = change(rows[index], now);
    if (updated) {
      if (index >= 0) rows[index] = updated;
      else if (rows.length < MAX_RECORDS) rows.push(updated);
      else throw new Error("Handoff store full");
    }
    if (updated || dirty)
      await writeFileAtomic(file, JSON.stringify(rows), { mode: 0o600 }).catch(
        storeFailure,
      );
    if (!updated) throw new Error("Handoff unavailable or preview mismatch");
    return updated;
  } finally {
    await unlink(lock).catch(storeFailure);
  }
}

export async function stageHandoff(
  dir: string,
  input: unknown,
): Promise<Handoff<"pending">> {
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid handoff draft");
  const redacted = draftSchema.safeParse(redactDraft(parsed.data));
  if (!redacted.success) throw new Error("Invalid handoff draft");
  const draft = redacted.data;
  const envelope = JSON.stringify({
    name: "prepare_factory_handoff",
    arguments: draft,
  });
  if (Buffer.byteLength(envelope) > MAX_HANDOFF_ENVELOPE_BYTES)
    throw new Error("Invalid handoff draft");
  const token = `hf_${randomBytes(16).toString("hex")}`;
  const payloadSha256 = deliveryPayloadSha256(draft, token);
  return update(dir, token, (row, now) =>
    row
      ? undefined
      : {
          token,
          draft,
          state: "pending",
          expiresAt: now + TTL,
          payloadSha256,
        },
  );
}

function parsePreview(input: unknown): Preview {
  const parsed = previewSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid handoff preview");
  return parsed.data;
}

export async function bindHandoffPreview(
  dir: string,
  token: string,
  chatId: string,
  messageId: number,
) {
  const preview = parsePreview({ chatId, messageId });
  return update(dir, token, (row) =>
    row?.state === "pending" && !row.preview
      ? { ...row, state: "pending", preview }
      : undefined,
  );
}

export async function transitionHandoff<S extends Decision>(
  dir: string,
  token: string,
  next: S,
  expectedPreview?: Preview,
): Promise<Handoff<S>> {
  if (next !== "confirmed" && next !== "canceled")
    throw new Error("Invalid handoff decision");
  const expected =
    expectedPreview === undefined ? undefined : parsePreview(expectedPreview);
  return update(dir, token, (row) => {
    if (row?.state !== "pending") return undefined;
    if (next === "confirmed" && (!expected || !payloadBound(row)))
      return undefined;
    if (
      expected &&
      (row.preview?.chatId !== expected.chatId ||
        row.preview.messageId !== expected.messageId)
    )
      return undefined;
    return { ...row, state: next };
  });
}

async function readBearer(path: string): Promise<string> {
  // Verify the opened inode, not a pathname that may be swapped before read.
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await file.stat();
    if (
      !st.isFile() ||
      (st.mode & 0o7777) !== 0o600 ||
      st.size < 1 ||
      st.size > 4096
    )
      throw new Error("Invalid token file");
    const bytes = Buffer.alloc(st.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const bearer = bytes.toString("utf8").replace(/\r?\n$/u, "");
    if (bytesRead !== st.size || !/^[A-Za-z0-9._~+/-]+=*$/u.test(bearer))
      throw new Error("Invalid bearer");
    return bearer;
  } finally {
    await file.close();
  }
}

async function readStatus(
  body: AsyncIterable<Uint8Array> | null,
): Promise<Record<string, unknown>> {
  if (!body) throw new Error("Missing status");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > MAX_STATUS_BYTES) throw new Error("Status too large");
    chunks.push(chunk);
  }
  const status: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!status || typeof status !== "object" || Array.isArray(status))
    throw new Error("Invalid status");
  return status as Record<string, unknown>;
}

async function request(
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
  body?: string,
  statusProject?: string,
) {
  const origin = env.FACTORY_HANDOFF_URL;
  const path = env.FACTORY_HANDOFF_TOKEN_FILE;
  if (!origin || !path) throw new Error("Factory handoff not configured");
  // Validate the literal before URL normalization (aliases and default port 80).
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]+)$/u.exec(origin);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535)
    throw new Error("Invalid factory handoff origin");
  if (
    statusProject !== undefined &&
    !repoIdSchema.safeParse(statusProject).success
  )
    throw new Error("Invalid factory status project filter");
  try {
    const bearer = await readBearer(path);
    const post = body !== undefined;
    const statusQuery =
      !post && statusProject !== undefined
        ? `?project=${encodeURIComponent(statusProject)}`
        : "";
    const url =
      origin +
      (post ? "/api/hilbert-handoff" : `/api/factory-status${statusQuery}`);
    const options = {
      method: post ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(post && { "content-type": "application/json" }),
      },
      signal: AbortSignal.timeout(post ? 5000 : 3000),
    };
    async function consume(
      ok: boolean,
      stream: AsyncIterable<Uint8Array> | null,
    ) {
      if (!ok) throw new Error("Request rejected");
      if (post) return { ok: true };
      const status = await readStatus(stream);
      // Check decoded keys and values, including escaped and nested echoes.
      if (JSON.stringify(status).includes(bearer))
        throw new Error("Unsafe status");
      return status;
    }
    if (fetchImpl) {
      const response = await fetchImpl(url, {
        ...options,
        body,
        redirect: "error",
      });
      try {
        return await consume(
          response.ok && !response.redirected,
          response.body,
        );
      } finally {
        await response.body?.cancel();
      }
    }
    // Literal loopback only: bypass global proxy agents and Fetch's port blacklist.
    // node:http returns the first response; never issue a request to Location.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest(url, { ...options, agent: false }, resolve)
        .on("error", reject)
        .end(body);
    });
    try {
      const code = response.statusCode ?? 0;
      return await consume(code >= 200 && code < 300, response);
    } finally {
      response.destroy();
    }
  } catch {
    // Never propagate credential paths, echoed headers, bodies or transport errors.
    throw new Error("Factory handoff request failed");
  }
}

export async function deliverConfirmedHandoff(
  record: Handoff<"confirmed">,
  env = process.env,
  fetchImpl?: typeof fetch,
) {
  const parsed = recordSchema.safeParse(record);
  if (
    !parsed.success ||
    parsed.data.state !== "confirmed" ||
    !parsed.data.preview ||
    !payloadBound(parsed.data)
  )
    throw new Error("Confirmed handoff required");
  return request(
    env,
    fetchImpl,
    canonicalDeliveryPayload(parsed.data.draft, parsed.data.token),
  );
}

export function fetchFactoryStatus(
  env = process.env,
  fetchImpl?: typeof fetch,
  options?: { readonly project?: string },
) {
  return request(env, fetchImpl, undefined, options?.project);
}

// ── Bounded owner factory operator actions ──────────────────────────────────

export const OPERATOR_ACTION_TTL_MS = 15 * 60_000;
const MAX_OPERATOR_RECORDS = 128;
// The largest schema-valid row is well under 64 KiB even when every UTF-16
// unit is JSON-escaped. Keep a hard byte ceiling for load-time fail-closed behavior.
const MAX_OPERATOR_STORE_BYTES = MAX_OPERATOR_RECORDS * 64 * 1024;
const OPERATOR_STORE_UNAVAILABLE = "Operator action store unavailable";
const OPERATOR_ENDPOINT_UNAVAILABLE = "Factory operator endpoint unavailable";

const operatorText = (max: number) => z.string().max(max).regex(/\S/u);
const repoIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
const taskIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u);
const channelSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_/-]{0,63}$/u)
  .refine((value) => !value.includes("..") && !value.endsWith("/"));
const enqueueDraftParamsSchema = z.strictObject({
  repo_id: repoIdSchema,
  channel: channelSchema,
  title: operatorText(200),
  summary: operatorText(800),
  brief: operatorText(8000),
  priority: z.enum(["normal", "high"]).optional(),
  needs: z.array(taskIdSchema).max(8).optional(),
});
const prioritizeParamsSchema = z.strictObject({
  repo_id: repoIdSchema,
  task_id: taskIdSchema,
  priority: z.enum(["high", "normal", "low"]),
  reason: operatorText(400),
});
const pauseSlotParamsSchema = z.strictObject({
  repo_id: repoIdSchema,
  reason: operatorText(400),
});
const unblockSlotParamsSchema = z.strictObject({
  repo_id: repoIdSchema,
  task_id: taskIdSchema.optional(),
  reason: operatorText(400),
});
export const operatorActionSchemas = {
  enqueue_draft: enqueueDraftParamsSchema,
  prioritize: prioritizeParamsSchema,
  pause_slot: pauseSlotParamsSchema,
  unblock_slot: unblockSlotParamsSchema,
} as const;
export type OperatorAction = keyof typeof operatorActionSchemas;
export type OperatorActionParams =
  | z.infer<typeof enqueueDraftParamsSchema>
  | z.infer<typeof prioritizeParamsSchema>
  | z.infer<typeof pauseSlotParamsSchema>
  | z.infer<typeof unblockSlotParamsSchema>;
type OperatorActionState = "pending" | "confirmed" | "canceled" | "expired";
export type OperatorActionRecord<
  S extends OperatorActionState = OperatorActionState,
> = {
  token: string;
  action: OperatorAction;
  params: OperatorActionParams;
  expiresAt: number;
  state: S;
  ownerChatId: string;
  payloadSha256: string;
  signature: string;
  preview?: Preview;
};

const operatorRecordCore = {
  token: z.string().regex(/^fa_[0-9a-f]{32}$/u),
  expiresAt: z.int().positive(),
  state: z.enum(["pending", "confirmed", "canceled", "expired"]),
  ownerChatId: text(128),
  payloadSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  signature: z.string().regex(/^[0-9a-f]{64}$/u),
  preview: previewSchema.optional(),
};
const operatorRecordSchema = z.union([
  z.strictObject({
    ...operatorRecordCore,
    action: z.literal("enqueue_draft"),
    params: enqueueDraftParamsSchema,
  }),
  z.strictObject({
    ...operatorRecordCore,
    action: z.literal("prioritize"),
    params: prioritizeParamsSchema,
  }),
  z.strictObject({
    ...operatorRecordCore,
    action: z.literal("pause_slot"),
    params: pauseSlotParamsSchema,
  }),
  z.strictObject({
    ...operatorRecordCore,
    action: z.literal("unblock_slot"),
    params: unblockSlotParamsSchema,
  }),
]);
const operatorStoreSchema = z
  .array(operatorRecordSchema)
  .max(MAX_OPERATOR_RECORDS);
type StoredOperatorAction = z.infer<typeof operatorRecordSchema>;

const forbiddenOperatorPatterns = [
  /\bgit\s+push\b/u,
  /\bforce-push\b/u,
  /\bpush\s+--force\b/u,
  /\bpush\s+-f\b/u,
  /\brm\s+-rf\b/u,
  /\brm\s+-fr\b/u,
  /\bgit\s+reset\s+--hard\b/u,
  /\bgit\s+clean\s+-fd\b/u,
  /\bgit\s+branch\s+-d\b/u,
  /\bdrop\s+table\b/u,
  /\bdelete\s+from\b/u,
  /\btruncate\s+table\b/u,
  /\bshred\s+/u,
  /allowtestdeletion/u,
  /skip_review/u,
  /disable_l1/u,
  /disable_l2/u,
  /disable_review/u,
  /override_gate/u,
  /relax_scope_fence/u,
  /policy\.json/u,
  /darkfactory-dispatcher/u,
  /\bsystemctl\s+restart\b/u,
  /\bsystemctl\s+stop\b/u,
  /\.env/u,
  /token_file/u,
  /credentials\.toml/u,
  /authorized_keys/u,
];

function normalizedRedStopText(value: string): string {
  return value.toLowerCase().replace(/[\p{Cc}\p{Cf}\s]+/gu, " ");
}

function containsForbiddenOperatorText(value: unknown): boolean {
  if (typeof value === "string") {
    const normalized = normalizedRedStopText(value);
    return forbiddenOperatorPatterns.some((pattern) =>
      pattern.test(normalized),
    );
  }
  if (Array.isArray(value)) return value.some(containsForbiddenOperatorText);
  if (value !== null && typeof value === "object") {
    return Object.values(value).some(containsForbiddenOperatorText);
  }
  return false;
}

function schemaForOperatorAction(action: unknown) {
  if (
    typeof action !== "string" ||
    !Object.prototype.hasOwnProperty.call(operatorActionSchemas, action)
  )
    throw new Error("operator_action_forbidden");
  return operatorActionSchemas[action as OperatorAction];
}

export function assertAllowedOperatorAction(
  action: unknown,
  params: unknown,
): void {
  const schema = schemaForOperatorAction(action);
  if (containsForbiddenOperatorText(params))
    throw new Error("operator_action_forbidden");
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new Error("Invalid operator action params");
  if (containsForbiddenOperatorText(parsed.data))
    throw new Error("operator_action_forbidden");
}

function redactOperatorParams(
  action: OperatorAction,
  input: unknown,
): OperatorActionParams {
  const schema = operatorActionSchemas[action];
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid operator action params");
  const redact = (value: unknown): unknown => {
    if (typeof value === "string") return redactFactoryHandoffText(value);
    if (Array.isArray(value)) return value.map(redact);
    return value;
  };
  const redacted = schema.safeParse(
    Object.fromEntries(
      Object.entries(parsed.data).map(([key, value]) => [key, redact(value)]),
    ),
  );
  if (!redacted.success) throw new Error("Invalid operator action params");
  return redacted.data;
}

function canonicalOperatorPayload(
  action: OperatorAction,
  params: OperatorActionParams,
  token: string,
): string {
  return JSON.stringify({
    action,
    params,
    owner_confirmed: true,
    idempotency_key: token,
  });
}

function operatorPayloadSha256(
  action: OperatorAction,
  params: OperatorActionParams,
  token: string,
): string {
  return createHash("sha256")
    .update(canonicalOperatorPayload(action, params, token), "utf8")
    .digest("hex");
}

function operatorStoreFailure(): never {
  throw new Error(OPERATOR_STORE_UNAVAILABLE);
}

async function loadOperatorActions(
  file: string,
): Promise<StoredOperatorAction[]> {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const st = await handle.stat();
    if (
      !st.isFile() ||
      (st.mode & 0o7777) !== 0o600 ||
      st.size < 1 ||
      st.size > MAX_OPERATOR_STORE_BYTES
    )
      operatorStoreFailure();
    const bytes = Buffer.alloc(st.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        size,
        bytes.length - size,
        size,
      );
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== st.size) operatorStoreFailure();
    const contents = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes.subarray(0, size));
    return operatorStoreSchema.parse(JSON.parse(contents));
  } finally {
    await handle.close();
  }
}

async function readOperatorHmacKey(file: string): Promise<Buffer> {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    operatorStoreFailure();
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || (st.mode & 0o7777) !== 0o600 || st.size !== 32)
      operatorStoreFailure();
    const bytes = Buffer.alloc(32);
    const { bytesRead } = await handle.read(bytes, 0, 32, 0);
    if (bytesRead !== 32) operatorStoreFailure();
    return bytes;
  } finally {
    await handle.close();
  }
}

async function ensureOperatorHmacKey(dir: string): Promise<Buffer> {
  const file = join(dir, "factory-action-hmac.key");
  try {
    return await readOperatorHmacKey(file);
  } catch (error) {
    if (!(
      error instanceof Error && error.message === OPERATOR_STORE_UNAVAILABLE
    ))
      throw error;
  }
  const key = randomBytes(32);
  const temp = `${file}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  let handle;
  try {
    handle = await open(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
  } catch {
    operatorStoreFailure();
  }
  try {
    const { bytesWritten } = await handle.write(key);
    if (bytesWritten !== 32) operatorStoreFailure();
    await handle.sync();
    await handle.close();
    handle = undefined;
    try {
      await link(temp, file);
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        return readOperatorHmacKey(file);
      operatorStoreFailure();
    }
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
  }
  operatorStoreFailure();
}

function operatorSignature(
  key: Buffer,
  row: Pick<
    StoredOperatorAction,
    "token" | "expiresAt" | "payloadSha256" | "ownerChatId"
  >,
): string {
  return createHmac("sha256", key)
    .update(
      `${row.token}:${row.expiresAt}:${row.payloadSha256}:${row.ownerChatId}`,
      "utf8",
    )
    .digest("hex");
}

function hexEqual(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/u.test(left) || !/^[0-9a-f]{64}$/u.test(right))
    return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function authenticOperatorRow(row: StoredOperatorAction, key: Buffer): boolean {
  return (
    row.payloadSha256 ===
      operatorPayloadSha256(row.action, row.params, row.token) &&
    hexEqual(row.signature, operatorSignature(key, row))
  );
}

async function updateOperatorAction<S extends OperatorActionState>(
  dir: string,
  token: string,
  change: (
    row: StoredOperatorAction | undefined,
    now: number,
    key: Buffer,
  ) => StoredOperatorAction | undefined,
): Promise<OperatorActionRecord<S>> {
  const file = join(dir, "pending-factory-actions.json");
  const lock = `${file}.lock`;
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(
    operatorStoreFailure,
  );
  await acquireStoreLock(
    lock,
    operatorStoreFailure,
    "Operator action store busy",
  );
  try {
    const key = await ensureOperatorHmacKey(dir).catch(operatorStoreFailure);
    const stored = await loadOperatorActions(file).catch(operatorStoreFailure);
    const now = Date.now();
    const rows = stored.filter(
      (row) => row.expiresAt + OPERATOR_ACTION_TTL_MS > now,
    );
    let dirty = rows.length !== stored.length;
    for (const row of rows) {
      if (row.state === "pending" && row.expiresAt <= now) {
        row.state = "expired";
        dirty = true;
      }
    }
    const index = rows.findIndex((row) => row.token === token);
    const updated = change(rows[index], now, key);
    if (updated) {
      if (index >= 0) rows[index] = updated;
      else if (rows.length < MAX_OPERATOR_RECORDS) rows.push(updated);
      else throw new Error("Operator action store full");
    }
    if (updated || dirty)
      await writeFileAtomic(file, JSON.stringify(rows), { mode: 0o600 }).catch(
        operatorStoreFailure,
      );
    if (!updated)
      throw new Error("Operator action unavailable or preview mismatch");
    return updated as OperatorActionRecord<S>;
  } finally {
    await unlink(lock).catch(operatorStoreFailure);
  }
}

export async function stageOperatorAction(
  dir: string,
  action: unknown,
  rawParams: unknown,
  ownerChatId: unknown,
): Promise<OperatorActionRecord<"pending">> {
  assertAllowedOperatorAction(action, rawParams);
  const actionName = action as OperatorAction;
  const owner = text(128).safeParse(ownerChatId);
  if (!owner.success) throw new Error("Invalid operator action owner");
  const params = redactOperatorParams(actionName, rawParams);
  const token = `fa_${randomBytes(16).toString("hex")}`;
  return updateOperatorAction(dir, token, (row, now, key) => {
    if (row) return undefined;
    const expiresAt = now + OPERATOR_ACTION_TTL_MS;
    const payloadSha256 = operatorPayloadSha256(actionName, params, token);
    const unsigned = {
      token,
      expiresAt,
      payloadSha256,
      ownerChatId: owner.data,
    };
    return {
      ...unsigned,
      action: actionName,
      params,
      state: "pending",
      signature: operatorSignature(key, unsigned),
    } as StoredOperatorAction;
  });
}

export async function bindOperatorActionPreview(
  dir: string,
  token: string,
  chatId: string,
  messageId: number,
): Promise<OperatorActionRecord<"pending">> {
  const preview = parsePreview({ chatId, messageId });
  return updateOperatorAction(dir, token, (row, now, key) =>
    row?.state === "pending" &&
    row.expiresAt > now &&
    authenticOperatorRow(row, key) &&
    row.ownerChatId === chatId &&
    !row.preview
      ? { ...row, state: "pending", preview }
      : undefined,
  );
}

export async function transitionOperatorAction<
  S extends "confirmed" | "canceled",
>(
  dir: string,
  token: string,
  nextState: S,
  expectedPreview?: Preview,
): Promise<OperatorActionRecord<S>> {
  if (nextState !== "confirmed" && nextState !== "canceled")
    throw new Error("Invalid operator action decision");
  const expected =
    expectedPreview === undefined ? undefined : parsePreview(expectedPreview);
  return updateOperatorAction(dir, token, (row, now, key) => {
    if (
      row?.state !== "pending" ||
      row.expiresAt <= now ||
      !authenticOperatorRow(row, key)
    )
      return undefined;
    if (nextState === "confirmed" && (!expected || !row.preview))
      return undefined;
    if (
      expected &&
      (row.preview?.chatId !== expected.chatId ||
        row.preview.messageId !== expected.messageId)
    )
      return undefined;
    return { ...row, state: nextState };
  });
}

function parseConfirmedOperatorAction(record: unknown): StoredOperatorAction {
  const parsed = operatorRecordSchema.safeParse(record);
  if (
    !parsed.success ||
    parsed.data.state !== "confirmed" ||
    !parsed.data.preview ||
    parsed.data.payloadSha256 !==
      operatorPayloadSha256(
        parsed.data.action,
        parsed.data.params,
        parsed.data.token,
      )
  )
    throw new Error("Confirmed operator action required");
  assertAllowedOperatorAction(parsed.data.action, parsed.data.params);
  return parsed.data;
}

function operatorWirePayload(row: StoredOperatorAction): string {
  return JSON.stringify({
    action: row.action,
    params: row.params,
    owner_confirmed: true,
    idempotency_key: row.token,
    payload_sha256: row.payloadSha256,
  });
}

export async function deliverConfirmedOperatorAction(
  record: OperatorActionRecord<"confirmed">,
  env = process.env,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true }> {
  const row = parseConfirmedOperatorAction(record);
  const origin = env.FACTORY_HANDOFF_URL;
  const tokenPath = env.FACTORY_HANDOFF_TOKEN_FILE;
  if (!origin || !tokenPath) throw new Error("Factory handoff not configured");
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]+)$/u.exec(origin);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535)
    throw new Error("Invalid factory handoff origin");
  let endpointUnavailable = false;
  try {
    const bearer = await readBearer(tokenPath);
    const url = `${origin}/api/factory-operator-action`;
    const body = operatorWirePayload(row);
    const headers = {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
    };
    if (fetchImpl) {
      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      try {
        if (response.status === 404) endpointUnavailable = true;
        if (endpointUnavailable) throw new Error("Request rejected");
        if (!response.ok || response.redirected)
          throw new Error("Request rejected");
        return { ok: true };
      } finally {
        await response.body?.cancel();
      }
    }
    const options: RequestOptions & { redirect: "error" } = {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(5000),
      agent: false,
      redirect: "error",
    };
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest(url, options, resolve).on("error", reject).end(body);
    });
    try {
      const code = response.statusCode ?? 0;
      if (code === 404) endpointUnavailable = true;
      if (endpointUnavailable) throw new Error("Request rejected");
      if (code < 200 || code >= 300) throw new Error("Request rejected");
      return { ok: true };
    } finally {
      response.destroy();
    }
  } catch {
    if (endpointUnavailable) throw new Error(OPERATOR_ENDPOINT_UNAVAILABLE);
    throw new Error("Factory operator action request failed");
  }
}
