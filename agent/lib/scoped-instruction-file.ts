import { readFileSync } from "node:fs";
import { readRegularText } from "./scoped-vault-files.ts";
import type { TelegramRole } from "./telegram-scope.ts";

// Keep the original import surface for callers sharing the scoped file boundary.
export { withRegularFile } from "./scoped-vault-files.ts";

// A file in a guest's writable scope must not link the prompt to owner data.
export function readInstructionFile(path: string, role: TelegramRole): string {
  return role === "owner" ? readFileSync(path, "utf8") : readRegularText(path);
}
