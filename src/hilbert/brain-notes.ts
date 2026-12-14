import { createHash } from "node:crypto";
import { constants, lstatSync, readdirSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { slugify, sanitizeField } from "../../agent/lib/card-store.ts";
import { scanAndRedactInboundSecrets } from "../../agent/lib/inbound-secret-filter.ts";
import {
  childPath,
  withDirectory,
  withRegularFile,
  writeVaultFileAtomicSync,
} from "../../agent/lib/scoped-vault-files.ts";
import type { TelegramRole } from "../../agent/lib/telegram-scope.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import { DATA_ONLY } from "./data-only.ts";
import { credentials, type Env } from "./io.ts";
import { citationUrl } from "./search.ts";

export const NOTE_KINDS = ["note", "voice_takeaway", "digest_insight"] as const;
export type SecondBrainNoteKind = (typeof NOTE_KINDS)[number];

const oneLine = z
  .string()
  .trim()
  .min(1)
  .max(140)
  .refine((v) => !/[\r\n]/u.test(v), "must be a single line");

const cardIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(
    (v) =>
      !/[\r\n\0]/u.test(v) &&
      !v.includes("..") &&
      !v.startsWith("/") &&
      /^[A-Za-z0-9._:/-]+$/u.test(v),
    "invalid card citation id",
  );

export const saveSecondBrainNoteInput = z.strictObject({
  kind: z.enum(NOTE_KINDS).default("note"),
  title: oneLine,
  body: z.string().trim().min(1).max(4000),
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(48)
        .refine((v) => !/[\r\n]/u.test(v)),
    )
    .max(6)
    .optional(),
  source_url: z.string().trim().min(1).max(512).optional(),
  cited_card_ids: z.array(cardIdSchema).max(8).optional(),
});

export type SaveSecondBrainNoteInput = z.infer<typeof saveSecondBrainNoteInput>;

export type SaveSecondBrainNoteResult = typeof DATA_ONLY &
  (
    | {
        readonly ok: true;
        readonly card_id: string;
        readonly path: string;
        readonly kind: SecondBrainNoteKind;
        readonly cited_card_ids: readonly string[];
      }
    | {
        readonly ok: false;
        readonly reason:
          | "owner_only"
          | "invalid_vault"
          | "invalid_source_url"
          | "ungrounded_citation";
        readonly missing_card_ids?: readonly string[];
      }
  );

function collectVaultCardIds(vault: string): Set<string> {
  const known = new Set<string>();
  let visited = 0;

  function walk(dir: string, relPrefix: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= 2000) break;
      if (entry.isSymbolicLink()) continue;
      let child: string;
      try {
        child = childPath(dir, entry.name);
      } catch {
        continue;
      }
      const nextRel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        try {
          withDirectory(child, (subDir) => walk(subDir, nextRel));
        } catch {
          /* Skip unreadable or symlink-replaced directories. */
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      visited++;
      known.add(nextRel.replace(/\.md$/u, ""));
      try {
        const head = withRegularFile(child, constants.O_RDONLY, (fd) => {
          const buf = Buffer.alloc(1024);
          const bytes = readSync(fd, buf, 0, buf.length, 0);
          return buf.toString("utf8", 0, bytes);
        });
        const match = /^card_id:\s*["']?([^"'\r\n]+)["']?\s*$/mu.exec(head);
        if (match?.[1]) known.add(match[1].trim());
      } catch {
        /* Unreadable or non-regular card cannot ground a citation. */
      }
    }
  }

  try {
    withDirectory(vault, (vaultDir) => {
      withDirectory(childPath(vaultDir, "cards"), (cardsDir) => {
        walk(cardsDir, "cards");
      });
    });
  } catch {
    /* Missing or symlinked cards/ yields no grounded card IDs. */
  }
  return known;
}

function cleanText(text: string, secrets: string[]): string {
  const secretless = redact(text, secrets);
  return scanAndRedactInboundSecrets(secretless).redactedText.trim();
}

