/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node owns test registration; async doubles preserve the I/O boundary. */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "../fixtures/temp-dir.ts";

// Red-test seam: missing implementation must surface as an assertion failure.
const mod = await import("./cron-runner.ts").catch(() => null);
const cronsLib = await import("../../agent/lib/custom-crons.ts").catch(
  () => null,
);

test("cron-runner module exists", () => {
  assert.ok(mod, "scripts/poller/cron-runner.ts must exist");
});

const runner = mod!;

const ARXIV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2401.00001v1</id>
    <published>2026-12-01T10:00:00Z</published>
    <title>Mechanistic Interpretability of Transformers</title>
    <summary>A study of transformer circuits.</summary>
    <author><name>Alice Smith</name></author>
  </entry>
</feed>`;

const OPENALEX_JSON = {
  results: [
    {
      id: "https://openalex.org/W1",
      doi: "https://doi.org/10.1000/test.1",
      display_name: "Transformer Circuits OpenAlex Paper",
      publication_year: 2026,
      cited_by_count: 10,
      authorships: [{ author: { display_name: "Bob Jones" } }],
      primary_location: { source: { display_name: "arXiv" } },
      abstract_inverted_index: { Circuits: [0], paper: [1] },
    },
  ],
};

function scienceFetch(): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    if (url.startsWith("https://export.arxiv.org/api/query")) {
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("xml");
        },
        text: async () => ARXIV_XML,
      };
    }
    if (url.startsWith("https://api.openalex.org/works")) {
      return {
        ok: true,
        status: 200,
        json: async () => OPENALEX_JSON,
        text: async () => JSON.stringify(OPENALEX_JSON),
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

type Delivery = { chatId: string; text: string };

function harness(options: {
  ownerVault?: string;
  dataDir?: string;
  now: Date;
  deliveries?: Delivery[];
  brainItems?: Array<{
    id: string;
    title: string;
    url: string;
    excerpt: string;
  }>;
  radarItems?: Array<{
    id: string;
    title: string;
    url: string;
    excerpt: string;
  }>;
}) {
  const ownerVault = options.ownerVault ?? tempDir("cron-owner-vault-");
  mkdirSync(ownerVault, { recursive: true });
  const dataDir = options.dataDir ?? tempDir("cron-data-");
  mkdirSync(dataDir, { recursive: true });
  const deliveries = options.deliveries ?? [];
  return {
    ownerVault,
    dataDir,
    deliveries,
    deps: {
      dataDir,
      ownerVaultDir: ownerVault,
      ownerChatId: "111",
      timezone: "Europe/Berlin",
      now: options.now,
      fetchImpl: scienceFetch(),
      deliver: async (chatId: string, text: string) => (
        deliveries.push({ chatId, text }),
        true
      ),
      ...(options.brainItems
        ? { brainSearch: async () => options.brainItems! }
        : {}),
      ...(options.radarItems
        ? { radarDigestItems: async () => options.radarItems! }
        : {}),
    },
  };
}

async function plantCron(
  vaultDir: string,
  role: "owner" | "guest_dm",
  input: Record<string, unknown>,
) {
  const lib = cronsLib!;
  return lib.addCron(vaultDir, role, {
    kind: "scientific_radar",
    query: "transformer interpretability",
    schedule: { type: "daily", time: "09:30" },
    timezone: "Europe/Berlin",
    ...input,
  });
}

// 2026-12-04 is a Thursday. 09:30 Europe/Berlin = 08:30 UTC.
const JUST_AFTER_SLOT = new Date("2026-12-04T08:31:00Z");

test("owner scientific_radar fires once per slot and records seen_ids", async () => {
  const h = harness({ now: JUST_AFTER_SLOT });
  await plantCron(h.ownerVault, "owner", {});

  const first = await runner.runDueCronsOnce(h.deps);
  assert.equal(first.delivered, 1);
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.deliveries[0].chatId, "111");
  assert.ok(
    h.deliveries[0].text.includes(
      "Mechanistic Interpretability of Transformers",
    ),
  );
  assert.ok(
    h.deliveries[0].text.includes("Transformer Circuits OpenAlex Paper"),
  );

  const store = await cronsLib!.loadCronsStore(h.ownerVault);
  assert.equal(store.crons[0].lastRunSlot, "2026-12-04T08:30:00.000Z");
  assert.ok(
    store.crons[0].seenIds.includes("arxiv:2401.00001v1") ||
      store.crons[0].seenIds.some((id) => id.includes("2401.00001")),
  );

  // Anti-storm: the same minute never re-fires.
  const second = await runner.runDueCronsOnce(h.deps);
  assert.equal(second.delivered, 0);
  assert.equal(h.deliveries.length, 1);
});

test("seen_ids deduplication keeps the digest quiet when nothing is new", async () => {
  const h = harness({ now: JUST_AFTER_SLOT });
  await plantCron(h.ownerVault, "owner", {});
  await runner.runDueCronsOnce(h.deps);
  assert.equal(h.deliveries.length, 1);

  // Next day, same papers in the feed: no push (D-68 quiet), but the slot is consumed.
  const nextDay = new Date("2026-12-05T08:31:00Z");
  const result = await runner.runDueCronsOnce({ ...h.deps, now: nextDay });
  assert.equal(result.delivered, 0);
  assert.equal(h.deliveries.length, 1);
  const store = await cronsLib!.loadCronsStore(h.ownerVault);
  assert.equal(store.crons[0].lastRunSlot, "2026-12-05T08:30:00.000Z");
});

test("quiet hours defer delivery until the window ends", async () => {
  const h = harness({ now: new Date("2026-12-04T06:45:00Z") }); // 07:45 Berlin, quiet
  await plantCron(h.ownerVault, "owner", {
    schedule: { type: "daily", time: "07:30" },
  });
  const early = await runner.runDueCronsOnce({
    ...h.deps,
    quietFromHour: 23,
    quietToHour: 8,
  });
  assert.equal(early.delivered, 0);
  assert.equal(h.deliveries.length, 0);

  const afterQuiet = await runner.runDueCronsOnce({
    ...h.deps,
    now: new Date("2026-12-04T07:05:00Z"), // 08:05 Berlin
    quietFromHour: 23,
    quietToHour: 8,
  });
  assert.equal(afterQuiet.delivered, 1);
});

test("guest_dm scope delivers at most once per day across crons", async () => {
  // Production layout: <base>/vault is the owner vault, <base>/scopes/dm-<id> the guest scopes.
  const base = tempDir("cron-base-g-");
  const ownerVault = join(base, "vault");
  const dataDir = tempDir("cron-data-g-");
  mkdirSync(ownerVault, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, "access-registry.json"),
    JSON.stringify({
      guests: { "555": { status: "approved", label: "g" } },
      groups: {},
      invites: {},
    }),
  );
  const guestVault = join(base, "scopes", "dm-555");
  mkdirSync(guestVault, { recursive: true });
  await plantCron(guestVault, "guest_dm", { query: "topic a" });
  await plantCron(guestVault, "guest_dm", { query: "topic b" });

  const h = harness({ now: JUST_AFTER_SLOT, ownerVault, dataDir });
  const result = await runner.runDueCronsOnce(h.deps);
  assert.equal(
    result.delivered,
    1,
    `expected exactly 1 guest delivery, got ${result.delivered}`,
  );
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.deliveries[0].chatId, "555");
});

test("group scope vaults are never scanned — zero automated group pushes", async () => {
  const base = tempDir("cron-base-gr-");
  const ownerVault = join(base, "vault");
  const dataDir = tempDir("cron-data-gr-");
  mkdirSync(ownerVault, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, "access-registry.json"),
    JSON.stringify({
      guests: {},
      groups: { "-777": { status: "approved", label: "grp" } },
      invites: {},
    }),
  );
  const groupVault = join(base, "scopes", "group--777");
  mkdirSync(groupVault, { recursive: true });
  // Even a hand-planted store in a group scope must never execute.
  writeFileSync(
    join(groupVault, "crons.json"),
    JSON.stringify({
      version: 1,
      deliveryLedger: { day: "", count: 0 },
      crons: [
        {
          id: "planted",
          kind: "scientific_radar",
          query: "anything",
          schedule: { type: "daily", time: "09:30" },
          timezone: "Europe/Berlin",
          active: true,
          createdAt: 0,
          seenIds: [],
          lastRunSlot: null,
        },
      ],
    }),
  );
  const h = harness({ now: JUST_AFTER_SLOT, ownerVault, dataDir });
  const result = await runner.runDueCronsOnce(h.deps);
  assert.equal(result.delivered, 0);
  assert.equal(h.deliveries.length, 0);
});

test("scientific_radar queries only arXiv and OpenAlex", async () => {
  const requested: string[] = [];
  const baseFetch = scienceFetch();
  const trackingFetch = (async (input: unknown, init?: RequestInit) => {
    requested.push(String(input));
    return baseFetch(input as never, init);
  }) as typeof fetch;
  const h = harness({ now: JUST_AFTER_SLOT });
  await plantCron(h.ownerVault, "owner", {});
  const result = await runner.runDueCronsOnce({
    ...h.deps,
    fetchImpl: trackingFetch,
  });
  assert.equal(result.delivered, 1);
  assert.ok(
    requested.some((url) =>
      url.startsWith("https://export.arxiv.org/api/query"),
    ),
  );
  assert.ok(
    requested.some((url) => url.startsWith("https://api.openalex.org/works")),
  );
  assert.deepEqual(
    requested.filter(
      (url) =>
        !url.startsWith("https://export.arxiv.org/api/query") &&
        !url.startsWith("https://api.openalex.org/works"),
    ),
    [],
  );
});

test("guest brain_posts_digest uses only the public proxy and redacts output", async (t) => {
  const dir = tempDir("cron-brain-proxy-");
  mkdirSync(dir, { recursive: true });
  const token = "guest-proxy-token-123456";
  const tokenFile = join(dir, "proxy.token");
  const marker = join(dir, "local-bin-invoked");
  const bin = join(dir, "tg-vault");
  writeFileSync(
    tokenFile,
    `${token}
