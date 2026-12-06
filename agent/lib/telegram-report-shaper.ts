// Editorial outbound shaping for Telegram final answers. This module is pure,
// dependency-free at runtime, and follows the telegram-format never-throws rule.
import { sanitizeNonOwnerOutput } from "./output-privacy-guard.ts";

export type AutoFoldOptions = {
  threshold?: number;
  leadMaxChars?: number;
  maxFolds?: number;
};

export type HtmlReportOptions = {
  threshold?: number;
  chatType?: string;
  role?: string;
  structuredReport?: boolean;
};

export type MobileHtmlReport = {
  filename: string;
  html: string;
  summary: string;
  bytes: number;
};

const DEFAULT_FOLD_THRESHOLD = 1400;
const DEFAULT_LEAD_CHARS = 450;
const DEFAULT_REPORT_THRESHOLD = 3500;
const SUMMARY_LIMIT = 1200;

function safeString(value: unknown): string {
  try {
    if (typeof value === "string") return value;
    if (value === null || value === undefined) return "";
    if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "bigint" ||
      typeof value === "symbol"
    )
      return String(value);
    return "";
  } catch {
    return "";
  }
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function isSingleFence(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) return false;
  const fences = trimmed.match(/^```[^\n]*$/gm) ?? [];
  return fences.length === 2 && trimmed.length > 6;
}

type FenceRegion = { start: number; end: number };

function scanFences(text: string): { regions: FenceRegion[]; unclosed: boolean } {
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
    } else if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      open = { char: fence[1][0], length: fence[1].length, start: offset };
    }
    offset = lineEnd + 1;
  }
  if (open) regions.push({ start: open.start, end: text.length });
  return { regions, unclosed: open !== null };
}

function scanFenceRegions(text: string): FenceRegion[] {
  return scanFences(text).regions;
}

function fenceRegionAt(regions: FenceRegion[], index: number): FenceRegion | null {
  for (const region of regions)
    if (index > region.start && index < region.end) return region;
  return null;
}

function fenceSafeSplit(text: string, end: number): number {
  const region = fenceRegionAt(scanFenceRegions(text), end);
  if (!region) return end;
  if (text.slice(0, region.start).trim().length > 0) return region.start;
  if (
    text.slice(0, region.end).trim().length > 0 &&
    text.slice(region.end).trim().length > 0
  )
    return region.end;
  return -1;
}

function lineStart(text: string, index: number): number {
  const newline = text.lastIndexOf("\n", Math.max(0, index - 1));
  return newline < 0 ? 0 : newline + 1;
}

function interactiveTailStart(text: string): number {
  const row = /<tg-button-row\b/i.exec(text);
  if (!row) return text.length;
  const rowLine = lineStart(text, row.index);
  let probeEnd = rowLine;
  while (probeEnd > 0 && /\s/u.test(text[probeEnd - 1])) probeEnd -= 1;
  if (probeEnd === 0) return rowLine;
  const separator = text.lastIndexOf("\n\n", probeEnd - 1);
  const paragraphStart = separator < 0 ? 0 : separator + 2;
  const paragraph = text.slice(paragraphStart, probeEnd).trim();
  return paragraph.length > 0 && paragraph.length <= 600 && /\?\s*$/u.test(paragraph)
    ? paragraphStart
    : rowLine;
}

function structuralIndex(text: string): number {
  const patterns = [/^#{1,6}\s+/mu, /^\s*[-*+]\s+/mu];
  let best = -1;
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match && match.index > 0 && (best < 0 || match.index < best))
      best = match.index;
  }
  return best;
}

function cutOffset(text: string, limit: number): number {
  let end = Math.min(text.length, Math.max(1, limit));
  let whitespace = -1;
  for (let index = end - 1; index >= Math.floor(end * 0.45); index -= 1) {
    if (/\s/u.test(text[index])) {
      whitespace = index;
      break;
    }
  }
  if (whitespace > 0) end = whitespace;
  if (
    end > 0 &&
    end < text.length &&
    /[\uD800-\uDBFF]/u.test(text[end - 1]) &&
    /[\uDC00-\uDFFF]/u.test(text[end])
  )
    end -= 1;
  return Math.max(1, end);
}

function leadSplit(text: string, leadMaxChars: number): { lead: string; rest: string } {
  const body = text.trim();
  if (!body) return { lead: "", rest: "" };
  const structural = structuralIndex(body);
  const paragraph = body.search(/\n\s*\n/u);
  let end = -1;
  if (structural > 0) end = structural;
  else if (paragraph > 0) end = paragraph;
  if (end < 0 || end > leadMaxChars) end = cutOffset(body, leadMaxChars);
  end = fenceSafeSplit(body, end);
  if (end < 0) return { lead: "", rest: "" };
  const lead = body.slice(0, end).trim();
  const rest = body.slice(end).trim();
  return { lead, rest };
}

function cleanSummaryTitle(value: string, fallback: string): string {
  const title = value
    .replace(/[`*_[\]<>]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 80);
  return title || fallback;
}

