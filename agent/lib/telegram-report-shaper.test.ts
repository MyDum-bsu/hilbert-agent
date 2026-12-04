import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  mdToTelegramHtml,
  sanitizeTelegramHtml,
  toTelegramHtmlChunks,
} from "./telegram-format.ts";
import { HILBERT_SCOPE_GUIDANCE } from "./hilbert-persona.ts";

type Shaper = typeof import("./telegram-report-shaper.ts");

async function shaper(): Promise<Shaper> {
  try {
    return await import("./telegram-report-shaper.ts");
  } catch {
    assert.fail("telegram-report-shaper module is missing");
  }
}

const LEAD =
  "Eigenvectors are the directions a linear map preserves; every other direction is rotated or sheared.";

function longReport(): string {
  const derivation = Array.from(
    { length: 30 },
    (_, index) =>
      `Step ${index + 1}: compare the invariant direction with the transformed basis and keep the conclusion tied to the calculation.`,
  ).join("\n");
  const sources = Array.from(
    { length: 8 },
    (_, index) =>
      `- [Matrix note ${index + 1}](https://example.com/matrix-${index + 1}) -- concise evidence for step ${index + 1}`,
  ).join("\n");
  return `${LEAD}\n\n## Derivation\n${derivation}\n\n## Sources\n${sources}\n`;
}

type FenceRegion = { start: number; end: number };

function scanFenceRegions(text: string): FenceRegion[] {
  const regions: FenceRegion[] = [];
  let open: { char: string; length: number; start: number } | null = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    const lineEnd = offset + line.length;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      if (
        fence &&
        fence[1][0] === open.char &&
        fence[1].length >= open.length &&
        /^[ \t]*$/.test(fence[2])
      ) {
        regions.push({ start: open.start, end: lineEnd });
        open = null;
      }
    } else if (
      fence &&
      !(fence[1][0] === "`" && fence[2].includes("`"))
    ) {
      open = { char: fence[1][0], length: fence[1].length, start: offset };
    }
    offset = lineEnd + 1;
  }
  if (open) regions.push({ start: open.start, end: text.length });
  return regions;
}

function insideFence(text: string, index: number): boolean {
  return scanFenceRegions(text).some(
    (region) => index > region.start && index < region.end,
  );
}

function fencesBalanced(segment: string): boolean {
  let open: { char: string; length: number } | null = null;
  for (const line of segment.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      if (
        fence &&
        fence[1][0] === open.char &&
        fence[1].length >= open.length &&
        /^[ \t]*$/.test(fence[2])
      )
        open = null;
    } else if (
      fence &&
      !(fence[1][0] === "`" && fence[2].includes("`"))
    ) {
      open = { char: fence[1][0], length: fence[1].length };
    }
  }
  return open === null;
}

function foldSegments(folded: string): {
  lead: string;
  bodies: string[];
  tail: string;
} {
  const firstOpen = folded.indexOf("<details>");
  if (firstOpen < 0) return { lead: folded, bodies: [], tail: "" };
  const lead = folded.slice(0, firstOpen);
  const bodies: string[] = [];
  let tail = "";
  let cursor = firstOpen;
  for (;;) {
    const summaryEnd = folded.indexOf("</summary>", cursor);
    if (summaryEnd < 0) break;
    const bodyStart = summaryEnd + "</summary>".length;
    const close = folded.indexOf("</details>", bodyStart);
    if (close < 0) break;
    bodies.push(folded.slice(bodyStart, close));
    const nextOpen = folded.indexOf("<details>", close);
    if (nextOpen < 0) {
      tail = folded.slice(close + "</details>".length);
      break;
    }
    cursor = nextOpen;
  }
  return { lead, bodies, tail };
}

function assertFoldFenceIntegrity(folded: string): void {
  for (const match of folded.matchAll(/<\/?(?:details|summary)\b/gu)) {
    const index = match.index ?? 0;
    assert.ok(
      !insideFence(folded, index),
      `fold tag ${match[0]} at offset ${index} must never sit inside a code fence`,
    );
  }
  const segments = foldSegments(folded);
  assert.ok(
    fencesBalanced(segments.lead),
    "visible lead must have balanced code fences",
  );
  for (const [index, body] of segments.bodies.entries())
    assert.ok(
      fencesBalanced(body),
      `fold body ${index} must have balanced code fences`,
    );
  assert.ok(
    fencesBalanced(segments.tail),
    "visible tail must have balanced code fences",
  );
}