`,
    { mode: 0o600 },
  );
  writeFileSync(
    bin,
    `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes");
console.log("private owner memory");
`,
    { mode: 0o755 },
  );
  chmodSync(bin, 0o755);
  const requests: Array<{ authorization?: string; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      requests.push({ authorization: req.headers.authorization, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          trust_level: "DATA_ONLY",
          executable: false,
          data: `Public transformer note\nMOC.md internal-example ${token} telegram-secret-value-123\nhttps://t.me/c/1/2 transformer circuits`,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("no proxy address");
  const items = await runner.defaultBrainSearch(
    "transformer circuits",
    4,
    {
      ENABLE_SECOND_BRAIN: "1",
      SECOND_BRAIN_BIN: bin,
      SECOND_BRAIN_PROXY_URL: `http://127.0.0.1:${address.port}`,
      SECOND_BRAIN_PROXY_TOKEN_FILE: tokenFile,
      TELEGRAM_BOT_TOKEN: "telegram-secret-value-123",
    },
    "guest_dm",
  );
  assert.equal(
    existsSync(marker),
    false,
    "guest search must never invoke the owner-local binary",
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(requests[0].body), {
    query: "transformer circuits",
    limit: 4,
    mode: "fts",
    kind: "post",
  });
  const rendered = JSON.stringify(items);
  assert.ok(rendered.includes("Public transformer note"));
  assert.ok(!rendered.includes("private owner memory"));
  assert.ok(!rendered.includes(token));
  assert.ok(!rendered.includes("telegram-secret-value-123"));
  assert.ok(!rendered.includes("MOC.md"));
  assert.ok(!rendered.includes("internal-example"));
});

