import { z } from "zod";
import { isRecord } from "../../packages/guards/index.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import { scanAndRedactInboundSecrets } from "../../agent/lib/inbound-secret-filter.ts";
import { readBrainRadar } from "./brain.ts";
import { readFile } from "./brain-files.ts";
import { gateEvidence, DATA_ONLY } from "./data-only.ts";
import { credentials, deadline, readJson, type IO } from "./io.ts";
import { publicQuery } from "./search.ts";
import { transact, verifyRoute, type Recipient } from "./state.ts";
import { plainText } from "./telegram.ts";

import {
  watchTarget,
  watchInput,
  type Target,
  segment,
  kind,
} from "../../agent/lib/watch-target.ts";
const entry = z.strictObject({
  kind,
  key: z.string(),
  owner: segment.optional(),
  repo: z.string().optional(),
  issue: z.int().positive().optional(),
  slug: segment.optional(),
  keyword: watchInput.shape.keyword,
  addedAt: z.number(),
  lastCheckedAt: z.number().nullable(),
  etags: z.record(z.string(), z.string()),
  snapshot: z.record(z.string(), z.unknown()).nullable(),
  rateLimitedUntil: z.number().optional(),
  recentDeltas: z
    .array(
      z.strictObject({
        at: z.number().nonnegative().max(8640000000000000),
        html: z.string(),
        url: z.string().optional(),
      }),
    )
    .max(10),
});
type Item = z.infer<typeof entry>;

function valid(item: Item) {
  try {
    const canonical = watchTarget({
      target: item.key,
      kind: item.kind,
      ...(item.kind === "tool_watch"
        ? { repo: item.repo, keyword: item.keyword }
        : {}),
    });
    if (item.kind !== "tool_watch" && item.keyword !== undefined) return false;
    return (["key", "owner", "repo", "issue", "slug"] as const).every(
      (k) => Reflect.get(canonical, k) === item[k],
    );
  } catch {
    return false;
  }
}

const store = z
  .strictObject({
    schemaVersion: z.literal(1),
    items: z.array(entry.refine(valid)).max(200),
    rateLimitedUntil: z.number().optional(),
  })
  .refine((s) => new Set(s.items.map((i) => i.key)).size === s.items.length);
type Store = z.infer<typeof store>;
function ledger<T>(route: Recipient, operation: (s: Store) => T) {
  verifyRoute(route);
  return transact<Store, T>(
    "watchlist",
    store,
    () => ({ schemaVersion: 1, items: [] }),
    (s) => {
      verifyRoute(route);
      return operation(s);
    },
  );
}

export function changeWatch(
  route: Recipient,
  input: Target,
  add: boolean,
  now = Date.now(),
) {
  const target = watchTarget(input);
  if (
    !publicQuery(target.key, process.env) ||
    (input.repo && !publicQuery(input.repo, process.env)) ||
    (input.keyword && !publicQuery(input.keyword, process.env))
  )
    throw new Error("Invalid watch target");
  return ledger(route, (s) => {
    const current = s.items.find((i) => i.key === target.key);
    if (!add) s.items = s.items.filter((i) => i.key !== target.key);
    else if (!current) {
      if (s.items.length >= 200) throw new Error("Watchlist full");
      s.items.push({
        ...target,
        addedAt: now,
        lastCheckedAt: null,
        snapshot: null,
        etags: {},
        recentDeltas: [],
      });
    } else if (current.kind === "tool_watch") {
      if (input.repo && input.repo !== current.repo) {
        current.repo = input.repo;
        current.etags = {};
        current.snapshot = null;
        current.lastCheckedAt = null;
        current.recentDeltas = [];
      }
      if (input.keyword && current.keyword !== input.keyword) {
        current.keyword = input.keyword;
        current.lastCheckedAt = null;
        if (current.snapshot) current.snapshot.mentioned = false;
      }
    }
    return { ...DATA_ONLY, key: target.key, watching: add };
  });
}

const targetName = (item: Item) => item.slug ?? item.owner + "/" + item.repo;
const repository = (item: Item) =>
  item.kind === "tool_watch" ? item.repo : targetName(item);

