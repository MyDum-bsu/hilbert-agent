import {
  hasPrivateTerm,
  textAliases,
} from "../../packages/secret-redaction/source-text.ts";
import { scanAndRedactInboundSecrets } from "./inbound-secret-filter.ts";
import type { LanguageModelMiddleware } from "ai";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  HILBERT_SCOPE_GUIDANCE,
  HILBERT_BOUNDARIES,
  hilbertSoul,
} from "./hilbert-persona.ts";

export type OutputPrivacyResult = {
  readonly text: string;
  readonly redacted: boolean;
  readonly findings: readonly string[];
};

const REDACTED = "[redacted-internal]";

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
function promptGuard() {
  const promptFragments = [
    HILBERT_SCOPE_GUIDANCE,
    ...(hilbertSoul() + "\n" + HILBERT_BOUNDARIES)
      .split(/(?<=[.!?])\s+/u)
      .filter((sentence) => sentence.length > 32),
  ];
  return new RegExp(promptFragments.map(escapeRegExp).join("|"), "giu");
}
let promptFragmentPattern: RegExp | undefined;

// Order matters: multi-line instruction fragments and concrete local paths are
// removed before their individual file or infrastructure names are considered.
const INTERNAL_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "system-prompt",
    /You are Hilbert\.\s+Respond to the person speaking in this chat\.\s+Use only this chat's memory, not the owner's private context\./giu,
  ],
  [
    "system-prompt",
    /Respond to the person speaking in this chat\.\s+Use only this chat's memory, not the owner's private context\./giu,
  ],
  [
    "system-prompt",
    /You are a background helper of Iva[^\n]*(?:\n(?!#|\s*$)[^\n]*){0,2}/giu,
  ],
  [
    "filesystem-path",
    /\/(?:home|var|opt|run|etc|tmp|srv|Users)\/[^\s"'`<>)\]}|,;]+/giu,
  ],
  [
    "filesystem-path",
    /(?<![\p{L}\p{N}_-])scopes\/(?:dm|group)-[^\s"'`<>)\]}|,;]+/giu,
  ],
  ["hostname", /\b(?:cloud|internal|private)-[a-z0-9-]+\b/giu],
  [
    "internal-name",
    /\b(?:darkfactory(?:-hub)?|MOC\.md|NORTH_STAR\.md|vault\.sqlite|superbot-tools|iva-acp-tools-mcp|Landlock|iva-bot|herdr)\b/giu,
  ],
];

function withoutInvisible(text: string): string {
  return text.replace(/[\u200b-\u200d\ufeff]/gu, "");
}

/** Deterministically remove Hilbert operational internals from non-owner text. */
export function sanitizeNonOwnerOutput(input: string): OutputPrivacyResult {
  const sanitized = scanAndRedactInboundSecrets(withoutInvisible(input));
  let text = sanitized.redactedText;
  const findings = new Set<string>(sanitized.detected ? ["credential"] : []);
  const configured = process.env.HILBERT_PRIVATE_TERMS;
  for (const term of (configured ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)) {
    text = text.replace(new RegExp(escapeRegExp(term), "giu"), () => {
      findings.add("private-term");
      return REDACTED;
    });
  }
  if (configured) {
    // An encoded match has no reliable byte span in the original message.
    const aliases = textAliases(text, "reply");
    if (!aliases || hasPrivateTerm(aliases, configured)) {
      findings.add("private-term");
      text = REDACTED;
    }
  }
  promptFragmentPattern ??= promptGuard();
  for (const [kind, pattern] of [
    ["system-prompt", promptFragmentPattern] as const,
    ...INTERNAL_PATTERNS,
  ]) {
    text = text.replace(pattern, () => {
      findings.add(kind);
      return REDACTED;
    });
  }
  // Collapse only repeated adjacent redaction markers; retain the surrounding prose.
  text = text.replace(
    new RegExp(
      `(?:${REDACTED.replaceAll(/[.*?[\]\\]/gu, "\\$&")}\\s*){2,}`,
      "gu",
    ),
    `${REDACTED} `,
  );
  return { text, redacted: findings.size > 0, findings: [...findings] };
}

type MutableStreamPart = Record<string, unknown>;
type OpenPart = {
  readonly start: LanguageModelV4StreamPart;
  readonly endType: "text-end" | "reasoning-end";
  readonly deltaType: "text-delta" | "reasoning-delta";
  text: string;
};

function streamPartId(part: LanguageModelV4StreamPart): string | undefined {
  const id = (part as unknown as MutableStreamPart).id;
  return typeof id === "string" ? id : undefined;
}

function privacyStreamTransform(): TransformStream<
  LanguageModelV4StreamPart,
  LanguageModelV4StreamPart
> {
  const open = new Map<string, OpenPart>();
  const flushPart = (
    id: string,
    part: OpenPart,
    controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
    end?: LanguageModelV4StreamPart,
  ) => {
    const clean = sanitizeNonOwnerOutput(part.text).text;
    controller.enqueue(part.start);
    if (clean) {
      controller.enqueue({
        type: part.deltaType,
        id,
        delta: clean,
      });
    }
    controller.enqueue(end ?? { type: part.endType, id });
    open.delete(id);
  };
  return new TransformStream<
    LanguageModelV4StreamPart,
    LanguageModelV4StreamPart
  >({
    transform(part, controller) {
      const type = part.type;
      const id = streamPartId(part);
      if ((type === "text-start" || type === "reasoning-start") && id) {
        open.set(id, {
          start: part,
          endType: type === "text-start" ? "text-end" : "reasoning-end",
          deltaType: type === "text-start" ? "text-delta" : "reasoning-delta",
          text: "",
        });
        return;
      }
      if (
        (type === "text-delta" || type === "reasoning-delta") &&
        id &&
        open.has(id)
      ) {
        const delta = (part as unknown as { delta?: unknown }).delta;
        if (typeof delta === "string") open.get(id)!.text += delta;
        return;
      }
      if (
        (type === "text-end" || type === "reasoning-end") &&
        id &&
        open.has(id)
      ) {
        flushPart(id, open.get(id)!, controller, part);
        return;
      }
      controller.enqueue(part);
    },
    flush(controller) {
      for (const [id, part] of [...open.entries()])
        flushPart(id, part, controller);
    },
  });
}

/**
 * Final outbound privacy boundary for scoped scholar turns. Text and reasoning
 * blocks are buffered only until their block boundary, so split identifiers can
 * never escape piecemeal while tool-control stream parts keep their ordering.
 */
export const outputPrivacyGuardMiddleware: LanguageModelMiddleware = {
  async wrapGenerate({ doGenerate }) {
    const result = await doGenerate();
    return {
      ...result,
      content: result.content.map((part) =>
        (part.type === "text" || part.type === "reasoning") &&
        typeof part.text === "string"
          ? { ...part, text: sanitizeNonOwnerOutput(part.text).text }
          : part,
      ),
    };
  },
  async wrapStream({ doStream }) {
    const { stream, ...rest } = await doStream();
    return { ...rest, stream: stream.pipeThrough(privacyStreamTransform()) };
  },
};
