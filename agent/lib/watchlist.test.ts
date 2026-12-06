/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Contract regression for the owner watchlist. The implementation module is intentionally
// absent at the red commit: every test must first fail on its existence, never on module
// resolution. All GitHub traffic below is a deterministic in-memory mock.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const MODULE_FILE = fileURLToPath(new URL("./watchlist.ts", import.meta.url));
const NOW = Date.UTC(2026, 9, 5, 9, 0);

type WatchTarget = {
  readonly kind?: unknown;
  readonly key?: unknown;
  readonly [key: string]: unknown;
};

type WatchAlert = {
  readonly html: string;
  readonly trust_level: string;
  readonly executable: boolean;
};

type PollResult = {
  readonly changed: boolean;
  readonly alerts: readonly WatchAlert[];
};

type WatchlistModule = {
  readonly parseWatchTarget: (raw: string, explicitKind?: string) => WatchTarget | null;
  readonly computeWatchDelta: unknown;
  readonly pollWatchlist: (
    dataDir: string,
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly fetchImpl?: typeof fetch;
      readonly now?: number;
      readonly radarText?: string;
    },
  ) => Promise<PollResult>;
};

type StoreApi = {
  readonly add: (dataDir: string, target: WatchTarget) => unknown;
  readonly remove: (dataDir: string, key: string) => unknown;
  readonly list: (dataDir: string) => unknown;
};

function firstFunction(
  mod: WatchlistModule,
  names: readonly string[],
): unknown {
  const record = mod as unknown as Record<string, unknown>;
  return names
    .map((name) => record[name])
    .find((value) => typeof value === "function");
}

/** The contract requires item-store helpers; these are the conventional names for them. */
function storeApi(mod: WatchlistModule): StoreApi {
  const add = firstFunction(mod, ["addWatchItem"]);
  const remove = firstFunction(mod, ["removeWatchItem"]);
  const list = firstFunction(mod, ["listWatchItems"]);
  assert.equal(typeof add, "function", "watchlist item store helpers must include an add/upsert helper");
  assert.equal(typeof remove, "function", "watchlist item store helpers must include a remove/delete helper");
  assert.equal(typeof list, "function", "watchlist item store helpers must include a list/read helper");
  return {
    add: add as StoreApi["add"],
    remove: remove as StoreApi["remove"],
    list: list as StoreApi["list"],
  };
}

async function listItems(mod: WatchlistModule, dataDir: string): Promise<readonly WatchTarget[]> {
  const value = await storeApi(mod).list(dataDir);
  if (Array.isArray(value)) return value as readonly WatchTarget[];
  const items = (value as { items?: unknown } | null)?.items;
  if (Array.isArray(items)) return items as readonly WatchTarget[];
  assert.fail("the list/read store helper must return items or {items}");
}

async function loadWatchlist(): Promise<WatchlistModule> {
  assert.equal(
    existsSync(MODULE_FILE),
    true,
    "agent/lib/watchlist.ts must exist and export the owner watchlist API",
  );
  // The computed specifier keeps this test typecheckable while the module is absent.
  return (await import("./watchlist" + ".ts")) as WatchlistModule;
}

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "watchlist-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function target(
  mod: WatchlistModule,
  raw: string,
  explicitKind?: string,
): WatchTarget {
  const parsed = mod.parseWatchTarget(raw, explicitKind);
  if (parsed === null) assert.fail(`${raw} must parse`);
  return parsed;
}

async function addTarget(
  mod: WatchlistModule,
  dataDir: string,
  raw: string,
  explicitKind?: string,
): Promise<WatchTarget> {
  const parsed = target(mod, raw, explicitKind);
  await storeApi(mod).add(dataDir, parsed);
  return parsed;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

type FetchCall = {
  readonly url: string;
  readonly headers: Headers;
  readonly redirect?: RequestRedirect;
};

function fetchQueue(
  calls: FetchCall[],
  responses: readonly Response[] | ((url: string, index: number) => Response),
): typeof fetch {
  const impl = (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, headers: new Headers(init?.headers), redirect: init?.redirect });
    const index = calls.length - 1;
    const response =
      typeof responses === "function" ? responses(url, index) : responses[Math.min(index, responses.length - 1)];
    assert.ok(response, `no mocked response for ${url}`);
    return Promise.resolve(response.clone());
  };
  return impl;
}

function collectKey(value: unknown, key: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKey(item, key, out);
  } else if (typeof value === "object" && value !== null) {
    for (const [name, child] of Object.entries(value)) {
      if (name === key) out.push(child);
      collectKey(child, key, out);
    }
  }
  return out;
}

