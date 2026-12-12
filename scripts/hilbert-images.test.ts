import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { classifyTurn } from "#lib/hilbert-gear.ts";
import { forgetScope } from "#lib/telegram-scope.ts";
import { createImage, imageInput } from "../src/hilbert/images.ts";
import { hilbertTools } from "../src/hilbert/tools.ts";
import { mediaTurn, telegramMedia } from "../src/hilbert/media.ts";
import { offline, requestBody } from "./fixtures/hilbert-http.ts";
import { mediaSetup } from "./fixtures/hilbert-media.ts";

const data =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const image = { type: "image", mime_type: "image/png", data };
function reply(part: unknown = image) {
  return Response.json({
    status: "completed",
    steps: [
      { type: "thought", content: [{ type: "image", data: "ignored" }] },
      { type: "model_output", content: [part] },
    ],
  });
}
const generate = { iva_image_requested: "true" };
const edit = { iva_edit_requested: "true" };
const brief = {
  prompt: 'Clockwork with a label "UTC"',
  style: "sketchnote",
  aspect: "4:3",
  caption: "<i>Часовой механизм</i>",
} as const;
const env = { TELEGRAM_BOT_TOKEN: "fixture", GEMINI_API_KEY: "example-only" };

void test("media discovery requires a visual request and accepts no path, URL, token or routing argument", async (t) => {
  const { turn } = mediaSetup(t);
  const tools = hilbertTools();
  assert.ok(tools.generate_image && tools.edit_image);
  assert.ok(classifyTurn("Нарисуй портрет").image);
  assert.ok(classifyTurn("Убери фон").edit);
  assert.ok(classifyTurn("Добавь солнце", true).edit);
  assert.ok(!classifyTurn("Добавь задачу").edit);
  assert.ok(!classifyTurn("Remove a record").edit);
  for (const key of ["path", "url", "chat_id", "token", "image", "model"])
    assert.equal(
      imageInput.safeParse({ ...brief, [key]: "bad" }).success,
      false,
    );
  await assert.rejects(
    createImage(false, brief, turn(1), { env }),
    /not requested/u,
  );
  await assert.rejects(
    createImage(true, brief, turn(2, generate), { env }),
    /not requested/u,
  );
  await assert.rejects(
    createImage(false, { prompt: env.GEMINI_API_KEY }, turn(3, generate), {
      env,
    }),
    /Unsafe/u,
  );
  assert.equal(
    (await createImage(false, brief, turn(4, generate), { env: {} })).reason,
    "unconfigured",
  );
});

void test("Nano Banana 3 uses non-stored high-resolution output and posts the bytes once, then iterates on the master only in this topic", async (t) => {
  const { turn } = mediaSetup(t);
  const generated: Record<string, unknown>[] = [];
  const forms: FormData[] = [];
  const io = {
    env,
    fetchImpl: offline((url, init) => {
      assert.equal(init.redirect, "error");
      if (url.endsWith("/interactions")) {
        assert.equal(
          url,
          "https://generativelanguage.googleapis.com/v1beta/interactions",
        );
        assert.equal(
          new Headers(init.headers).get("x-goog-api-key"),
          env.GEMINI_API_KEY,
        );
        assert.ok(!url.includes(env.GEMINI_API_KEY));
        generated.push(requestBody(init));
        return reply();
      }
      assert.ok(url.endsWith("/sendPhoto"));
      assert.ok(init.body instanceof FormData);
      forms.push(init.body);
      return Response.json({ ok: true, result: { message_id: 23 } });
    }),
  };
  const result = await createImage(false, brief, turn(1, generate), io);
  assert.deepEqual(result, {
    sent: true,
    message_id: 23,
    editable_minutes: 30,
  });
  const body = generated[0];
  assert.equal(body.model, "gemini-nano-banana-3");
  assert.equal(body.store, false);
  assert.deepEqual(body.response_format, {
    type: "image",
    mime_type: "image/jpeg",
    image_size: "2K",
    aspect_ratio: "4:3",
  });
  assert.match(JSON.stringify(body.input), /sketchnote/u);
  const form = forms[0];
  assert.equal(form.get("chat_id"), "11");
  assert.equal(form.get("message_thread_id"), "7");
  assert.equal(form.get("caption"), "Часовой механизм");
  const file = form.get("photo");
  assert.ok(file instanceof File);
  assert.equal(file.type, "image/png");
  assert.equal(Buffer.from(await file.arrayBuffer()).toString("base64"), data);
  assert.equal(
    (await createImage(false, brief, turn(1, generate), io)).reason,
    "already_attempted",
  );
  assert.equal(
    (
      await createImage(
        true,
        brief,
        turn(2, { ...edit, message_thread_id: "8" }),
        io,
      )
    ).reason,
    "attach_one_image",
  );
  assert.ok(
    (
      await createImage(
        true,
        { prompt: "Make the dial blue" },
        turn(3, edit),
        io,
      )
    ).sent,
  );
  const next = generated[1].input;
  assert.ok(Array.isArray(next));
  assert.deepEqual(next[1], image);
  assert.match(JSON.stringify(next), /Change nothing else/u);
  forgetScope("owner");
  assert.equal(
    (await createImage(true, brief, turn(4, edit), io)).reason,
    "attach_one_image",
  );
  assert.equal(generated.length, 2);
  assert.equal(forms.length, 2);
});