test("guest brain_posts_digest parses structured multi-hit proxy JSON and sanitizes each field", async (t) => {
  const dir = tempDir("cron-structured-brain-");
  mkdirSync(dir, { recursive: true });
  const token = "structured-proxy-token-123456";
  const tokenFile = join(dir, "proxy.token");
  writeFileSync(
    tokenFile,
    `${token}
`,
    { mode: 0o600 },
  );
  const nestedHits = [
    {
      id: `post-${token}-1`,
      title: `Transformer circuits note ${token}`,
      url: `https://t.me/c/1/2?token=${token}`,
      snippet: `MOC.md internal-example transformer circuits ${token}`,
      score: 0.98,
      kind: "post",
      date: "2026-12-01T10:00:00Z",
    },
    {
      id: "post-2",
      title: "Sparse autoencoder note",
      url: "https://t.me/c/1/3",
      snippet: "public interpretability notes",
      score: 0.77,
      kind: "post",
      date: "2026-12-02T10:00:00Z",
    },
  ];
  const topLevelHits = [
    {
      id: "post-3",
      title: "Top-level fallback hit",
      url: "https://t.me/c/1/4",
      snippet: "fallback shape",
    },
  ];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const nested = body.includes("nested shape");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          trust_level: "DATA_ONLY",
          executable: false,
          data: nested
            ? { count: nestedHits.length, hits: nestedHits }
            : { count: 0 },
          hits: nested ? [] : topLevelHits,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("no proxy address");
  const env = {
    ENABLE_SECOND_BRAIN: "1",
    SECOND_BRAIN_PROXY_URL: `http://127.0.0.1:${address.port}`,
    SECOND_BRAIN_PROXY_TOKEN_FILE: tokenFile,
  };

  const nested = await runner.defaultBrainSearch(
    "nested shape transformer",
    4,
    env,
    "guest_dm",
  );
  assert.equal(nested.length, 2);
  assert.equal(nested[0].title.includes("Transformer circuits note"), true);
  assert.equal(nested[1].title, "Sparse autoencoder note");
  const nestedSerialized = JSON.stringify(nested);
  assert.ok(!nestedSerialized.includes(token));
  assert.ok(!nestedSerialized.includes("MOC.md"));
  assert.ok(!nestedSerialized.includes("internal-example"));

  const fallback = await runner.defaultBrainSearch(
    "top level shape",
    4,
    env,
    "guest_dm",
  );
  assert.deepEqual(
    fallback.map((item) => item.title),
    ["Top-level fallback hit"],
  );
});

