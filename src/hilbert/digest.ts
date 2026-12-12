import { watches, pollWatches } from "./watchlist.ts";
import { createHash } from "node:crypto";
import { isRecord } from "../../packages/guards/index.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import { utf16Prefix } from "../../packages/secret-redaction/source-text.ts";
import { scanAndRedactInboundSecrets } from "../../agent/lib/inbound-secret-filter.ts";
import { readFile } from "./brain-files.ts";
import { publicHit } from "./brain-contract.ts";
import {
  brainContradictions,
  queryBrain,
  readBrainRadar,
  type BrainHit,
} from "./brain.ts";
import { DATA_ONLY, gateEvidence } from "./data-only.ts";
import { credentials, type IO, type Env } from "./io.ts";
import { citationKey, citationUrl } from "./search.ts";
import { fingerprint, verifyRoute, type Recipient } from "./state.ts";
import { plainText, type Line } from "./telegram.ts";

export type Proposal = {
  id: string;
  target: string;
  title: string;
  summary: string;
  action: string;
  caveat: string;
  url: string;
  alternate?: string;
  verdict: "apply" | "watch" | "conflict";
  date: string;
};
export interface Feed {
  brief?: unknown;
  proposals?: unknown;
  conflicts?: BrainHit[][];
  deltas?: BrainHit[];
  watches?: Awaited<ReturnType<typeof watches>>;
}

const eventDay = (row: BrainHit) =>
  typeof row.event_time === "string" ? row.event_time.slice(0, 10) : "";
const dayMs = 86_400_000;
const normalized = (s: string) =>
  s.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
const rows = (x: unknown) =>
  Array.isArray(x) ? x.filter(isRecord).slice(0, 48) : [];

function profile(env: Env) {
  const labels: string[] = [];
  const secrets = credentials(env);
  function label(item: unknown) {
    if (
      typeof item === "string" &&
      item.trim() &&
      item.length <= 96 &&
      !/[\p{Cc}\p{Cf}<>=]/u.test(item) &&
      redact(item, secrets) === item &&
      !scanAndRedactInboundSecrets(item).detected
    )
      labels.push(item.trim());
  }
  if (env.HILBERT_PORTFOLIO_FILE) {
    const obj: unknown = JSON.parse(
      readFile(env.HILBERT_PORTFOLIO_FILE, 64 * 1024),
    );
    if (!isRecord(obj)) throw new Error("Invalid portfolio");
    for (const group of ["projects", "models", "skills", "repos", "stack"]) {
      const items = obj[group];
      if (Array.isArray(items))
        for (const item of items.slice(0, 48)) label(item);
    }
    if (!labels.length) throw new Error("Empty portfolio");
  }
  // The dedicated poller gets model IDs without starting a model provider.
  if (!env.MODEL_PROVIDER || env.MODEL_PROVIDER === "antigravity")
    label(env.ANTIGRAVITY_MODEL);
  label(env.TEXT_MODEL);
  label(env.HELPER_MODEL);
  return [...new Set(labels)];
}

function targetLabels(env: Env, watchRows: Feed["watches"]) {
  return [
    ...new Set([
      ...profile(env),
      ...(watchRows ?? []).flatMap((w) =>
        w.repo ? [w.target, w.repo] : [w.target],
      ),
    ]),
  ];
}

function dateOk(date: unknown, day: string): date is string {
  if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/u.test(date))
    return false;
  const start = Date.parse(date);
  const age = Date.parse(day) - start;
  return (
    Number.isFinite(age) &&
    new Date(start).toISOString().startsWith(date) &&
    age >= 0 &&
    age <= 3 * dayMs
  );
}

function document(
  input: unknown,
  kind: "morning-brief" | "action-proposals",
  day: string,
) {
  if (
    !isRecord(input) ||
    typeof input.schema !== "string" ||
    ![1, 2, 3].some((v) => input.schema === `second-brain.${kind}.v${v}`) ||
    !dateOk(input.reference_date, day)
  )
    return null;
  return input;
}

function scrub(value: unknown, limit: number, secrets: string[]) {
  if (
    typeof value !== "string" ||
    /<\/?(?:details|summary|tg-button|script)\b/iu.test(value)
  )
    return "";
  const check = scanAndRedactInboundSecrets(redact(value, secrets));
  const text = gateEvidence(plainText(check.redactedText), 1800);
  if (!text || text.includes("BLOCKED_UNTRUSTED_SNIPPET")) return "";
  return Array.from(text.replace(/\s+/gu, " ").replaceAll("**", "").trim())
    .slice(0, limit)
    .join("");
}
function safeLink(candidate: unknown, secrets: string[]) {
  const raw = citationUrl(candidate);
  if (
    !raw ||
    redact(raw, secrets) !== raw ||
    scanAndRedactInboundSecrets(raw).detected ||
    /(?:t\.me|telegram\.me)\/(?:c\/|\+|joinchat\/)/iu.test(raw)
  )
    return null;
  return raw;
}

