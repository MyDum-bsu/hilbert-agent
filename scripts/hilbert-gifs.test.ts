import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { noticeSender } from "#lib/outbox.ts";
import { runTelegramInbound } from "#lib/telegram-inbound.ts";
import { hilbertTurnScope } from "#lib/hilbert-turn.ts";
import {
  claimGif,
  classifyGif,
  noteGifTurn,
} from "../src/hilbert/gif-taste-gate.ts";
import { searchGif, sendGif } from "../src/hilbert/gifs.ts";
import { mediaTurn } from "../src/hilbert/media.ts";
import { privateRoot } from "../src/hilbert/state.ts";
import { hilbertTools } from "../src/hilbert/tools.ts";
import { offline } from "./fixtures/hilbert-http.ts";
import { mediaSetup } from "./fixtures/hilbert-media.ts";

void test("the turn stamp comes from an unquoted request, never the assistant, the role or an arbitrary search string", async (t) => {
  mediaSetup(t);
  const inbound = (message_id: number, text: string, extra = {}) =>
    runTelegramInbound(
      {
        text,
        caption: "",
        raw: {
          text,
          chat: { id: 11, type: "private" },
          from: { id: 11, is_bot: false },
          message_id,
          ...extra,
        },
        messageId: String(message_id),
        chat: { id: "11", type: "private" },
        from: { id: "11", isBot: false },
        attachments: [],
      },
      {
        botUsername: "example",
        request: () => Promise.resolve({ body: {} }),
        sendMessage: noticeSender(() => Promise.resolve(null)),
        startTyping: () => Promise.resolve(),
        describeImage: () => Promise.resolve(""),
        chatModelSeesImages: () => Promise.resolve(false),
        transcribe: () => Promise.resolve(""),
        onAccepted: () => Promise.resolve(),
        onAbandoned: () => Promise.resolve(),
        consumeCancelledMark: () => false,
      },
    );
  const request = "Пришли гифку с праздником";
  const forwarded = (
    await inbound(1, request, { forward_origin: { type: "hidden_user" } })
  )?.auth;
  assert.ok(forwarded);
  assert.ok(!forwarded.attributes.iva_gif_mood);
  const proof = (await inbound(2, "Докажи теорему"))?.auth;
  assert.ok(proof);
  assert.ok(
    !hilbertTurnScope("channel:telegram", {
      current: proof,
      initiator: proof,
    })?.allowsTool("send_gif"),
  );
  const direct = (await inbound(3, request))?.auth;
  assert.ok(direct);
  assert.equal(direct.attributes.iva_gif_mood, "celebrate");
  const auth = { current: direct, initiator: direct };
  assert.ok(hilbertTurnScope("channel:telegram", auth)?.allowsTool("send_gif"));
  await assert.rejects(
    async () =>
      await hilbertTools().send_gif.execute(
        { query: "untrusted" },
        {
          session: { id: "s", turn: { id: "t" }, auth },
          abortSignal: new AbortController().signal,
        },
      ),
  );
});

void test("unsolicited GIFs are capped at one in six unique casual turns, including skipped turns, across topics and redelivery", async (t) => {
  const { turn } = mediaSetup(t);
  const granted: number[] = [];
  for (let i = 1; i <= 30; i++) {
    const call = turn(i, { message_thread_id: String(1 + (i % 2)) });
    const now = i * 100_000;
    const mood = await noteGifTurn(
      call.actor.attributes,
      i % 2 === 1 ? "Как дела?" : "Ура!",
      now,
    );
    assert.equal(
      await noteGifTurn(call.actor.attributes, "Ура!", now),
      undefined,
    );
    if (!mood) continue;
    assert.equal(mood, "celebrate");
    granted.push(i);
    const route = mediaTurn(call);
    assert.equal(await claimGif(route, "agree", now), false);
    assert.ok(await claimGif(route, mood, now));
    assert.equal(await claimGif(route, mood, now), false);
  }
  assert.deepEqual(granted, [6, 12, 18, 24, 30]);
  for (let i = 31; i <= 37; i++)
    assert.equal(
      await noteGifTurn(turn(i).actor.attributes, "Ура!", 3_000_000 + i),
      undefined,
    );
  assert.equal(
    await noteGifTurn(turn(38).actor.attributes, "Ура!", 3_090_000),
    "celebrate",
  );
  assert.equal(
    await claimGif(mediaTurn(turn(38)), "celebrate", 3_160_000),
    false,
  );
  assert.doesNotMatch(
    readFileSync(join(privateRoot(), "reactions.json"), "utf8"),
    /Ура|Как дела/u,
  );
});

