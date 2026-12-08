// Тик Watch, Brief и Insight (ADR-0020, ADR-0022) — тонкий спавнер: каждые полчаса запускает
// scripts/proactive/tick.ts, который сам берёт свой замок, проверяет источники без модели и
// будит её только при новом. Тумблер «Сама пишет» читает сам тик: сбои идут и при выключенном.
// Детерминированный утренний дайджест владельца выполняется прямо в родителе (где доступен
// systemd credential owner.token для /radar/*, но токен никогда не попадает в дочерний процесс
// Landlock), а затем штатно запускается Landlock-изолированный tick.ts.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineSchedule } from "eve/schedules";
import { dataDir } from "../lib/data-dir.js";
import { ownerDigestHtmlToMarkdown } from "../lib/owner-digest.js";
import { parseProactive } from "../lib/proactive-config.js";
import { resolvePaths } from "../lib/schedule-paths.js";
import { JOB_STOP_GRACE_MS, runScheduledJob } from "../lib/schedule-runner.js";
import {
  PROACTIVE_SCHEDULE,
  PROACTIVE_TIMEOUT_MS,
  PROACTIVE_TICK_CRON,
} from "../lib/schedule-table.js";
import { readSettingsState } from "../lib/settings.js";
import { ownerChat } from "../../packages/notification-chat/index.js";
import { sendTelegramHtml } from "../../scripts/lib/telegram-send.js";
import { prepareOwnerDigest } from "../../scripts/proactive/owner-digest.js";

async function runParentOwnerDigest(): Promise<void> {
  try {
    const env = { ...process.env };
    const token = String(env.TELEGRAM_BOT_TOKEN ?? "").trim();
    const chat = ownerChat(env);
    if (!token || !chat) return;
    if (!env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE && env.CREDENTIALS_DIRECTORY) {
      const credOwner = join(env.CREDENTIALS_DIRECTORY, "owner.token");
      if (existsSync(credOwner)) {
        env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE = credOwner;
      }
    }
    const dir = dataDir();
    const read = readSettingsState(join(dir, "settings.json"));
    const config = parseProactive(read.state === "valid" ? read.settings : {});
    const prepare = prepareOwnerDigest({
      dataDir: dir,
      env,
      chatId: chat,
      userId: chat,
    });
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    const result = await prepare({ now, config });
    if (!result.due || !result.send || !result.html) return;
    const ack = await sendTelegramHtml(token, chat, ownerDigestHtmlToMarkdown(result.html), {
      retryTransient: true,
      rich: true,
      trace: { source: "owner_digest" },
    });
    if (ack.ok) await result.markDelivered?.();
    else console.error(`proactive: parent owner digest delivery failed: ${ack.error}`);
  } catch (error) {
    console.error(
      `proactive: parent owner digest error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export default defineSchedule({
  cron: PROACTIVE_TICK_CRON,
  run({ waitUntil }) {
    const { root, statusPath, factsPath } = resolvePaths();
    waitUntil(
      runParentOwnerDigest().then(() =>
        runScheduledJob({
          name: PROACTIVE_SCHEDULE,
          argv: ["scripts/proactive/tick.ts"],
          root,
          nodeBin: process.execPath,
          statusPath,
          factsPath,
          guardMs: 0,
          timeoutMs: PROACTIVE_TIMEOUT_MS,
          killGraceMs: JOB_STOP_GRACE_MS,
          wake: false,
          factOnSuccess: "after-failure",
        }),
      ),
    );
  },
});
