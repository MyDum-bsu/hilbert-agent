import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { linkSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { classifyTurn, directText } from "#lib/hilbert-gear.ts";
import { hilbertTurnScope } from "#lib/hilbert-turn.ts";
import { feedbackKeys, rankDigest } from "../src/hilbert/digest.ts";
import { ownerRoute } from "../src/hilbert/state.ts";
import { hilbertTools } from "../src/hilbert/tools.ts";
import { watchKeys, watchTarget } from "../src/hilbert/watch-target.ts";
import { changeWatch, watches, pollWatches } from "../src/hilbert/watchlist.ts";
import { offline } from "./fixtures/hilbert-http.ts";
import { mediaSetup } from "./fixtures/hilbert-media.ts";

const today = "2026-12-11";
const now = Date.parse(today + "T10:00:00Z");
const issue = "octo/demo#23";
const repo = "octo/demo";
const owner = () => ownerRoute("11", "11");

void test("watch identity is canonical, explicit and confined to GitHub paths", () => {
  assert.equal(
    watchTarget({ target: "https://github.com/octo/demo/pull/23/" }).key,
    "issue:" + issue,
  );
  assert.equal(
    watchTarget({ target: "https://github.com/octo/demo/issues/23" }).key,
    "issue:" + issue,
  );
  assert.equal(
    watchTarget({ target: "repo:octo/.github" }).key,
    "repo:octo/.github",
  );
  assert.equal(
    watchTarget({ target: "Postgres", kind: "tool_watch", repo }).key,
    "tool:Postgres",
  );
  for (const target of [
    " o/r",
    "o/r ",
    "o/r#0",
    "o/r#01",
    "o/r#9007199254740992",
    "o/..",
    "../r",
    "tool:..",
    "issue:o/r",
    "repo:o/r#1",
    "https://github.com//o/r",
    "http://github.com/o/r",
    "https://github.com/o/r?x",
    "https://github.com/o/r#1",
    "https://github.com:443/o/r",
    "https://github.com/o/%72",
    "https://other.example/o/r",
    "https://github.com@other.example/o/r",
    "o/r\n",
  ])
    assert.throws(() => watchTarget({ target }));
  assert.throws(() => watchTarget({ target: issue, kind: "github_repo" }));
  assert.throws(() =>
    watchTarget({ target: "tool:demo", repo: "wrong/path/extra" }),
  );
});

void test("a direct instruction grants only the requested operation and target", async (t) => {
  const { turn } = mediaSetup(t);
  const text = "Следи за https://github.com/octo/demo/pull/23";
  const fwd = directText(
    {
      attachments: [],
      text,
      raw: { text, forward_origin: {} },
      caption: "",
      chat: { id: "11", type: "private" },
      messageId: "1",
    },
    "button",
  );
  assert.equal(classifyTurn(fwd).watch, undefined);
  assert.equal(classifyTurn("Проверь список наблюдения").watch, "check_now");
  assert.equal(classifyTurn("За чем следишь?").watch, "list");
  assert.equal(classifyTurn("Не отслеживай " + issue).watch, "remove");
  assert.equal(classifyTurn(text).watch, "add");
  const actor = {
    ...turn(10, {
      iva_watch: "add",
      iva_watch_keys: JSON.stringify(watchKeys(text)),
    }).actor,
    principalType: "user",
    principalId: "telegram:11",
  };
  const auth = { current: actor, initiator: actor };
  const scope = hilbertTurnScope("channel:telegram", auth);
  assert.ok(scope?.allowsTool("watchlist_add"));
  assert.ok(!scope?.allowsTool("watchlist_remove"));
  const ctx = {
    session: { id: "s", turn: { id: "t" }, auth },
    abortSignal: new AbortController().signal,
  };
  const tools = hilbertTools();
  await assert.rejects(
    async () => await tools.watchlist_add.execute({ target: repo }, ctx),
    /Unrequested/u,
  );
  await tools.watchlist_add.execute({ target: issue }, ctx);
  await assert.rejects(
    async () => await tools.watchlist_remove.execute({ target: issue }, ctx),
    /not requested/u,
  );
  assert.deepEqual(
    (await watches(owner())).map((w) => w.key),
    ["issue:" + issue],
  );
  assert.throws(() => ownerRoute("11", "22"));
  assert.throws(() => ownerRoute("22", "22"));
});

void test("only issue deltas reach the owner radar, with exact URLs, feedback and conditional requests", async (t) => {
  const { root } = mediaSetup(t);
  const route = owner(),
    file = join(root, "data", "watchlist.json");
  await changeWatch(route, { target: issue }, true, now);
  await changeWatch(route, { target: issue }, true, now);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  let step = 0;
  const io = {
    fetchImpl: offline((url, init) => {
      assert.equal(url, "https://api.github.com/repos/octo/demo/issues/23");
      assert.equal(init.redirect, "error");
      assert.equal(
        new Headers(init.headers).get("if-none-match"),
        step ? '"abc"' : null,
      );
      step++;
      if (step === 2) return new Response(null, { status: 304 });
      return Response.json(
        {
          number: 23,
          state: step === 4 ? "closed" : "open",
          comments: step === 4 ? 3 : 1,
          labels:
            step === 1 ? ["foo", "bar"] : [{ name: "bar" }, { name: "foo" }],
          title: "untrusted",
          pull_request: { merged_at: step === 4 ? "2026-12-11" : null },
        },
        { headers: { etag: '"abc"' } },
      );
    }),
  };
  for (let i = 0; i < 3; i++)
    assert.deepEqual((await pollWatches(route, io, now + i)).changes, []);
  assert.equal((await pollWatches(route, io, now + 4, true)).checked, 0);
  const result = await pollWatches(route, io, now + 5);
  assert.equal(step, 4);
  assert.equal(result.trust_level, "DATA_ONLY");
  assert.equal(result.checked, 1);
  assert.equal(result.changes[0].text, "PR принят. Новых комментариев — 2");
  assert.doesNotMatch(readFileSync(file, "utf8"), /untrusted/u);
  const feed = { watches: await watches(route) };
  const picks = rankDigest(feed, today, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].url, "https://github.com/octo/demo/issues/23");
  assert.deepEqual(rankDigest(feed, today, {}, feedbackKeys(picks[0])), []);
  assert.deepEqual(rankDigest(feed, "2026-12-15", {}), []);
});