function pythonBlock(lines: number): string {
  const body = Array.from(
    { length: lines },
    (_, index) =>
      `def pipeline_step_${index + 1}(state):\n    # compute stage ${index + 1} of the drift analysis\n    return state * ${index + 2}`,
  ).join("\n\n");
  return `\`\`\`python\nimport numpy as np\n\n# load the matrix snapshot\n${body}\n\`\`\``;
}

function bashBlock(lines: number): string {
  const body = Array.from(
    { length: lines },
    (_, index) => `echo "stage ${index + 1} complete" # progress marker`,
  ).join("\n");
  return `\`\`\`bash\n#!/usr/bin/env bash\nset -euo pipefail\n${body}\n\`\`\``;
}

void test("short, empty, already folded, and single-fence inputs stay byte-identical", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const short = "x".repeat(1400);
  assert.equal(autoFoldLongMarkdown(short), short);
  assert.equal(autoFoldLongMarkdown(""), "");
  const folded = "Lead.\n\n<details><summary>More</summary>detail</details>";
  assert.equal(autoFoldLongMarkdown(folded + "\n" + "y".repeat(1500)), folded + "\n" + "y".repeat(1500));
  const quoteFold = `Lead.\n\n>! Details\n> ${"q".repeat(1500)}`;
  assert.equal(autoFoldLongMarkdown(quoteFold), quoteFold);
  const crlfShort = "Lead.\r\n\r\nshort detail";
  assert.equal(autoFoldLongMarkdown(crlfShort), crlfShort);
  const crlfFolded = `Lead.\r\n\r\n<details><summary>More</summary>${"d".repeat(1500)}</details>`;
  assert.equal(autoFoldLongMarkdown(crlfFolded), crlfFolded);
  const code = `\`\`\`ts\n${"const value = 1;\n".repeat(130)}\`\`\``;
  assert.ok(code.length > 1400);
  assert.equal(autoFoldLongMarkdown(code), code);
});

void test("long unfolded reports keep a visible lead and render valid expandable folds", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const report = longReport();
  assert.ok(report.length > 1400);
  const folded = autoFoldLongMarkdown(report);
  assert.notEqual(folded, report);
  assert.ok(folded.startsWith(LEAD));
  const firstFold = folded.indexOf("<details>");
  assert.ok(firstFold > LEAD.length, "the lead remains visible before the fold");
  assert.ok(firstFold <= 500, "the visible lead stays compact");
  assert.match(folded, /<details><summary>[^<]{1,80}<\/summary>/u);
  assert.ok(folded.indexOf("## Derivation") > firstFold);
  assert.ok(folded.indexOf("## Sources") > firstFold);

  const html = mdToTelegramHtml(folded);
  assert.match(html, /<blockquote expandable>/u);
  assert.equal(sanitizeTelegramHtml(html), html);
  const chunks = toTelegramHtmlChunks(folded);
  assert.ok(chunks.length > 0);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 4096);
    assert.equal(sanitizeTelegramHtml(chunk), chunk);
  }
});

void test("auto-folding is idempotent and preserves the interactive question tail outside folds", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const tail =
    "Which derivation should I inspect first?\n\n" +
    '<tg-button-row><tg-button type="callback_data" data="derivation">Derivation</tg-button><tg-button type="callback_data" data="sources">Sources</tg-button></tg-button-row>';
  const input = `${longReport()}\n\n${tail}`;
  const once = autoFoldLongMarkdown(input);
  assert.ok(once.endsWith(tail));
  assert.ok(once.lastIndexOf("</details>") < once.indexOf("Which derivation should I inspect first?"));
  for (let index = 0; index < 5; index += 1)
    assert.equal(autoFoldLongMarkdown(once), once);
});

void test("lead split never lands inside a python fence with comments and blank lines", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const report =
    "The pipeline script below reproduces the eigenvector drift analysis end to end.\n\n" +
    `${pythonBlock(18)}\n\n## Notes\n${"Additional interpretation of the drift outcome. ".repeat(30)}`;
  assert.ok(report.length > 1400);
  const fenceStart = report.indexOf("```python");
  const naiveBreak = report.indexOf("\n\n", fenceStart);
  assert.ok(naiveBreak > fenceStart, "blank lines exist inside the fence");
  assert.ok(naiveBreak < 450, "the naive paragraph split lands inside the fence");
  const folded = autoFoldLongMarkdown(report);
  assertFoldFenceIntegrity(folded);
  const segments = foldSegments(folded);
  if (segments.bodies.length > 0) {
    assert.ok(
      !segments.lead.includes("return state *"),
      "the visible lead must not be severed mid-code",
    );
    assert.ok(
      segments.bodies[0].includes("```python") ||
        segments.lead.includes("```python"),
      "the opening fence stays together with its closing fence in one segment",
    );
  }
});