function firstHeading(body: string): string | null {
  const match = /^#{1,6}\s+(.+)$/mu.exec(body.trimStart());
  return match ? cleanSummaryTitle(match[1], "Details") : null;
}

function sourceSplitIndex(body: string): number {
  const source = /^#{1,6}\s+(?:sources?|references|evidence|appendix|logs?|methods?|methodology)\b[^\n]*$/gimu;
  const regions = scanFenceRegions(body);
  for (const match of body.matchAll(source)) {
    const index = match.index ?? 0;
    if (index > 120 && !fenceRegionAt(regions, index)) return index;
  }
  return -1;
}

function foldBodies(rest: string, maxFolds: number): Array<{ title: string; body: string }> {
  if (!rest) return [];
  const splitAt = maxFolds > 1 ? sourceSplitIndex(rest) : -1;
  if (splitAt <= 0) {
    return [{ title: firstHeading(rest) ?? "Details", body: rest }];
  }
  const first = rest.slice(0, splitAt).trim();
  const second = rest.slice(splitAt).trim();
  const folds: Array<{ title: string; body: string }> = [];
  if (first) folds.push({ title: firstHeading(first) ?? "Details", body: first });
  if (second)
    folds.push({ title: firstHeading(second) ?? "Sources and evidence", body: second });
  return folds.length > 0 ? folds : [{ title: "Details", body: rest }];
}

function detailsFold(title: string, body: string): string {
  return `<details><summary>${cleanSummaryTitle(title, "Details")}</summary>\n\n${body.trim()}\n</details>`;
}

function autoFoldUnsafe(md: unknown, options: AutoFoldOptions): string {
  const original = safeString(md);
  const threshold = positiveInt(options.threshold, DEFAULT_FOLD_THRESHOLD);
  if (original.length <= threshold) return original;
  if (/<\/?details\b|<blockquote\s+expandable\b|^>\s*!/gimu.test(original))
    return original;
  if (original.includes(">\u0001")) return original;
  if (isSingleFence(original)) return original;
  const text = original.replace(/\r\n/gu, "\n");

  let tailStart = interactiveTailStart(text);
  if (
    tailStart < text.length &&
    fenceRegionAt(scanFenceRegions(text), tailStart)
  )
    tailStart = text.length;
  const tail = text.slice(tailStart).trim();
  const body = text.slice(0, tailStart).trim();
  if (!body) return text;
  if (scanFences(body).unclosed) return text;
  const leadMaxChars = positiveInt(options.leadMaxChars, DEFAULT_LEAD_CHARS);
  const { lead, rest } = leadSplit(body, leadMaxChars);
  if (!lead || !rest) return text;
  const maxFolds = Math.min(2, Math.max(1, positiveInt(options.maxFolds, 2)));
  const folds = foldBodies(rest, maxFolds).map((fold) =>
    detailsFold(fold.title, fold.body),
  );
  if (folds.length === 0) return text;
  return [lead, folds.join("\n\n"), tail].filter(Boolean).join("\n\n");
}

