// Всё, что входящее сообщение оставляет в Vault: реплика в дневном файле
// (`## HH:MM [type]` + контент — формат дневного файла) и блоб вложения рядом с ней.
// Дата и время — в проверенном часовом поясе пользователя, поэтому один и тот же день
// не разъезжается между записями.
import { appendFileSync, constants, writeFileSync } from "node:fs";
import { childPath, withRegularFile, withVaultDirectory } from "./scoped-vault-files.ts";
import { join } from "node:path";
import { resolveTimeZone } from "../../packages/timezone/index.ts";
import { resolveVaultDir } from "@iva/vault-dir";
import { transcriptVault } from "./transcript-vault.ts";
import {
  REDACTED_SECRET_TOKEN,
  scanAndRedactInboundSecrets,
} from "./inbound-secret-filter.ts";

export type VaultStamp = { date: string; hhmm: string; hhmmss: string };

export function localStamp(): VaultStamp {
  const tz = resolveTimeZone(process.env.ASSISTANT_TIMEZONE);
  const now = new Date();
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const hhmm = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
  const hhmmss = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
    .format(now)
    .replace(/:/g, "");
  return { date, hhmm, hhmmss };
}

// Строки `<!-- … -->` в сыром дне — служебные отметки ночной сводки, и пишет их только
// скилл (scripts/lib/rollup-days.ts). Реплика, которая начинает строку с `<!--`,
// записывается с `&lt;!--`: читатель видит тот же текст, а сводка не примет цитату за
// отметку.
const COMMENT_LINE = /^<!--/gmu;
const ENTRY_HEADER_LINE = /^## ((?:[01]\d|2[0-3]):[0-5]\d)\s+(.+)$/gmu;

function dailyType(type: string): string {
  const line = type.replace(/[\r\n\u2028\u2029]+/gu, " ");
  // Keep the attribution and delimiters even when a pasted PEM consumes the
  // rest of a mutable display name. Brackets inside a group label break parsing.
  const group = /^\[group:(.*)(#\d{1,20})\]$/u.exec(line);
  if (!group) return scanAndRedactInboundSecrets(line).redactedText;
  const label = scanAndRedactInboundSecrets(group[1]).redactedText
    .replaceAll(REDACTED_SECRET_TOKEN, "REDACTED_SECRET");
  return `[group:${label}${group[2]}]`;
}

// Возвращает путь дневного файла: он же ссылка на полную запись, когда гейт
// усёк вход для модели.
export function appendDaily(
  type: string,
  content: string,
  vaultDirOverride?: string,
): string {
  // All new authored callers supply a root. Only the legacy reply hook needs
  // the session grant; explicit roots and other daily tags are unaffected.
  if (type === "[iva]" && vaultDirOverride === undefined)
    vaultDirOverride = transcriptVault();
  const { date, hhmm } = localStamp();
  const vault = resolveVaultDir(process.cwd(), vaultDirOverride ?? process.env.ASSISTANT_VAULT_DIR);
  const name = `${date}.md`;
  const text = scanAndRedactInboundSecrets(content).redactedText
    .replace(COMMENT_LINE, "&lt;!--")
    .replace(ENTRY_HEADER_LINE, "<!-- ## $1 $2 -->");
  withVaultDirectory(vault, ["daily"], true, (dir) =>
    withRegularFile(childPath(dir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
      (fd) => appendFileSync(fd, `\n## ${hhmm} ${dailyType(type)}\n${text}\n`, "utf8")),
  );
  return join(vault, "daily", name);
}

// Расширение из имени → mediaType → дефолт по виду.
function attExt(
  name: string | undefined,
  mediaType: string | undefined,
  kind: string,
): string {
  const m = name && /\.([a-z0-9]{1,8})$/i.exec(name);
  if (m) return m[1].toLowerCase();
  const sub = mediaType?.includes("/") ? mediaType.split("/")[1] : "";
  if (/^[a-z0-9.+-]{1,8}$/i.test(sub))
    return sub.toLowerCase().replace("+xml", "");
  return kind === "photo" ? "jpg" : "bin";
}

// Сохраняет блоб в vault/attachments/<date>/<name>, возвращает rel-путь для Obsidian-embed.
// Имя берём из присланного (санитизируем), иначе <kind>-<hhmmss>.<ext>; коллизии нумеруем.
export function saveBlob(
  bytes: ArrayBuffer,
  name: string | undefined,
  kind: string,
  mediaType: string | undefined,
  stamp: Pick<VaultStamp, "date" | "hhmmss">,
  vaultDirOverride?: string,
): string {
  const ext = attExt(name, mediaType, kind);
  const safe = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+/, "")
    .replace(/-+$/, "");
  let fname =
    safe && /\.[a-z0-9]+$/.test(safe) ? safe : `${kind}-${stamp.hhmmss}.${ext}`;
  const vault = resolveVaultDir(process.cwd(), vaultDirOverride ?? process.env.ASSISTANT_VAULT_DIR);
  const dot = fname.lastIndexOf(".");
  const base = dot > 0 ? fname.slice(0, dot) : fname;
  const tail = dot > 0 ? fname.slice(dot) : "";
  return withVaultDirectory(vault, ["attachments", stamp.date], true, (dir) => {
    for (let i = 1; ; i++) {
      try {
        withRegularFile(childPath(dir, fname), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
          (fd) => writeFileSync(fd, Buffer.from(bytes)));
        return `attachments/${stamp.date}/${fname}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        fname = `${base}-${i}${tail}`;
      }
    }
  });
}
