// Stateless Telegram transport for Hilbert Staff alerts (mirrors scripts/model-auth-alert.ts).
// Never reads or writes alert cooldown state; routes strictly to ownerChat().
// Reads alert text strictly from stdin (never process.argv) so ps cannot observe alert content.
import { ownerChat } from "../packages/notification-chat/index.ts";
import { sendTelegramHtml } from "./lib/telegram-send.ts";
import { isEntrypoint } from "./lib/version-layout.ts";

const MAX_STAFF_ALERT_STDIN_BYTES = 32 * 1024;

export async function readStaffAlertStdin(
  stream: NodeJS.ReadableStream = process.stdin,
  maxBytes: number = MAX_STAFF_ALERT_STDIN_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(String(chunk), "utf8");
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error("Staff alert stdin exceeded size limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function sendStaffAlert(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly fetchImpl?: typeof fetch },
): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN ?? "";
  const chat = ownerChat(env);
  if (text === "" || token === "" || chat === "") return false;
  return (
    await sendTelegramHtml(token, chat, text, {
      trace: { source: "staff-alerts" },
      ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
  ).ok;
}

if (isEntrypoint(import.meta.url)) {
  // Reject argv-passed alert payloads fail-closed so message text never appears in ps output.
  if (process.argv.length > 2) {
    process.exitCode = 1;
  } else {
    try {
      const text = await readStaffAlertStdin();
      process.exitCode = (await sendStaffAlert(text)) ? 0 : 1;
    } catch {
      process.exitCode = 1;
    }
  }
}
