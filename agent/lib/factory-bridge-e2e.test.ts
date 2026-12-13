import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import {
  bindHandoffPreview,
  bindOperatorActionPreview,
  deliverConfirmedHandoff,
  deliverConfirmedOperatorAction,
  fetchFactoryStatus,
  stageHandoff,
  stageOperatorAction,
  transitionHandoff,
  transitionOperatorAction,
} from "./factory-handoff.ts";

const execFileAsync = promisify(execFile);

async function reserveEphemeralPort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  const { port } = addr;
  await new Promise<void>((resolve, reject) =>
    srv.close((err) => (err ? reject(err) : resolve())),
  );
  return port;
}

async function waitForUnauthorizedProbe(url: string): Promise<number> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/factory-status`, {
        redirect: "error",
        signal: AbortSignal.timeout(1000),
      });
      await res.body?.cancel();
      return res.status;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  throw new Error("df3 bridge did not start listening in time");
}

const df3Bin = process.env.DF3_BIN?.trim() ?? "";

void test(
  "live cross-repo loopback E2E contract proof against compiled df3 bridge",
  {
    skip:
      !df3Bin || !existsSync(df3Bin)
        ? "Set DF3_BIN to compiled df3 binary"
        : false,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "df3-hilbert-e2e-"));
    t.after(() => rm(root, { recursive: true, force: true }));

    const bookDir = join(root, "private-book");
    const repoAuto = join(root, "repo-auto");
    const repoDf = join(root, "repo-df");
    const storeDir = join(root, "hilbert-store");
    await mkdir(bookDir, { mode: 0o700 });
    await mkdir(repoAuto, { mode: 0o700 });
    await mkdir(repoDf, { mode: 0o700 });
    await mkdir(storeDir, { mode: 0o700 });

    const dbPath = join(bookDir, "book.db");
    const policyAuto = join(root, "policy-auto.json");
    const policyDf = join(root, "policy-df.json");
    const docsPath = join(root, "docs.json");
    const fleetPath = join(root, "fleet.yaml");

    await writeFile(
      policyAuto,
      JSON.stringify({
        channel: "ops/autoresearcher",
        route: { repoId: "autoresearcher", base: "main" },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      policyDf,
      JSON.stringify({
        channel: "ops/darkfactory",
        route: { repoId: "darkfactory", base: "main" },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      docsPath,
      JSON.stringify({
        "herdr-app": {
          value: {
            spaces: [
              { id: "sp-auto", folder: repoAuto, name: "autoresearcher" },
              { id: "sp-df", folder: repoDf, name: "darkfactory" },
            ],
          },
        },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      fleetPath,
      [
        "projects:",
        "  - repo_id: autoresearcher",
        `    repo_dir: ${repoAuto}`,
        "    herdr_space_name: autoresearcher",
        "    channel: ops/autoresearcher",
        `    policy: ${policyAuto}`,
        "  - repo_id: darkfactory",
        `    repo_dir: ${repoDf}`,
        "    herdr_space_name: darkfactory",
        "    channel: ops/darkfactory",
        `    policy: ${policyDf}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    // Seed Book via genuine df3 CLI commands (import-fleet + request).
    await execFileAsync(df3Bin, [
      "import-fleet",
      "--config",
      fleetPath,
      "--registry",
      docsPath,
      "--write",
      "--book",
      dbPath,
    ]);
    await execFileAsync(df3Bin, [
      "request",
      "--write",
      "--book",
      dbPath,
      "--project",
      "autoresearcher",
      "--text",
      "Seed baseline eval task",
      "--outcome",
      "Baseline metrics recorded",
    ]);

    const token = randomBytes(24).toString("hex");
    const tokenFile = join(root, "bridge.token");
    await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });

    const port = await reserveEphemeralPort();
    const addr = `127.0.0.1:${port}`;
    const origin = `http://${addr}`;

    const bridgeProc = spawn(
      df3Bin,
      [
        "bridge",
        "--write",
        "--book",
        dbPath,
        "--addr",
        addr,
        "--token-file",
        tokenFile,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    bridgeProc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const stopBridge = async () => {
      if (bridgeProc.exitCode !== null || bridgeProc.signalCode !== null)
        return;
      const closed = once(bridgeProc, "close") as Promise<
        [number | null, NodeJS.Signals | null]
      >;
      bridgeProc.kill("SIGTERM");
      const [code] = await closed;
      assert.equal(
        code,
        0,
        `expected clean exit 0 from df3 bridge on SIGTERM, got code=${String(code)} stderr=${stderr}`,
      );
    };
    t.after(() => stopBridge());

    // 1. Unauthorized requests -> 401/403
    const unauthStatus = await waitForUnauthorizedProbe(origin);
    assert.ok(
      unauthStatus === 401 || unauthStatus === 403,
      `expected 401/403 without token, got ${unauthStatus}`,
    );
    const wrongTokRes = await fetch(`${origin}/api/factory-status`, {
      headers: { authorization: "Bearer wrong-token-value" },
      redirect: "error",
    });
    assert.ok(
      wrongTokRes.status === 401 || wrongTokRes.status === 403,
      `expected 401/403 with wrong token, got ${wrongTokRes.status}`,
    );

    const env = {
      FACTORY_HANDOFF_URL: origin,
      FACTORY_HANDOFF_TOKEN_FILE: tokenFile,
    };

    // 2. read_factory_status -> real Book projects & requests (unfiltered and filtered)
    const status = await fetchFactoryStatus(env);
    assert.equal(status.ok, true);
    assert.equal(status.writable, true);
    const projects = status.projects as {
      id: string;
      slots: number;
      paused?: boolean;
    }[];
    assert.deepEqual(
      projects.map((p) => p.id),
      ["autoresearcher", "darkfactory"],
    );
    const counts = status.counts as { projects: number; requests: number };
    assert.equal(counts.projects, 2);
    assert.equal(counts.requests, 1);

    const filtered = await fetchFactoryStatus(env, undefined, {
      project: "darkfactory",
    });
    assert.equal(filtered.project_filter, "darkfactory");
    assert.deepEqual(
      (filtered.projects as { id: string }[]).map((p) => p.id),
      ["darkfactory"],
    );

    // 3. prepare_factory_handoff -> owner confirm -> POST to live df3 bridge
    const staged = await stageHandoff(storeDir, {
      target_topic: "darkfactory",
      kind: "spec_draft",
      title: "Bridge E2E verified handoff",
      summary: "Confirm verbatim R and W persistence over loopback.",
      body: "Full verbatim specification text from Hilbert v3 owner confirmation.",
      source_refs: ["docs/bridge-contract.md"],
    });
    await bindHandoffPreview(storeDir, staged.token, "42", 1001);
    const confirmed = await transitionHandoff(
      storeDir,
      staged.token,
      "confirmed",
      {
        chatId: "42",
        messageId: 1001,
      },
    );
    const delivered = await deliverConfirmedHandoff(confirmed, env);
    assert.deepEqual(delivered, { ok: true });

    const readCliStatus = async () => {
      const { stdout } = await execFileAsync(df3Bin, [
        "status",
        "--book",
        dbPath,
        "--json",
      ]);
      return JSON.parse(stdout) as {
        seq: number;
        projects: { id: string; slots: number }[];
        requests: {
          id: string;
          project: string;
          status: string;
          title: string;
        }[];
      };
    };

    const afterHandoff = await readCliStatus();
    assert.equal(afterHandoff.requests.length, 2);
    const r2 = afterHandoff.requests.find((r) => r.project === "darkfactory");
    assert.ok(r2, "expected persisted Request R for darkfactory");
    assert.equal(r2.title, "Bridge E2E verified handoff");

    // Verify verbatim W (Words) persisted in SQLite Book ledger
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT CAST(payload_json AS TEXT) AS payload FROM book_events WHERE event_kind = 'bridge_handoff'",
        )
        .all() as { payload: string }[];
      assert.equal(rows.length, 1);
      const patch = JSON.parse(rows[0].payload) as {
        Requests?: Record<string, { ID: string; Project: string }>;
        Words?: Record<string, { ID: string; Request: string; Text: string }>;
      };
      const words = Object.values(patch.Words ?? {});
      assert.equal(words.length, 1);
      assert.equal(words[0].Request, r2.id);
      assert.match(
        words[0].Text,
        /Full verbatim specification text from Hilbert v3 owner confirmation\./u,
      );
      assert.match(words[0].Text, /docs\/bridge-contract\.md/u);
    } finally {
      db.close();
    }

    // 4. Duplicate replay with same handoff token -> idempotent (no duplicate R or seq bump)
    const seqBeforeReplay = afterHandoff.seq;
    const replay = await deliverConfirmedHandoff(confirmed, env);
    assert.deepEqual(replay, { ok: true });
    const afterReplay = await readCliStatus();
    assert.equal(
      afterReplay.requests.length,
      2,
      "replay must not create duplicate R",
    );
    assert.equal(
      afterReplay.seq,
      seqBeforeReplay,
      "replay must not append book_events",
    );

    // 4b. Operator control actions (pause_slot -> unblock_slot -> enqueue_draft)
    const pauseStaged = await stageOperatorAction(
      storeDir,
      "pause_slot",
      { repo_id: "darkfactory", reason: "Owner E2E pause check" },
      "42",
    );
    await bindOperatorActionPreview(storeDir, pauseStaged.token, "42", 1002);
    const pauseConfirmed = await transitionOperatorAction(
      storeDir,
      pauseStaged.token,
      "confirmed",
      { chatId: "42", messageId: 1002 },
    );
    assert.deepEqual(
      await deliverConfirmedOperatorAction(pauseConfirmed, env),
      {
        ok: true,
      },
    );
    const pausedStatus = await fetchFactoryStatus(env, undefined, {
      project: "darkfactory",
    });
    assert.equal(
      (pausedStatus.projects as { paused?: boolean; slots: number }[])[0]
        .paused,
      true,
    );
    assert.equal((pausedStatus.projects as { slots: number }[])[0].slots, 0);

    const unblockStaged = await stageOperatorAction(
      storeDir,
      "unblock_slot",
      { repo_id: "darkfactory", reason: "Owner E2E resume check" },
      "42",
    );
    await bindOperatorActionPreview(storeDir, unblockStaged.token, "42", 1003);
    const unblockConfirmed = await transitionOperatorAction(
      storeDir,
      unblockStaged.token,
      "confirmed",
      { chatId: "42", messageId: 1003 },
    );
    assert.deepEqual(
      await deliverConfirmedOperatorAction(unblockConfirmed, env),
      { ok: true },
    );
    const resumedStatus = await fetchFactoryStatus(env, undefined, {
      project: "darkfactory",
    });
    assert.equal(
      (resumedStatus.projects as { paused?: boolean; slots: number }[])[0]
        .slots,
      1,
    );

    const enqStaged = await stageOperatorAction(
      storeDir,
      "enqueue_draft",
      {
        repo_id: "autoresearcher",
        channel: "ops/autoresearcher",
        title: "Operator draft enqueue E2E",
        summary: "Verify operator enqueue writes R+W",
        brief: "Bounded E2E operator draft brief.",
        priority: "high",
      },
      "42",
    );
    await bindOperatorActionPreview(storeDir, enqStaged.token, "42", 1004);
    const enqConfirmed = await transitionOperatorAction(
      storeDir,
      enqStaged.token,
      "confirmed",
      { chatId: "42", messageId: 1004 },
    );
    assert.deepEqual(await deliverConfirmedOperatorAction(enqConfirmed, env), {
      ok: true,
    });
    // Replay operator enqueue is idempotent
    assert.deepEqual(await deliverConfirmedOperatorAction(enqConfirmed, env), {
      ok: true,
    });
    const finalStatus = await readCliStatus();
    assert.equal(finalStatus.requests.length, 3);

    // 5. Stop temporary bridge process cleanly
    await stopBridge();
  },
);