export function watches(route: Recipient) {
  return ledger(route, (s) =>
    s.items.map((i) => ({
      key: i.key,
      target: targetName(i),
      ...(i.kind === "tool_watch" && i.repo ? { repo: i.repo } : {}),
      changes: i.recentDeltas
        .filter((d) => d.url)
        .map((d) => ({
          date: new Date(d.at).toISOString().slice(0, 10),
          summary: plainText(d.html),
          url: d.url,
        })),
    })),
  );
}

function delta(before: Item["snapshot"], current: Record<string, unknown>) {
  if (!before) return "";
  const changes: string[] = [];
  if (current.mergedAt && current.mergedAt !== before.mergedAt)
    changes.push("PR принят");
  else if (before.state !== current.state && current.state)
    changes.push(
      current.state === "closed"
        ? "Обсуждение закрыли"
        : "Обсуждение снова открыли",
    );
  if (
    typeof current.comments === "number" &&
    typeof before.comments === "number" &&
    current.comments > before.comments
  )
    changes.push(
      "Новых комментариев — " + (current.comments - before.comments),
    );
  if (
    Array.isArray(current.labels) &&
    Array.isArray(before.labels) &&
    JSON.stringify(current.labels) !==
      JSON.stringify(z.array(z.string()).parse(before.labels).sort())
  )
    changes.push("Изменились метки");
  if (
    current.release &&
    current.release !== before.release &&
    typeof current.release === "string"
  )
    changes.push("Вышла версия " + current.release);
  if (current.mentioned && !before.mentioned)
    changes.push("Новое упоминание на радаре инструментов");
  return changes.join(". ");
}