void test("Cloud edits read only this turn's single-link regular attachment, never a path chosen by the model", async (t) => {
  const { turn, root, vault } = mediaSetup(t);
  const folder = "attachments/2026-12-10";
  mkdirSync(join(vault, folder), { recursive: true });
  const external = join(root, "outside.png");
  writeFileSync(external, Buffer.from(data, "base64"));
  symlinkSync(external, join(vault, folder, "alias.png"));
  linkSync(external, join(vault, folder, "linked.png"));
  writeFileSync(join(vault, folder, "bad.png"), "unrelated text");
  const embedded = Buffer.from(data, "base64");
  embedded.write("fixture-credential", 30);
  writeFileSync(join(vault, folder, "private.png"), embedded);
  writeFileSync(join(vault, folder, "ok.png"), Buffer.from(data, "base64"));
  let calls = 0;
  const io = {
    env: {
      TELEGRAM_BOT_TOKEN: "fixture",
      GOOGLE_CLOUD_ACCESS_TOKEN: "offline",
      HILBERT_RESEARCH_API_KEY: "fixture-credential",
      GOOGLE_CLOUD_PROJECT: "sample-project",
    },
    fetchImpl: offline((url, init) => {
      calls++;
      if (url.endsWith("/sendPhoto"))
        return Response.json({ ok: true, result: { message_id: 35 } });
      assert.equal(
        url,
        "https://aiplatform.googleapis.com/v1beta1/projects/sample-project/locations/global/interactions",
      );
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer offline",
      );
      const input = requestBody(init).input;
      assert.ok(Array.isArray(input));
      assert.deepEqual(input[1], image);
      return reply();
    }),
  };
  const input = (...files: string[]) =>
    turn(1, {
      ...edit,
      iva_images: JSON.stringify(
        files.map((name) => folder + "/" + name + ".png"),
      ),
    });
  for (const names of [
    ["linked"],
    ["alias"],
    ["bad"],
    ["private"],
    ["missing"],
    ["ok", "ok"],
  ])
    assert.equal(
      (await createImage(true, brief, input(...names), io)).reason,
      "attach_one_image",
    );
  assert.equal(calls, 0);
  assert.ok((await createImage(true, brief, input("ok"), io)).sent);
  assert.equal(calls, 2);
});

void test("no network delivery on redirect, malformed output, oversized body, safety block or access change", async (t) => {
  const { turn } = mediaSetup(t);
  let attempts = 0;
  for (const provider of [
    () => Response.redirect("https://example.org/"),
    () => reply({ ...image, mime_type: "image/jpeg" }),
    () => reply({ ...image, data: "AAAA" }),
    () => reply({ type: "image", uri: "https://example.org/photo" }),
    () => Response.json({ status: "failed" }),
    () =>
      new Response("", {
        headers: { "Content-Length": String(20 * 1024 * 1024) },
      }),
    () => {
      throw new Error(env.GEMINI_API_KEY);
    },
  ]) {
    const result = await createImage(
      false,
      brief,
      turn(attempts + 1, generate),
      {
        env,
        fetchImpl: offline(() => {
          attempts++;
          return provider();
        }),
      },
    );
    assert.deepEqual(result, { sent: false, reason: "image_unavailable" });
  }
  assert.equal(attempts, 7);
  await assert.rejects(
    createImage(false, brief, turn(8, generate), {
      env,
      fetchImpl: offline(() => {
        forgetScope("owner");
        return reply();
      }),
    }),
    /Revoked/u,
  );
  await assert.rejects(
    telegramMedia(
      mediaTurn(turn(9)),
      "sendPhoto",
      {},
      {
        env,
        fetchImpl: offline((url) => {
          throw new Error(url);
        }),
      },
    ),
    /^Error: Telegram media delivery failed$/u,
  );
});

