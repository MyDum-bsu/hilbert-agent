import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { deadline } from "./io.ts";
import { citationUrl } from "./search.ts";
import { isPrivateOrLocalHost } from "./scientific.ts";

type Page = { text: string; html?: boolean } | { redirect: string };
export type Probe = (url: string, signal: AbortSignal) => Promise<Page | null>;

export function publicAddress(ip: string) {
  if (isPrivateOrLocalHost(ip)) return false;
  if (isIP(ip) === 4) return true;
  if (isIP(ip) !== 6 || !/^[23][0-9a-f]{3}:/iu.test(ip)) return false;
  const [first, second] = ip.split(":").map((s) => parseInt(s || "0", 16));
  return (
    !(first === 0x2001 && second < 0x200) &&
    !(first === 0x3fff && second < 0x1000)
  );
}

const MAX_BYTES = 192 * 1024;

// Resolve once and check every answer. The connection uses a validated
// numeric address and the original hostname for TLS and the Host header.
async function resolveHost(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let stop: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("Citation deadline"));
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const addresses = await Promise.race([
      lookup(host, { all: true }),
      aborted,
    ]);
    if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
      return null;
    return addresses.find((a) => a.family === 4) ?? addresses[0];
  } finally {
    signal.removeEventListener("abort", stop!);
  }
}

// Just one HTTPS transaction. No cookies, proxy, credentials, retries,
// automatic redirects or decompression. The call budget owns any second hop.
export const probeCitation: Probe = async (raw, outer) => {
  if (!citationUrl(raw)) return null;
  const url = new URL(raw);
  if (isIP(url.hostname)) return null;
  const signal = deadline(4500, outer);
  const address = await resolveHost(url.hostname, signal);
  signal.throwIfAborted();
  if (!address) return null;
  return new Promise<Page | null>((resolve) => {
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
          Range: "bytes=0-" + (MAX_BYTES - 1),
          "User-Agent": "Hilbert citation verifier/3",
          "Accept-Encoding": "identity",
          Accept:
            "text/html, text/plain, application/json, application/xhtml+xml",
        },
        signal,
        maxHeaderSize: 16 * 1024,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const type = (res.headers["content-type"] ?? "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        const encoding = res.headers["content-encoding"] ?? "identity";
        if (
          [301, 302, 303, 307, 308].includes(status) &&
          res.headers.location
        ) {
          resolve({ redirect: res.headers.location });
          res.destroy();
          return;
        }
        if (
          ![200, 206].includes(status) ||
          encoding !== "identity" ||
          ![
            "text/html",
            "text/plain",
            "application/json",
            "application/xhtml+xml",
          ].includes(type)
        ) {
          resolve(null);
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        const finish = () => {
          resolve({
            text: Buffer.concat(chunks).toString("utf8"),
            html: type.includes("html"),
          });
          res.destroy();
        };
        res.on("data", (chunk: Buffer) => {
          const part = chunk.subarray(0, MAX_BYTES - length);
          chunks.push(part);
          length += part.length;
          if (length === MAX_BYTES) finish();
        });
        res.once("end", finish);
        res.once("aborted", () => resolve(null));
        res.once("error", () => resolve(null));
      },
    );
    req.on("error", () => resolve(null));
    req.end();
  });
};
