import { join } from "node:path";
import { openAndReadRegularTokenFile } from "../../agent/lib/owner-token-guard.ts";
export type Env = Readonly<Record<string, string | undefined>>;
export interface IO {
  env?: Env;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export function deadline(ms: number, outer?: AbortSignal): AbortSignal {
  const budget = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([outer, budget]) : budget;
}

// Limit decompressed bytes on the wire too. Content-Length is optional and
// cannot protect against chunked responses or a compressed expansion.
export async function readBounded(
  res: Response,
  maxBytes: number,
): Promise<Buffer> {
  if (
    !res.ok ||
    res.redirected ||
    !res.body ||
    Number(res.headers.get("content-length")) > maxBytes
  ) {
    await res.body?.cancel();
    throw new Error("Invalid upstream response");
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.byteLength;
    if (size > maxBytes) throw new Error("Upstream response too large");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export async function readJson(
  res: Response,
  maxBytes = 512 * 1024,
): Promise<unknown> {
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await readBounded(res, maxBytes),
    ),
  ) as unknown;
}

export function serviceUrl(raw: string) {
  const url = new URL(raw);
  const loopback =
    ["localhost", "[::1]"].includes(url.hostname) ||
    /^127\.\d+\.\d+\.\d+$/u.test(url.hostname);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  )
    throw new Error("Unsafe service URL");
  return url;
}

export function credentials(env: Env, extra: readonly string[] = []) {
  const values = Object.entries(env).flatMap(([k, v]) =>
    v && v.length >= 8 && /(?:TOKEN|KEY|BEARER|SECRET|PASSWORD|AUTH)/u.test(k)
      ? [v]
      : [],
  );
  const paths = new Set(
    Object.entries(env)
      .filter(([key]) =>
        /(?:TOKEN|PASSWORD|SECRET|CREDENTIAL|KEY)_FILE$/iu.test(key),
      )
      .map(([, path]) => path),
  );
  if (env.CREDENTIALS_DIRECTORY) {
    for (const name of ["owner.token", "public.token"])
      paths.add(join(env.CREDENTIALS_DIRECTORY, name));
  }
  for (const path of paths) {
    const file = openAndReadRegularTokenFile(path);
    if (file)
      values.push(
        ...file.rawText
          .trim()
          .split(/\r?\n/u)
          .filter((s) => s.length >= 8),
      );
  }
  return [...new Set([...extra, ...values])].filter(Boolean);
}
