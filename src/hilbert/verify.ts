import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { deadline } from "./io.ts";
import { citationUrl, type Evidence } from "./search.ts";
import { isPrivateOrLocalHost } from "./scientific.ts";

export type Probe = (url: string, signal: AbortSignal) => Promise<boolean>;

export function publicAddress(ip: string) {
  // Restrict IPv6 to global unicast and reject mapped or transition space.
  return (
    !isPrivateOrLocalHost(ip) &&
    (isIP(ip) === 4 || (isIP(ip) === 6 && /^[23][0-9a-f]{3}:/iu.test(ip)))
  );
}

// A search result must not turn the service into a network proxy. Resolve once,
// check every answer, then connect to one of those literal addresses with the
// original Host, SNI and certificate validation. Never send cookies or keys.
export const probeCitation: Probe = async (raw, outer) => {
  if (!citationUrl(raw)) return false;
  const url = new URL(raw);
  if (url.port || isIP(url.hostname) || url.hostname.endsWith("."))
    return false;
  const signal = deadline(4500, outer);
  signal.throwIfAborted();
  const addresses = await lookup(url.hostname, { all: true });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    return false;
  const address = addresses.find((a) => a.family === 4) ?? addresses[0];
  return new Promise<boolean>((resolve) => {
    const req = request(
      {
        method: "GET",
        host: address.address,
        family: address.family,
        port: 443,
        agent: false,
        path: url.pathname + url.search,
        servername: url.hostname,
        rejectUnauthorized: true,
        headers: {
          Host: url.hostname,
          Range: "bytes=0-8191",
          "User-Agent": "Hilbert citation verifier/3",
          "Accept-Encoding": "identity",
          Accept: "text/html, text/plain, application/pdf, application/json",
        },
        signal,
        maxHeaderSize: 16 * 1024,
      },
      (response) => {
        // No implicit redirects. An unverified redirect target must not enter
        // a report or become a second unbudgeted request.
        const type = response.headers["content-type"] ?? "";
        const ok =
          [200, 206].includes(response.statusCode ?? 0) &&
          /^(?:text\/(?:html|plain)|application\/(?:pdf|json|xhtml\+xml))\b/iu.test(
            type,
          );
        response.destroy();
        resolve(ok);
      },
    );
    req.on("error", () => resolve(false));
    req.end();
  });
};

export interface Verified extends Evidence {
  verifiedBy: "https" | "index";
}
export async function verifyEvidence(
  candidates: readonly Evidence[],
  probe: Probe,
  signal: AbortSignal,
  allow: () => boolean,
): Promise<Verified[]> {
  const seen = new Set<string>();
  const checked = await Promise.all(
    candidates.map(async (e): Promise<Verified | null> => {
      if (!e.title || !citationUrl(e.url) || signal.aborted) return null;
      const key = new URL(e.url).href;
      if (seen.has(key)) return null;
      seen.add(key);
      // Private index citations are backed by the exact record returned for
      // this request. Do not disclose interest in those URLs via a public probe.
      if (e.source === "brain") return { ...e, verifiedBy: "index" };
      if (!allow()) return null;
      try {
        if (await probe(e.url, signal)) return { ...e, verifiedBy: "https" };
      } catch {
        /* A source that cannot be checked is not evidence for this report. */
      }
      return null;
    }),
  );
  signal.throwIfAborted();
  return checked.filter((item): item is Verified => item !== null);
}