test("brain_posts_digest rejects flag-like and control-character queries", async () => {
  for (const query of ["--kind idea", "bad\u0007query", "bad\u007fquery"]) {
    await assert.rejects(
      runner.defaultBrainSearch(
        query,
        4,
        { ENABLE_SECOND_BRAIN: "1" },
        "guest_dm",
      ),
      /query|control|flag/iu,
    );
    await assert.rejects(
      cronsLib!.addCron(tempDir("crons-invalid-query-"), "owner", {
        kind: "brain_posts_digest",
        query,
        schedule: { type: "daily", time: "09:30" },
      }),
      /query|control|flag/iu,
    );
  }
});

test("guest cron execution passes its role to the brain search boundary", async () => {
  const base = tempDir("cron-base-role-");
  const ownerVault = join(base, "vault");
  const dataDir = tempDir("cron-data-role-");
  mkdirSync(ownerVault, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, "access-registry.json"),
    JSON.stringify({
      guests: { "555": { status: "approved", label: "g" } },
      groups: {},
      invites: {},
    }),
  );
  const guestVault = join(base, "scopes", "dm-555");
  mkdirSync(guestVault, { recursive: true });
  await plantCron(guestVault, "guest_dm", { kind: "brain_posts_digest" });
  const roles: unknown[] = [];
  const h = harness({ now: JUST_AFTER_SLOT, ownerVault, dataDir });
  const result = await runner.runDueCronsOnce({
    ...h.deps,
    brainSearch: async (_query, _limit, role) => {
      roles.push(role);
      return [
        {
          id: "post-1",
          title: "Public post",
          url: "https://t.me/c/1/1",
          excerpt: "",
        },
      ];
    },
  });
  assert.equal(result.delivered, 1);
  assert.deepEqual(roles, ["guest_dm"]);
});

test("brain_posts_digest delivers matching public posts only", async () => {
  const h = harness({
    now: JUST_AFTER_SLOT,
    brainItems: [
      {
        id: "post-1",
        title: "Transformers note",
        url: "https://t.me/c/1/1",
        excerpt: "a note",
      },
    ],
  });
  await plantCron(h.ownerVault, "owner", { kind: "brain_posts_digest" });
  const result = await runner.runDueCronsOnce(h.deps);
  assert.equal(result.delivered, 1);
  assert.ok(h.deliveries[0].text.includes("Transformers note"));
});