void test("technical and sensitive contexts fail shut even with a joke, except a direct GIF request", async (t) => {
  for (const text of [
    "😂 crash in production",
    "Oops, incident",
    "Ура, упал прод",
    "инцидент",
    "Сбой",
    "Ура! Докажи теорему",
    "Proof by induction",
    "Ошибка 503",
    "x = 0",
    "Круто! Мне страшно",
    "не присылай гифку",
    "как отправить гифку?",
    "GIF API is down",
    "",
  ])
    assert.equal(classifyGif(text).mood, undefined, text);
  assert.equal(classifyGif("кинь смешную гифку про сбой").mood, "laugh");
  assert.equal(classifyGif("thank you!").mood, "thanks");
  assert.equal(classifyGif("Ого!").mood, "surprise");
  const { turn } = mediaSetup(t);
  for (let i = 1; i <= 6; i++)
    await noteGifTurn(turn(i).actor.attributes, "Привет", 1000);
  await noteGifTurn(turn(7).actor.attributes, "Инцидент", 1000);
  assert.equal(
    await noteGifTurn(turn(8).actor.attributes, "Ура!", 1100),
    undefined,
  );
  assert.equal(
    await noteGifTurn(turn(9).actor.attributes, "send a gif", 1200),
    "agree",
  );
  assert.equal(
    await noteGifTurn(turn(10).actor.attributes, "Ура!", 305_000),
    "celebrate",
  );
});

const animation = "https://static.klipy.com/ii/demo.gif";
const candidate = {
  title: "Celebration cat",
  flags: [],
  media_formats: { gif: { url: animation, size: 1234 } },
};
const env = { KLIPY_API_KEY: "fake-klipy", TELEGRAM_BOT_TOKEN: "fixture" };
void test("provider queries expose only curated intent and require a matching family-friendly result on the correct CDN", async () => {
  for (const rejected of [
    { ...candidate, title: "Cat sleeping" },
    { ...candidate, title: "Celebration" },
    { ...candidate, rating: "r" },
    { ...candidate, is_ad: true },
    { ...candidate, flags: ["sticker"] },
    { ...candidate, tags: ["violence"] },
    { ...candidate, title: "party dog", content_description: "adult" },
    ...[
      "http://static.klipy.com/hi.gif",
      "https://static.klipy.com.example.org/hi.gif",
      "https://static.klipy.com/hi.gif?api_key=a",
      "https://example.org/other.gif",
      "https://example.org@static.klipy.com/x.gif",
    ].map((url) => ({ ...candidate, media_formats: { gif: { url } } })),
  ])
    assert.equal(
      await searchGif("celebrate", {
        env,
        fetchImpl: offline(() => Response.json({ results: [rejected] })),
      }),
      undefined,
    );
  const calls: URL[] = [];
  for (const provider of ["KLIPY", "TENOR", "GIPHY"]) {
    const url =
      provider === "KLIPY"
        ? animation
        : provider === "TENOR"
          ? "https://media.tenor.com/abc/party.gif"
          : "https://media3.giphy.com/media/party/giphy.gif";
    const gif = {
      title: candidate.title,
      rating: "g",
      images: { downsized: { url } },
      media_formats: { gif: { url } },
    };
    const result = await searchGif("celebrate", {
      env: { [provider + "_API_KEY"]: "example-only" },
      fetchImpl: offline((endpoint) => {
        calls.push(new URL(endpoint));
        return Response.json({ data: [gif], results: [gif] });
      }),
    });
    assert.equal(result?.animation, url);
  }
  assert.deepEqual(
    calls.map((c) => c.hostname),
    ["api.klipy.com", "tenor.googleapis.com", "api.giphy.com"],
  );
  assert.deepEqual(
    calls.map(
      (c) =>
        c.searchParams.get("contentfilter") ?? c.searchParams.get("rating"),
    ),
    ["high", "high", "g"],
  );
  for (const call of calls)
    assert.equal(call.searchParams.get("q"), "happy cat celebration");
});

void test("post the verified animation once, use a curated reaction without a key or on a search failure and retract stale permission", async (t) => {
  const { turn } = mediaSetup(t);
  const methods: string[] = [];
  const forms: FormData[] = [];
  function request(id: number) {
    return turn(id, { iva_gif_mood: "celebrate" });
  }
  for (let id = 1; id <= 4; id++) {
    const call = request(id);
    const io = {
      env: id === 2 ? { TELEGRAM_BOT_TOKEN: "fixture" } : env,
      fetchImpl: offline(async (url, init) => {
        if (url.startsWith("https://api.klipy.com/")) {
          if (id === 3) throw new Error(url);
          if (id === 4) await noteGifTurn(turn(5).actor.attributes, "Ошибка");
          return Response.json({ results: [candidate] });
        }
        methods.push(new URL(url).pathname.split("/").at(-1)!);
        assert.ok(init.body instanceof FormData);
        forms.push(init.body);
        return Response.json({
          ok: true,
          result: id === 1 ? { message_id: 70 } : true,
        });
      }),
    };
    assert.equal((await sendGif(call, io)).sent, false);
    assert.equal(
      await noteGifTurn(call.actor.attributes, "Пришли гифку про победу"),
      "celebrate",
    );
    const outcome = await sendGif(call, io);
    assert.equal(outcome.sent, id !== 4);
    assert.equal((await sendGif(call, io)).sent, false);
  }
  assert.deepEqual(methods, [
    "sendAnimation",
    "setMessageReaction",
    "setMessageReaction",
  ]);
  assert.equal(forms[0].get("animation"), animation);
  assert.equal(forms[0].get("message_thread_id"), "7");
  assert.equal(
    forms[1].get("reaction"),
    JSON.stringify([{ type: "emoji", emoji: "🎉" }]),
  );
  assert.equal(forms[1].get("message_id"), "2");
  assert.equal(forms[2].get("message_id"), "3");
});