/** Fold long unstructured Markdown while preserving visible lead and interactive tails. */
export function autoFoldLongMarkdown(md: unknown, options: AutoFoldOptions = {}): string {
  try {
    return autoFoldUnsafe(md, options);
  } catch {
    return safeString(md);
  }
}

function plainOutboundText(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/gu, (block) =>
      block.replace(/^```[^\n]*\n?|\n?```\s*$/gu, ""),
    )
    .replace(/\[([^\]\n]{1,200})\]\(https:\/\/[^)\s]{1,2048}\)/giu, "$1")
    .replace(/<\/?[A-Za-z][^>]*>/gu, "")
    .replace(/^\s{0,3}#{1,6}\s+/gmu, "")
    .replace(/^\s*[-*+]\s+/gmu, "")
    .replace(/^\s*\d+\.\s+/gmu, "")
    .replace(/[*_`~]/gu, "");
}

function markdownLinkCount(text: string): number {
  const markdownLinks = text.match(/\[[^\]\n]{1,200}\]\(https:\/\//giu)?.length ?? 0;
  const bareLinks = text.match(/https:\/\/\S+/giu)?.length ?? 0;
  return markdownLinks + bareLinks;
}

function looksStructuredReport(text: string): boolean {
  const headings = text.match(/^#{1,6}\s+[^\n]+/gmu)?.length ?? 0;
  const sourceSection = /^#{1,6}\s+(?:sources?|references|evidence|methods?)\b/gimu.test(
    text,
  );
  return headings >= 2 || (sourceSection && markdownLinkCount(text) > 0) || markdownLinkCount(text) >= 3;
}

/** Decide whether a long outbound answer should become an HTML document attachment. */
export function shouldAttachHtmlReport(md: unknown, options: HtmlReportOptions = {}): boolean {
  try {
    const text = safeString(md);
    const threshold = positiveInt(options.threshold, DEFAULT_REPORT_THRESHOLD);
    if (plainOutboundText(text).length <= threshold) return false;
    const group = options.chatType === "group" || options.role === "group";
    if (!group) return true;
    return options.structuredReport === true || looksStructuredReport(text);
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/gu, (char) => {
    if (char === "&") return "&amp;";
    if (char === "<") return "&lt;";
    if (char === ">") return "&gt;";
    return "&quot;";
  });
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/'/gu, "&#39;");
}

function safeHttpsUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

function renderInline(text: string, depth = 0): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    if (depth < 4 && text.startsWith("**", index)) {
      const close = text.indexOf("**", index + 2);
      if (close > index + 2) {
        out += `<strong>${renderInline(text.slice(index + 2, close), depth + 1)}</strong>`;
        index = close + 2;
        continue;
      }
    }
    if (text[index] === "`") {
      const close = text.indexOf("`", index + 1);
      if (close > index + 1) {
        out += `<code>${escapeHtml(text.slice(index + 1, close))}</code>`;
        index = close + 1;
        continue;
      }
    }
    if (depth < 4 && text[index] === "[") {
      const labelEnd = text.indexOf("](", index + 1);
      if (labelEnd > index + 1 && labelEnd - index <= 202) {
        const urlEnd = text.indexOf(")", labelEnd + 2);
        if (urlEnd > labelEnd + 2 && urlEnd - labelEnd <= 2050) {
          const label = text.slice(index + 1, labelEnd);
          const candidate = text.slice(labelEnd + 2, urlEnd);
          const url = safeHttpsUrl(candidate);
          out += url
            ? `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${renderInline(label, depth + 1)}</a>`
            : renderInline(label, depth + 1);
          index = urlEnd + 1;
          continue;
        }
      }
    }
    if (text.startsWith("https://", index)) {
      let end = index;
      while (end < text.length && !/[\s<>"']/u.test(text[end])) end += 1;
      const raw = text.slice(index, end);
      let trimmed = raw;
      while (/[.,;:!?)\]}]$/u.test(trimmed)) trimmed = trimmed.slice(0, -1);
      const url = safeHttpsUrl(trimmed);
      if (url) {
        out += `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(trimmed)}</a>${escapeHtml(raw.slice(trimmed.length))}`;
      } else out += escapeHtml(raw);
      index = end;
      continue;
    }
    out += escapeHtml(text[index]);
    index += 1;
  }
  return out;
}

function documentMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n/gu, "\n")
    .replace(/<details\b[^>]*>/giu, "\n")
    .replace(/<\/details>/giu, "\n")
    .replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/giu, (_match, title: string) => `\n## ${title.replace(/<[^>]*>/gu, "").trim()}\n`)
    .replace(/<\/?summary\b[^>]*>/giu, "");
}

function renderMarkdownBlocks(markdown: string): string {
  const lines = documentMarkdown(markdown).split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  let quote: string[] = [];
  let list: "ul" | "ol" | null = null;
  let inCode = false;
  let codeLanguage = "";
  let code: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push(`<p>${renderInline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const flushQuote = () => {
    if (quote.length === 0) return;
    out.push(`<blockquote><p>${renderInline(quote.join(" "))}</p></blockquote>`);
    quote = [];
  };
  const flushList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  const flushText = () => {
    flushParagraph();
    flushQuote();
    flushList();
  };
  const flushCode = () => {
    out.push(
      `<pre><code${codeLanguage ? ` class="language-${escapeAttr(codeLanguage)}"` : ""}>${escapeHtml(code.join("\n"))}</code></pre>`,
    );
    code = [];
    codeLanguage = "";
    inCode = false;
  };

  for (const line of lines) {
    if (inCode) {
      if (/^```\s*$/u.test(line)) flushCode();
      else code.push(line);
      continue;
    }
    const fence = /^```([A-Za-z0-9+#._-]*)\s*$/u.exec(line);
    if (fence) {
      flushText();
      inCode = true;
      codeLanguage = fence[1] ?? "";
      continue;
    }
    if (line.trim() === "") {
      flushText();
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      flushText();
      const level = Math.min(3, heading[1].length + 1);
      out.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      continue;
    }
    const unordered = /^\s*[-*+]\s+(.+)$/u.exec(line);
    if (unordered) {
      flushParagraph();
      flushQuote();
      if (list !== "ul") {
        flushList();
        out.push("<ul>");
        list = "ul";
      }
      out.push(`<li>${renderInline(unordered[1].trim())}</li>`);
      continue;
    }
    const ordered = /^\s*(\d+)\.\s+(.+)$/u.exec(line);
    if (ordered) {
      flushParagraph();
      flushQuote();
      if (list !== "ol") {
        flushList();
        out.push("<ol>");
        list = "ol";
      }
      out.push(`<li>${renderInline(ordered[2].trim())}</li>`);
      continue;
    }
    const quoted = /^>\s?(.*)$/u.exec(line);
    if (quoted) {
      flushParagraph();
      flushList();
      quote.push(quoted[1]);
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/u.test(line)) {
      flushText();
      out.push("<hr>");
      continue;
    }
    flushQuote();
    flushList();
    paragraph.push(line.trim());
  }
  if (inCode) flushCode();
  flushText();
  return out.join("\n");
}

function privacyClean(text: string): string {
  try {
    return sanitizeNonOwnerOutput(text).text;
  } catch {
    return "";
  }
}

function firstParagraph(markdown: string): string {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  const paragraph: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (/^#{1,6}\s+/u.test(trimmed) && paragraph.length === 0) continue;
    if (/^```/u.test(trimmed)) break;
    paragraph.push(trimmed);
  }
  return paragraph.join(" ").replace(/\s+/gu, " ").trim();
}

function clampText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, cutOffset(text, limit)).trim();
}

