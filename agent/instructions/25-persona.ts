import { isHelperTurn } from "../lib/eve-auth.ts";
import { defineDynamic, defineInstructions } from "eve/instructions";
import { readInstructionFile } from "../lib/scoped-instruction-file.ts";
import { instructionScope } from "../lib/telegram-scope.ts";
import { join } from "node:path";
import {
  vaultDirErrorText,
  vaultMisconfiguredMarkdown,
} from "../lib/vault-error.ts";
import { resolveVaultDir } from "@iva/vault-dir";
import {
  HILBERT_SCHOLAR_PERSONA,
  HILBERT_SCOPE_GUIDANCE,
  hilbertNonOwnerPersona,
  withHilbertTelegramStyle,
} from "../lib/hilbert-persona.ts";

// Динамическая инструкция: каждый турн инжектит PERSONA Гильберта (vault/PERSONA.md) в
// системный промпт — тон, инициативность, стиль ответов, настроенные тестом-квизом в
// /menu. Живёт рядом с CORE (20-core.ts): always-on, переживает компактацию
// (инструкции — не часть сжимаемой истории диалога), применяется со следующего
// сообщения без рестарта (квиз пишет файл — инструкция его подхватывает на очередном
// турне). Самодостаточна — только eve + node fs/path (гоча eve 0.11.4).
const MAX_CHARS = 2400; // достаточный потолок для полной PERSONA.md без усечения правил.

const SCOPED_GUIDANCE = HILBERT_SCOPE_GUIDANCE;

function rawPersonaMarkdown(ctx: Parameters<typeof instructionScope>[0]): {
  markdown: string;
  telegramScope: boolean;
} {
  let guidance = "";
  let persona: string;
  let telegramScope = false;
  try {
    const scope = instructionScope(ctx, resolveVaultDir(process.cwd()));
    if (!scope)
      return { markdown: hilbertNonOwnerPersona(), telegramScope: false };
    telegramScope =
      ctx?.session?.auth?.current?.authenticator === "telegram-webhook";
    if (scope.role !== "owner") guidance = SCOPED_GUIDANCE;
    persona = readInstructionFile(join(scope.vault, "PERSONA.md"), scope.role).trim();
  } catch (error) {
    // Неверная настройка — блок с причиной владельцу; отсутствие файла — тишина.
    if (vaultDirErrorText(error) !== null)
      return { markdown: vaultMisconfiguredMarkdown(error), telegramScope };
    return {
      markdown: guidance ? hilbertNonOwnerPersona() : guidance,
      telegramScope,
    };
  }
  if (guidance) {
    if (persona.length > MAX_CHARS)
      persona = persona.slice(0, MAX_CHARS) + "\n…(PERSONA усечена)";
    return { markdown: hilbertNonOwnerPersona(persona), telegramScope };
  }
  if (!persona) return { markdown: `## PERSONA\n${HILBERT_SCHOLAR_PERSONA}`, telegramScope };
  if (persona.length > MAX_CHARS) {
    persona = persona.slice(0, MAX_CHARS) + "\n…(PERSONA усечена)";
  }
  const combined = persona.includes(HILBERT_SCHOLAR_PERSONA)
    ? persona
    : `${HILBERT_SCHOLAR_PERSONA}\n\n${persona}`;
  return { markdown: `## PERSONA\n${combined}`, telegramScope };
}

function personaMarkdown(ctx: Parameters<typeof instructionScope>[0]): string {
  const raw = rawPersonaMarkdown(ctx);
  return raw.telegramScope
    ? withHilbertTelegramStyle(raw.markdown)
    : raw.markdown;
}

export default defineDynamic({
  events: {
    // turn.started — перечитывается каждый турн, чтобы смена PERSONA в /menu применялась
    // со следующего сообщения без рестарта.
    "turn.started": (_event, ctx) =>
      isHelperTurn(ctx)
        ? null
        : defineInstructions({ markdown: personaMarkdown(ctx) }),
  },
});
