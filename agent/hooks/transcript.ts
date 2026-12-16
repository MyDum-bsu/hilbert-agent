import {
  TURN_KINDS,
  colleagueBotIdOfTurn,
  isHelperTurn,
} from "../lib/eve-auth.ts";
import {
  isNonOwnerAuth,
  recordGroupContextMessage,
  resolveScopeFromAuth,
} from "../lib/hilbert-scope.ts";
import { defineHook } from "eve/hooks";
// Двусторонний транскрипт: финальный ответ дозаписывается в дневной файл владельца;
// гостевые и групповые чаты строго изолированы от vault/daily владельца.
import { appendDaily } from "../lib/vault-daily.js";
import { withoutWidgetCode } from "../lib/telegram-widget.ts";

export default defineHook({
  events: {
    "message.completed": (event, ctx) => {
      if (
        ctx.session.parent ||
        isHelperTurn(ctx) ||
        colleagueBotIdOfTurn(ctx) !== null
      )
        return;
      if (event.data.finishReason === "tool-calls") return;
      const text = (event.data.message ?? "").trim();
      if (!text || text === "QUIET") return;

      if (isNonOwnerAuth(ctx.session.auth)) {
        const scope = resolveScopeFromAuth(ctx.session.auth);
        if (scope.role === "group") {
          recordGroupContextMessage(scope.chatId, {
            sender: "Гильберт",
            isBot: true,
            text: withoutWidgetCode(text),
          });
        }
        return;
      }

      const initiator = ctx.session.auth?.initiator;
      if (
        (ctx.channel.kind === "cli" || ctx.channel.kind === "http") &&
        !(
          initiator?.authenticator === "iva-bearer" &&
          typeof initiator.attributes.iva_turn === "string" &&
          TURN_KINDS.has(initiator.attributes.iva_turn)
        )
      )
        return;
      appendDaily("[hilbert]", withoutWidgetCode(text));
    },
  },
});
