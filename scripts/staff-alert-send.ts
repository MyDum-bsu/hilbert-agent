// Stateless Telegram transport for Hilbert Staff alerts (mirrors scripts/model-auth-alert.ts).
// Never reads or writes alert cooldown state; routes strictly to ownerChat().
import { ownerChat } from "../packages/notification-chat/index.ts";
import { sendTelegramHtml } from "./lib/telegram-send.ts";
import { isEntrypoint } from "./lib/version-layout.ts";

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
  process.exitCode = (await sendStaffAlert(process.argv[2] ?? "")) ? 0 : 1;
}
