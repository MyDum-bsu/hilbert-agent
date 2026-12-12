// Decode data before applying the text and secret filters. Telegram receives
// one final escaping pass, regardless of whether a feed contains HTML or text.
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  laquo: "«",
  raquo: "»",
};

export function decodeEntities(value: string) {
  return value.replace(
    /&([a-z]{2,8}|#\d{1,7}|#x[\da-f]{1,6});/giu,
    (raw, key: string) => {
      const lower = key.toLowerCase();
      if (!lower.startsWith("#"))
        return Object.hasOwn(entities, lower) ? entities[lower] : raw;
      const n =
        lower[1] === "x"
          ? parseInt(lower.slice(2), 16)
          : Number(lower.slice(1));
      if (n < 1 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "";
      return String.fromCodePoint(n);
    },
  );
}

export function withoutMarkup(value: string) {
  const decoded = decodeEntities(decodeEntities(value));
  return decoded
    .replace(
      /<\/?(?:b|i|em|strong|code|pre|u|s|a|span|ins|del|strike|blockquote|tg-spoiler|tg-emoji)(?:\s+[^<>]*)?>/giu,
      "",
    )
    .replace(/[\p{Cf}\p{Cc}]/gu, (c) => (c === "\n" ? "\n" : " "));
}
