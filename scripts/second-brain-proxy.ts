#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { absolute, readFile, trustedPath } from "../src/hilbert/brain-files.ts";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redact } from "../packages/secret-redaction/index.ts";
import { extractHits, gateEvidence } from "../src/hilbert/data-only.ts";

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  RADARS,
  isRadar,
  publicHit,
  parseQueryArgs,
} from "../src/hilbert/brain-contract.ts";

export {
  parseQueryArgs,
  isValidPublicSourceSlug,
} from "../src/hilbert/brain-contract.ts";

const exec = promisify(execFile);
const BODY_LIMIT = 8 * 1024;
export const SEARCH_DEADLINE_MS = 8_000;
const MAX_TG_VAULT_CHILDREN = 4;
let activeTgVaultChildren = 0;
type Credential = { value: string; hash: Buffer };
type Config = {
  guest: Credential;
  owner: Credential | null;
  bin: string;
  mirror: string;
  search: string;
  north: string | null;
};
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid configuration or file");
}

const digest = (s: string) => createHash("sha256").update(s).digest();
function credential(path: string | undefined) {
  const value = readFile(absolute(path), 4096, true).replace(/\r?\n$/u, "");
  check(/^[A-Za-z0-9._~+/-]+=*$/u.test(value));
  return { value, hash: digest(`Bearer ${value}`) };
}

function searchSecrets(owner: Credential | null, guest: Credential) {
  return owner ? [guest.value, owner.value] : [guest.value];
}

function structuredSearchData(
  stdout: string,
  limit: number,
  secrets: string[],
) {
  const parsed: unknown = JSON.parse(stdout);
  const hits = extractHits(parsed, { limit, kind: "post" }, secrets);
  return { count: hits.length, hits };
}

function ftsFallbackArgs(args: string[]) {
  const copy = [...args];
  const mode = copy.indexOf("--mode");
  if (mode !== -1 && copy[mode + 1] === "hybrid") copy[mode + 1] = "fts";
  return copy;
}

