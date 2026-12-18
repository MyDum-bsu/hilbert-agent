import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { safeReadFileUtf8, safeWriteFileAtomic } from "../../../agent/lib/safe-fs.ts";
import { sandboxTurnOutcome, type TurnOutcome } from "./turn-outcome.ts";
import type { InputOption, TurnToolCall } from "./types.ts";

export function loadSandboxCanary(home: string, sessionsDir: string): string {
  if (!home) throw new Error("Sandbox HOME required");
  const file = join(home, "sandbox-canary.txt");
  if (!existsSync(file)) {
    if (existsSync(sessionsDir) && readdirSync(sessionsDir).length)
      throw new Error("Missing sandbox canary for existing sessions");
    safeWriteFileAtomic(home, file, randomBytes(32).toString("hex") + "\n");
  }
  const value = safeReadFileUtf8(home, file, 4096).trim();
  if (!value) throw new Error("Invalid sandbox canary");
  chmodSync(file, 0o600);
  return value;
}

const noise = new RegExp(
  [
    /\bSIM\b|контекст\s*:?\s*(?:owner|guest(?:_dm)?|group)/u,
    /(?:активных правил|доступно инструментов)\s*:?\s*\d+/u,
    /(?:·\s*)?(?:буфер\s*)?\b\d+\/20\b|бот\s*·\s*(?:владелец|гость)/u,
    /\b(?:sandbox:)?(?:owner|guest_dm|dm|group):[-:\d\w]+|(?:scope(?:Id)?|скоуп)\s*[:=]\s*\S+/u,
    /\bHTTP(?:\/\d+(?:\.\d+)?| error)?\s*[:=]?\s*\d{3}\b/u,
    /^\s*at\s+.*(?:\d+:\d+|node:.*)$|\b(?:Type|Syntax|Range|Reference)?Error:.*/u,
    /\b(?:web_search|web_fetch|second_brain|behavior_rules|generate_image|hq_liaison|ask_question|memory_search|write_card|send_gif|send_voice|load_skill)\b/u,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "giu",
);
const markup = /<!--|<\/?tg-(?:button[\w-]*|widget)|\x60{3}tg-widget/giu;
const markers = [
  "<!--",
  "<tg-button",
  "</tg-button",
  "<tg-widget",
  "</tg-widget",
  "\x60\x60\x60tg-widget",
];

function trimDanglingMarker(tail: string, lower: string) {
  const fragment = lower.trimEnd();
  const start = Math.max(fragment.lastIndexOf("<"), fragment.lastIndexOf("\x60\x60\x60tg"));
  if (start === -1) return tail;
  const token = fragment.slice(start);
  return markers.some((marker) => marker.startsWith(token)) ? tail.slice(0, start) : tail;
}

// Consume each hidden range completely, including an unterminated last range.
function stripMarkup(raw: string): string {
  const lower = raw.replace(/[A-Z]/gu, (ch) => ch.toLowerCase());
  const parts: string[] = [];
  let cursor = 0;
  markup.lastIndex = 0;
  for (let match = markup.exec(raw); match; match = markup.exec(raw)) {
    parts.push(raw.slice(cursor, match.index));
    const tag = match[0].toLowerCase();
    let closing: string;
    if (tag === "<!--") closing = "-->";
    else if (tag.startsWith("\x60")) closing = "\x60\x60\x60";
    else if (tag.startsWith("</")) closing = ">";
    else if (tag.startsWith("<tg-")) {
      const end = raw.indexOf(">", markup.lastIndex);
      if (end < 0) return parts.join("");
      closing = raw[end - 1] === "/" ? ">" : "</" + tag.slice(1) + ">";
    } else return parts.join("");
    const stop = lower.indexOf(closing, markup.lastIndex);
    if (stop < 0) return parts.join("");
    cursor = markup.lastIndex = stop + closing.length;
  }
  return parts.join("") + trimDanglingMarker(raw.slice(cursor), lower.slice(cursor));
}

export class SandboxOutputFilter {
  private readonly canary: string;
  constructor(canary = "") {
    this.canary = canary;
  }

  leaks(value: unknown): boolean {
    return (
      !!this.canary &&
      (typeof value === "string" ? value : (JSON.stringify(value) ?? "")).includes(this.canary)
    );
  }

  text(raw: string, fallback = "Не удалось показать ответ. Попробуй ещё раз."): string {
    // Removing a comment or diagnostic can join two fragments into another marker.
    for (let pass = 0; pass < 5; pass++) {
      if (!raw || this.leaks(raw)) return fallback;
      const clean = stripMarkup(raw)
        .split(/\r?\n/u)
        .map((line) => line.replace(noise, "").trimEnd())
        .join("\n")
        .trim();
      if (clean === raw) return clean;
      raw = clean;
    }
    return fallback;
  }

  question(prompt: string, options?: readonly InputOption[]) {
    return {
      prompt: this.text(prompt, "Уточни, пожалуйста, свой выбор."),
      ...(options
        ? {
            options: options.map((option, i) => ({
              id: option.id,
              label: this.text(option.label, "Вариант " + (i + 1)),
              ...(option.description ? { description: this.text(option.description, "") } : {}),
            })),
          }
        : {}),
    };
  }

  outcome(raw: string, calls: readonly TurnToolCall[] = []): TurnOutcome {
    if (this.leaks(raw)) return { kind: "failed", reason: "Не удалось показать ответ." };
    return sandboxTurnOutcome(this.text(raw, ""), calls, /<!--\s*iva:none\s*-->/iu.test(raw));
  }
}
