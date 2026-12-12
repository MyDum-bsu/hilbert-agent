import assert from "node:assert/strict";
import { test } from "node:test";
import { asSchema, generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { toInputSchema, toOutputSchema } from "eve/tools";

void test("MCP allOf input schemas survive conversion on successive model steps", async () => {
  const sources = [
    { allOf: [{ properties: { limit: { maximum: 100 } } }] },
    {
      type: "object",
      allOf: [
        { properties: { query: { type: "string" } }, required: ["query"] },
        { properties: { limit: { type: "integer", maximum: 100 } } },
      ],
    },
  ];

  const model = new MockLanguageModelV4({
    doGenerate: () =>
      Promise.resolve({
        content: [{ type: "text" as const, text: "ответ" }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      }),
  });

  for (const source of sources) {
    const tool = toInputSchema(source);
    const schema = asSchema(tool);
    assert.deepEqual(schema.jsonSchema, source);
    assert.equal(
      (await schema.validate!({ query: "word", limit: 101 })).success,
      false,
    );
    assert.equal(
      (await schema.validate!({ query: "word", limit: 100 })).success,
      true,
    );
    const reply = await generateText({
      model,
      prompt: "Привет",
      tools: { mcp: { inputSchema: tool } },
    });
    assert.equal(reply.text, "ответ");
  }
  assert.equal(model.doGenerateCalls.length, sources.length);
});

void test("raw MCP contracts preserve nullable references, required fields and value types", async () => {
  const source = {
    type: "object",
    $defs: { flag: { anyOf: [{ type: "boolean" }, { type: "null" }] } },
    properties: {
      nested: {
        type: "object",
        properties: { flag: { $ref: "#/$defs/flag" } },
        required: ["flag"],
        additionalProperties: false,
      },
    },
    required: ["nested"],
  };
  for (const convert of [toInputSchema, toOutputSchema]) {
    const { validate } = asSchema(convert(source));
    assert.ok(validate);
    for (const flag of [null, false, true]) {
      const value = Object.freeze({ nested: Object.freeze({ flag }) });
      assert.deepEqual(await validate(value), { success: true, value });
    }
    for (const nested of [
      null,
      {},
      { flag: "false" },
      { flag: true, other: 1 },
    ]) {
      assert.equal((await validate({ nested })).success, false);
    }
  }
});

void test("tool validators isolate schema IDs and reject malformed or asynchronous contracts", async () => {
  const first = { $id: "https://example.org/tool", type: "string" };
  const second = { ...first, type: "integer" };
  const a = asSchema(toInputSchema(first));
  const b = asSchema(toInputSchema(second));
  assert.equal((await a.validate!("ok")).success, true);
  assert.equal((await b.validate!("ok")).success, false);
  assert.equal((await b.validate!(2)).success, true);
  assert.equal((await a.validate!(2)).success, false);
  for (const source of [
    false,
    { type: "unknown" },
    { $async: true, type: "integer" },
  ]) {
    const schema = asSchema(toInputSchema(source));
    assert.equal((await schema.validate!("no")).success, false);
  }
});