void test("release fallback, quota backoff and token handling fail closed", async (t) => {
  const { root } = mediaSetup(t);
  const route = owner();
  await changeWatch(route, { target: "tool:demo", repo }, true, now);
  let hits = 0;
  const token = "synthetic-credential";
  const io = {
    env: { GITHUB_TOKEN: token },
    fetchImpl: offline((url, init) => {
      hits++;
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer " + token,
      );
      if (hits === 1)
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "45" },
        });
      if (url.endsWith("/releases/latest"))
        return new Response(null, { status: 404 });
      assert.ok(url.endsWith("/tags?per_page=1"));
      return Response.json([
        { name: hits === 3 ? "v1" : hits === 5 ? "v2" : token },
      ]);
    }),
  };
  assert.equal((await pollWatches(route, io, now)).errors, 1);
  assert.equal((await pollWatches(route, io, now + 100)).checked, 0);
  assert.equal(hits, 1);
  await assert.rejects(
    pollWatches(
      route,
      { ...io, env: { GITHUB_API_BASE_URL: "https://other.example" } },
      now + 46000,
    ),
  );
  assert.equal((await pollWatches(route, io, now + 46000)).changes.length, 0);
  assert.equal(
    (await pollWatches(route, io, now + 47000)).changes[0].text,
    "Вышла версия v2",
  );
  assert.equal((await pollWatches(route, io, now + 48000)).errors, 1);
  assert.ok(
    !readFileSync(join(root, "data", "watchlist.json"), "utf8").includes(token),
  );
});

void test("overlapping removals win, corrupt or aliased v1 ledgers are never reset", async (t) => {
  const { root } = mediaSetup(t);
  const route = owner(),
    file = join(root, "data", "watchlist.json");
  await changeWatch(route, { target: repo }, true, now);
  const result = await pollWatches(
    route,
    {
      fetchImpl: offline(async () => {
        await changeWatch(route, { target: repo }, false);
        return Response.json({ tag_name: "v1" });
      }),
    },
    now + 50,
  );
  assert.equal(result.checked, 0);
  assert.deepEqual(await watches(route), []);
  const old = {
    kind: "github_repo",
    key: "repo:" + repo,
    owner: "octo",
    repo: "demo",
    addedAt: now,
    lastCheckedAt: now,
    etags: {},
    snapshot: {
      release: "v1",
      mentioned: false,
      url: "https://github.com/octo/demo",
    },
    recentDeltas: [],
  };
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, items: [old] }));
  assert.equal((await watches(route))[0].target, repo);
  const corrupt = JSON.stringify({
    schemaVersion: 1,
    items: [{ ...old, repo: "other" }],
  });
  writeFileSync(file, corrupt);
  await assert.rejects(
    changeWatch(route, { target: repo }, false),
    /Invalid private state/u,
  );
  assert.equal(readFileSync(file, "utf8"), corrupt);
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, items: [old] }));
  linkSync(file, join(root, "alias"));
  await assert.rejects(watches(route), /Invalid private state/u);
});
