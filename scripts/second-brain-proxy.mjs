#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, closeSync, constants as F, fstatSync, openSync, readSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { redact } from '../packages/secret-redaction/index.ts';
import { sanitizeNonOwnerOutput } from '../agent/lib/output-privacy-guard.ts';
import { sanitizeInbound } from '../agent/lib/security-gate.ts';

const exec = promisify(execFile);
const READ = F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK;
const BODY_LIMIT = 8 * 1024;
const SEARCH_DEADLINE_MS = 5_000;
const SEARCH_DATA_BYTES = 12_000;
const MAX_TG_VAULT_CHILDREN = 4;
const MAX_HIT_STRING_CHARS = 1_000;
const MAX_HIT_OBJECT_FIELDS = 16;
const MAX_HIT_ARRAY_ITEMS = 8;
const MAX_HIT_DEPTH = 4;
let activeTgVaultChildren = 0;
const topics = new Map([
  ['moc', 'MOC.md'], ['contests', 'radars/contests-and-opportunities.md'],
  ['repos', 'radars/top-repos-and-tools.md'], ['projects', 'radars/projects-digest.md'],
  ['vacancies', 'radars/vacancies-and-skills.md'], ['morning-brief', 'radars/morning-brief.json'], ['north_star', null],
  ['shad_index', 'shad/INDEX.md'],
  ['shad_open_index', 'shad-open/INDEX.md'],
  ['shad_syllabus', 'shad-open/shad-courses-syllabus.md'],
  ['consensus_rlvr', 'consensus/rlvr-and-post-training.md'],
  ['consensus_agents', 'consensus/agent-memory-and-harnesses.md'],
  ['consensus_infra', 'consensus/llm-inference-and-gpu.md'],
  ['consensus_math', 'consensus/math-and-optimization.md'],
]);
const PUBLIC_CORPORA = new Set([
  'AI',
  'shad_video',
  'shad_open_repo',
  'yandex_handbook',
  'shad_syllabus',
]);
const VALID_QUERY_MODES = new Set(['hybrid', 'fts']);
const BASE_QUERY_KEYS = new Set(['query', 'limit', 'mode', 'kind', 'days']);
const OWNER_QUERY_KEYS = new Set(['query', 'limit', 'mode', 'kind', 'days', 'source', 'corpus']);

function check(condition) {
  if (!condition) throw new Error('Invalid configuration or file');
}

function absolute(path) {
  check(typeof path === 'string' && isAbsolute(path) && path === normalize(path) && !path.endsWith('/'));
  return path;
}

// Linux openat equivalent: pin each parent while opening the next component.
// O_NOFOLLOW on the leaf alone would allow a replaced radars/ to escape.
function openPath(path, flags, directoryCheck = () => {}) {
  const parts = absolute(path).slice(1).split('/');
  let parent = openSync('/', READ | F.O_DIRECTORY);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = openSync(`/proc/self/fd/${parent}/${part}`, READ | F.O_DIRECTORY);
      closeSync(parent);
      parent = next;
      directoryCheck(fstatSync(parent));
    }
    return openSync(`/proc/self/fd/${parent}/${parts.at(-1)}`, READ | flags);
  } finally {
    closeSync(parent);
  }
}

function readFile(path, max, credential = false) {
  const fd = openPath(path, 0);
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.nlink === 1);
    if (credential) check(st.uid === process.geteuid() && (st.mode & 0o7777) === 0o600 && st.size <= max);
    const buf = Buffer.alloc(max + 1);
    let used = 0;
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null);
      if (!n) break;
      used += n;
    }
    if (credential) check(used <= max);
    return buf.toString('utf8', 0, Math.min(max, used));
  } finally {
    closeSync(fd);
  }
}

const digest = (s) => createHash('sha256').update(s).digest();
function credential(path) {
  const value = readFile(path, 4096, true).replace(/\r?\n$/u, '');
  check(/^[A-Za-z0-9._~+/-]+=*$/u.test(value));
  return { value, hash: digest(`Bearer ${value}`) };
}

// The executable and index location come from the installation, never HTTP.
function trustedPath(path, directory = false) {
  const trustedOwner = (st) => st.uid === 0 || st.uid === process.geteuid();
  let privateTree = false;
  const fd = openPath(path, directory ? F.O_DIRECTORY : 0, (st) => {
    check(trustedOwner(st) && (privateTree || !(st.mode & 0o022) || (st.mode & 0o1000)));
    // A 0700 installation root also protects its descendants from traversal.
    if (!(st.mode & 0o011)) privateTree = true;
  });
  try {
    const st = fstatSync(fd);
    check(trustedOwner(st));
    if (directory) check(st.isDirectory() && (privateTree || !(st.mode & 0o022)));
    else check(st.isFile() && !(st.mode & 0o6022));
    accessSync(`/proc/self/fd/${fd}`, F.X_OK);
    return path;
  } finally {
    closeSync(fd);
  }
}

function searchSecrets(owner, guest) {
  return owner ? [guest.value, owner.value] : [guest.value];
}

