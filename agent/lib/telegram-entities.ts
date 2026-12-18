import { isRecord, isSafeInteger } from "../../packages/guards/index.ts";

const MAX_TEXT_LINKS = 32;
const MAX_URL_LENGTH = 2048;

type TextLink = { offset: number; end: number; url: string };

function textLink(entity: unknown, text: string): TextLink | null {
  if (!isRecord(entity) || entity.type !== "text_link") return null;
  const { offset, length, url } = entity;
  if (
    !isSafeInteger(offset) ||
    offset < 0 ||
    !isSafeInteger(length) ||
    length <= 0 ||
    offset + length > text.length ||
    typeof url !== "string" ||
    /\p{Cc}/u.test(url)
  )
    return null;

  const target = url.trim();
  if (
    target.length > MAX_URL_LENGTH ||
    !/^https?:\/\//iu.test(target) ||
    !URL.canParse(target)
  )
    return null;
  const end = offset + length;
  // Neither end of the anchor may split a surrogate pair.
  const lowSurrogate = /[\uDC00-\uDFFF]/u;
  if (lowSurrogate.test(text[offset]) || lowSurrogate.test(text[end] ?? ""))
    return null;
  return { offset, end, url: target };
}

function encodeDelimiters(url: string): string {
  return url.replace(/[\s()`]/gu, (char) => {
    if (char === "(") return "%28";
    if (char === ")") return "%29";
    return encodeURIComponent(char);
  });
}

/** Telegram entity offsets, like JS slice indices, count UTF-16 code units. */
export function expandTelegramTextLinks(
  text: string,
  entities: unknown,
): { readonly text: string; readonly expanded: boolean } {
  if (!Array.isArray(entities) || !text) return { text, expanded: false };
  const links: TextLink[] = [];
  for (const entity of entities) {
    const link = textLink(entity, text);
    if (link) links.push(link);
  }
  links.sort((a, b) => a.offset - b.offset);

  let cursor = 0;
  let expanded = 0;
  let output = "";
  for (const { offset, end, url } of links) {
    if (offset < cursor) continue;
    const anchor = text.slice(offset, end);
    const safeUrl = encodeDelimiters(url);
    output += text.slice(cursor, end);
    cursor = end;
    if (anchor.includes(url) || anchor.includes(safeUrl)) continue;
    output += ` (${safeUrl})`;
    if (++expanded === MAX_TEXT_LINKS) break;
  }
  return { text: output + text.slice(cursor), expanded: expanded > 0 };
}
