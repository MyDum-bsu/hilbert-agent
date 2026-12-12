/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { eraseUserMemory } from "./forget-me.ts";
import {
  formatGroupSenderTag,
  logPassiveGroupMessage,
  readRecentPassiveGroupContext,
} from "./telegram-group-passive.ts";
import { localStamp } from "./vault-daily.ts";

function vaults(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "iva-passive-identity-"));
  const vaultDir = join(root, "requested");
  const ambient = join(root, "ambient");
  const previous = process.env;
  // Old code ignores vaultDir: its default writes must also land in scratch.
  process.env = {
    ...previous,
    ASSISTANT_VAULT_DIR: ambient,
    ASSISTANT_DATA_DIR: join(root, "data"),
    ASSISTANT_TIMEZONE: "UTC",
  };
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of [vaultDir, ambient])
    mkdirSync(join(dir, "daily"), { recursive: true });
  return { vaultDir, ambient };
}

const requester = {
  userId: 42,
  username: "alex_dev",
  displayName: "Alex",
  isOwner: false,
  confirmed: true,
};

for (const [kind, sender] of Object.entries({
  username: { id: 42, username: "alex_dev" },
  displayName: { id: "42", first_name: "Alex" },
  idOnly: { id: 42 },
})) {
  test(`daily sender tag includes immutable #id (${kind})`, () => {
    assert.match(formatGroupSenderTag(sender), /#42(?!\d)/u);
  });
}

test("passive logger writes the identified entry only to the requested vault", (t) => {
  const { vaultDir, ambient } = vaults(t);
  const from = { id: 42, username: "alex_dev" };
  const options = {
    vaultDir,
    chatType: "group",
    chatId: -123,
    from,
    text: "See you tomorrow",
    allowedGroups: new Set(["-123"]),
    env: { TELEGRAM_GROUP_PASSIVE_LOG: "1" },
  };
  const result = logPassiveGroupMessage(options);
  assert.ok(result.logged);
  assert.deepEqual(
    readdirSync(join(ambient, "daily")),
    [],
    "wrote to the default vault",
  );
  assert.equal(dirname(result.path), join(vaultDir, "daily"));
  const raw = readFileSync(result.path, "utf8");
  assert.match(result.senderTag, /#42(?!\d)/u);
  assert.ok(raw.includes(`[group:${result.senderTag}]\n${options.text}\n`));
});

test("recent context reads the requested vault rather than the default", (t) => {
  const { vaultDir, ambient } = vaults(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 5, 15, 12) });
  const file = `${localStamp().date}.md`;
  for (const [dir, body] of [
    [ambient, "default history"],
    [vaultDir, "requested history"],
  ]) {
    writeFileSync(
      join(dir, "daily", file),
      `## 12:00 [group:user:42]\n${body}\n`,
    );
  }
  assert.match(
    readRecentPassiveGroupContext({ vaultDir: ambient }) ?? "",
    /default history/u,
  );
  const options = { vaultDir, maxEntries: 2 };
  const context = readRecentPassiveGroupContext(options) ?? "";
  assert.match(context, /requested history/u);
  assert.doesNotMatch(context, /default history/u);
});

test("forget-me follows a renamed account's id, never a recycled handle, copied display name, or body text", (t) => {
  const { vaultDir } = vaults(t);
  const file = join(vaultDir, "daily", "2026-06-15.md");
  const erase = [
    "[group:@old_handle#42]",
    "[group:Old Name#42]",
    "[user:42]",
    "[group:user:42]",
  ];
  const keep = [
    "[group:@alex_dev]",
    "[@alex_dev]",
    "[group:Alex]",
    "[group:@alex_dev#420]", // same handle, longer ID
    `[group:${formatGroupSenderTag({ id: 77, first_name: "Alex#42" })}]`, // forged ID in label
    "[group:user:420]",
    "[user:77]",
  ];
  const blocks = [
    ...erase.map((tag, i) => `## 12:00 ${tag}\nerase item ${i}`),
    ...keep.map((tag, i) => `## 12:05 ${tag}\nkeep item ${i} mentioning #42`),
  ];
  writeFileSync(file, blocks.join("\n\n"));
  const result = eraseUserMemory({ ...requester, vaultDir });
  assert.equal(result.status, "erased");
  const raw = readFileSync(file, "utf8");
  for (const block of blocks.slice(erase.length))
    assert.ok(raw.includes(block), `lost ${block}`);
  assert.doesNotMatch(raw, /erase item/u);
  assert.equal(result.scrubbedDailyEntries, erase.length);
});

test("using another account's legacy user:id as a display name cannot erase its entries", (t) => {
  const { vaultDir } = vaults(t);
  const file = join(vaultDir, "daily", "2026-06-15.md");
  const original = "## 12:00 [group:user:77]\nsomeone else's entry\n";
  writeFileSync(file, original);
  eraseUserMemory({ ...requester, displayName: "user:77", vaultDir });
  assert.equal(readFileSync(file, "utf8"), original);
});

test("owner confirmation does not make unattributed daily entries the owner's", (t) => {
  const { vaultDir } = vaults(t);
  const file = join(vaultDir, "daily", "2026-06-15.md");
  const unattributed = "## 12:00 [text]\nan unattributed note\n";
  writeFileSync(file, unattributed);
  eraseUserMemory({ ...requester, isOwner: true, vaultDir });
  assert.equal(readFileSync(file, "utf8"), unattributed);
});

for (const isOwner of [false, true]) {
  const title = isOwner
    ? "confirmed owner deletes only exact username or ID card stems"
    : "non-owner cannot delete person cards, even with an exact or recycled handle";
  test(title, (t) => {
    const { vaultDir } = vaults(t);
    const exact = ["alex_dev.md", "42.md"];
    const other = [
      "exalex_dev.md",
      "friend-alex_dev.md",
      "profile-42.md",
      "420.md",
      "Alex.md",
    ];
    const dirs = [join(vaultDir, "people"), join(vaultDir, "cards", "people")];
    for (const dir of dirs) {
      mkdirSync(dir, { recursive: true });
      for (const name of [...exact, ...other])
        writeFileSync(join(dir, name), name);
    }
    const result = eraseUserMemory({ ...requester, vaultDir, isOwner });
    assert.equal(result.status, "erased");
    const expected = isOwner ? other : [...exact, ...other];
    for (const dir of dirs) {
      assert.deepEqual(readdirSync(dir).sort(), [...expected].sort(), dir);
    }
  });
}