export function proposalId(target: string, url: string) {
  return createHash("sha256")
    .update(JSON.stringify([target, url]))
    .digest("hex");
}

// Producer IDs identify the exact pair. Local receipts compare the
// portfolio target and the HTTPS request, independent of display anchors.
export function evidenceKey(p: Proposal) {
  return proposalId(normalized(p.target), citationKey(p.url));
}

// A repository or issue can change many times at exactly the same URL.
export function changeKey(p: Proposal) {
  return fingerprint(
    evidenceKey(p),
    p.title,
    p.summary,
    p.verdict,
    p.alternate ? citationKey(p.alternate) : "",
  );
}

export function feedbackKeys(p: Proposal) {
  return [
    p.id,
    evidenceKey(p),
    fingerprint(normalized(p.target), normalized(p.title)),
  ];
}

function targetIn(haystack: string, targets: string[]) {
  const text = normalized(haystack);
  return [...targets]
    .sort((a, b) => b.length - a.length)
    .find((target) => {
      const label = normalized(target).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return new RegExp(
        "(?<![\\p{L}\\p{N}_-])" + label + "(?![\\p{L}\\p{N}_-])",
        "iu",
      ).test(text);
    });
}

export function rankDigest(
  feed: Feed,
  day: string,
  env: Env,
  hidden: readonly string[] = [],
): Proposal[] {
  const secrets = credentials(env);
  const targets = targetLabels(env, feed.watches);
  const brief = document(feed.brief, "morning-brief", day);
  const manifest = document(feed.proposals, "action-proposals", day);
  const selected = new Map<string, Proposal & { score: number }>();
  const proposals = new Map<string, Record<string, unknown>>();
  if (
    manifest &&
    (!brief || manifest.reference_date === brief.reference_date)
  ) {
    for (const item of rows(manifest.proposals)) {
      const url = safeLink(item.url, secrets);
      if (
        !url ||
        !publicHit(item) ||
        typeof item.target !== "string" ||
        item.status !== "pending"
      )
        continue;
      const id = proposalId(item.target, url);
      if (item.id !== id) continue;
      proposals.set(id, item);
    }
  }
  function add(raw: Record<string, unknown>, date: unknown, native = false) {
    if (!dateOk(date, day) || !publicHit(raw)) return;
    const url = safeLink(raw.url, secrets);
    const title = scrub(raw.title, 90, secrets);
    const summary = scrub(raw.summary, 255, secrets);
    const target = scrub(raw.target, 96, secrets);
    if (
      !url ||
      !title ||
      !target ||
      !summary ||
      !["apply", "watch", "conflict"].includes(String(raw.verdict))
    )
      return;
    const id = proposalId(target, url);
    const matched = proposals.get(id);
    if (
      matched &&
      matched.ref_id !== undefined &&
      raw.ref_id !== undefined &&
      matched.ref_id !== raw.ref_id
    )
      return;
    const verdict = raw.verdict as Proposal["verdict"];
    if (matched && matched.verdict !== verdict) return;
    const active = targets.findIndex(
      (t) => normalized(t) === normalized(target),
    );
    // Without a local profile, accept only deltas paired with a pending
    // proposal by the producer's deterministic target + evidence URL id.
    if (active < 0 && (env.HILBERT_PORTFOLIO_FILE || !matched || native))
      return;
    const action = scrub(
      matched?.action_proposal ?? raw.action_proposal,
      180,
      secrets,
    );
    const caveat = scrub(matched?.caveat ?? raw.caveat, 115, secrets);
    const second = safeLink(raw.alternate, secrets);
    const alternate =
      second && citationKey(second) !== citationKey(url) ? second : null;
    if (!action || (verdict === "conflict" && !alternate)) return;
    const score =
      (verdict === "apply" ? 100 : verdict === "conflict" ? 95 : 65) +
      (matched ? 15 : 0) +
      (active >= 0 ? Math.max(0, 12 - active) : 0) +
      (caveat ? 3 : 0) -
      ((Date.parse(day) - Date.parse(date)) / dayMs) * 7;
    const entry = {
      id,
      target,
      title,
      summary,
      action,
      caveat,
      verdict,
      date,
      url,
      score,
      ...(alternate ? { alternate } : {}),
    };
    if (
      hidden.includes(changeKey(entry)) ||
      feedbackKeys(entry).some((key) => hidden.includes(key))
    )
      return;
    if ((selected.get(id)?.score ?? -1) < score) selected.set(id, entry);
  }
  if (brief) {
    for (const delta of [...rows(brief.stack_deltas), ...rows(brief.deltas)])
      add(delta, brief.reference_date);
  }
  for (const item of proposals.values())
    if (typeof item.summary === "string")
      add(item, manifest?.reference_date, true);
  for (const row of feed.watches ?? []) {
    for (const change of row.changes.slice(0, 1)) {
      const version = /^Вышла версия (v?\d[\w.-]{0,31})$/u.exec(
        change.summary,
      )?.[1];
      add(
        {
          target: row.target,
          title: row.key.startsWith("issue:")
            ? "Изменения в " + row.key.slice(6)
            : ["Обновление", row.repo || row.target, version]
                .filter(Boolean)
                .join(" "),
          url: change.url,
          verdict: "watch",
          summary: change.summary,
          action_proposal: row.key.startsWith("issue:")
            ? "Проверить, снят ли блокер."
            : "Сверить изменения с текущей версией.",
        },
        change.date,
        true,
      );
    }
  }
  for (const delta of feed.deltas ?? []) {
    if (delta.kind !== "tool_delta" || !publicHit(delta)) continue;
    const target = targetIn([delta.title, delta.text].join(" "), targets);
    if (!target) continue;
    add(
      {
        target,
        title: delta.title,
        summary: delta.text,
        url: delta.ref,
        verdict: "watch",
        action_proposal: "Проверить изменение на текущей версии.",
      },
      eventDay(delta),
      true,
    );
  }
  for (const cluster of feed.conflicts ?? []) {
    const [a, b] = cluster;
    if (!a || !b || !publicHit(cluster)) continue;
    const target = targetIn(
      [a.title, a.text, b.title, b.text].join(" "),
      targets,
    );
    if (!target) continue;
    const date = [a, b].map(eventDay).sort().at(-1);
    const first = scrub(a.text, 110, secrets),
      second = scrub(b.text, 110, secrets);
    if (!first || !second || first === second) continue;
    add(
      {
        target,
        title: "Расходятся данные о " + target,
        summary: `«${first}» ↔ «${second}»`,
        verdict: "conflict",
        url: a.ref,
        alternate: b.ref,
        action_proposal:
          "Сверить версии и условия экспериментов перед решением.",
      },
      date,
      true,
    );
  }
  const used = new Set<string>();
  const result: Proposal[] = [];
  for (const { score, ...entry } of [...selected.values()].sort(
    (a, b) => b.score - a.score || a.id.localeCompare(b.id),
  )) {
    // Keep producer IDs and displayed URLs byte-for-byte. Only deduplicate
    // by the HTTPS request target shared with the research verifier.
    const key = citationKey(entry.url);
    if (score <= 0 || used.has(key)) continue;
    used.add(key);
    result.push(entry);
    if (result.length === 5) break;
  }
  return result;
}

