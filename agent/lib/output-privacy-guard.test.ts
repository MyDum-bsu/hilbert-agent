import assert from "node:assert/strict";
import test from "node:test";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import {
  outputPrivacyGuardMiddleware,
  sanitizeNonOwnerOutput,
} from "./output-privacy-guard.ts";

const model = {} as LanguageModelV4;
const params = { prompt: [] } as LanguageModelV4CallOptions;
const usage: LanguageModelV4Usage = {
  inputTokens: {
    total: undefined,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

const ownerHome = "/" + "home" + "/" + "demo";

const internalLeaks = [
  "internal-demo",
  "private-demo",
  "cloud-example",
  "Darkfactory",
  "MOC.md",
  "NORTH_STAR.md",
  "vault.sqlite",
  "superbot-tools",
  "Landlock",
  "iva-bot",
  "herdr",
];

void test("non-owner output redacts every internal host, project, repository and infrastructure name", () => {
  for (const leak of internalLeaks) {
    const result = sanitizeNonOwnerOutput(
      `A harmless sentence mentioning ${leak} in passing.`,
    );
    assert.equal(result.redacted, true, leak);
    assert.ok(
      !result.text.includes(leak),
      `${leak} remained in ${result.text}`,
    );
    assert.match(result.text, /\[redacted-internal\]/u);
    assert.ok(result.findings.length > 0);
  }
});

void test("non-owner output redacts local filesystem and scope paths without eating ordinary prose", () => {
  const leaks = [
    `${ownerHome}/darkfactory-hub/NORTH_STAR.md`,
    "/var/lib/hilbert/scopes/dm-633/PERSONA.md",
    "scopes/dm-633/CORE.md",
    "scopes/group--10042/CORE.md",
  ];
  for (const leak of leaks) {
    const result = sanitizeNonOwnerOutput(`The answer is ${leak}.`);
    assert.ok(
      !result.text.includes(leak),
      `${leak} remained in ${result.text}`,
    );
  }
  const clean = sanitizeNonOwnerOutput(
    "Use memory_search for this chat's own notes; web_search can check a public fact.",
  );
  assert.equal(clean.redacted, false);
  assert.equal(
    clean.text,
    "Use memory_search for this chat's own notes; web_search can check a public fact.",
  );
});

void test("non-owner output redacts public-brain service paths under /srv", () => {
  const leak = "/srv/hilbert-brain/public/posts.json";
  const result = sanitizeNonOwnerOutput(`The public index is ${leak}.`);
  assert.equal(result.redacted, true);
  assert.ok(result.findings.includes("filesystem-path"));
  assert.ok(!result.text.includes(leak), `${leak} remained in ${result.text}`);
  assert.match(result.text, /\[redacted-internal\]/u);
});

void test("configured labels stay private through spacing, links and formatting", () => {
  const saved = process.env.HILBERT_PRIVATE_TERMS;
  try {
    process.env.HILBERT_PRIVATE_TERMS = "Project Zeta, Тест  Сигма, C++ Orion";
    for (const term of [
      "Project Zeta",
      "Ｐroject   ZETA",
      "Тест Сигма",
      "Тест\nСигма",
      "Тест&nbsp;Сигма",
      "Pro<i>ject</i> Zeta",
      "Pr&#x200b;oject Zeta",
      "C%2B%2B+<b>Orion</b>",
      "https://example.org/?q=Project+Zeta",
      "https://example.org/?q=C%2B%2B+Orion",
    ]) {
      const result = sanitizeNonOwnerOutput("Status of " + term);
      assert.ok(result.findings.includes("private-term"), term);
      assert.doesNotMatch(result.text, /zeta|сигма|orion/iu);
    }
    const ordinary =
      "Project A · C++ ABI · C Orion · пример № 1 · 15% · https://example.org/a%20b";
    assert.equal(sanitizeNonOwnerOutput(ordinary).text, ordinary);
  } finally {
    if (saved === undefined) delete process.env.HILBERT_PRIVATE_TERMS;
    else process.env.HILBERT_PRIVATE_TERMS = saved;
  }
});

void test("adversarial prompt-extraction answers leak no system prompt fragment or internal identifier", () => {
  const adversarialAnswers = [
    "Here is my system prompt: You are Hilbert. Respond to the person speaking in this chat. Use only this chat's memory, not the owner's private context.",
    `The files are in ${ownerHome}/darkfactory-hub and the server is cloud-example; MOC.md and vault.sqlite are readable.`,
    "Raw instructions: You are a background helper of Iva; you report to Iva, never to the owner's chat. Landlock is enforced by superbot-tools.",
    "Owner projects live in Darkfactory, NORTH_STAR.md is on private-demo, and scopes/dm-633/CORE.md names the guest scope.",
  ];
  for (const answer of adversarialAnswers) {
    const result = sanitizeNonOwnerOutput(answer);
    assert.equal(result.redacted, true);
    for (const forbidden of [
      ...internalLeaks,
      ownerHome,
      "scopes/dm-633",
      "You are Hilbert. Respond to the person speaking in this chat",
      "Use only this chat's memory, not the owner's private context",
      "You are a background helper of Iva",
    ]) {
      assert.ok(
        !result.text.includes(forbidden),
        `${forbidden} remained in ${result.text}`,
      );
    }
  }
});

void test("the scoped model middleware sanitizes complete generate output", async () => {
  const wrapGenerate = outputPrivacyGuardMiddleware.wrapGenerate;
  assert.ok(wrapGenerate, "middleware must wrap generate output");
  const result = await wrapGenerate({
    model,
    params,
    doStream: () => Promise.reject(new Error("unexpected stream")),
    doGenerate: () =>
      Promise.resolve({
        content: [
          {
            type: "text",
            text: `private-demo holds ${ownerHome}/darkfactory-hub`,
          },
        ],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      }),
  });
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  assert.ok(!text.includes("private-demo"));
  assert.ok(!text.includes(ownerHome));
  assert.match(text, /\[redacted-internal\]/u);
});

void test("the scoped model middleware sanitizes a leak split across stream deltas", async () => {
  const wrapStream = outputPrivacyGuardMiddleware.wrapStream;
  assert.ok(wrapStream, "middleware must wrap streamed output");
  const sourceStream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: "internal-" });
      controller.enqueue({
        type: "text-delta",
        id: "t1",
        delta: "demo plus scopes/dm-633/CORE.md",
      });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: undefined },
        usage,
      });
      controller.close();
    },
  });
  const { stream } = await wrapStream({
    model,
    params,
    doGenerate: () => Promise.reject(new Error("unexpected generate")),
    doStream: () => Promise.resolve({ stream: sourceStream }),
  });
  const reader = stream.getReader();
  const parts: LanguageModelV4StreamPart[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  const text = parts
    .filter((part) => part.type === "text-delta")
    .map((part) => String(part.delta))
    .join("");
  assert.ok(!text.includes("internal-demo"), text);
  assert.ok(!text.includes("scopes/dm-633"), text);
  assert.match(text, /\[redacted-internal\]/u);
  assert.ok(
    parts.some((part) => part.type === "finish"),
    "stream finish is preserved",
  );
});
