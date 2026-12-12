import { withoutMarkup } from "../../packages/secret-redaction/source-text.ts";

// Transport-independent policy. The unprivileged proxy imports this file
// directly with Node and must not pull in the agent or its environment.
export const BRAIN_CORPORA = [
  "AI",
  "shad_video",
  "shad_open_repo",
  "yandex_handbook",
  "shad_syllabus",
] as const;
export const BRAIN_KINDS = ["post", "idea", "card", "comment"] as const;
export const RADARS = {
  moc: "MOC.md",
  contests: "radars/contests-and-opportunities.md",
  repos: "radars/top-repos-and-tools.md",
  projects: "radars/projects-digest.md",
  vacancies: "radars/vacancies-and-skills.md",
  "morning-brief": "radars/morning-brief.json",
  "action-proposals": "radars/action-proposals.json",
  north_star: null,
  shad_index: "shad/INDEX.md",
  shad_open_index: "shad-open/INDEX.md",
  shad_syllabus: "shad-open/shad-courses-syllabus.md",
  consensus_rlvr: "consensus/rlvr-and-post-training.md",
  consensus_agents: "consensus/agent-memory-and-harnesses.md",
  consensus_infra: "consensus/llm-inference-and-gpu.md",
  consensus_math: "consensus/math-and-optimization.md",
} as const;
export type RadarTopic = keyof typeof RADARS;

export function isRadar(value: unknown): value is RadarTopic {
  return typeof value === "string" && Object.hasOwn(RADARS, value);
}
export function isValidPublicSourceSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9_./-]{1,96}$/u.test(value) &&
    !value.includes("..") &&
    !value.startsWith("-") &&
    value
      .split("/")
      .every((part) => !!part && part !== "." && !/^peer_/iu.test(part))
  );
}

export interface BrainQuery {
  query: string;
  limit: number;
  mode: "hybrid" | "fts";
  kind: (typeof BRAIN_KINDS)[number];
  source?: string;
  corpus?: (typeof BRAIN_CORPORA)[number];
  days?: number;
}

export function parseBrainQuery(
  input: unknown,
  owner: boolean,
  postsOnly = false,
): BrainQuery | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (
    ![Object.prototype, null].includes(
      Object.getPrototypeOf(input) as object | null,
    )
  )
    return null;
  const fields = [
    "query",
    "limit",
    "mode",
    "kind",
    "days",
    ...(owner ? ["source", "corpus"] : []),
  ];
  if (Object.keys(input).some((key) => !fields.includes(key))) return null;
  const {
    query,
    limit = 8,
    mode = "fts",
    kind = "post",
    source,
    corpus,
    days,
  } = input as Record<string, unknown>;
  if (
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 300 ||
    query.trim().startsWith("-") ||
    containsPeer(query) ||
    /[\p{Cc}\p{Cf}]/u.test(query)
  )
    return null;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20
  )
    return null;
  if (
    days !== undefined &&
    (typeof days !== "number" ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > 365)
  )
    return null;
  if (mode !== "fts" && mode !== "hybrid") return null;
  const acceptedKind = BRAIN_KINDS.find((k) => k === kind);
  if (!acceptedKind || ((!owner || postsOnly) && acceptedKind !== "post"))
    return null;
  if (source !== undefined && (!owner || !isValidPublicSourceSlug(source)))
    return null;
  const acceptedCorpus = BRAIN_CORPORA.find((c) => c === corpus);
  if (corpus !== undefined && (!owner || !acceptedCorpus)) return null;
  return {
    query: query.trim(),
    limit,
    mode,
    kind: acceptedKind,
    ...(source ? { source } : {}),
    ...(acceptedCorpus ? { corpus: acceptedCorpus } : {}),
    ...(days ? { days } : {}),
  };
}

export function searchArguments(q: BrainQuery): string[] {
  const args = [
    "search",
    q.query,
    "--limit",
    String(q.limit),
    "--mode",
    q.mode,
    "--kind",
    q.kind,
  ];
  if (q.days) args.push("--days", String(q.days));
  if (q.source) args.push("--source", q.source);
  if (q.corpus) args.push("--corpus", q.corpus);
  return args;
}

export function parseQueryArgs(
  input: unknown,
  options?: { allowPublicFilters?: boolean },
) {
  const query = parseBrainQuery(
    input,
    options?.allowPublicFilters === true,
    true,
  );
  return query ? searchArguments(query) : null;
}

// Reject a private peer even if a remote endpoint misapplies a source filter.
// Check nested metadata too. Unusually deep records are not valid search hits.
export function publicHit(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object") return true;
  if (depth > 8) return false;
  return Object.entries(value).every(([key, item]) => {
    // Producers use snake_case, kebab-case and camelCase for the same
    // privacy flags and source locators. Apply one policy before projection.
    const field = key.normalize("NFKC").toLowerCase().replace(/[_-]/gu, "");
    if (
      (["private", "isprivate", "blocked", "executable"].includes(field) &&
        item !== false) ||
      (["public", "ispublic"].includes(field) && item !== true && item !== 1) ||
      (field === "peerid" && item !== null) ||
      (field === "trustlevel" && item !== "DATA_ONLY") ||
      (field === "visibility" && item !== "public")
    )
      return false;
    if (
      /^(?:source|sourceslug|slug|sourceid|channel|peer|id|ref|permalink|link|url|sourceurl|tgurl|alternate)$/u.test(
        field,
      ) &&
      typeof item === "string" &&
      containsPeer(item)
    )
      return false;
    return publicHit(item, depth + 1);
  });
}

// Normalize encoded source identifiers at every transport boundary.
export function containsPeer(input: string) {
  let text = input.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, "");
  for (let i = 0; i < 3 && /%[a-f0-9]{2}/iu.test(text); i++) {
    try {
      text = decodeURIComponent(text).normalize("NFKC");
    } catch {
      return true;
    }
  }
  const peer = /(?:^|[^a-z0-9])peer_|%[a-f0-9]{2}/iu;
  // Decoding can reveal invisible characters or split identifiers.
  const cleaned = text.replace(/[\p{Cc}\p{Cf}]/gu, "");
  return (
    peer.test(cleaned) || peer.test(withoutMarkup(cleaned).normalize("NFKC"))
  );
}