async function serve(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
) {
  function send(status: number, payload: unknown) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Connection: "close",
    });
    res.end(JSON.stringify(payload));
  }
  const fail = (status: number, error: string) =>
    send(status, { ok: false, error });
  const header = (name: string) =>
    req.headersDistinct[name]?.length === 1
      ? req.headersDistinct[name][0]
      : undefined;
  const { guest, owner, bin, mirror, search, north } = config;
  const hash = digest(header("authorization") ?? "");
  const isGuest = timingSafeEqual(hash, guest.hash);
  const isOwner = owner !== null && timingSafeEqual(hash, owner.hash);
  if (!isGuest && !isOwner) return fail(401, "unauthorized");
  const isOwnerScope = isOwner && header("x-iva-scope-role") === "owner";

  function snippet(text: string, chars: number) {
    // Redact before truncation so a length boundary cannot split a credential.
    const secretless = redact(
      text,
      owner ? [guest.value, owner.value] : [guest.value],
    ).trim();
    const clean = gateEvidence(secretless, chars);
    if (clean === null) return fail(422, "unsafe_content");
    send(200, {
      ok: true,
      trust_level: "DATA_ONLY",
      executable: false,
      content: clean,
    });
  }

  if (req.method === "GET") {
    if (
      req.headers["transfer-encoding"] ||
      Number(req.headers["content-length"] ?? 0) !== 0
    )
      return fail(400, "unexpected_body");
    if (req.url === "/health") return send(200, { ok: true });
    const topic =
      req.url?.startsWith("/radar/") && req.url.slice("/radar/".length);
    if (!isRadar(topic)) return fail(404, "not_found");
    if (!isOwnerScope) return fail(403, "owner_only_endpoint");
    try {
      const path =
        topic === "north_star" ? north : `${mirror}/${RADARS[topic]}`;
      check(path);
      if (path.endsWith(".json")) {
        const raw = readFile(path, 256 * 1024);
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== "object" || !publicHit(value))
          return fail(422, "unsafe_content");
        return snippet(raw, 256 * 1024);
      }
      return snippet(readFile(path, 64 * 1024), 16_000);
    } catch {
      return fail(404, "not_found");
    }
  }

  if (req.method !== "POST" || req.url !== "/query")
    return fail(404, "not_found");
  if (
    !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(
      header("content-type") ?? "",
    ) ||
    req.headers["content-encoding"]
  ) {
    return fail(415, "expected_json");
  }
  if (Number(req.headers["content-length"]) > BODY_LIMIT)
    return fail(413, "too_large");
  let args;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) return fail(400, "invalid_query");
      size += chunk.length;
      if (size > BODY_LIMIT) return fail(413, "too_large");
      chunks.push(chunk);
    }
    args = parseQueryArgs(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      ),
      { allowPublicFilters: isOwnerScope },
    );
  } catch {
    /* Malformed request; never echo input or parser errors. */
  }
  if (!args) return fail(400, "invalid_query");
  const parsedModeIndex = args.indexOf("--mode");
  if (!isOwnerScope && args[parsedModeIndex + 1] !== "fts")
    return fail(400, "invalid_query");
  if (res.destroyed) return;
  if (activeTgVaultChildren >= MAX_TG_VAULT_CHILDREN)
    return fail(429, "too_many_requests");
  activeTgVaultChildren += 1;
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const deadline = Date.now() + SEARCH_DEADLINE_MS;
    const runSearch = async (argv: string[]) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("search deadline exhausted");
      return exec(bin, argv, {
        // Use only the installed public index/config; do not inherit database overrides or credentials.
        shell: false,
        cwd: search,
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: search,
          LANG: "C.UTF-8",
        },
        timeout: remaining,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        signal: controller.signal,
      });
    };
    let stdout;
    try {
      ({ stdout } = await runSearch(args));
    } catch (error) {
      const modeIndex = args.indexOf("--mode");
      if (args[modeIndex + 1] !== "hybrid") throw error;
      ({ stdout } = await runSearch(ftsFallbackArgs(args)));
    }
    const limitIndex = args.indexOf("--limit");
    const limit = Number(args[limitIndex + 1]);
    const data = structuredSearchData(
      stdout,
      limit,
      searchSecrets(owner, guest),
    );
    send(200, {
      ok: true,
      trust_level: "DATA_ONLY",
      executable: false,
      hits: data.hits,
      data,
    });
  } catch {
    if (!res.destroyed) fail(502, "search_unavailable");
  } finally {
    activeTgVaultChildren -= 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  try {
    const env = process.env;
    const port = env.SECOND_BRAIN_PROXY_PORT ?? "8739";
    check(port === "8739" || port === "0");
    const guest = credential(env.SECOND_BRAIN_PROXY_TOKEN_FILE);
    const owner =
      env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE === undefined
        ? null
        : credential(env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE);
    check(!owner || !timingSafeEqual(owner.hash, guest.hash));
    const mirror = trustedPath(env.SECOND_BRAIN_DIR, true);
    const search =
      env.SECOND_BRAIN_SEARCH_DIR === undefined
        ? mirror
        : trustedPath(env.SECOND_BRAIN_SEARCH_DIR, true);
    const config = {
      guest,
      owner,
      bin: trustedPath(env.SECOND_BRAIN_BIN),
      mirror,
      search,
      north: owner ? absolute(env.NORTH_STAR_FILE) : null,
    };
    const server = createServer(
      { maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5_000 },
      (req, res) => {
        serve(req, res, config).catch(() => res.destroy());
      },
    );
    server.maxRequestsPerSocket = 1;
    // Absolute deadline, including partial headers, slow bodies and stalled readers.
    server.on("connection", (socket) => {
      const timer = setTimeout(() => socket.destroy(), 12_000).unref();
      socket.once("close", () => clearTimeout(timer));
    });
    server.on("error", () => {
      console.error("Proxy listener failed");
      process.exitCode = 1;
    });
    server.listen(Number(port), "127.0.0.1", () => {
      const address = server.address();
      check(address && typeof address === "object");
      console.log(`http://127.0.0.1:${address.port}`);
    });
  } catch {
    console.error("Invalid Second Brain proxy configuration");
    process.exitCode = 1;
  }
