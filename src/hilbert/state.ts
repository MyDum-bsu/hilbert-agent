import { createHash } from "node:crypto";
import {
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataDir } from "../../agent/lib/data-dir.ts";
import {
  acquireFileLock,
  releaseFileLock,
  writeFileAtomic,
} from "../../agent/lib/fs-atomic.ts";
import { withRegularFile } from "../../agent/lib/scoped-vault-files.ts";
import {
  hilbertEnabled,
  isOwnerUserId,
} from "../../agent/lib/telegram-allowlist.ts";
import { scopeEpoch } from "../../agent/lib/telegram-scope.ts";

const id = z.string().regex(/^[1-9]\d{0,18}$/u);
export const RecipientSchema = z.strictObject({
  chat: id,
  user: id,
  thread: id.optional(),
  epoch: z.string(),
  bot: z.string(),
});
export type Recipient = z.infer<typeof RecipientSchema>;

export function fingerprint(...values: string[]) {
  return createHash("sha256")
    .update(JSON.stringify(values))
    .digest("base64url")
    .slice(0, 24);
}

export function ownerRoute(
  user: string,
  chat: string,
  thread?: string,
): Recipient {
  if (!hilbertEnabled() || chat !== user || !isOwnerUserId(user))
    throw new Error("Owner DM required");
  return RecipientSchema.parse({
    user,
    chat,
    thread,
    epoch: scopeEpoch("owner"),
    bot: fingerprint(process.env.TELEGRAM_BOT_TOKEN?.split(":")[0] ?? ""),
  });
}

export function verifyRoute(route: Recipient) {
  const live = ownerRoute(route.user, route.chat, route.thread);
  if (live.epoch !== route.epoch || live.bot !== route.bot)
    throw new Error("Owner route expired");
}

type StoreName = "research" | "digest" | "reactions" | "images" | "watchlist";
export function privateRoot() {
  return join(dataDir(), "hilbert-v3");
}

function checkRoot() {
  const dir = privateRoot();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (
    !info.isDirectory() ||
    info.mode & 0o077 ||
    (process.geteuid && info.uid !== process.geteuid())
  )
    throw new Error("Unsafe private state");
  return dir;
}

// The poller and model runtime share only versioned, bounded data. The mutation
// is synchronous and short. No network request is made while holding this lock.
export async function transact<T, R>(
  name: StoreName,
  schema: z.ZodType<T>,
  initial: () => T,
  change: (state: T) => R,
  timeoutMs = 5000,
): Promise<R> {
  const dir = checkRoot();
  // Keep the v2 watchlist and its lock in place so upgrades share one ledger.
  const legacy = name === "watchlist";
  const file = join(legacy ? dataDir() : dir, name + ".json");
  const lock = await acquireFileLock(
    legacy ? join(dataDir(), "watchlist.lock") : file + ".lock",
    {
      mode: 0o700,
      timeoutMs,
    },
  );
  if (!lock) throw new Error("State busy");
  try {
    let state: T;
    if (!lstatSync(file, { throwIfNoEntry: false })) state = initial();
    else
      try {
        state = withRegularFile(file, constants.O_RDONLY, (fd) => {
          const st = fstatSync(fd);
          if (st.size > 4 * 1024 * 1024 || st.mode & 0o077)
            throw new Error("Unsafe state file");
          return schema.parse(JSON.parse(readFileSync(fd, "utf8")) as unknown);
        });
      } catch {
        // JSON and validation exceptions may include private input.
        throw new Error("Invalid private state");
      }
    const previous = JSON.stringify(state);
    const result = change(state);
    const next = JSON.stringify(schema.parse(state));
    if (Buffer.byteLength(next) > 4 * 1024 * 1024)
      throw new Error("State limit reached");
    if (previous !== next) await writeFileAtomic(file, next, { mode: 0o600 });
    return result;
  } finally {
    releaseFileLock(lock);
  }
}
