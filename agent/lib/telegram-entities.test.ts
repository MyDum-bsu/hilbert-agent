import assert from "node:assert/strict";
import test from "node:test";
import { expandTelegramTextLinks } from "./telegram-entities.ts";

const repo = "https://github.com/amidrent/pi-persistent";
const link = (offset: number, length: number, url = repo) => ({
  type: "text_link",
  offset,
  length,
  url,
});

await test("Telegram offsets are UTF-16 indices into the original, untrimmed text", () => {
  for (const prefix of ["", "🚀 ", "  👩‍💻 "]) {
    const text = `${prefix}пройдись по репе и оцени`;
    const offset = prefix.length + 12;
    assert.equal(text.slice(offset, offset + 4), "репе");
    assert.deepEqual(expandTelegramTextLinks(text, [link(offset, 4)]), {
      text: `${prefix}пройдись по репе (${repo}) и оцени`,
      expanded: true,
    });
  }
  assert.deepEqual(expandTelegramTextLinks("🚀!", [link(0, 2)]), {
    text: `🚀 (${repo})!`,
    expanded: true,
  });
});

await test("sorts without mutating, skips overlaps and respects adjacent ranges", () => {
  const entities = Object.freeze([
    link(4, 1, "http://example.org"),
    link(1, 3, "https://overlap.example"),
    link(0, 2),
    link(0, 2),
    link(2, 2, "HTTPS://EXAMPLE.ORG/next"),
  ]);
  assert.deepEqual(expandTelegramTextLinks("abcde!", entities), {
    text: `ab (${repo})cd (HTTPS://EXAMPLE.ORG/next)e (http://example.org)!`,
    expanded: true,
  });
});

await test("rejects non-links and malformed ranges without hiding later valid links", () => {
  const text = "🚀abc";
  const bad = [
    null,
    true,
    [],
    "text_link",
    { ...link(2, 3), type: "url" },
    { ...link(2, 3), url: 1 },
    { ...link(2, 3), offset: "2" },
    { ...link(2, 3), length: "3" },
    link(NaN, 2),
    link(-1, 1),
    link(0, 1),
    link(1, 1),
    link(2.5, 1),
    link(2, 0),
    link(2, -1),
    link(2, 1.5),
    link(2, 4),
    link(2, Infinity),
    link(Number.MAX_SAFE_INTEGER + 1, 1),
    link(0, Number.MAX_SAFE_INTEGER + 1),
  ];
  for (const entities of [null, undefined, {}, link(2, 3), [], bad]) {
    assert.deepEqual(expandTelegramTextLinks(text, entities), {
      text,
      expanded: false,
    });
  }
  assert.deepEqual(expandTelegramTextLinks(text, [...bad, link(2, 3)]), {
    text: `🚀abc (${repo})`,
    expanded: true,
  });
});

await test("allows only HTTP(S) and rejects controls, malformed and oversized targets", () => {
  const max = repo.padEnd(2048, "x");
  const bad = [
    "",
    "javascript:alert(1)",
    "data:text/plain,hi",
    "tg://user?id=123",
    "file:///etc/hosts",
    "//example.org",
    "https://",
    "https://example.org bad/",
    "https:example.org",
    `${max}x`,
    ...Array.from(
      { length: 32 },
      (_, i) => `${repo}${String.fromCharCode(i)}a`,
    ),
    `${repo}\u007fa`,
    `\n${repo}`,
  ];
  for (const url of bad) {
    assert.deepEqual(expandTelegramTextLinks("x", [link(0, 1, url)]), {
      text: "x",
      expanded: false,
    });
  }
  assert.deepEqual(expandTelegramTextLinks("x", [link(0, 1, ` ${max} `)]), {
    text: `x (${max})`,
    expanded: true,
  });
});

await test("encodes delimiters and avoids repeating a visible target", () => {
  const url = "https://example.org/path (a)`b`\u00a0c?x=1&y=2";
  const safe = "https://example.org/path%20%28a%29%60b%60%C2%A0c?x=1&y=2";
  assert.deepEqual(expandTelegramTextLinks("see", [link(0, 3, url)]), {
    text: `see (${safe})`,
    expanded: true,
  });
  for (const text of [url, `see ${url} here`, `see ${safe} here`]) {
    assert.deepEqual(
      expandTelegramTextLinks(text, [link(0, text.length, url)]),
      {
        text,
        expanded: false,
      },
    );
  }
});

await test("only the first 32 valid non-overlapping links are expanded in text order", () => {
  const entities = Array.from({ length: 35 }, (_, i) =>
    link(i, 1, `https://example.org/${i}`),
  ).reverse();
  assert.deepEqual(
    expandTelegramTextLinks("x".repeat(35), [
      link(0, 1, "ftp://bad"),
      ...entities,
    ]),
    {
      text:
        Array.from(
          { length: 32 },
          (_, i) => `x (https://example.org/${i})`,
        ).join("") + "xxx",
      expanded: true,
    },
  );
});
