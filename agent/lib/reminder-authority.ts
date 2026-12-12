import { readAccessRegistry } from "./access-registry.ts";
import { hilbertEnabled, allowedTelegramUsers } from "./telegram-allowlist.ts";
import { dataDir } from "./data-dir.ts";
import { reminderContent, type Reminder } from "./reminder-store.ts";

// Check on both sides of process creation and before any transport retry.
export function reminderDeliveryAllowed(
  row: Reminder,
  command: boolean,
  abandoned = false,
): boolean {
  if (!hilbertEnabled()) return true;
  if (row.chat?.botId) return false;
  const owners = allowedTelegramUsers();
  const owner = owners.values().next().value ?? "";
  const ownerDm = (id: string) => /^[1-9]\d*$/u.test(id) && owners.has(id);
  // Commands send failure alerts to the first owner, regardless of row.chat.
  if (command && owner && !ownerDm(owner)) return false;
  if (row.chat === null) {
    const fallback = command
      ? owner
      : process.env.TELEGRAM_DIGEST_CHAT_ID?.trim() || owner;
    // Without a route the child cannot send; local CLI commands still run.
    return !fallback || ownerDm(fallback);
  }
  const { id, threadId } = row.chat;
  if (ownerDm(id)) return true;
  if (!/^[1-9]\d*$/u.test(id) || command || abandoned || threadId !== null)
    return false;
  try {
    return (
      process.env.IVA_LANDLOCK_SANDBOX === "1" &&
      readAccessRegistry(dataDir()).guests[id]?.status === "approved" &&
      reminderContent(row) === "text"
    );
  } catch {
    return false;
  }
}