export function digestLines(item: Proposal, n: number, total: number): Line[] {
  const decision =
    item.verdict === "apply"
      ? "В дело"
      : item.verdict === "watch"
        ? "Проверить"
        : "Расхождение";
  const lines: Line[] = [
    { text: `${n} из ${total} · ${item.target} · ${decision}`, bold: true },
    { text: item.title, url: item.url },
    { text: item.summary },
  ];
  if (item.alternate)
    lines.push({ text: "Второй источник", url: item.alternate });
  if (item.caveat) lines.push({ text: "Оговорка · " + item.caveat });
  lines.push({ text: "→ " + item.action });
  return lines;
}

export async function collectDigest(
  route: Recipient,
  day: string,
  options: IO,
  hidden: string[],
) {
  verifyRoute(route);
  const env = options.env ?? process.env;
  const opts = { ...options, role: "owner" as const, background: true };
  const radar = async (name: string) => {
    const result = await readBrainRadar(name, opts);
    if (result.ok)
      try {
        return JSON.parse(result.data) as unknown;
      } catch {
        /* Invalid producer JSON is not news. */
      }
    return undefined;
  };
  if (env.HILBERT_WATCH_AUTO === "1")
    await pollWatches(route, options, Date.now(), true).catch(() => {});
  const watchRows = await watches(route).catch(() => []);
  const native = env.SECOND_BRAIN_MCP_URL || env.SECOND_BRAIN_MCP_COMMAND;
  const labels = native
    ? utf16Prefix(targetLabels(env, watchRows).slice(0, 10).join(" "), 280)
    : "";
  const [brief, proposals, conflicts, recent] = await Promise.all([
    radar("morning-brief"),
    radar("action-proposals"),
    brainContradictions(opts),
    labels
      ? queryBrain({ query: labels, limit: 16, mode: "fts" }, opts)
      : undefined,
  ]);
  verifyRoute(route);
  return {
    ...DATA_ONLY,
    items: rankDigest(
      {
        brief,
        proposals,
        conflicts,
        watches: watchRows,
        deltas: recent?.ok ? recent.data : [],
      },
      day,
      env,
      hidden,
    ),
  };
}