function cleanHitText(text, secrets) {
  // Redact before any length bound so a boundary cannot split a credential. The
  // web surface preserves ordinary multilingual corpus text while still giving
  // a blocking verdict, and the proxy fails that field closed explicitly.
  const secretless = redact(text, secrets).trim();
  const internalless = sanitizeNonOwnerOutput(secretless).text;
  const gated = sanitizeInbound(internalless, MAX_HIT_STRING_CHARS, { surface: 'web' });
  return gated.blocked ? '[BLOCKED_UNTRUSTED_SNIPPET]' : gated.text;
}

function cleanHitValue(value, secrets, depth = 0) {
  if (typeof value === 'string') return cleanHitText(value, secrets);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean' || value === null) return value;
  if (depth >= MAX_HIT_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_HIT_ARRAY_ITEMS)
      .map(item => cleanHitValue(item, secrets, depth + 1))
      .filter(item => item !== undefined);
  }
  if (value !== null && typeof value === 'object') {
    const clean = {};
    for (const [key, item] of Object.entries(value).slice(0, MAX_HIT_OBJECT_FIELDS)) {
      if (key === '__proto__' || key.length > 80) continue;
      // Keys are untrusted hit fields too: keep only keys that survive the
      // same redaction/sanitization pass unchanged, then bound their shape.
      if (cleanHitText(key, secrets) !== key || !/^[A-Za-z0-9_.-]+$/u.test(key)) continue;
      const cleaned = cleanHitValue(item, secrets, depth + 1);
      if (cleaned !== undefined) clean[key] = cleaned;
    }
    return clean;
  }
  return undefined;
}

function boundedSearchHits(rawHits, limit, secrets) {
  const hits = [];
  // Measure the exact object returned to callers. An oversized hit is dropped
  // as a unit; JSON is never cut in the middle or allowed to cross the client budget.
  for (const rawHit of rawHits) {
    if (hits.length >= limit) break;
    if (rawHit === null || typeof rawHit !== 'object' || Array.isArray(rawHit)) continue;
    const clean = cleanHitValue(rawHit, secrets);
    if (clean === null || typeof clean !== 'object' || Array.isArray(clean)) continue;
    const candidate = [...hits, clean];
    if (Buffer.byteLength(JSON.stringify({ count: candidate.length, hits: candidate }), 'utf8') > SEARCH_DATA_BYTES) continue;
    hits.push(clean);
  }
  return hits;
}

function structuredSearchData(stdout, limit, secrets) {
  const parsed = JSON.parse(stdout);
  const rawHits = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.hits)
      ? parsed.hits
      : [];
  const hits = boundedSearchHits(rawHits, limit, secrets);
  return { count: hits.length, hits };
}

function ftsFallbackArgs(args) {
  const copy = [...args];
  const mode = copy.indexOf('--mode');
  if (mode !== -1 && copy[mode + 1] === 'hybrid') copy[mode + 1] = 'fts';
  return copy;
}

function hasControlChars(s) {
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isValidPublicSourceSlug(s) {
  return (
    typeof s === 'string' &&
    /^[A-Za-z0-9_./-]{1,96}$/u.test(s) &&
    !s.includes('..') &&
    !s.startsWith('/') &&
    !s.endsWith('/') &&
    !s.includes('//') &&
    !s.startsWith('-') &&
    !/^peer_/iu.test(s)
  );
}

function isValidQueryText(query) {
  return (
    typeof query === 'string' &&
    query.length <= 300 &&
    query.trim().length > 0 &&
    !query.trimStart().startsWith('-') &&
    !hasControlChars(query)
  );
}

function isValidIntInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function isValidQueryBodyObject(body, allowedKeys) {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body).every((k) => allowedKeys.has(k))
  );
}

function parseBaseQueryArgv(body) {
  const { query, limit = 8, mode = 'fts', kind = 'post', days } = body;
  if (!isValidQueryText(query) || !isValidIntInRange(limit, 1, 20)) return null;
  if (!VALID_QUERY_MODES.has(mode) || kind !== 'post') return null;
  if (days !== undefined && !isValidIntInRange(days, 1, 365)) return null;
  const argv = ['search', query.trim(), '--limit', String(limit), '--mode', mode, '--kind', 'post'];
  if (days !== undefined) argv.push('--days', String(days));
  return argv;
}

function parseOptionalPublicFilters(body) {
  const { source, corpus } = body;
  if (source !== undefined && !isValidPublicSourceSlug(source)) return null;
  if (corpus !== undefined && !PUBLIC_CORPORA.has(corpus)) return null;
  const args = [];
  if (source !== undefined) args.push('--source', source);
  if (corpus !== undefined) args.push('--corpus', corpus);
  return args;
}

export function parseQueryArgs(body, options) {
  const allowFilters = options?.allowPublicFilters === true;
  const allowedKeys = allowFilters ? OWNER_QUERY_KEYS : BASE_QUERY_KEYS;
  if (!isValidQueryBodyObject(body, allowedKeys)) return null;
  const baseArgv = parseBaseQueryArgv(body);
  if (baseArgv === null) return null;
  if (!allowFilters) return baseArgv;
  const filterArgs = parseOptionalPublicFilters(body);
  return filterArgs === null ? null : [...baseArgv, ...filterArgs];
}

