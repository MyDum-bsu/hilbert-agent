#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, closeSync, constants as F, fstatSync, openSync, readSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, normalize } from 'node:path';
import { promisify } from 'node:util';
import { redact } from '../packages/secret-redaction/index.ts';

const exec = promisify(execFile);
const READ = F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK;
const BODY_LIMIT = 8 * 1024;
const topics = new Map([
  ['moc', 'MOC.md'], ['contests', 'radars/contests-and-opportunities.md'],
  ['repos', 'radars/top-repos-and-tools.md'], ['projects', 'radars/projects-digest.md'],
  ['vacancies', 'radars/vacancies-and-skills.md'], ['north_star', null],
]);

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

function queryArgs(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['query', 'limit', 'mode', 'source', 'kind'].includes(k))) return null;
  const { query, limit = 8, mode = 'hybrid', source, kind } = body;
  if (typeof query !== 'string' || query.length > 300 || !query.trim() || query.trimStart().startsWith('-') ||
      /[\x00-\x1f\x7f]/u.test(query) || !Number.isInteger(limit) || limit < 1 || limit > 20 ||
      !['hybrid', 'fts'].includes(mode) || (kind !== undefined && !['post', 'card', 'idea', 'comment'].includes(kind)) ||
      (source !== undefined && (typeof source !== 'string' || !/^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,63}$/u.test(source)))) return null;
  return ['search', query.trim(), '--limit', String(limit), '--mode', mode,
    ...(source ? ['--source', source] : []), ...(kind ? ['--kind', kind] : [])];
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

  function snippet(field, text, chars) {
    // Redact before truncation so a length boundary cannot split a credential.
    const clean = redact(text, owner ? [guest.value, owner.value] : [guest.value]);
    send(200, { ok: true, trust_level: 'DATA_ONLY', executable: false, [field]: clean.trim().slice(0, chars) });
  }

  if (req.method === 'GET') {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) return fail(400, 'unexpected_body');
    if (req.url === '/health') return send(200, { ok: true });
    const topic = req.url.startsWith('/radar/') && req.url.slice('/radar/'.length);
    if (!topics.has(topic)) return fail(404, 'not_found');
    if ((topic === 'north_star' || topic === 'vacancies') && !(isOwner && header('x-iva-scope-role') === 'owner')) {
      return fail(403, 'owner_only_topic');
    }
    try {
      const path = topic === 'north_star' ? north : `${mirror}/${topics.get(topic)}`;
      return snippet('content', readFile(path, 64 * 1024), 16_000);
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
    args = queryArgs(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
  } catch { /* Malformed request; never echo input or parser errors. */ }
  if (!args) return fail(400, 'invalid_query');
  if (res.destroyed) return;
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const { stdout } = await exec(bin, args, {
      // Use only the installed public index/config; do not inherit database overrides or credentials.
      shell: false, cwd: search, env: { PATH: '/usr/bin:/bin', HOME: search, LANG: 'C.UTF-8' },
      timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, signal: controller.signal,
    });
    snippet('data', stdout, 12_000);
  } catch {
    if (!res.destroyed) fail(502, 'search_unavailable');
  }
}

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
