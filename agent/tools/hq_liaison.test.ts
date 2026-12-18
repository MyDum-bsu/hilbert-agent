import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveHqDraftServerSide, executeHqLiaison } from "./hq_liaison.ts";

const registryFetch: typeof fetch = () =>
  Promise.resolve(Response.json({ ok: true, targets: [{ slug: "cto" }] }));

void test("a tokenless relay falls back to df3-direct only outside sandbox and dry run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilbert-hq-direct-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ASSISTANT_DATA_DIR: dir,
    HQ_RELAY_URL: "http://relay.invalid",
    FACTORY_HANDOFF_URL: "http://factory.invalid",
    FACTORY_HANDOFF_TOKEN: "test-direct",
  };
  const requests: string[] = [];
  const fetchImpl: typeof fetch = (url, init) => {
    assert.ok(typeof url === "string");
    requests.push(url);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-direct");
    return Promise.resolve(Response.json({ ok: true }));
  };
  const brief = {
    action: "prepare_brief",
    target: "custom-topic",
    route: "df3",
    title: "t",
    summary: "s",
  } as const;
  const options = { env, fetchImpl, isOwner: true };
  const status = await executeHqLiaison({ action: "status" }, options);
  assert.equal(status.ok, true);
  assert.equal(status.mode, "df3-direct");
  assert.equal((await executeHqLiaison(brief, options)).ok, true);
  for (const flag of ["HILBERT_SANDBOX_SCOPED_AUTH", "HQ_DRY_RUN"]) {
    const restricted = { ...options, env: { ...env, [flag]: "1" } };
    assert.equal((await executeHqLiaison({ action: "status" }, restricted)).ok, false, flag);
    assert.equal((await executeHqLiaison(brief, restricted)).error, "registry_unavailable", flag);
  }
  assert.deepEqual(requests, [env.FACTORY_HANDOFF_URL + "/api/factory-status"]);
});