export async function pollWatches(
  route: Recipient,
  io: IO = {},
  now = Date.now(),
  scheduled = false,
) {
  const env = io.env ?? process.env;
  const targets = await ledger(route, (s) =>
    (s.rateLimitedUntil ?? 0) > now
      ? []
      : s.items
          .filter(
            (i) =>
              (i.rateLimitedUntil ?? 0) <= now &&
              (!scheduled ||
                !i.lastCheckedAt ||
                now - i.lastCheckedAt >= 6 * 3600_000),
          )
          .sort((a, b) => (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0))
          .slice(0, 12),
  );
  const changes: { key: string; text: string; url?: string }[] = [];
  let checked = 0,
    errors = 0;
  if (!targets.length) return { ...DATA_ONLY, checked, changes, errors };
  const base = "https://api.github.com";
  if (env.GITHUB_API_BASE_URL && env.GITHUB_API_BASE_URL !== base)
    throw new Error("Invalid GitHub API base");
  const token =
    env.GITHUB_TOKEN ||
    (env.GITHUB_TOKEN_FILE
      ? readFile(env.GITHUB_TOKEN_FILE, 4096, true).trim()
      : "");
  const secrets = credentials(env, [token]);
  function safe(v: unknown) {
    if (
      typeof v !== "string" ||
      !v.trim() ||
      v.length > 250 ||
      redact(v, secrets) !== v ||
      scanAndRedactInboundSecrets(v).detected ||
      !gateEvidence(v, 250) ||
      /[<>\p{Cc}\p{Cf}]/u.test(v)
    )
      throw new Error("Invalid watch metadata");
    return v;
  }
  const signal = deadline(9000, io.signal);
  const radar = targets.some((i) => i.kind === "tool_watch")
    ? await readBrainRadar("repos", { ...io, signal, role: "owner" })
    : undefined;
  let limited = 0;
  for (const item of targets) {
    if (signal.aborted || limited) break;
    verifyRoute(route);
    const repo = repository(item);
    const before = item.snapshot;
    const url = repo
      ? "https://github.com/" +
        repo +
        (item.issue ? "/issues/" + item.issue : "")
      : undefined;
    const etags: Record<string, string> = { ...item.etags };
    const mentioned =
      item.slug && radar?.ok
        ? radar.data
            .toLowerCase()
            .includes((item.keyword || item.slug).toLowerCase())
        : before?.mentioned === true;
    const fetchOne = async (path: string) => {
      verifyRoute(route);
      const endpoint = base + "/repos/" + repo + path;
      const etag = etags[endpoint];
      const res = await (io.fetchImpl ?? fetch)(endpoint, {
        signal,
        redirect: "error",
        headers: {
          "User-Agent": "hilbert-watch",
          Accept: "application/vnd.github+json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(etag ? { "If-None-Match": safe(etag) } : {}),
        },
      });
      if (res.status === 403 || res.status === 429) {
        const retry = Number(res.headers.get("retry-after"));
        limited =
          now +
          1000 *
            (Number.isFinite(retry) && retry > 0
              ? Math.min(retry, 86400)
              : 1800);
        await res.body?.cancel();
        throw new Error("Rate limited");
      }
      if (res.status === 304 && before && etag) return null;
      if (res.status === 404 && path === "/releases/latest") {
        await res.body?.cancel();
        delete etags[endpoint];
        return undefined;
      }
      const data = await readJson(res, 256 * 1024);
      const tag = res.headers.get("etag");
      if (tag) etags[endpoint] = safe(tag);
      else delete etags[endpoint];
      if (data === null) throw new Error("Invalid watch response");
      return data;
    };
    let next: Record<string, unknown> = { ...before, mentioned };
    try {
      if (!repo && !radar?.ok) throw new Error("Radar unavailable");
      if (repo) {
        if (!publicQuery(repo, env)) throw new Error("Private watch");
        if (item.issue) {
          const body = await fetchOne("/issues/" + item.issue);
          if (body !== null) {
            if (
              !isRecord(body) ||
              body.number !== item.issue ||
              !Array.isArray(body.labels) ||
              !["open", "closed"].includes(String(body.state))
            )
              throw new Error("Invalid issue");
            const labels = body.labels
              .map((label: unknown) =>
                safe(isRecord(label) ? label.name : label),
              )
              .sort();
            const mergedAt =
              isRecord(body.pull_request) && body.pull_request.merged_at
                ? safe(body.pull_request.merged_at)
                : null;
            next = {
              state: body.state,
              comments: z.int().nonnegative().parse(body.comments),
              labels,
              mergedAt,
            };
          }
        } else {
          let data = await fetchOne("/releases/latest");
          if (data === undefined) {
            const tags = await fetchOne("/tags?per_page=1");
            if (tags === null) data = null;
            else if (Array.isArray(tags) && isRecord(tags[0]))
              data = { tag_name: tags[0].name };
            else if (Array.isArray(tags) && tags.length === 0) {
              next = { release: null, mentioned };
              data = null;
            } else throw new Error("Missing release");
          }
          if (data !== null) {
            if (!isRecord(data)) throw new Error("Invalid release");
            next = { release: safe(data.tag_name), mentioned };
          }
        }
      }
      const summary = delta(before, next);
      const saved = await ledger(route, (s) => {
        // A slow request cannot resurrect an item or overwrite a later sample.
        const row = s.items.find(
          (r) =>
            r.key === item.key &&
            r.addedAt === item.addedAt &&
            r.lastCheckedAt === item.lastCheckedAt &&
            r.repo === item.repo &&
            r.keyword === item.keyword,
        );
        if (!row) return false;
        row.lastCheckedAt = now;
        delete row.rateLimitedUntil;
        row.snapshot = next;
        row.etags = etags;
        if (summary)
          row.recentDeltas = [
            { at: now, html: summary, url },
            ...row.recentDeltas,
          ].slice(0, 10);
        return true;
      });
      if (saved) {
        checked++;
        if (summary) changes.push({ key: item.key, text: summary, url });
      }
    } catch {
      errors++;
      if (!limited && !signal.aborted)
        await ledger(route, (s) => {
          const row = s.items.find(
            (r) =>
              r.key === item.key &&
              r.addedAt === item.addedAt &&
              r.lastCheckedAt === item.lastCheckedAt,
          );
          // Bad repos should not monopolize the first batch of every poll.
          if (row) row.rateLimitedUntil = now + 30 * 60_000;
        });
    }
  }
  if (limited)
    await ledger(route, (s) => {
      s.rateLimitedUntil = Math.max(limited, s.rateLimitedUntil ?? 0);
    });
  verifyRoute(route);
  return { ...DATA_ONLY, checked, changes, errors };
}