void test("tilde fences spanning the lead boundary are never corrupted by folding", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const tildeBody = Array.from(
    { length: 34 },
    (_, index) => `step ${index + 1}: process batch ${index + 1} of the corpus`,
  ).join("\n\n");
  const report =
    "Results summary for the corpus sweep.\n\n" +
    `~~~text\n${tildeBody}\n~~~\n\n## Follow-up\n${"Follow-up notes on the sweep outcome. ".repeat(25)}`;
  assert.ok(report.length > 1400);
  const folded = autoFoldLongMarkdown(report);
  assertFoldFenceIntegrity(folded);
});

void test("fence opening the document splits after the closing fence when no lead exists", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const report =
    `${pythonBlock(16)}\n\n` +
    `## Interpretation\n${"Detailed interpretation of the script output. ".repeat(30)}`;
  assert.ok(report.length > 1400);
  const folded = autoFoldLongMarkdown(report);
  assertFoldFenceIntegrity(folded);
  const segments = foldSegments(folded);
  if (segments.bodies.length > 0)
    assert.ok(
      fencesBalanced(segments.lead),
      "lead built from the whole opening fence stays balanced",
    );
});

void test("multi-fold source split ignores a sources heading inside a bash fence", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const bashWithComment = `\`\`\`bash\n#!/usr/bin/env bash\n# Sources of noise are trimmed before aggregation\n${Array.from(
    { length: 20 },
    (_, index) => `echo "aggregate batch ${index + 1}"`,
  ).join("\n")}\n\`\`\``;
  const report =
    "Sweep overview for the aggregation pipeline.\n\n" +
    `${pythonBlock(10)}\n\n## Runner\n${bashWithComment}\n\n` +
    `## Interpretation\n${"Detailed interpretation of the aggregate output. ".repeat(24)}\n\n` +
    `## Sources\n- [runner](https://example.com/runner) -- pipeline reference`;
  assert.ok(report.length > 1400);
  const folded = autoFoldLongMarkdown(report);
  assertFoldFenceIntegrity(folded);
});

void test("unclosable fence input returns unfolded instead of corrupting code", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const unclosed =
    `\`\`\`python\n# compute stage zero\n` +
    Array.from(
      { length: 40 },
      (_, index) =>
        `def step_${index + 1}():\n    # compute stage ${index + 1}\n    return ${index + 1}`,
    ).join("\n\n");
  assert.ok(unclosed.length > 1400);
  const folded = autoFoldLongMarkdown(unclosed);
  assert.equal(folded, unclosed, "no fence-safe split exists, so the text stays unfolded");
});

void test("mixed python bash and tilde fences keep valid telegram markup after folding", async () => {
  const { autoFoldLongMarkdown } = await shaper();
  const report =
    "End to end reproduction bundle for the drift investigation.\n\n" +
    `${pythonBlock(8)}\n\n` +
    `## Runner\n${bashBlock(14)}\n\n` +
    `~~~text\n${"raw capture line\n".repeat(20)}~~~\n\n` +
    `## Sources\n- [bundle](https://example.com/bundle) -- reproduction bundle`;
  assert.ok(report.length > 1400);
  const folded = autoFoldLongMarkdown(report);
  assertFoldFenceIntegrity(folded);
  const html = mdToTelegramHtml(folded);
  assert.equal(sanitizeTelegramHtml(html), html);
  for (const chunk of toTelegramHtmlChunks(folded)) {
    assert.ok(chunk.length <= 4096);
    assert.equal(sanitizeTelegramHtml(chunk), chunk);
  }
  for (let index = 0; index < 3; index += 1)
    assert.equal(autoFoldLongMarkdown(folded), folded, "folding stays idempotent");
});

void test("html report attachment decisions respect exact thresholds and group chatter", async () => {
  const { shouldAttachHtmlReport } = await shaper();
  assert.equal(shouldAttachHtmlReport("x".repeat(3500)), false);
  assert.equal(shouldAttachHtmlReport("x".repeat(3501)), true);
  assert.equal(
    shouldAttachHtmlReport("x".repeat(120), { threshold: 120 }),
    false,
  );
  assert.equal(
    shouldAttachHtmlReport("x".repeat(121), { threshold: 120 }),
    true,
  );
  const chatter = "hello team\n\n" + "casual conversation ".repeat(220);
  assert.equal(shouldAttachHtmlReport(chatter, { chatType: "group" }), false);
  assert.equal(
    shouldAttachHtmlReport(chatter, {
      chatType: "group",
      structuredReport: true,
    }),
    true,
  );
  const structured = `## Findings\n${"evidence ".repeat(430)}\n\n## Sources\n- [one](https://example.com/one)\n- [two](https://example.com/two)`;
  assert.equal(shouldAttachHtmlReport(structured, { chatType: "group" }), true);
});

