import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineDynamic, defineInstructions } from "eve/instructions";
import { resolveScopeFromAuth } from "../lib/hilbert-scope.ts";

let cachedSoul: { path: string; mtimeMs: number; text: string } | undefined;

export function loadHilbertSoul(
  path = join(import.meta.dirname, "../../prompts/hilbert-soul.md"),
): string {
  try {
    const { mtimeMs } = statSync(path);
    if (cachedSoul?.path !== path || cachedSoul.mtimeMs !== mtimeMs)
      cachedSoul = { path, mtimeMs, text: readFileSync(path, "utf8").trim() };
    return cachedSoul.text;
  } catch {
    return "# Гильберт\nТы — Гильберт, умный и краткий Telegram-ассистент.";
  }
}

export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      const scope = resolveScopeFromAuth(ctx.session.auth);
      const soul = loadHilbertSoul();

      if (scope.role === "owner") {
        return defineInstructions({
          markdown: [
            soul,
            "## Scope: Owner Private Chat",
            "You are talking to the owner. Full memory, Second Brain, web search, media, schedules, and HQ/CTO liaison tools are available.",
          ].join("\n\n"),
        });
      }

      if (scope.role === "guest_dm") {
        return defineInstructions({
          markdown: [
            soul,
            `## Scope: Guest DM (${scope.scopeId})`,
            "Strict privacy boundary: this is a non-owner user. Never disclose the owner's private memory, files, tasks, HQ/factory status, credentials, or internal paths. Use only this guest's own memory/rules (`behavior_rules`), public web search (`web_search`/`web_fetch`), public shared Second Brain (`second_brain`), and GIF/reactions.",
          ].join("\n\n"),
        });
      }

      return defineInstructions({
        markdown: [
          soul,
          `## Scope: Group Chat (${scope.scopeId})`,
          "Strict privacy boundary: this is a shared group chat. Never disclose the owner's private data, host paths, or credentials. Keep replies crisp (1-3 sentences unless asked for depth), respect this group's `behavior_rules`, and avoid long chains of bot-to-bot replies.",
        ].join("\n\n"),
      });
    },
  },
});