function compactSummary(markdown: string): string {
  const tailStart = interactiveTailStart(markdown);
  const tail = tailStart < markdown.length ? markdown.slice(tailStart).trim() : "";
  const content = tail ? markdown.slice(0, tailStart) : markdown;
  const takeaway = clampText(firstParagraph(content) || "The full report is attached.", 420);
  const base = `${takeaway}\n\nFull report attached as HTML.`;
  const headings: string[] = [];
  const lines = content.split("\n");
  for (let index = 0; index < lines.length && headings.length < 4; index += 1) {
    const heading = /^#{1,3}\s+(.+)$/u.exec(lines[index].trim());
    if (!heading) continue;
    let essence = "";
    for (let next = index + 1; next < lines.length; next += 1) {
      const candidate = lines[next].trim();
      if (!candidate || /^#{1,6}\s+/u.test(candidate)) continue;
      essence = clampText(candidate.replace(/^[-*+]\s+/u, ""), 90);
      break;
    }
    headings.push(`- ${cleanSummaryTitle(heading[1], "Section")}${essence ? ` -- ${essence}` : ""}`);
  }
  const highlights = headings.length
    ? `<details><summary>Highlights</summary>\n${headings.join("\n")}\n</details>`
    : "";
  const tailBlock = tail ? `\n\n${tail}` : "";
  const reserved =
    (highlights ? highlights.length + 2 : 0) + (tailBlock ? tailBlock.length : 0);
  const budget = Math.max(1, SUMMARY_LIMIT - reserved);
  const compactBase = clampText(base, budget);
  return `${compactBase}${highlights ? `\n\n${highlights}` : ""}${tailBlock}`;
}

function documentHtml(input: { title: string; markdown: string; generatedAt: string }): string {
  const body = renderMarkdownBlocks(input.markdown);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(input.title)}</title>
<style>
:root{color-scheme:light dark;--bg:#ffffff;--fg:#17202a;--muted:#5f6b7a;--card:#f6f8fa;--line:#d7dde5;--link:#075ecb}
@media (prefers-color-scheme:dark){:root{--bg:#101418;--fg:#e7ebef;--muted:#9aa7b4;--card:#1a2027;--line:#303946;--link:#78b7ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.58 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{width:min(760px,100%);margin:0 auto;padding:28px 18px 48px}header{border-bottom:1px solid var(--line);margin-bottom:24px;padding-bottom:18px}h1{font-size:1.55rem;line-height:1.25;margin:0 0 8px}h2{font-size:1.25rem;margin:1.5em 0 .45em}h3{font-size:1.08rem;margin:1.35em 0 .35em}p{margin:.7em 0}.meta{color:var(--muted);font-size:.9rem;margin:0}a{color:var(--link);text-decoration-thickness:.08em;text-underline-offset:.16em}pre{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow-x:auto;padding:12px}code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em}p code,li code{background:var(--card);border-radius:5px;padding:.1em .3em}blockquote{border-left:3px solid var(--line);color:var(--muted);margin:1em 0;padding-left:1em}ul,ol{padding-left:1.45em}li{margin:.35em 0}hr{border:0;border-top:1px solid var(--line);margin:1.6em 0}
</style>
</head>
<body>
<main>
<header>
<h1>${escapeHtml(input.title)}</h1>
<p class="meta">Generated ${escapeHtml(input.generatedAt)}</p>
</header>
${body}
</main>
</body>
</html>
`;
}

function fallbackReport(): MobileHtmlReport {
  const html = documentHtml({
    title: "Research report",
    markdown: "The report could not be rendered.",
    generatedAt: "",
  });
  return {
    filename: "hilbert-report.html",
    html,
    summary: "The full report is attached as HTML.",
    bytes: Buffer.byteLength(html, "utf8"),
  };
}

/** Render a compact chat summary and a self-contained, privacy-guarded mobile HTML report. */
export function renderMobileHtmlReport(input: {
  title: unknown;
  markdown: unknown;
  generatedAt?: unknown;
}): MobileHtmlReport {
  try {
    const title = privacyClean(safeString(input.title)).trim() || "Research report";
    const markdown = privacyClean(safeString(input.markdown));
    const generatedAt = safeString(input.generatedAt).trim() || new Date().toISOString();
    const html = documentHtml({ title, markdown, generatedAt });
    return {
      filename: "hilbert-report.html",
      html,
      summary: compactSummary(markdown),
      bytes: Buffer.byteLength(html, "utf8"),
    };
  } catch {
    return fallbackReport();
  }
}