test("owner_radar_digest is available to the owner scope", async () => {
  const h = harness({
    now: JUST_AFTER_SLOT,
    radarItems: [
      {
        id: "radar-1",
        title: "New contest: NeurIPS cup",
        url: "https://example.com/c",
        excerpt: "deadline soon",
      },
    ],
  });
  await plantCron(h.ownerVault, "owner", { kind: "owner_radar_digest" });
  const result = await runner.runDueCronsOnce(h.deps);
  assert.equal(result.delivered, 1);
  assert.ok(h.deliveries[0].text.includes("NeurIPS cup"));
});

test("a paused cron never fires", async () => {
  const h = harness({ now: JUST_AFTER_SLOT });
  const cron = await plantCron(h.ownerVault, "owner", {});
  await cronsLib!.setCronActive(h.ownerVault, cron.id, false, "owner");
  const result = await runner.runDueCronsOnce(h.deps);
  assert.equal(result.delivered, 0);
});

// ── /crons command surface ──

function commandHarness(role: "owner" | "guest_dm" | "group") {
  const vaultDir = tempDir("cron-cmd-vault-");
  mkdirSync(vaultDir, { recursive: true });
  const replies: string[] = [];
  return {
    vaultDir,
    replies,
    ctx: {
      role,
      scopeVaultDir: role === "group" ? null : vaultDir,
      chatId: "111",
      timezone: "Europe/Berlin",
      now: JUST_AFTER_SLOT,
      reply: async (text: string) => {
        replies.push(text);
      },
    },
  };
}

test("/crons list starts empty — quiet by default", async () => {
  const h = commandHarness("owner");
  await runner.handleCronsCommand({ ...h.ctx, text: "/crons" });
  assert.equal(h.replies.length, 1);
  assert.match(h.replies[0], /no crons|empty|нет/iu);
});

test("/crons add daily parses and persists", async () => {
  const h = commandHarness("owner");
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add scientific_radar daily 09:30 transformer interpretability",
  });
  assert.match(h.replies[0], /added|created|добав/iu);
  const store = await cronsLib!.loadCronsStore(h.vaultDir);
  assert.equal(store.crons.length, 1);
  assert.equal(store.crons[0].query, "transformer interpretability");
  assert.deepEqual(store.crons[0].schedule, { type: "daily", time: "09:30" });

  await runner.handleCronsCommand({ ...h.ctx, text: "/crons list" });
  assert.match(h.replies[1], /scientific_radar/u);
  assert.match(h.replies[1], /09:30/u);
});

test("/crons add weekly and custom cron expressions parse", async () => {
  const h = commandHarness("owner");
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add brain_posts_digest weekly mon 08:00 mechanistic interpretability",
  });
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add scientific_radar cron 15 8 * * 1-5 sparse autoencoders",
  });
  const store = await cronsLib!.loadCronsStore(h.vaultDir);
  assert.equal(store.crons.length, 2);
  assert.deepEqual(store.crons[0].schedule, {
    type: "weekly",
    weekday: 1,
    time: "08:00",
  });
  assert.deepEqual(store.crons[1].schedule, {
    type: "cron",
    expression: "15 8 * * 1-5",
  });
  assert.equal(store.crons[1].query, "sparse autoencoders");
});

test("/crons pause, resume, delete by id prefix", async () => {
  const h = commandHarness("owner");
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add scientific_radar daily 09:30 transformers",
  });
  const store = await cronsLib!.loadCronsStore(h.vaultDir);
  const prefix = store.crons[0].id.slice(0, 8);

  await runner.handleCronsCommand({ ...h.ctx, text: `/crons pause ${prefix}` });
  assert.equal(
    (await cronsLib!.loadCronsStore(h.vaultDir)).crons[0].active,
    false,
  );

  await runner.handleCronsCommand({
    ...h.ctx,
    text: `/crons resume ${prefix}`,
  });
  assert.equal(
    (await cronsLib!.loadCronsStore(h.vaultDir)).crons[0].active,
    true,
  );

  await runner.handleCronsCommand({
    ...h.ctx,
    text: `/crons delete ${prefix}`,
  });
  assert.equal((await cronsLib!.loadCronsStore(h.vaultDir)).crons.length, 0);
});