function readStore(dataDir: string): unknown {
  return JSON.parse(readFileSync(join(dataDir, "watchlist.json"), "utf8")) as unknown;
}

function assertAlertHtml(alert: WatchAlert, expectedUrl: string): void {
  assert.equal(alert.trust_level, "DATA_ONLY");
  assert.equal(alert.executable, false);
  assert.match(alert.html, new RegExp(expectedUrl.replace(/[/.?#]/gu, "\\$&"), "u"));
  assert.doesNotMatch(alert.html, /<\s*script|javascript:/iu);
  const lines = alert.html.split("\n").filter((line) => line.trim() !== "");
  assert.ok(
    lines.length >= 2 && lines.length <= 4,
    `a watch alert must be concise Telegram HTML of 2-4 lines, got ${lines.length}`,
  );
}

test("parseWatchTarget accepts the canonical GitHub issue, pull, repo and tool forms", async () => {
  const mod = await loadWatchlist();
  const valid = [
    ["owner/repo#123", undefined, "github_issue", "issue:owner/repo#123"],
    ["https://github.com/owner/repo/issues/123", undefined, "github_issue", "issue:owner/repo#123"],
    ["https://github.com/owner/repo/pull/123", undefined, "github_issue", "issue:owner/repo#123"],
    ["owner/repo", undefined, "github_repo", "repo:owner/repo"],
    ["https://github.com/owner/repo", undefined, "github_repo", "repo:owner/repo"],
    ["tool-slug", "tool_watch", "tool_watch", "tool:tool-slug"],
    ["tool:tool-slug", undefined, "tool_watch", "tool:tool-slug"],
    ["own.er/re_po-1#42", undefined, "github_issue", "issue:own.er/re_po-1#42"],
    [`tool:${"x".repeat(100)}`, undefined, "tool_watch", `tool:${"x".repeat(100)}`],
  ] as const;
  for (const [raw, explicitKind, kind, key] of valid) {
    const parsed = mod.parseWatchTarget(raw, explicitKind);
    if (parsed === null) assert.fail(`${raw} must parse`);
    assert.equal(parsed.kind, kind, raw);
    assert.equal(parsed.key, key, raw);
  }
});

test("parseWatchTarget validates every identity segment and rejects identity-altering input", async () => {
  const mod = await loadWatchlist();
  const invalid = [
    "",
    " ",
    " owner/repo#1",
    "owner/repo#1 ",
    "https://example.com/owner/repo/issues/1",
    "http://github.com/owner/repo/issues/1",
    "owner/repo#0",
    "owner/repo#-1",
    "owner/repo#1.5",
    "owner/repo#abc",
    "owner#repo",
    "owner/",
    "/repo",
    "https://github.com/owner/repo/issues",
    "https://github.com/owner/repo/issues/1/extra",
    "https://github.com/owner/repo/issues/1?issue=2",
    "https://github.com/owner%2fevil/repo/issues/1",
    "https://github.com/owner/repo/pull/0",
    "tool:",
    "tool:bad/slug",
    `tool:${"x".repeat(101)}`,
  ];
  for (const raw of invalid) {
    assert.equal(mod.parseWatchTarget(raw), null, raw);
    assert.equal(mod.parseWatchTarget(raw, "github_issue"), null, `${raw} as github_issue`);
  }
  for (const raw of ["own er/repo#1", "owner/re po#1", "own er/repo"] ) {
    assert.equal(mod.parseWatchTarget(raw, "github_repo"), null, raw);
  }
  for (const [raw, explicitKind] of [
    ["owner/repo#1", "github_repo"],
    ["owner/repo", "github_issue"],
    ["tool-slug", "github_issue"],
    ["owner/repo#1", "tool_watch"],
  ] as const)
    assert.equal(mod.parseWatchTarget(raw, explicitKind), null, `${raw} as ${explicitKind}`);
});

test("the watchlist module exports polling, delta and bounded item-store helpers", async () => {
  const mod = await loadWatchlist();
  for (const key of ["parseWatchTarget", "computeWatchDelta", "pollWatchlist"] as const)
    assert.equal(typeof mod[key], "function", `${key} must be exported`);
  storeApi(mod);
});

test("item store helpers cap the list at 200 items and remove exactly one canonical key", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  const { add, remove } = storeApi(mod);
  for (let index = 1; index <= 200; index += 1) {
    const parsed = target(mod, `owner/repo-${index}`, "github_repo");
    await add(dir, parsed);
  }
  const overflow = target(mod, "owner/repo-201", "github_repo");
  let rejected = false;
  try {
    await add(dir, overflow);
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, "item 201 must be rejected fail-closed rather than evicting another item");
  const items = await listItems(mod, dir);
  assert.equal(items.length, 200, `watchlist must be capped at exactly 200, got ${items.length}`);
  const firstKey = String(items[0]?.key);
  await remove(dir, firstKey);
  const after = await listItems(mod, dir);
  assert.equal(after.some((item) => item.key === firstKey), false);
  assert.equal((statSync(join(dir, "watchlist.json")).mode & 0o777), 0o600);
});

test("pollWatchlist seeds an issue baseline, sends GitHub headers, honors etag and 304 without alerts", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  await addTarget(mod, dir, "owner/repo#1");
  const payload = {
    state: "open",
    comments: 2,
    labels: [{ name: "bug" }],
    title: "original",
    updated_at: "2026-10-05T08:00:00Z",
    html_url: "https://github.com/owner/repo/issues/1",
  };
  const calls: FetchCall[] = [];
  const responses = [
    jsonResponse(payload, 200, { etag: '"issue-v1"' }),
    new Response(null, { status: 304 }),
  ];
  const first = await mod.pollWatchlist(dir, {
    env: {},
    fetchImpl: fetchQueue(calls, responses),
    now: NOW,
  });
  assert.deepEqual(first.alerts, [], "first successful poll only seeds a baseline");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.github.com/repos/owner/repo/issues/1");
  assert.equal(calls[0].headers.get("accept"), "application/vnd.github+json");
  assert.equal(calls[0].headers.get("user-agent"), "hilbert-agent");
  assert.equal(calls[0].headers.get("authorization"), null);
  assert.equal(calls[0].redirect, "error");

  const second = await mod.pollWatchlist(dir, {
    env: {},
    fetchImpl: fetchQueue(calls, responses),
    now: NOW + 60_000,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.get("if-none-match"), '"issue-v1"');
  assert.equal(second.changed, false, "HTTP 304 is not a watch delta");
  assert.deepEqual(second.alerts, []);
  const store = readStore(dir);
  const checked = collectKey(store, "lastCheckedAt");
  assert.ok(
    checked.some((value) =>
      value === NOW + 60_000 ||
      (typeof value === "string" && Date.parse(value) === NOW + 60_000),
    ),
    "HTTP 304 must still persist lastCheckedAt",
  );
  assert.equal((statSync(join(dir, "watchlist.json")).mode & 0o777), 0o600);
  assert.deepEqual(
    (await import("node:fs")).readdirSync(dir).filter((name) => name.includes(".tmp-")),
    [],
    "watchlist persistence must be atomic and leave no temporary file",
  );
});

test("pollWatchlist alerts only for real issue state, comment and label deltas", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  await addTarget(mod, dir, "owner/repo#7");
  const base = {
    state: "open",
    comments: 2,
    labels: [{ name: "bug" }],
    title: "stable title",
    updated_at: "2026-10-05T08:00:00Z",
    html_url: "https://github.com/owner/repo/issues/7",
  };
  const steps = [
    base,
    { ...base, state: "closed" },
    { ...base, state: "closed", comments: 3 },
    { ...base, state: "closed", comments: 3, labels: [{ name: "bug" }, { name: "urgent" }] },
    { ...base, state: "closed", comments: 3, labels: [{ name: "bug" }, { name: "urgent" }], title: "renamed", updated_at: "2026-10-05T09:30:00Z" },
  ];
  let step = 0;
  const calls: FetchCall[] = [];
  const fetchImpl = fetchQueue(calls, () => jsonResponse(steps[Math.min(step++, steps.length - 1)]));
  const run = (at: number) => mod.pollWatchlist(dir, { env: {}, fetchImpl, now: at });

  assert.deepEqual((await run(NOW)).alerts, [], "baseline");
  for (const [index, essence] of [
    [1, /closed|merged/iu],
    [2, /comment/iu],
    [3, /label/iu],
  ] as const) {
    const result = await run(NOW + index * 60_000);
    assert.equal(result.alerts.length, 1, `delta step ${index} must produce one concise alert`);
    assertAlertHtml(result.alerts[0], "https://github.com/owner/repo/issues/7");
    assert.match(result.alerts[0].html, essence);
  }
  const cosmetic = await run(NOW + 4 * 60_000);
  assert.equal(cosmetic.changed, false, "updated_at/title-only changes are not deltas");
  assert.deepEqual(cosmetic.alerts, []);
});

test("pollWatchlist uses latest release, falls back to one tag on 404, and alerts on a real repo release delta", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  await addTarget(mod, dir, "owner/repo", "github_repo");
  const urls: string[] = [];
  let phase = 0;
  const fetchImpl = ((input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    if (url.endsWith("/releases/latest")) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    assert.equal(url, "https://api.github.com/repos/owner/repo/tags?per_page=1");
    const tag = phase === 0 ? "v1.0.0" : "v1.1.0";
    return Promise.resolve(jsonResponse([{ name: tag }]));
  }) as typeof fetch;
  const first = await mod.pollWatchlist(dir, { env: {}, fetchImpl, now: NOW });
  assert.deepEqual(first.alerts, []);
  assert.deepEqual(urls, [
    "https://api.github.com/repos/owner/repo/releases/latest",
    "https://api.github.com/repos/owner/repo/tags?per_page=1",
  ]);
  phase = 1;
  const second = await mod.pollWatchlist(dir, { env: {}, fetchImpl, now: NOW + 60_000 });
  assert.equal(second.alerts.length, 1);
  assertAlertHtml(second.alerts[0], "https://github.com/owner/repo");
  assert.match(second.alerts[0].html, /v1\.1\.0/u);
});


test("pollWatchlist polls a tool watch attached repository without guessing one from radar text", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  const parsed = target(mod, "tool-slug", "tool_watch");
  await storeApi(mod).add(dir, { ...parsed, repo: "owner/repo" });
  const calls: FetchCall[] = [];
  const fetchImpl = fetchQueue(calls, [
    jsonResponse({
      tag_name: "v2.0.0",
      html_url: "https://github.com/owner/repo/releases/tag/v2.0.0",
    }),
  ]);
  const result = await mod.pollWatchlist(dir, {
    env: {},
    fetchImpl,
    now: NOW,
    radarText: "# Tools\n- unrelated — https://github.com/other/project\n",
  });
  assert.deepEqual(result.alerts, [], "first successful tool poll only seeds a baseline");
  assert.deepEqual(
    calls.map((call) => call.url),
    ["https://api.github.com/repos/owner/repo/releases/latest"],
  );
});

