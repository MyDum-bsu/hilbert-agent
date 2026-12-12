import { z } from "zod";
import { fingerprint, ownerRoute, transact, type Recipient } from "./state.ts";
import type { mediaTurn } from "./media.ts";

const moods = ["celebrate", "laugh", "thanks", "surprise", "agree"] as const;
export type Mood = (typeof moods)[number];
const explicit =
  /^(?:(?:пришли|кинь|отправь|покажи|найди|дай|можно|хочу)\s+(?:мне\s+)?(?:смешную\s+)?гиф(?:ку|очку)?|(?:send|show|find|give)(?: me)? (?:a |an |one )?(?:funny )?gif|\/gif|гифку(?=$|[!?]$)|gif(?=$|[!?]$))(?=\s|[.!?,]|$)/iu;
const serious =
  /(?:инцидент|авари|упал|падает|прод(?:акш[ен]+)?(?=\s|[.!?,]|$)|отказ|ошиб|утеч|взлом|сломал|не работает|сбой|срочн|боль|смерт|здоров|трагеди|умер|войн|потер|страшн|опасн|проблем|доказ|докаж|теорем|математ|интеграл|вычисл|формул|уравнен|исследова|код|депло|incident|emergency|fail|production|error|crash|exception|urgent|outage|broken|panic|breach|health|scared|death|died|serious|proof|prove|theorem|math|equation|calculate|solve|research|deploy|https?:|[=<>∑∫√^])/iu;

// Only a small, positive vocabulary can trigger an unsolicited reaction.
// A funny word in a long message or a technical incident is insufficient.
const casualMoods: [Mood, RegExp][] = [
  [
    "celebrate",
    /^(?:ура|победа|готово|сработало|получилось|заработало|отмечаем|мы сделали это|yes|it works|we did it|yay|nailed it|🎉|🥳)(?:[.!🎉🥳\s]+(?:заработало|получилось|сработало))?[\s.!🎉🥳]*$/iu,
  ],
  [
    "laugh",
    /^(?:[ха]{3,}|ха-ха|lol|lmao|(?:ha){2,}|смешно|оруу*|😂|🤣)[\s.!😂🤣]*$/iu,
  ],
  [
    "thanks",
    /^(?:большое спасибо|спасибо(?: большое)?|благодарю|thanks|thank you|спасиб)(?:[\s.!🙏]|❤️?)*$/iu,
  ],
  [
    "surprise",
    /^(?:ого|вот это да|неожиданно|вау|wow|no way|mind blown)[\s.!😮🤯]*$/iu,
  ],
  [
    "agree",
    /^(?:да|погнали|поехали|договорились|точно|круто|класс|отлично|let's go|deal|sounds good|cool)[\s.!👍🔥]*$/iu,
  ],
];
export function classifyGif(text: string) {
  const clean = text.normalize("NFKC").trim();
  if (explicit.test(clean)) {
    const mood: Mood = /(?:смех|смешн|хаха|laugh|funny)/iu.test(clean)
      ? "laugh"
      : /(?:праздн|побед|ура|танц|успех|celebr|danc|victory)/iu.test(clean)
        ? "celebrate"
        : /(?:спасибо|благодар|thank)/iu.test(clean)
          ? "thanks"
          : /(?:удивл|шок|surpris|wow)/iu.test(clean)
            ? "surprise"
            : "agree";
    return { casual: false, requested: true, mood };
  }
  const casual =
    !!clean &&
    clean.length <= 140 &&
    !/[\n\r]|^\//u.test(clean) &&
    !serious.test(clean);
  return {
    casual,
    requested: false,
    mood: casual
      ? casualMoods.find(([, pattern]) => pattern.test(clean))?.[0]
      : undefined,
  };
}

const ledger = z.strictObject({
  chats: z
    .array(
      z.strictObject({
        key: z.string(),
        last: z.number().int(),
        casual: z.number().int().min(0).max(6),
        sent: z.number(),
        quietUntil: z.number(),
        pending: z
          .strictObject({
            id: z.string(),
            mood: z.enum(moods),
            until: z.number(),
          })
          .optional(),
      }),
    )
    .max(16),
});
type State = z.infer<typeof ledger>;
function update<T>(
  route: Recipient,
  change: (row: State["chats"][number]) => T,
) {
  // Count across all topics so opening a new thread cannot reset the rate cap.
  const key = fingerprint(route.bot, route.user, route.epoch);
  return transact(
    "reactions",
    ledger,
    () => ({ chats: [] }),
    (s) => {
      let row = s.chats.find((r) => r.key === key);
      if (!row) {
        row = { key, last: 0, casual: 0, sent: 0, quietUntil: 0 };
        s.chats = [row, ...s.chats].slice(0, 16);
      }
      return change(row);
    },
    100,
  );
}
const item = (route: Recipient, message: string) =>
  fingerprint(route.thread ?? "", message);

// Called by ingress, including ordinary turns on which the model never sees
// the tool. State contains counters and opaque IDs only, never conversation text.
export async function noteGifTurn(
  attributes: Record<string, string>,
  direct: string,
  now = Date.now(),
) {
  const { user_id, chat_id, message_thread_id, message_id } = attributes;
  if (
    attributes.iva_role !== "owner" ||
    !Number.isSafeInteger(Number(message_id)) ||
    !user_id ||
    !chat_id ||
    Number(message_id) < 1
  )
    return;
  const route = ownerRoute(user_id, chat_id, message_thread_id);
  if (route.epoch !== attributes.iva_scope_epoch) return;
  const id = item(route, message_id);
  const { casual, requested, mood } = classifyGif(direct);
  return update(route, (row) => {
    if (row.last >= Number(message_id)) return;
    row.last = Number(message_id);
    delete row.pending;
    if (serious.test(direct)) row.quietUntil = now + 300_000;
    if (casual) row.casual = Math.min(row.casual + 1, 6);
    if (
      !mood ||
      (!requested &&
        (row.quietUntil > now ||
          row.casual < 6 ||
          (row.sent && now - row.sent < 90_000)))
    )
      return;
    row.pending = { id, mood, until: now + 60_000 };
    return mood;
  });
}

// Reserve before the only Telegram call. A late lookup, retry or concurrent
// tool invocation cannot revive a previous turn's joke.
export function claimGif(
  turn: ReturnType<typeof mediaTurn>,
  mood: Mood,
  now = Date.now(),
  consume = true,
) {
  turn.check();
  return update(turn.route, (row) => {
    const p = row.pending;
    if (
      !p ||
      p.id !== item(turn.route, turn.message) ||
      p.mood !== mood ||
      p.until <= now
    )
      return false;
    if (!consume) return true;
    delete row.pending;
    row.casual = 0;
    row.sent = now;
    return true;
  });
}

export function gifMood(value: unknown): Mood | undefined {
  return moods.find((m) => m === value);
}
