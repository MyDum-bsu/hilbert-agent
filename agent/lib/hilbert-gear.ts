import { hasInboundAttackSignal, sanitizeInbound } from "./security-gate.ts";
import type { TelegramInboundMessage } from "./telegram-inbound.ts";

export type Gear = "fast" | "deep";

// Authenticated flags are independent of prompt context. A forwarded post,
// quoted command or callback cannot authorize a paid tool or a social action.
export function directText(msg: TelegramInboundMessage, buttonField: string) {
  const { raw } = msg;
  const text = msg.text || msg.caption;
  const actual = msg.text ? raw.text : raw.caption;
  if (
    !text ||
    actual !== text ||
    raw.iva_parts !== undefined ||
    raw.iva_buffered !== undefined ||
    raw[buttonField] !== undefined ||
    raw.via_bot !== undefined ||
    raw.quote !== undefined ||
    raw.external_reply !== undefined ||
    raw.is_automatic_forward === true ||
    Object.keys(raw).some((k) => k.startsWith("forward_"))
  )
    return "";
  const entities = msg.text ? raw.entities : raw.caption_entities;
  if (
    Array.isArray(entities) &&
    entities.some(
      (value: unknown) =>
        typeof value === "object" &&
        value !== null &&
        "type" in value &&
        ["blockquote", "expandable_blockquote", "pre", "code"].includes(
          String(value.type),
        ),
    )
  )
    return "";
  const gate = sanitizeInbound(text, 4096);
  if (gate.blocked || hasInboundAttackSignal(gate)) return "";
  return text
    .trim()
    .replace(
      /^(?:(?:hilbert|гильберт),\s*)?(?:(?:please|пожалуйста)[,\s]+)?/iu,
      "",
    );
}

export function classifyTurn(text: string, hasImage = false) {
  const research =
    /^(?:\/research|(?:do |start |run )?deep research|(?:проведи|сделай|запусти|подготовь)\s+(?:глубокое\s+)?исследование|исследуй подробно|копни глубже)(?:\s|[,:])/iu.test(
      text,
    );
  const rigorous =
    research ||
    text.length > 420 ||
    /(?:докажи|доказательств|теорем|обоснуй|объясни подробно|выведи формул|проанализируй|разбери|аудит|код ревью|реализуй|напиши код|proof|prove |audit |code review|implement |in depth|deep dive)/iu.test(
      text,
    );
  const image =
    /^(?:нарисуй(?:те)?(?:\s|[,:])|сгенерируй (?:фото|изображение|картин|иллюстрац)|сделай (?:картин|иллюстрац|скетч|инфографик)|создай (?:изображение|картин|иллюстрац)|draw |generate (?:an? )?(?:image|photo)|illustrate |create (?:an? )?(?:image|illustration))/iu.test(
      text,
    );
  // Generic verbs such as "add" or "remove" alone also address tasks,
  // code and reminders. Without an attachment require a visual object.
  const edit =
    /^(?:отредактируй|перерисуй|поменяй|измени|убери|добавь|замени|осветли|затемни|сделай|edit|redraw|replace|remove|change|make|add)\s/iu.test(
      text,
    ) &&
    (hasImage ||
      /(?:перерисуй|затемни|осветли|ярче|темнее|светлее|на фото|картинк|изображени|фотограф|фон(?:а|е|у|ом)?(?:\s|[.!?,]|$)|палитр|контраст|оттенок|\b(?:picture|photo|image|background|redraw|brighter|darker|contrast|palette)\b)/iu.test(
        text,
      ));
  const gear: Gear = rigorous ? "deep" : "fast";
  const watch =
    /^(?:отслеживай|следи за|добавь в (?:вотчлист|список наблюдения)|watch|track|follow)\s/iu.test(
      text,
    )
      ? "add"
      : /^(?:перестань следить|не отслеживай|убери из (?:вотчлиста|списка наблюдения)|unwatch|stop tracking|unfollow)\s/iu.test(
            text,
          )
        ? "remove"
        : /^(?:обнови|проверь|check|refresh) (?:вотчлист|список наблюдения|watchlist)/iu.test(
              text,
            )
          ? "check_now"
          : /(?:вотчлист|список наблюдения|за чем следишь|watchlist)/iu.test(
                text,
              )
            ? "list"
            : undefined;
  return { gear, research, image, edit, watch };
}

export function gearEnv(gear: unknown, env: NodeJS.ProcessEnv = process.env) {
  return {
    ...env,
    THINKING_EFFORT:
      gear === "fast"
        ? env.HILBERT_FAST_EFFORT || "low"
        : env.HILBERT_DEEP_EFFORT || env.THINKING_EFFORT || "high",
  };
}