test("pollWatchlist treats a new radar mention as a real tool delta after a clean baseline", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  await addTarget(mod, dir, "tool-slug", "tool_watch");
  const calls: FetchCall[] = [];
  const fetchImpl = fetchQueue(calls, []);
  const first = await mod.pollWatchlist(dir, {
    env: {},
    fetchImpl,
    now: NOW,
    radarText: "# Tools\n- unrelated project\n",
  });
  assert.deepEqual(first.alerts, [], "first radar poll only seeds the absence baseline");
  assert.equal(calls.length, 0, "a tool without an attached repo must not guess a GitHub repository");
  const second = await mod.pollWatchlist(dir, {
    env: {},
    fetchImpl,
    now: NOW + 60_000,
    radarText: "# Tools\n- tool-slug is now on the radar\n",
  });
  assert.equal(second.alerts.length, 1, "a false -> true radar mention is a real tool delta");
  assert.match(second.alerts[0].html, /tool-slug|radar/iu);
  assert.equal(calls.length, 0);
});


test("GitHub bearer tokens come only from env or token file and are never persisted", async (t) => {
  const mod = await loadWatchlist();
  for (const mode of ["env", "file"] as const) {
    const dir = scratch(t);
    await addTarget(mod, dir, "owner/repo#9");
    const tokenFile = join(dir, "github.token");
    if (mode === "file") writeFileSync(tokenFile, "file-token\n", { mode: 0o600 });
    const calls: FetchCall[] = [];
    const fetchImpl = fetchQueue(calls, [
      jsonResponse({ state: "open", comments: 0, labels: [], title: "t", updated_at: "x" }),
    ]);
    await mod.pollWatchlist(dir, {
      env:
        mode === "env"
          ? { GITHUB_TOKEN: "direct-token" }
          : { GITHUB_TOKEN_FILE: tokenFile },
      fetchImpl,
      now: NOW,
    });
    assert.equal(
      calls[0].headers.get("authorization"),
      mode === "env" ? "Bearer direct-token" : "Bearer file-token",
    );
    const persisted = readFileSync(join(dir, "watchlist.json"), "utf8");
    assert.doesNotMatch(persisted, /direct-token|file-token/u);
  }
});