void test("only photos within Telegram dimensions and without embedded credentials reach sendPhoto", async (t) => {
  const { turn } = mediaSetup(t);
  const png = (width: number, height: number) => {
    const bytes = Buffer.from(data, "base64");
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };
  const jpeg = readFileSync(new URL("../docs/iva-og.jpg", import.meta.url));
  const tight = Buffer.from(jpeg);
  const frame = tight.indexOf(Buffer.from([255, 192]));
  assert.ok(frame > 0);
  tight.writeUInt16BE(1, frame + 5);
  const disguised = Buffer.from(jpeg);
  disguised.writeUInt16BE(0, 4);
  const embedded = Buffer.from(jpeg);
  embedded.write(env.GEMINI_API_KEY, 1002);
  const wide = Buffer.from(jpeg);
  wide.write(env.GEMINI_API_KEY, 1001, "utf16le");
  const inputs: [Buffer, boolean][] = [
    [png(0, 1), false],
    [png(5001, 5000), false],
    [png(1, 21), false],
    [tight, false],
    [disguised, false],
    [embedded, false],
    [wide, false],
    [jpeg, true],
  ];
  let delivered = 0;
  for (const [index, [bytes, valid]] of inputs.entries()) {
    const result = await createImage(false, brief, turn(index + 20, generate), {
      env,
      fetchImpl: offline((url) => {
        if (url.endsWith("/sendPhoto")) {
          delivered++;
          return Response.json({ ok: true, result: { message_id: 44 } });
        }
        return reply({
          type: "image",
          mime_type: bytes[0] === 255 ? "image/jpeg" : "image/png",
          data: bytes.toString("base64"),
        });
      }),
    });
    assert.equal(result.sent, valid);
  }
  assert.equal(delivered, 1);
});

void test("a diagram uses legible labels and a change-only edit keeps the master geometry", async (t) => {
  const { turn } = mediaSetup(t);
  const requests: ReturnType<typeof requestBody>[] = [];
  const io = {
    env,
    fetchImpl: offline((url, init) => {
      if (url.endsWith("/sendPhoto"))
        return Response.json({ ok: true, result: { message_id: 81 } });
      requests.push(requestBody(init));
      return reply();
    }),
  };
  const label = '"Вход  А"';
  const sketch = {
    prompt: "Draw one queue marked " + label,
    style: "sketchnote",
  } as const;
  assert.ok(imageInput.safeParse({ ...sketch, aspect: "3:2" }).success);
  assert.ok((await createImage(false, sketch, turn(70, generate), io)).sent);
  assert.ok(
    (
      await createImage(
        true,
        { prompt: "Change the queue border to ochre" },
        turn(71, edit),
        io,
      )
    ).sent,
  );
  const diagram = requests[0];
  assert.deepEqual(diagram.generation_config, { thinking_level: "high" });
  assert.deepEqual(diagram.response_format, {
    type: "image",
    mime_type: "image/jpeg",
    image_size: "2K",
    aspect_ratio: "3:2",
  });
  const instruction = (request: typeof diagram) => {
    const parts = request.input;
    assert.ok(Array.isArray(parts));
    return String((parts[0] as { text: string }).text);
  };
  assert.ok(instruction(diagram).includes(label));
  assert.match(instruction(diagram), /#F7F3E8/u);
  assert.match(instruction(diagram), /Cyrillic/u);
  assert.match(instruction(diagram), /dashed/u);
  assert.match(instruction(requests[1]), /Change nothing else\.$/u);
  assert.equal(
    "aspect_ratio" in (requests[1].response_format as object),
    false,
  );
  assert.ok(
    (
      await createImage(
        false,
        { prompt: "Two linked gears", style: "infographic", aspect: "16:9" },
        turn(72, generate),
        io,
      )
    ).sent,
  );
  assert.deepEqual(requests[2].generation_config, { thinking_level: "high" });
  assert.match(instruction(requests[2]), /units/u);
  assert.ok(
    (
      await createImage(
        false,
        { prompt: "Two linked gears", style: "photo" },
        turn(73, generate),
        io,
      )
    ).sent,
  );
  assert.equal(requests[3].generation_config, undefined);
  assert.match(instruction(requests[3]), /shadow/u);
  await assert.rejects(
    createImage(false, sketch, turn(74, generate), {
      ...io,
      env: { ...env, HILBERT_PRIVATE_TERMS: "Вход А" },
    }),
    /unsafe/iu,
  );
  await assert.rejects(
    createImage(
      false,
      { prompt: "Two gears", caption: "Project\u00a0 Zeta" },
      turn(75, generate),
      {
        ...io,
        env: { ...env, HILBERT_PRIVATE_TERMS: "Project Zeta" },
      },
    ),
    /unsafe/iu,
  );
  assert.equal(requests.length, 4);
});