void test("hq_liaison enforces server-side owner approval, route integrity, and dispatches cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hilbert-hq-test-"));
  const env: NodeJS.ProcessEnv = {
    ASSISTANT_DATA_DIR: dir,
    HQ_RELAY_URL: "http://127.0.0.1:18742",
    HQ_RELAY_TOKEN: "tok-test",
  };
  try {
    const guestDenied = await executeHqLiaison(
      { action: "status" },
      { isOwner: false, env },
    );
    assert.equal(guestDenied.ok, false);

    const prepared = await executeHqLiaison(
      {
        action: "prepare_brief",
        target: "cto",
        route: "both",
        kind: "cto_brief",
        title: "Add vector index benchmark",
        summary: "Benchmark hybrid vs FTS latency on cloud-worker",
        body: "Discussed in voice note; need benchmark before next release.",
      },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    assert.equal(prepared.ok, true);
    const token = String(prepared.draft_token);
    assert.match(token, /^hf_[0-9a-f]{32}$/u);

    // Model attempting send_brief BEFORE server-side owner click MUST fail closed
    const selfApproved = await executeHqLiaison(
      { action: "send_brief", draft_token: token },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    assert.equal(selfApproved.ok, false);
    assert.match(String(selfApproved.error), /server-side owner confirmation/i);

    // Authenticated owner button click approves the draft server-side
    const approved = approveHqDraftServerSide(token, "1001", env);
    assert.equal(approved.ok, true);

    // Direct df3 fallback refuses BB-only route
    const bbDraft = await executeHqLiaison(
      {
        action: "prepare_brief",
        target: "cto",
        route: "bb",
        title: "BB only",
        summary: "BB only summary",
      },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    const bbToken = String(bbDraft.draft_token);
    approveHqDraftServerSide(bbToken, "1001", env);
    const bbDirect = await executeHqLiaison(
      { action: "send_brief", draft_token: bbToken },
      {
        isOwner: true,
        env: {
          ASSISTANT_DATA_DIR: dir,
          FACTORY_HANDOFF_URL: "http://127.0.0.1:18741",
          FACTORY_HANDOFF_TOKEN: "df3-tok",
        },
      },
    );
    assert.equal(bbDirect.ok, false);
    assert.match(String(bbDirect.error), /HQ_RELAY_URL/u);

    // Direct df3 fallback ALSO refuses route='both' so BB is never silently skipped
    const bothDirect = await executeHqLiaison(
      { action: "send_brief", draft_token: token },
      {
        isOwner: true,
        env: {
          ASSISTANT_DATA_DIR: dir,
          FACTORY_HANDOFF_URL: "http://127.0.0.1:18741",
          FACTORY_HANDOFF_TOKEN: "df3-tok",
        },
      },
    );
    assert.equal(bothDirect.ok, false);
    assert.match(String(bothDirect.error), /HQ_RELAY_URL/u);

    // Approved send dispatches cleanly to hq-relay
    let receivedBody: Record<string, unknown> | null = null;
    const sent = await executeHqLiaison(
      { action: "send_brief", draft_token: token },
      {
        isOwner: true,
        env,
        fetchImpl: (_url, init) => {
          assert.equal(typeof init?.body, "string");
          receivedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
          return Promise.resolve(
            new Response(
              JSON.stringify({ ok: true, handoff: { idempotency_key: token, target: "cto" } }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        },
      },
    );
    assert.equal(sent.ok, true);
    assert.equal(receivedBody?.["owner_confirmed"], true);
    assert.equal(receivedBody?.["target"], "cto");

    // Once sent, draft is terminal: cannot be canceled or re-approved/re-sent
    const cancelSent = await executeHqLiaison(
      { action: "cancel_brief", draft_token: token },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    assert.equal(cancelSent.ok, false);
    assert.equal(approveHqDraftServerSide(token, "1001", env).ok, false);

    // Partial delivery is ALSO terminal for draft transitions (clears owner approval, forbids re-approve/re-send/cancel)
    const partialPrep = await executeHqLiaison(
      {
        action: "prepare_brief",
        target: "cto",
        route: "both",
        title: "Partial draft test",
        summary: "Test partial terminal state",
      },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    const pToken = String(partialPrep.draft_token);
    assert.equal(approveHqDraftServerSide(pToken, "1001", env).ok, true);
    const partialRes = await executeHqLiaison(
      { action: "send_brief", draft_token: pToken },
      {
        isOwner: true,
        env,
        fetchImpl: () =>
          Promise.resolve(
            new Response(JSON.stringify({ ok: false, partial: true }), {
              status: 502,
              headers: { "content-type": "application/json" },
            }),
          ),
      },
    );
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.partial, true);
    assert.equal(approveHqDraftServerSide(pToken, "1001", env).ok, false);
    const retryPartial = await executeHqLiaison(
      { action: "send_brief", draft_token: pToken },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    assert.equal(retryPartial.ok, false);
    const cancelPartial = await executeHqLiaison(
      { action: "cancel_brief", draft_token: pToken },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    assert.equal(cancelPartial.ok, false);

    // 500 state_persist_failed with handoff.status='partial' (without top-level partial) MUST still finalize partial & clear approval
    const persistPrep = await executeHqLiaison(
      {
        action: "prepare_brief",
        target: "cto",
        route: "both",
        title: "Persist failure partial",
        summary: "Summary",
      },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    const pfToken = String(persistPrep.draft_token);
    assert.equal(approveHqDraftServerSide(pfToken, "1001", env).ok, true);
    const pfRes = await executeHqLiaison(
      { action: "send_brief", draft_token: pfToken },
      {
        isOwner: true,
        env,
        fetchImpl: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                ok: false,
                error: "state_persist_failed",
                handoff: { status: "partial" },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            ),
          ),
      },
    );
    assert.equal(pfRes.ok, false);
    assert.equal(pfRes.partial, true);
    assert.equal(approveHqDraftServerSide(pfToken, "1001", env).ok, false);

    // Zero delivery (502, partial=false, handoff.status='failed') MUST NOT finalize as partial; draft remains retryable
    const zeroPrep = await executeHqLiaison(
      {
        action: "prepare_brief",
        target: "cto",
        route: "both",
        title: "Zero delivery brief",
        summary: "Summary",
      },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    const zToken = String(zeroPrep.draft_token);
    assert.equal(approveHqDraftServerSide(zToken, "1001", env).ok, true);
    const zFail = await executeHqLiaison(
      { action: "send_brief", draft_token: zToken },
      {
        isOwner: true,
        env,
        fetchImpl: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                ok: false,
                partial: false,
                handoff: { status: "failed" },
              }),
              { status: 502, headers: { "content-type": "application/json" } },
            ),
          ),
      },
    );
    assert.equal(zFail.ok, false);
    assert.equal(zFail.partial, false);
    // Draft stays approved and succeeds on retry when upstream recovers
    const zRetry = await executeHqLiaison(
      { action: "send_brief", draft_token: zToken },
      {
        isOwner: true,
        env,
        fetchImpl: () =>
          Promise.resolve(
            new Response(JSON.stringify({ ok: true, handoff: { status: "delivered" } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
      },
    );
    assert.equal(zRetry.ok, true);

    // Concurrent send(A) MUST NOT clobber cancel(B) that happened while A's HTTP call was in flight
    const prepA = await executeHqLiaison(
      { action: "prepare_brief", target: "cto", route: "df3", title: "Draft A", summary: "A" },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    const prepB = await executeHqLiaison(
      { action: "prepare_brief", target: "cto", route: "df3", title: "Draft B", summary: "B" },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    const tokA = String(prepA.draft_token);
    const tokB = String(prepB.draft_token);
    assert.equal(approveHqDraftServerSide(tokA, "1001", env).ok, true);
    assert.equal(approveHqDraftServerSide(tokB, "1001", env).ok, true);
    const sendA = await executeHqLiaison(
      { action: "send_brief", draft_token: tokA },
      {
        isOwner: true,
        env,
        fetchImpl: async () => {
          // Cancel B while A is in flight
          const cB = await executeHqLiaison(
            { action: "cancel_brief", draft_token: tokB },
            { isOwner: true, env, fetchImpl: registryFetch },
          );
          assert.equal(cB.ok, true);
          return new Response(JSON.stringify({ ok: true, handoff: { status: "delivered" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    assert.equal(sendA.ok, true);
    // B must remain canceled (NOT restored to approved!)
    assert.equal(approveHqDraftServerSide(tokB, "1001", env).ok, false);
    const retryB = await executeHqLiaison(
      { action: "send_brief", draft_token: tokB },
      { isOwner: true, env, fetchImpl: registryFetch },
    );
    assert.equal(retryB.ok, false);
    assert.match(String(retryB.error), /canceled/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("registry-checked HQ dry run serializes double clicks and concurrent draft changes without POST", async (t) => {
  const { confirmAndDispatchHqDraft, getHqDraft } = await import("./hq_liaison.ts");
  const { writeFileSync, readdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "hilbert-hq-dry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(dir + "/ro", "readonly");
  const env = {
    HQ_RELAY_URL: "http://127.0.0.1:18742",
    HQ_RELAY_TOKEN: "polluted",
    HQ_RELAY_TOKEN_FILE: dir + "/ro",
    HQ_DRY_RUN: "1",
    FACTORY_HANDOFF_URL: "http://invalid/",
    FACTORY_HANDOFF_TOKEN: "polluted",
    ASSISTANT_DATA_DIR: dir,
  };
  const slug = "x".repeat(49);
  let known = true;
  const methods: string[] = [];
  const fetchImpl: typeof fetch = (url, init) => {
    methods.push(init?.method ?? "");
    assert.equal(url, env.HQ_RELAY_URL + "/api/hq/targets");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer readonly");
    return Promise.resolve(Response.json({ ok: true, targets: known ? [{ slug }] : [] }));
  };
  const opts = { env, fetchImpl, isOwner: true };
  const prepare = (target: string) =>
    executeHqLiaison({ action: "prepare_brief", target, title: "title", summary: "summary" }, opts);
  for (const bad of [slug + "a", "UPPER", "a/b", "unknown"])
    assert.equal((await prepare(bad)).ok, false);
  assert.equal(readdirSync(dir).includes("hq-drafts.json"), false);
  const [one, two] = await Promise.all([prepare(slug), prepare(slug)]);
  const token = String(one.draft_token);
  assert.equal(getHqDraft(token, env)?.status, "pending");
  const confirm = () => confirmAndDispatchHqDraft(token, "1", opts);
  known = false;
  assert.equal((await confirm()).error, "unknown_target");
  assert.equal(getHqDraft(token, env)?.status, "pending");
  known = true;
  const results = await Promise.all([
    confirm(),
    confirm(),
    prepare(slug),
    executeHqLiaison({ action: "cancel_brief", draft_token: String(two.draft_token) }, opts),
  ]);
  assert.equal(results.filter((r) => r.status === "dry_run_sent").length, 1);
  assert.equal(results[2].ok, true);
  assert.equal(results[3].ok, true);
  assert.ok(methods.length >= 6 && methods.every((m) => m === "GET"));
  assert.equal(
    readdirSync(dir).some((p) => p.includes(".tmp.")),
    false,
  );
  const offline = { ASSISTANT_DATA_DIR: dir };
  assert.equal(
    (
      await executeHqLiaison(
        { action: "prepare_brief", target: "cto", title: "t", summary: "s" },
        { env: offline, isOwner: true },
      )
    ).ok,
    true,
  );
});