test("GITHUB_API_BASE_URL is exact-allowlisted: hostile bases fail closed with zero fetch, loopback is allowed", async (t) => {
  const mod = await loadWatchlist();
  for (const base of [
    "https://github.com/api",
    "https://api.github.com.evil.example",
    "http://localhost:8123",
    "http://127.0.0.1.evil.example:8123",
    "https://api.github.com/v3",
  ]) {
    const dir = scratch(t);
    await addTarget(mod, dir, "owner/repo#1");
    let fetches = 0;
    const result = await mod.pollWatchlist(dir, {
      env: { GITHUB_API_BASE_URL: base },
      fetchImpl: (() => {
        fetches += 1;
        return Promise.resolve(jsonResponse({}));
      }),
      now: NOW,
    });
    assert.equal(fetches, 0, `${base} must not be fetched`);
    assert.deepEqual(result.alerts, []);
    assert.equal(result.changed, false, `${base} must fail closed`);
  }

  for (const base of ["https://api.github.com", "http://127.0.0.1:8123", "http://[::1]:8123"]) {
    const dir = scratch(t);
    await addTarget(mod, dir, "owner/repo#1");
    const calls: FetchCall[] = [];
    await mod.pollWatchlist(dir, {
      env: { GITHUB_API_BASE_URL: base },
      fetchImpl: fetchQueue(calls, [
        jsonResponse({ state: "open", comments: 0, labels: [], title: "t", updated_at: "x" }),
      ]),
      now: NOW,
    });
    assert.equal(calls.length, 1, `${base} is an exactly allowlisted GitHub API test endpoint`);
    assert.equal(calls[0].url, `${base}/repos/owner/repo/issues/1`);
  }
});

