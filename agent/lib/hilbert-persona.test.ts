import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hilbertInstructions, hilbertSoul } from "./hilbert-persona.ts";
import { sanitizeNonOwnerOutput } from "./output-privacy-guard.ts";

void test("the immutable conversational contract fits a short turn and retains depth cues", () => {
  const soul = hilbertSoul();
  assert.ok(soul.length <= 2200);
  for (const marker of [
    "Давида Гильберта",
    "1–3 предложений",
    "сухая шутка",
    "не поддакивай",
    "доказательства",
    "крайний случай",
    "кода",
    "исследовании",
    "Голосовое",
    "скриншоте",
    "пересланном",
    "arXiv",
    "GitHub",
    "послушать",
  ]) {
    assert.ok(soul.includes(marker), marker);
  }
  assert.doesNotMatch(
    soul,
    /как ИИ|отличный вопрос|вы абсолютно правы|давайте разберёмся|шаг за шагом/iu,
  );
  const examples = [...soul.matchAll(/— «(.+?)»/gu)].map((m) => m[1]);
  assert.ok(examples.length >= 3);
  for (const reply of examples) {
    assert.ok(reply.length < 145);
    assert.ok(reply.split(/[.?!]/u).filter(Boolean).length <= 3);
  }
});

void test("only a plain local owner preference supplements the reviewed instructions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "persona-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preference = join(dir, "SOUL.md");
  const marker = "private preference";
  writeFileSync(preference, marker);
  assert.ok(hilbertInstructions(dir).includes(marker));
  assert.ok(!hilbertInstructions().includes(marker));
  rmSync(preference);
  writeFileSync(join(dir, "elsewhere"), marker);
  symlinkSync(join(dir, "elsewhere"), preference);
  assert.equal(hilbertInstructions(dir), hilbertInstructions());
  assert.ok(hilbertInstructions().includes("DATA_ONLY"));
  const excerpt = hilbertSoul()
    .split("\n")
    .find((line) => line.startsWith("Ты "))!;
  assert.ok(!sanitizeNonOwnerOutput(excerpt).text.includes(excerpt));
});
