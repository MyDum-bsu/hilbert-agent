import { createHash } from "node:crypto";
import { join } from "node:path";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { resolveVaultDir } from "@iva/vault-dir";
import { resolveScopeVaultDir } from "./access-registry.ts";
import { clampCore } from "./core-clamp.ts";
import { readInstructionFile } from "./scoped-instruction-file.ts";
import { withDirectory } from "./scoped-vault-files.ts";
import type { TelegramRole } from "./telegram-scope.ts";

const digest = (text: string) => createHash("sha256").update(text, "utf16le").digest("hex");

// Auth carries fingerprints, not a second durable copy of the Telegram message.
export function deliveryStamp(texts: readonly string[]): string {
  return texts.filter(text => text.trim()).map(digest).join(":");
}

export function authorizedDelivery(prompt: LanguageModelV4Prompt, stamp?: string): LanguageModelV4Prompt {
  // Before image enrichment or adjacent-user merging, Eve's context entries and
  // Telegram carrier are separate messages. Role, position and markup alone do
  // not authenticate them. Rebuild from matching text only (never copy files).
  const expected = stamp?.split(":") ?? [];
  const delivery: LanguageModelV4Prompt = [];
  let start = prompt.length;
  while (start > 0 && prompt[start - 1].role === "user") start--;
  for (const message of prompt.slice(start)) {
    if (message.role !== "user" || message.content.length !== 1) continue;
    const part = message.content[0];
    if (part.type === "text" && digest(part.text) === expected[delivery.length])
      delivery.push({ role: "user", content: [{ type: "text", text: part.text }] });
  }
  if (!delivery.length || delivery.length !== expected.length)
    throw new Error("Scoped ACP requires authenticated current Telegram input");
  return delivery;
}

export function scopedGuidance(scope: { role: TelegramRole; id: string; vault: string }): string {
  if (!(scope.role === "guest_dm" && scope.id.startsWith("dm-") || scope.role === "group" && scope.id.startsWith("group-")) ||
      scope.vault !== resolveScopeVaultDir(resolveVaultDir(process.cwd()), scope.id))
    throw new Error("Invalid restricted ACP vault");
  const [core, persona] = withDirectory(scope.vault, dir => ["CORE.md", "PERSONA.md"].map(name => {
    try { return readInstructionFile(join(dir, name), scope.role).trim(); }
    catch { return ""; } // Missing or unsafe: never fall back to the owner's file.
  }));
  return [
    "You are Hilbert. Respond to the person speaking in this chat. Use only this chat's memory, not the owner's private context.",
    core && `## CORE — кто пользователь и что в работе\n${clampCore(core)}`,
    persona && `## PERSONA\n${persona.slice(0, 800)}`,
  ].filter(Boolean).join("\n\n");
}
