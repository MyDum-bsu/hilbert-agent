import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../packages/guards/index.ts";
import { acquireLock, releaseLock, saveJsonAtomic } from "#lib/json-store.ts";

// One durable counter per sender across all chats. Reserve before calling the
// provider: a timeout or a process crash is not proof that generation was free.
export async function reserveGuestImage(dataDir: string, uid: string, cap: number): Promise<boolean> {
  if (!/^[1-9]\d*$/u.test(uid) || !Number.isSafeInteger(cap) || cap <= 0) return false;
  const file = join(dataDir, "guest-image-allowance", `${uid}.json`);
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  try {
    const day = new Date().toISOString().slice(0, 10);
    let count = 0;
    try {
      const state: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!isRecord(state) || typeof state.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(state.day) || state.day > day ||
          typeof state.count !== "number" || !Number.isSafeInteger(state.count) || state.count < 0) return false;
      if (state.day === day) count = state.count;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (count >= cap) return false;
    await saveJsonAtomic(file, { day, count: count + 1 }, { mode: 0o600 });
    return true;
  } finally {
    releaseLock(lock, token);
  }
}
