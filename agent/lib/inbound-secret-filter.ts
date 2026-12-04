// Inbound credential leak filter: detects obvious API keys, bot tokens,
// OAuth/PAT tokens, and private keys BEFORE text is appended to daily memory
// (`daily/YYYY-MM-DD.md`) or forwarded to the model.
//
// Invariant: raw detected secrets are NEVER written to disk or logs.
import { tr } from "./i18n.ts";

export const REDACTED_SECRET_TOKEN = "[REDACTED_SECRET]";

export type InboundSecretFindingKind =
  | "private_key"
  | "google_api_key"
  | "api_secret_key"
  | "github_token"
  | "slack_token"
  | "telegram_bot_token"
  | "aws_access_key"
  | "stripe_key"
  | "bearer_token"
  | "jwt"
  | "gitlab_token"
  | "google_oauth_token";

export type InboundSecretScanResult = {
  readonly detected: boolean;
  readonly kinds: readonly InboundSecretFindingKind[];
  readonly redactedText: string;
  readonly count: number;
};

type SecretRule = readonly [kind: InboundSecretFindingKind, pattern: RegExp];

// Consume PEM blocks first, including the rest of the input if the footer is missing.
const INBOUND_SECRET_RULES: readonly SecretRule[] = [
  [
    "private_key",
    /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gu,
  ],
  [
    "bearer_token",
    // Short opaque tokens need a header; in prose, don't redact "Bearer authentication".
    /\b(?:Authorization[ \t]*:[ \t]*Bearer[ \t]+[A-Za-z0-9._~+/-]+|Bearer[ \t]+[A-Za-z0-9._~+/-]{16,})=*(?![A-Za-z0-9._~+/=:-])/giu,
  ],
  [
    "jwt",
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu,
  ],
  [
    "stripe_key",
    /(?<![A-Za-z0-9_])(?:sk_(?:live|test)|rk_live)_[A-Za-z0-9]{16,}/gu,
  ],
  [
    "gitlab_token",
    /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{16,}/gu,
  ],
  [
    "google_oauth_token",
    /(?<![A-Za-z0-9_-])ya29\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*/gu,
  ],
  [
    "google_api_key",
    /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}(?![A-Za-z0-9_-])/gu,
  ],
  [
    "api_secret_key",
    /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/gu,
  ],
  [
    "github_token",
    /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_])/gu,
  ],
  [
    "slack_token",
    /(?<![A-Za-z0-9_-])xox[baprs]-[0-9A-Za-z-]{10,}(?![A-Za-z0-9_-])/gu,
  ],
  [
    "telegram_bot_token",
    /(?<![0-9])\d{8,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/gu,
  ],
  [
    "aws_access_key",
    /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/gu,
  ],
];

/**
 * Scans inbound user text for obvious leaked credentials and replaces every
 * match with `[REDACTED_SECRET]`. Pure, deterministic, and never logs values.
 */
export function scanAndRedactInboundSecrets(
  text: string,
): InboundSecretScanResult {
  if (!text) {
    return { detected: false, kinds: [], redactedText: text, count: 0 };
  }

  let redactedText = text.replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "");
  let count = 0;
  const foundKinds: InboundSecretFindingKind[] = [];
  const seen = new Set<InboundSecretFindingKind>();

  for (const [kind, pattern] of INBOUND_SECRET_RULES) {
    let matchedInRule = 0;
    redactedText = redactedText.replace(pattern, () => {
      matchedInRule += 1;
      return REDACTED_SECRET_TOKEN;
    });
    if (matchedInRule > 0) {
      count += matchedInRule;
      if (!seen.has(kind)) {
        seen.add(kind);
        foundKinds.push(kind);
      }
    }
  }

  return {
    detected: count > 0,
    kinds: foundKinds,
    redactedText,
    count,
  };
}

/**
 * Concise user-facing warning sent when an inbound message contains a detected secret.
 */
export function inboundSecretWarningNotice(): string {
  return tr(
    "⚠️ Please don't send API keys, tokens, passwords, or private keys to the bot — I redacted it before saving to memory (consider rotating it).",
    "⚠️ Пожалуйста, не отправляй боту пароли, токены, API-ключи и приватные ключи — я скрыл секрет до записи в память (лучше перевыпусти его).",
  );
}
