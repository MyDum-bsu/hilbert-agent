import { closeSync, constants, openSync, readFileSync } from "node:fs";
import type { TelegramRole } from "./telegram-scope.ts";

// A file in a guest's writable scope must not link the prompt to owner data.
export function readInstructionFile(path: string, role: TelegramRole): string {
  if (role === "owner") return readFileSync(path, "utf8");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
}
