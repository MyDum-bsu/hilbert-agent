import { credentials, type Env } from "./io.ts";
import {
  citationKey,
  citationUrl,
  indexReference,
  publicQuery,
  type Evidence,
} from "./search.ts";
import { decodeEntities } from "../../packages/secret-redaction/source-text.ts";
import type { Probe } from "./citation-http.ts";
export { probeCitation, publicAddress, type Probe } from "./citation-http.ts";

export type Verified = Evidence & {
  verifiedBy: "https" | "index";
};

const words = (s: string) =>
  new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
const flat = (s: string) => s.normalize("NFC").replace(/\s+/gu, " ").trim();

// Extract text only. Never use script, style, comments or element attributes
// as corroboration. Each match is bounded even on unfinished HTML.
function pageText(html: string) {
  const parts: string[] = [];
  let start = 0,
    skip = "";
  for (const match of html.matchAll(
    /<!--|-->|<\/?([a-z][\w:-]*)\b[^<>]{0,4096}>/giu,
  )) {
    const token = match[0],
      tag = match[1]?.toLowerCase();
    if (!skip) {
      parts.push(html.slice(start, match.index));
      if (token === "<!--") skip = "comment";
      else if (
        tag &&
        ["style", "script", "svg", "template", "noscript"].includes(tag) &&
        !token.startsWith("</")
      )
        skip = tag;
      else if (
        tag &&
        [
          "p",
          "h1",
          "h2",
          "h3",
          "li",
          "div",
          "br",
          "tr",
          "title",
          "section",
        ].includes(tag)
      )
        parts.push("\n");
    } else if (
      skip === "comment"
        ? token === "-->"
        : tag === skip && token.startsWith("</")
    )
      skip = "";
    start = match.index + token.length;
  }
  if (!skip) parts.push(html.slice(start));
  return decodeEntities(parts.join(""));
}

function supported(
  e: Evidence & { url: string },
  page: string,
  destination: string,
  env: Env,
  secrets: string[],
): Verified | null {
  const text = flat(page);
  const label = flat(e.title);
  const snippet = flat(e.excerpt);
  const titlePresent = label.length >= 4 && text.includes(label);
  let excerpt = snippet.length >= 8 && text.includes(snippet) ? snippet : "";
  // A generated summary is not a quotation. Prefer a short, directly
  // supported passage, falling back to an exact sentence from the page.
  if (!excerpt && snippet) {
    const terms = words(snippet);
    let best = 2;
    const blocks = page.split(/[\r\n]+|(?<=[.!?])\s+/u, 2000);
    for (const block of blocks) {
      const sentence = flat(block);
      if (
        sentence.length < 24 ||
        sentence.length > 700 ||
        /[<>]|https?:|www\./iu.test(sentence)
      )
        continue;
      let score = 0;
      for (const word of words(sentence)) if (terms.has(word)) score++;
      if (score > best && publicQuery(sentence, env, 700, secrets)) {
        best = score;
        excerpt = sentence;
      }
    }
  }
  if (!titlePresent && !excerpt) return null;
  const title = titlePresent ? label : new URL(destination).hostname;
  if (!publicQuery(title, env, 240, secrets)) return null;
  if (excerpt && !publicQuery(excerpt, env, 850, secrets)) excerpt = "";
  if (!titlePresent && !excerpt) return null;
  return { source: e.source, url: e.url, title, excerpt, verifiedBy: "https" };
}

export async function verifyEvidence(
  candidates: readonly Evidence[],
  probe: Probe,
  signal: AbortSignal,
  allow: () => boolean,
  env: Env = process.env,
): Promise<Verified[]> {
  const secrets = credentials(env);
  const seen = new Set<string>();
  const indexed = new Set(
    candidates.flatMap((e) => {
      const url = e.source === "brain" && citationUrl(e.url);
      return url ? [citationKey(url)] : [];
    }),
  );
  const checked = await Promise.all(
    candidates.map(async (e): Promise<Verified | null> => {
      if (!e.title || signal.aborted) return null;
      if (e.url === undefined) {
        if (e.source !== "brain" || !e.excerpt || !indexReference(e.recordId))
          return null;
        const key = "brain:" + e.recordId;
        if (seen.has(key)) return null;
        seen.add(key);
        return { ...e, verifiedBy: "index" };
      }
      if (!citationUrl(e.url)) return null;
      const key = citationKey(e.url);
      if (seen.has(key) || (e.source !== "brain" && indexed.has(key)))
        return null;
      seen.add(key);
      // A private index record must never trigger a request to its link or
      // become public synthesis input, even when the URL is also a web hit.
      if (e.source === "brain") return { ...e, verifiedBy: "index" };
      if (!publicQuery(e.url, env, 1800, secrets) || !allow()) return null;
      try {
        let target = e.url;
        let result = await probe(target, signal);
        if (result && "redirect" in result) {
          const url = new URL(target);
          if (
            e.source !== "google" ||
            url.hostname !== "vertexaisearch.cloud.google.com" ||
            !url.pathname.startsWith("/grounding-api-redirect/") ||
            !citationUrl(result.redirect) ||
            !publicQuery(result.redirect, env, 1800, secrets) ||
            signal.aborted ||
            indexed.has(citationKey(result.redirect)) ||
            seen.has(citationKey(result.redirect)) ||
            !allow()
          )
            return null;
          target = result.redirect;
          seen.add(citationKey(target));
          result = await probe(target, signal);
        }
        if (!result || !("text" in result)) return null;
        const text = result.html ? pageText(result.text) : result.text;
        return supported(e, text, target, env, secrets);
      } catch {
        return null;
      }
    }),
  );
  signal.throwIfAborted();
  return checked.filter((item): item is Verified => item !== null);
}