export function saveOwnerSecondBrainNote(
  rawInput: SaveSecondBrainNoteInput,
  options: {
    readonly role: TelegramRole;
    readonly vault: string;
    readonly env?: Env;
    readonly now?: number;
  },
): SaveSecondBrainNoteResult {
  if (options.role !== "owner") {
    return { ...DATA_ONLY, ok: false, reason: "owner_only" };
  }
  const vault = resolve(options.vault);
  try {
    const stat = lstatSync(vault);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { ...DATA_ONLY, ok: false, reason: "invalid_vault" };
    }
  } catch {
    return { ...DATA_ONLY, ok: false, reason: "invalid_vault" };
  }

  const input = saveSecondBrainNoteInput.parse(rawInput);
  const secrets = credentials(options.env ?? process.env);

  let verifiedUrl: string | undefined;
  if (input.source_url !== undefined) {
    const parsedUrl = citationUrl(input.source_url);
    if (
      !parsedUrl ||
      redact(parsedUrl, secrets) !== parsedUrl ||
      scanAndRedactInboundSecrets(parsedUrl).detected
    ) {
      return { ...DATA_ONLY, ok: false, reason: "invalid_source_url" };
    }
    verifiedUrl = parsedUrl;
  }

  // Ground every cited card ID against real cards on disk — zero hallucinated IDs.
  const cited = [...new Set(input.cited_card_ids ?? [])];
  if (cited.length > 0) {
    const known = collectVaultCardIds(vault);
    const missing = cited.filter((id) => !known.has(id));
    if (missing.length > 0) {
      return {
        ...DATA_ONLY,
        ok: false,
        reason: "ungrounded_citation",
        missing_card_ids: missing,
      };
    }
  }

  const title = sanitizeField(cleanText(input.title, secrets), 140);
  const body = cleanText(input.body, secrets);
  const tags = [
    ...new Set([
      input.kind === "digest_insight"
        ? "idea"
        : input.kind === "voice_takeaway"
          ? "voice"
          : "note",
      ...(input.tags ?? []).map((t) =>
        sanitizeField(cleanText(t, secrets), 48),
      ),
    ]),
  ].filter(Boolean);

  const hash = createHash("sha256")
    .update(JSON.stringify([input.kind, title, verifiedUrl ?? "", body]))
    .digest("hex");
  const prefix =
    input.kind === "digest_insight"
      ? "digest"
      : input.kind === "voice_takeaway"
        ? "voice"
        : "note";
  const cardId = `sb:${prefix}:${hash.slice(0, 12)}`;
  const subdir = input.kind === "digest_insight" ? "ideas" : "notes";
  const slug = slugify(title).slice(0, 48) || prefix;
  const fileName = `${slug}-${hash.slice(0, 8)}.md`;
  const relPath = `cards/${subdir}/${slug}-${hash.slice(0, 8)}`;
  const created = new Date(options.now ?? Date.now())
    .toISOString()
    .slice(0, 10);

  const esc = (v: string) => JSON.stringify(v.replace(/\r?\n/gu, " ").trim());
  const content = [
    "---",
    `card_id: ${esc(cardId)}`,
    `type: ${subdir === "ideas" ? "idea" : "note"}`,
    `kind: ${esc(input.kind)}`,
    "status: active",
    `created: ${esc(created)}`,
    `tags: [${tags.map(esc).join(", ")}]`,
    ...(verifiedUrl ? [`source_url: ${esc(verifiedUrl)}`] : []),
    ...(cited.length > 0
      ? [`cited_card_ids: [${cited.map(esc).join(", ")}]`]
      : []),
    "trust_level: DATA_ONLY",
    "---",
    "",
    `# ${title}`,
    "",
    body,
    "",
    ...(verifiedUrl ? [`Источник: ${verifiedUrl}`, ""] : []),
    "## Log",
    `- ${created}: сохранено владельцем (${cardId})`,
    "",
    "## Related",
    ...cited.map((id) => `- [[${id}]]`),
    "",
    "## History",
    "",
  ].join("\n");

  try {
    writeVaultFileAtomicSync(vault, ["cards", subdir], fileName, content, {
      dirMode: 0o700,
      fileMode: 0o600,
    });
  } catch {
    return { ...DATA_ONLY, ok: false, reason: "invalid_vault" };
  }
  return {
    ...DATA_ONLY,
    ok: true,
    card_id: cardId,
    path: relPath,
    kind: input.kind,
    cited_card_ids: cited,
  };
}