async function serve(req, res, config) {
  function send(status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(JSON.stringify(payload));
  }
  const fail = (status, error) => send(status, { ok: false, error });
  const header = (name) => req.headersDistinct[name]?.length === 1 ? req.headersDistinct[name][0] : undefined;
  const { guest, owner, bin, mirror, search, north } = config;
  const hash = digest(header('authorization') ?? '');
  const isGuest = timingSafeEqual(hash, guest.hash);
  const isOwner = owner !== null && timingSafeEqual(hash, owner.hash);
  if (!isGuest && !isOwner) return fail(401, 'unauthorized');
  const isOwnerScope = isOwner && header('x-iva-scope-role') === 'owner';

  function snippet(text, chars) {
    // Redact before truncation so a length boundary cannot split a credential.
    const secretless = redact(text, owner ? [guest.value, owner.value] : [guest.value]).trim();
    const clean = secretless.slice(0, chars);
    send(200, { ok: true, trust_level: 'DATA_ONLY', executable: false, content: clean });
  }

  if (req.method === 'GET') {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) return fail(400, 'unexpected_body');
    if (req.url === '/health') return send(200, { ok: true });
    const topic = req.url.startsWith('/radar/') && req.url.slice('/radar/'.length);
    if (!topics.has(topic)) return fail(404, 'not_found');
    if (!isOwnerScope) return fail(403, 'owner_only_endpoint');
    try {
      const path = topic === 'north_star' ? north : `${mirror}/${topics.get(topic)}`;
      return snippet(readFile(path, 64 * 1024), 16_000);
    } catch {
      return fail(404, 'not_found');
    }
  }

  if (req.method !== 'POST' || req.url !== '/query') return fail(404, 'not_found');
  if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(header('content-type') ?? '') || req.headers['content-encoding']) {
    return fail(415, 'expected_json');
  }
  if (Number(req.headers['content-length']) > BODY_LIMIT) return fail(413, 'too_large');
  let args;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > BODY_LIMIT) return fail(413, 'too_large');
      chunks.push(chunk);
    }
    args = parseQueryArgs(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
      { allowPublicFilters: isOwnerScope },
    );
  } catch { /* Malformed request; never echo input or parser errors. */ }
  if (!args) return fail(400, 'invalid_query');
  if (res.destroyed) return;
  if (activeTgVaultChildren >= MAX_TG_VAULT_CHILDREN) return fail(429, 'too_many_requests');
  activeTgVaultChildren += 1;
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const deadline = Date.now() + SEARCH_DEADLINE_MS;
    const runSearch = async (argv) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('search deadline exhausted');
      return exec(bin, argv, {
        // Use only the installed public index/config; do not inherit database overrides or credentials.
        shell: false, cwd: search, env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: search, LANG: 'C.UTF-8' },
        timeout: remaining, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, signal: controller.signal,
      });
    };
    let stdout;
    try {
      ({ stdout } = await runSearch(args));
    } catch (error) {
      const modeIndex = args.indexOf('--mode');
      if (args[modeIndex + 1] !== 'hybrid') throw error;
      ({ stdout } = await runSearch(ftsFallbackArgs(args)));
    }
    const limitIndex = args.indexOf('--limit');
    const limit = Number(args[limitIndex + 1]);
    const data = structuredSearchData(stdout, limit, searchSecrets(owner, guest));
    send(200, {
      ok: true,
      trust_level: 'DATA_ONLY',
      executable: false,
      hits: data.hits,
      data,
    });
  } catch {
    if (!res.destroyed) fail(502, 'search_unavailable');
  } finally {
    activeTgVaultChildren -= 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
try {
  const env = process.env;
  const port = env.SECOND_BRAIN_PROXY_PORT ?? '8739';
  check(port === '8739' || port === '0');
  const guest = credential(env.SECOND_BRAIN_PROXY_TOKEN_FILE);
  const owner = env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE === undefined ? null : credential(env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE);
  check(!owner || !timingSafeEqual(owner.hash, guest.hash));
  const mirror = trustedPath(env.SECOND_BRAIN_DIR, true);
  const search = env.SECOND_BRAIN_SEARCH_DIR === undefined ? mirror : trustedPath(env.SECOND_BRAIN_SEARCH_DIR, true);
  const config = { guest, owner, bin: trustedPath(env.SECOND_BRAIN_BIN), mirror, search,
    north: owner ? absolute(env.NORTH_STAR_FILE) : null };
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    serve(req, res, config).catch(() => res.destroy());
  });
  server.maxRequestsPerSocket = 1;
  // Absolute deadline, including partial headers, slow bodies and stalled readers.
  server.on('connection', socket => {
    const timer = setTimeout(() => socket.destroy(), 12_000).unref();
    socket.once('close', () => clearTimeout(timer));
  });
  server.on('error', () => { console.error('Proxy listener failed'); process.exitCode = 1; });
  server.listen(Number(port), '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`));
} catch {
  console.error('Invalid Second Brain proxy configuration');
  process.exitCode = 1;
}
