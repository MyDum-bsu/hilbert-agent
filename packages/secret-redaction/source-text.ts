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

// Length budgets use UTF-16 units. Never publish half of a code point.
export function utf16Prefix(text: string, limit: number) {
  return text.slice(0, limit).replace(/\p{Cs}$/u, "");
}

// Check both the literal request (including attributes) and what an HTML or
// URL decoder would show. Also consider form encoding, where a raw plus is a
// space but %2B is a literal plus. Never send these aliases to the provider.
export function textAliases(value: string, surface: "query" | "reply") {
  if (!value.isWellFormed()) return null;
  const variants = new Set([value]);
  function add(text: string) {
    variants.add(text);
    const visible = text.replace(/[\p{Cc}\p{Cf}]/gu, "");
    variants.add(visible);
    variants.add(withoutMarkup(visible).normalize("NFKC"));
  }
  let raw = value.normalize("NFKC");
  for (let i = 0; i < 4; i++) {
    const text = decodeEntities(raw).normalize("NFKC");
    add(text);
    const encoded = /%[a-f0-9]{2}/iu.test(text);
    if (!encoded) {
      if (text === raw) return variants;
      raw = text;
      continue;
    }
    // A literal percentage in ordinary prose can share a line with a URL.
    // Keep the stricter decoder for provider requests.
    const source =
      surface === "reply" ? text.replace(/%(?![a-f0-9]{2})/giu, "%25") : text;
    try {
      raw = decodeURIComponent(source).normalize("NFKC");
      if (source.includes("+"))
        add(decodeURIComponent(source.replaceAll("+", " ")).normalize("NFKC"));
    } catch {
      return null;
    }
  }
  return null;
}

const words = (text: string) =>
  text.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");

export function hasPrivateTerm(aliases: Set<string>, configured?: string) {
  const terms = configured?.split(",").map(words).filter(Boolean);
  if (!terms?.length) return false;
  for (const alias of aliases) {
    const text = words(alias);
    const form = text.replace(/[\s+]+/gu, " ");
    if (terms.some((term) => text.includes(term) || form.includes(term)))
      return true;
  }
  return false;
}
