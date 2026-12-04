import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, unlink, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { MAX_HANDOFF_ENVELOPE_BYTES } from "./factory-handoff-relay.ts";
import { writeFileAtomic } from "./fs-atomic.ts";
import { scanAndRedactInboundSecrets } from "./inbound-secret-filter.ts";
import { scanOutbound } from "./security-gate.ts";

const TTL = 15 * 60_000;
const MAX_RECORDS = 256;
// Per row: <36 Ki UTF-16 units across draft, refs and chatId, up to six
// JSON bytes per escaped unit, plus 1 KiB for keys, punctuation and metadata.
const MAX_STORE_BYTES = MAX_RECORDS * (36 * 1024 * 6 + 1024);
const MAX_STATUS_BYTES = 4096;
const text = (max: number) => z.string().max(max).regex(/\S/u);
const draftSchema = z.strictObject({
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

function payloadBound(row: Pick<Row, "draft" | "token" | "payloadSha256">): boolean {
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
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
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

async function acquireStoreLock(lock: string): Promise<void> {
  const metadata = `${JSON.stringify({
    pid: process.pid,
    createdAt: new Date().toISOString(),
  })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lock, metadata, { flag: "wx", mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") storeFailure();
    }
    const holder = await readLockHolder(lock);
    if (holder !== undefined && lockHolderIsDead(holder.pid)) {
      const unchanged = await readLockHolder(lock);
      if (unchanged?.raw === holder.raw) {
        try {
          await unlink(lock);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") storeFailure();
        }
        continue;
      }
    }
    throw new Error("Handoff store busy");
  }
  throw new Error("Handoff store busy");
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
  const envelope = JSON.stringify({ name: "prepare_factory_handoff", arguments: draft });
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
) {
  const origin = env.FACTORY_HANDOFF_URL;
  const path = env.FACTORY_HANDOFF_TOKEN_FILE;
  if (!origin || !path) throw new Error("Factory handoff not configured");
  // Validate the literal before URL normalization (aliases and default port 80).
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]+)$/u.exec(origin);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535)
    throw new Error("Invalid factory handoff origin");
  try {
    const bearer = await readBearer(path);
    const post = body !== undefined;
    const url = origin + (post ? "/api/hilbert-handoff" : "/api/factory-status");
    const options = {
      method: post ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(post && { "content-type": "application/json" }),
      },
      signal: AbortSignal.timeout(post ? 5000 : 3000),
    };
    async function consume(ok: boolean, stream: AsyncIterable<Uint8Array> | null) {
      if (!ok) throw new Error("Request rejected");
      if (post) return { ok: true };
      const status = await readStatus(stream);
      // Check decoded keys and values, including escaped and nested echoes.
      if (JSON.stringify(status).includes(bearer))
        throw new Error("Unsafe status");
      return status;
    }
    if (fetchImpl) {
      const response = await fetchImpl(url, { ...options, body, redirect: "error" });
      try {
        return await consume(response.ok && !response.redirected, response.body);
      } finally {
        await response.body?.cancel();
      }
    }
    // Literal loopback only: bypass global proxy agents and Fetch's port blacklist.
    // node:http returns the first response; never issue a request to Location.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest(url, { ...options, agent: false }, resolve).on("error", reject).end(body);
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

export function fetchFactoryStatus(env = process.env, fetchImpl?: typeof fetch) {
  return request(env, fetchImpl);
}