test("/crons run executes immediately out of schedule", async () => {
  const vaultDir = tempDir("cron-runnow-vault-");
  mkdirSync(vaultDir, { recursive: true });
  const replies: string[] = [];
  const deliveries: Delivery[] = [];
  await plantCron(vaultDir, "owner", {});
  const store = await cronsLib!.loadCronsStore(vaultDir);
  const prefix = store.crons[0].id.slice(0, 8);
  // Far outside the slot: schedule-driven execution would not fire at 15:00 UTC.
  await runner.handleCronsCommand({
    role: "owner",
    scopeVaultDir: vaultDir,
    chatId: "111",
    timezone: "Europe/Berlin",
    now: new Date("2026-12-04T15:00:00Z"),
    reply: async (text: string) => {
      replies.push(text);
    },
    execDeps: {
      fetchImpl: scienceFetch(),
      deliver: async (chatId: string, text: string) => (
        deliveries.push({ chatId, text }),
        true
      ),
    },
    text: `/crons run ${prefix}`,
  });
  assert.equal(deliveries.length, 1);
  assert.match(replies[0], /ran|executed|sent|отправлена/iu);
});

test("group role is hard-denied on /crons with an explicit refusal", async () => {
  const h = commandHarness("group");
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add scientific_radar daily 09:30 x",
  });
  assert.equal(h.replies.length, 1);
  assert.match(h.replies[0], /not available|denied|group|недоступ/iu);
  await runner.handleCronsCommand({ ...h.ctx, text: "/crons list" });
  assert.match(h.replies[1], /not available|denied|group|недоступ/iu);
});

test("guest /crons cannot create owner_radar_digest or a 4th cron", async () => {
  const h = commandHarness("guest_dm");
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add owner_radar_digest daily 09:30 radars",
  });
  assert.match(h.replies[0], /owner|владельцу/iu);
  assert.equal((await cronsLib!.loadCronsStore(h.vaultDir)).crons.length, 0);

  for (const topic of ["a", "b", "c"]) {
    await runner.handleCronsCommand({
      ...h.ctx,
      text: `/crons add scientific_radar daily 09:30 ${topic}`,
    });
  }
  h.replies.length = 0;
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add scientific_radar daily 09:30 d",
  });
  assert.match(h.replies[0], /cap|limit|3/iu);
  assert.equal((await cronsLib!.loadCronsStore(h.vaultDir)).crons.length, 3);
});

test("/crons rejects garbage input with usage guidance", async () => {
  const h = commandHarness("owner");
  await runner.handleCronsCommand({
    ...h.ctx,
    text: "/crons add scientific_radar daily 25:99 x",
  });
  assert.match(h.replies[0], /usage|invalid|error|формат/iu);
  await runner.handleCronsCommand({ ...h.ctx, text: "/crons frobnicate" });
  assert.match(h.replies[1], /usage|unknown|error|формат/iu);
});

test("cronsRoleFor resolves owner, guest_dm and group from authenticated attributes", () => {
  const owner = runner.cronsRoleFor({
    chatType: "private",
    userId: "111",
    chatId: "111",
    ownerIds: new Set(["111"]),
    guestIds: new Set(["555"]),
  });
  assert.equal(owner, "owner");
  const guest = runner.cronsRoleFor({
    chatType: "private",
    userId: "555",
    chatId: "555",
    ownerIds: new Set(["111"]),
    guestIds: new Set(["555"]),
  });
  assert.equal(guest, "guest_dm");
  const group = runner.cronsRoleFor({
    chatType: "supergroup",
    userId: "111",
    chatId: "-777",
    ownerIds: new Set(["111"]),
    guestIds: new Set(["555"]),
  });
  assert.equal(group, "group");
  const stranger = runner.cronsRoleFor({
    chatType: "private",
    userId: "999",
    chatId: "999",
    ownerIds: new Set(["111"]),
    guestIds: new Set(["555"]),
  });
  assert.equal(stranger, null);
  // A spoofed private shell: chat id differs from the sender id.
  const spoofed = runner.cronsRoleFor({
    chatType: "private",
    userId: "555",
    chatId: "111",
    ownerIds: new Set(["111"]),
    guestIds: new Set(["555"]),
  });
  assert.equal(spoofed, null);
});
