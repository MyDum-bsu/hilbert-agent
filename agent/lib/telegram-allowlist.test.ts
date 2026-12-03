/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { setGuestStatus, setGroupStatus } from "./access-registry.ts";
import { allowedTelegramGuests, allowedTelegramGroups, isTelegramAccessAllowed } from "./telegram-allowlist.ts";

const lists = {
  allowedUsers: new Set(["42"]),
  allowedGuests: new Set(["73"]),
  allowedGroups: new Set<string>(),
};

test("an approved guest can DM without becoming an owner", () => {
  const dm = { ...lists, chatType: "private", chatId: 73, userId: 73 };
  const decision = isTelegramAccessAllowed(dm);
  assert.equal(decision.allowed, true, "approved guest DM must be admitted");
  assert.equal(decision.isOwner, false);
  assert.equal(decision.isAllowedGroup, false);
  assert.equal(isTelegramAccessAllowed({ ...dm, isBot: true }).allowed, false);
  const revoked = { ...dm, allowedGuests: new Set<string>() };
  assert.equal(isTelegramAccessAllowed(revoked).allowed, false);
});

test("default policy reads live guest approvals and registry overrides for legacy groups", async t => {
  const dir = mkdtempSync(join(tmpdir(), "telegram-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ASSISTANT_DATA_DIR: dir, TELEGRAM_ALLOWED_USER_IDS: "42",
    TELEGRAM_ALLOWED_GUEST_IDS: "73", TELEGRAM_ALLOWED_GROUP_IDS: "-101",
  };
  t.mock.property(process, "env", { ...process.env, ...env });
  const dm = { userId: "73", chatType: "private", chatId: "73" };
  const group = { userId: "42", chatType: "supergroup", chatId: "-101" };
  assert.equal(isTelegramAccessAllowed(dm).allowed, false);
  assert.deepEqual(isTelegramAccessAllowed(group), { allowed: true, isOwner: false, isAllowedGroup: true });
  await setGroupStatus(dir, "-102", "approved");
  for (const status of ["approved", "revoked", "pending", "denied"] as const) {
    const admitted = status === "approved";
    await setGuestStatus(dir, "73", status);
    await setGroupStatus(dir, "-101", status);
    assert.equal(allowedTelegramGuests(env).has("73"), admitted);
    assert.equal(isTelegramAccessAllowed(dm).allowed, admitted);
    assert.equal(allowedTelegramGroups(env).has("-101"), admitted);
    assert.equal(isTelegramAccessAllowed(group).allowed, admitted);
    assert.ok(isTelegramAccessAllowed({ ...group, chatId: "-102" }).allowed);
  }
});

for (const chatType of ["group", "supergroup"]) {
  test(`owner DM permission does not authorize an unapproved ${chatType}`, () => {
    const chat = { ...lists, chatType, chatId: -100123 };
    assert.equal(isTelegramAccessAllowed({ ...chat, userId: 73 }).allowed, false);
    assert.equal(isTelegramAccessAllowed({ ...chat, userId: 42 }).allowed, false,
      "an empty group allowlist must deny even the owner");
  });
}
