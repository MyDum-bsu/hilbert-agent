import assert from "node:assert/strict";
import test from "node:test";
import {
  REDACTED_SECRET_TOKEN,
  scanAndRedactInboundSecrets as scan,
} from "./inbound-secret-filter.ts";

const body = "FixtureOnly0123456789abcdefghijk";
const jwt = [
  Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url"),
  Buffer.from('{"sub":"example-user"}').toString("base64url"),
  Buffer.alloc(32, 7).toString("base64url"),
].join(".");

for (const [label, token] of Object.entries({
  "Stripe live key": `sk_live_${body}`,
  "Stripe test key": `sk_test_${body}`,
  "Stripe restricted key": `rk_live_${body}`,
  JWT: jwt,
  "GitLab PAT": `glpat-${body}`,
  "Google OAuth token": `ya29.${body}`,
  "key split by zero-width characters": `g\u200bhp_\u200c${body.slice(0, 8)}\u200d${body.slice(8)}`,
})) {
  await test(`scanner redacts ${label} without losing surrounding text`, () => {
    const result = scan(`before ${token} after`);
    assert.equal(result.detected, true);
    assert.equal(result.redactedText, `before ${REDACTED_SECRET_TOKEN} after`);
  });
}

await test("scanner strips zero-width characters even without a finding", () => {
  const result = scan("meeting\u200b notes");
  assert.equal(result.detected, false);
  assert.equal(result.redactedText, "meeting notes");
});

// These carriers need not themselves be secret: allow the URL or the Bearer
// scheme to survive, but not the credential they wrap.
for (const [label, carrier] of Object.entries({
  "Telegram Bot API URL": `https://api.telegram.org/bot${123456789}:AA_${body}/getMe`,
  "Authorization header": `Authorization: Bearer ${body}`,
})) {
  await test(`scanner removes the credential: ${label}`, () => {
    const result = scan(`before ${carrier} after`);
    assert.equal(result.detected, true);
    assert.ok(result.redactedText.includes(REDACTED_SECRET_TOKEN));
    assert.ok(!result.redactedText.includes(body));
    assert.match(result.redactedText, /^before .* after$/u);
  });
}

await test("an unclosed private key is redacted through its final body line", () => {
  const pemLabel = "RSA PRIVATE KEY";
  const result = scan(
    [
      "pasted key:",
      `-----BEGIN ${pemLabel}-----`,
      "synthetic first body line",
      "synthetic final body line",
    ].join("\n"),
  );
  assert.equal(result.detected, true);
  assert.equal(
    result.redactedText.trimEnd(),
    `pasted key:\n${REDACTED_SECRET_TOKEN}`,
  );
});

await test("scanner preserves a provider documentation link and plain token names", () => {
  const text =
    "See https://core.telegram.org/bots/api for bots; compare JWT and Bearer authentication.";
  const result = scan(text);
  assert.equal(result.detected, false);
  assert.equal(result.redactedText, text);
});
