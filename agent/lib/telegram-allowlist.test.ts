/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import test from "node:test";

import { isTelegramAccessAllowed } from "./telegram-allowlist.ts";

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

for (const chatType of ["group", "supergroup"]) {
  test(`owner DM permission does not authorize an unapproved ${chatType}`, () => {
    const chat = { ...lists, chatType, chatId: -100123 };
    assert.equal(isTelegramAccessAllowed({ ...chat, userId: 73 }).allowed, false);
    assert.equal(isTelegramAccessAllowed({ ...chat, userId: 42 }).allowed, false,
      "an empty group allowlist must deny even the owner");
  });
}