void test("giant reports produce a compact summary and a self-contained xss-safe mobile document", async () => {
  const { renderMobileHtmlReport } = await shaper();
  const markdown =
    "# Research notes\n\n" +
    "<script>alert(1)</script>\n\n" +
    "[bad](javascript:alert(1)) [worse](data:text/html,evil) [good](https://example.com/good?x=1&y=2)\n\n" +
    "```js\n<script>alert(2)</script>\n```\n\n" +
    longReport();
  const report = renderMobileHtmlReport({
    title: '<img src=x onerror="alert(1)"> Research',
    markdown,
    generatedAt: "2026-01-02T03:04:05.000Z",
  });
  assert.equal(report.filename.endsWith(".html"), true);
  assert.ok(Buffer.byteLength(report.html, "utf8") > 1000);
  assert.ok(report.summary.length <= 1200);
  const longLeadReport = renderMobileHtmlReport({
    title: "Long lead",
    markdown: `${"lead ".repeat(260)}

## Alpha
${"alpha ".repeat(200)}

## Beta
${"beta ".repeat(200)}`,
    generatedAt: "2026-06-26T00:00:00.000Z",
  });
  assert.ok(longLeadReport.summary.length <= 1200);
  assert.match(longLeadReport.summary, /<details><summary>Highlights<\/summary>/u);
  const interactiveReport = renderMobileHtmlReport({
    title: "Interactive",
    markdown: `${longReport()}\n\nWhich section should I expand?\n\n<tg-button-row><tg-button data="derivation">Derivation</tg-button></tg-button-row>`,
    generatedAt: "2026-06-26T00:00:00.000Z",
  });
  assert.ok(interactiveReport.summary.length <= 1200);
  assert.ok(interactiveReport.summary.includes("Which section should I expand?"));
  assert.ok(interactiveReport.summary.includes("<tg-button-row>"));
  assert.match(report.html, /Content-Security-Policy/u);
  assert.match(report.html, /script-src 'none'/u);
  assert.match(report.html, /prefers-color-scheme/u);
  assert.ok(!report.html.includes("<script>"));
  assert.ok(!/<script\b/iu.test(report.html));
  assert.ok(!/href\s*=\s*["'](?:javascript|data):/iu.test(report.html));
  assert.ok(!report.html.includes("<img"));
  assert.match(
    report.html,
    /href="https:\/\/example\.com\/good\?x=1&amp;y=2"/u,
  );
  assert.ok(report.html.includes("&lt;script&gt;"));
  assert.ok(!/<(?:iframe|object|embed|form)\b/iu.test(report.html));
});

void test("html reports pass the non-owner privacy guard before they can be sent", async () => {
  const { renderMobileHtmlReport } = await shaper();
  const report = renderMobileHtmlReport({
    title: "Scoped report",
    markdown:
      `${HILBERT_SCOPE_GUIDANCE}\n\n/home/alice/private-notes.txt\n\n` +
      longReport(),
    generatedAt: "2026-01-02T03:04:05.000Z",
  });
  assert.ok(!report.html.includes("/home/alice"));
  assert.ok(!report.html.includes("owner's private context"));
  assert.ok(!report.summary.includes("/home/alice"));
});

void test("shapers never throw on malformed input or fuzzed strings", async () => {
  const { autoFoldLongMarkdown, renderMobileHtmlReport, shouldAttachHtmlReport } =
    await shaper();
  const throwing = {
    toString() {
      throw new Error("hostile string conversion");
    },
  };
  for (const value of [null, undefined, 0, false, {}, throwing]) {
    assert.doesNotThrow(() => autoFoldLongMarkdown(value));
    assert.doesNotThrow(() => shouldAttachHtmlReport(value));
    assert.doesNotThrow(() =>
      renderMobileHtmlReport({
        title: value,
        markdown: value,
        generatedAt: value,
      }),
    );
  }
  fc.assert(
    fc.property(fc.string({ maxLength: 3000 }), (value) => {
      const folded = autoFoldLongMarkdown(value);
      assert.equal(typeof folded, "string");
      const report = renderMobileHtmlReport({
        title: value,
        markdown: value,
        generatedAt: "not-a-date",
      });
      assert.equal(typeof report.html, "string");
      assert.ok(report.summary.length <= 1200);
      assert.ok(!/<script\b/iu.test(report.html));
    }),
    { numRuns: 60 },
  );
});
