process.env.IVA_LANDLOCK_SANDBOX = "1";
/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node owns test registration; async doubles preserve the I/O boundary. */
// Control-level integration for /crons (HILBERT-07): proves the command is wired into
// the real poller control path — ingress routing, role recomputation, vault resolution
// and the reply pipeline — not just the library layer.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "../fixtures/temp-dir.ts";

// The bridge reads the allowlist and paths from the environment at import time.
const dataDir = tempDir("crons-control-data-");
const baseDir = tempDir("crons-control-base-");
const ownerVault = join(baseDir, "vault");
mkdirSync(ownerVault, { recursive: true });
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.ASSISTANT_VAULT_DIR = ownerVault;
process.env.AGENT_LANGUAGE = "ru";
process.env.ASSISTANT_TIMEZONE = "Europe/Berlin";
process.env.TELEGRAM_BOT_TOKEN = "424242:test-token";
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "test-secret";
process.env.TELEGRAM_ALLOWED_USER_IDS = "42";
process.env.IVA_PORT = "8723";

writeFileSync(
  join(dataDir, "access-registry.json"),
  JSON.stringify({
    guests: { "555": { status: "approved", label: "guest" } },
    groups: { "-99": { status: "approved", label: "grp" } },
    invites: {},
  }),
  { mode: 0o600 },
);

type ControlModule = {
  handleControl: (update: Update, deps?: unknown) => Promise<boolean>;
};
type AccessModule = {
  accessIngress: (update: Update) => Promise<"control" | "inbox" | "consumed">;
};
const control = (await import(
  `./control.ts?crons-control=${Date.now()}`
)) as ControlModule;
const { accessIngress } = (await import(
  `./access-control.ts?crons-control=${Date.now()}`
)) as AccessModule;

type Update = Record<string, unknown>;

function dmUpdate(userId: number, text: string): Update {
  return {
    update_id: Math.floor(Math.random() * 1e9) + 100,
    message: {
      message_id: 1,
      date: 1,
      chat: { id: userId, type: "private" },
      from: { id: userId, is_bot: false },
      text,
    },
  };
}

function groupUpdate(userId: number, text: string): Update {
  return {
    update_id: Math.floor(Math.random() * 1e9) + 100,
    message: {
      message_id: 1,
      date: 1,
      chat: { id: -99, type: "supergroup", title: "grp" },
      from: { id: userId, is_bot: false },
      text,
    },
  };
}

function harness() {
  const replies: Array<{
    chatId: number | undefined;
    text: string;
    threadId?: number;
  }> = [];
  return {
    replies,
    deps: {
      replyImpl: async (
        chatId: number | undefined,
        text: string,
        threadId?: number,
      ) => {
        replies.push({ chatId, text, threadId });
        return { message_id: 1 };
      },
    },
  };
}

test("accessIngress routes owner, guest and group /crons to control", async () => {
  assert.equal(await accessIngress(dmUpdate(42, "/crons")), "control");
  assert.equal(await accessIngress(dmUpdate(555, "/crons list")), "control");
  assert.equal(await accessIngress(groupUpdate(42, "/crons")), "control");
  // Ordinary guest text still flows to the inbox — only /crons is intercepted.
  assert.equal(await accessIngress(dmUpdate(555, "hello there")), "inbox");
});

test("owner /crons end-to-end: empty list, add, list, delete through the control path", async () => {
  const h = harness();
  assert.equal(
    await control.handleControl(dmUpdate(42, "/crons"), h.deps),
    true,
  );
  assert.match(h.replies[0].text, /Подписок пока нет/u);

  await control.handleControl(
    dmUpdate(
      42,
      "/crons add scientific_radar daily 09:30 transformer interpretability",
    ),
    h.deps,
  );
  assert.match(h.replies[1].text, /Подписка добавлена/u);

  await control.handleControl(dmUpdate(42, "/crons"), h.deps);
  assert.match(h.replies[2].text, /scientific_radar/u);
  assert.match(h.replies[2].text, /transformer interpretability/u);

  // The store landed in the OWNER vault with 0600, not anywhere else.
  const storePath = join(ownerVault, "crons.json");
  assert.equal(statSync(storePath).mode & 0o777, 0o600);
  const parsed = JSON.parse(readFileSync(storePath, "utf8")) as {
    crons: Array<{ query: string }>;
  };
  assert.equal(parsed.crons[0].query, "transformer interpretability");

  await control.handleControl(
    dmUpdate(
      42,
      `/crons delete ${(parsed.crons[0] as { id?: string }).id?.slice(0, 8) ?? ""}`,
    ),
    h.deps,
  );
  assert.match(h.replies[3].text, /Подписка удалена/u);
});

test("guest /crons is capped to guest kinds through the control path", async () => {
  const h = harness();
  await control.handleControl(
    dmUpdate(555, "/crons add owner_radar_digest daily 09:30 radars"),
    h.deps,
  );
  assert.equal(h.replies.length, 1);
  assert.equal(h.replies[0].chatId, 555);
  assert.match(h.replies[0].text, /только владельцу/u);

  // A legitimate guest subscription lands in the GUEST scope vault, never the owner's.
  await control.handleControl(
    dmUpdate(555, "/crons add scientific_radar daily 08:00 diffusion models"),
    h.deps,
  );
  assert.match(h.replies[1].text, /Подписка добавлена/u);
  const guestStore = join(baseDir, "scopes", "dm-555", "crons.json");
  const parsed = JSON.parse(readFileSync(guestStore, "utf8")) as {
    crons: Array<{ query: string }>;
  };
  assert.equal(parsed.crons[0].query, "diffusion models");
});

test("group /crons gets the explicit hard denial in the group", async () => {
  const h = harness();
  await control.handleControl(
    groupUpdate(42, "/crons add scientific_radar daily 09:30 x"),
    h.deps,
  );
  assert.equal(h.replies.length, 1);
  assert.equal(h.replies[0].chatId, -99);
  assert.match(h.replies[0].text, /В группах подписки недоступны/u);
});

test("research returns after enqueue, deduplicates Telegram redelivery and never grants a forwarded command", async () => {
  const h = harness();
  const request = dmUpdate(42, "/research citation reliability");
  Object.assign(request.message as object, { message_thread_id: 17 });
  assert.equal(
    await accessIngress(dmUpdate(555, "/research unauthorized")),
    "consumed",
  );
  assert.equal(
    await accessIngress(groupUpdate(42, "/research group")),
    "consumed",
  );
  const forwarded = dmUpdate(42, "/research forwarded");
  Object.assign(forwarded.message as object, {
    forward_origin: { type: "channel" },
    message_id: 2,
  });
  assert.equal(await control.handleControl(forwarded, h.deps), true);
  assert.equal(h.replies.length, 0);
  assert.equal(await control.handleControl(request, h.deps), true);
  assert.equal(await control.handleControl(request, h.deps), true);
  assert.equal(h.replies.length, 1);
  assert.match(h.replies[0].text, /Взял в работу/u);
  assert.equal(h.replies[0].threadId, 17);
  const ledger = readFileSync(
    join(dataDir, "hilbert-v3", "research.json"),
    "utf8",
  );
  assert.match(ledger, /citation reliability/u);
  assert.match(ledger, /"thread":"17"/u);
  assert.match(ledger, /"phase":"queued"/u);
  assert.doesNotMatch(ledger, /forwarded|unauthorized/u);
});