test("403/429 rate limits persist fail-closed backoff and produce no alert or follow-up fetch", async (t) => {
  const mod = await loadWatchlist();
  for (const status of [403, 429] as const) {
    const dir = scratch(t);
    await addTarget(mod, dir, "owner/repo#1");
    let fetches = 0;
    const fetchImpl = (() => {
      fetches += 1;
      return Promise.resolve(
        jsonResponse(
          { message: "rate limited" },
          status,
          { "x-ratelimit-remaining": "0", "retry-after": "600" },
        ),
      );
    }) as typeof fetch;
    const first = await mod.pollWatchlist(dir, { env: {}, fetchImpl, now: NOW });
    assert.deepEqual(first.alerts, []);
    assert.equal(fetches, 1);
    const until = collectKey(readStore(dir), "rateLimitedUntil");
    assert.ok(
      until.some((value) =>
        typeof value === "number" && value >= NOW && value <= NOW + 600_000,
      ),
      `HTTP ${status} must persist rateLimitedUntil`,
    );
    const second = await mod.pollWatchlist(dir, { env: {}, fetchImpl, now: NOW + 60_000 });
    assert.equal(fetches, 1, "the backoff must suppress the follow-up request");
    assert.deepEqual(second.alerts, []);
    assert.equal(second.changed, false);
  }
});

test("parseWatchTarget normalizes one trailing slash on repository and issue URLs", async () => {
  const mod = await loadWatchlist();
  assert.equal(
    mod.parseWatchTarget("https://github.com/owner/repo/")?.key,
    "repo:owner/repo",
  );
  assert.equal(
    mod.parseWatchTarget("https://github.com/owner/repo/issues/123/")?.key,
    "issue:owner/repo#123",
  );
});

test("pollWatchlist redacts the configured token from transport error text", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  await addTarget(mod, dir, "owner/repo#1");
  const token = "opaque-owner-token-canary-123456";
  const result = await mod.pollWatchlist(dir, {
    env: { GITHUB_TOKEN: token },
    fetchImpl: (() =>
      Promise.reject(new Error(`connect failed with ${token}`))),
    now: NOW,
  });
  assert.doesNotMatch(JSON.stringify(result), /opaque-owner-token-canary-123456/u);
});

test("a corrupt watchlist store fails closed and is never overwritten", async (t) => {
  const mod = await loadWatchlist();
  const dir = scratch(t);
  const storeFile = join(dir, "watchlist.json");
  writeFileSync(storeFile, "{not json", { mode: 0o600 });
  await assert.rejects(
    mod.pollWatchlist(dir, {
      env: {},
      fetchImpl: () => Promise.resolve(jsonResponse({})),
      now: NOW,
    }),
    /corrupt|invalid|watchlist/iu,
  );
  assert.equal(readFileSync(storeFile, "utf8"), "{not json");
});
