import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const ownerHome = "/" + "home" + "/" + "mydum";
const executable = fileURLToPath(new URL("./second-brain-proxy.mjs", import.meta.url));
const guest = "fixture-public-bearer";
const owner = "fixture-owner-bearer";
const publicFiles = {
  moc: "MOC.md",
  contests: "radars/contests-and-opportunities.md",
  repos: "radars/top-repos-and-tools.md",
  projects: "radars/projects-digest.md",
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "iva-brain-proxy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mirror = join(root, "mirror");
  mkdirSync(join(mirror, "radars"), { recursive: true });
  for (const [topic, file] of Object.entries(publicFiles)) {
    writeFileSync(join(mirror, file), `public page: ${topic}\n`);
  }
  const north = join(root, "NORTH_STAR.md");
  writeFileSync(north, "private page: north_star\n");
  writeFileSync(join(mirror, "radars/vacancies-and-skills.md"), "private page: vacancies\n");
  const tokenFile = join(root, "public.token");
  const ownerFile = join(root, "owner.token");
  writeFileSync(tokenFile, `${guest}\n`, { mode: 0o600 });
  writeFileSync(ownerFile, `${owner}\n`, { mode: 0o600 });

  const bin = join(root, "test installation", "tg-vault");
  const log = join(root, "argv.jsonl");
  writeFileSync(log, "");
  mkdirSync(join(root, "test installation"));
  writeFileSync(bin, `#!${process.execPath}\n` +
    `const argv = process.argv.slice(2);\n` +
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');\n` +
    `if (argv[0] !== 'search') process.exit(64);\n` +
    `console.log(JSON.stringify({count: 1, hits: [{title: 'public search hit'}]}));\n`,
    { mode: 0o700 });
  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((s) => JSON.parse(s) as unknown);
  return { root, mirror, north, tokenFile, ownerFile, bin, calls };
}

// Deployment binds 127.0.0.1:8739. Tests request port 0 and discover the actual
// port from the post-listen stdout URL; never probe or occupy a deployment port.
function proxyOptions(f: ReturnType<typeof fixture>, overrides: NodeJS.ProcessEnv) {
  return {
    cwd: f.root,
    env: {
      HOME: f.root, PATH: f.root, SECOND_BRAIN_PROXY_PORT: "0",
      SECOND_BRAIN_PROXY_TOKEN_FILE: f.tokenFile, SECOND_BRAIN_BIN: f.bin,
      SECOND_BRAIN_DIR: f.mirror, NORTH_STAR_FILE: f.north, ...overrides,
    },
  };
}

async function start(t: TestContext, f: ReturnType<typeof fixture>, overrides: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [executable], {
    ...proxyOptions(f, overrides), stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s: string) => { stderr += s; });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject).once("close", resolve);
  });
  t.after(async () => { child.kill("SIGKILL"); await closed; });
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise<number>((resolve) => lines.on("line", (s) => {
    const match = /\bhttp:\/\/127\.0\.0\.1:(\d+)\b/u.exec(s);
    if (match && Number(match[1]) > 0) resolve(Number(match[1]));
  }));
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    return await Promise.race([ready, closed.then((code) => {
      assert.fail(`proxy terminated (code ${code}) before loopback readiness: ${stderr}`);
    })]);
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

// Raw paths matter: fetch/URL normalizes dot segments before sending a request.
function http(port: number, method: string, path: string, token?: string, role?: string, json?: unknown, hostname = "127.0.0.1") {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ hostname, port, method, path, signal: AbortSignal.timeout(3_000), headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(role && { "X-Iva-Scope-Role": role }),
      ...(json !== undefined && { "Content-Type": "application/json" }),
    } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (s: string) => { text += s; });
      res.on("error", reject).on("end", () => resolve({ status: res.statusCode!, text }));
    });
    req.on("error", reject).end(JSON.stringify(json));
  });
}

type Reply = Awaited<ReturnType<typeof http>>;
const payload = (res: Reply) => JSON.parse(res.text) as Record<string, unknown>;

function snippet(res: Reply, field: "data" | "content") {
  assert.equal(res.status, 200);
  const body = payload(res);
  assert.equal(body.ok, true);
  assert.equal(body.trust_level, "DATA_ONLY");
  assert.equal(body.executable, false);
  const text = body[field];
  assert.ok(typeof text === "string");
  return text.trim();
}

function denied(res: Reply, ...statuses: number[]) {
  assert.ok(statuses.includes(res.status), `expected ${statuses.join("/")}, got ${res.status}`);
  assert.doesNotMatch(res.text, /private page:|public page:|public search hit|fixture-(?:owner|public)-bearer/u);
}

function ownerOnly(res: Reply) {
  denied(res, 403);
  assert.equal(payload(res).error, "owner_only_endpoint");
}

await test("Second Brain proxy HTTP contract", async (t) => {
  assert.ok(existsSync(executable), "missing expected executable: scripts/second-brain-proxy.mjs");

  await t.test("health, search and radar require a valid bearer even on localhost", async (t) => {
    const f = fixture(t);
    const port = await start(t, f); // Optional owner credential deliberately absent.
    assert.ok(port, "public service must start without an owner credential");
    if (process.platform === "linux") {
      // Linux routes 127/8 locally. A wildcard bind would answer here too.
      await assert.rejects(http(port, "GET", "/health", undefined, undefined, undefined, "127.0.0.2"), { code: "ECONNREFUSED" });
    }
    for (const token of [undefined, "wrong-bearer"]) {
      denied(await http(port, "GET", "/health", token), 401);
      denied(await http(port, "POST", "/query", token, "owner", { query: "notes" }), 401);
      denied(await http(port, "GET", "/radar/moc", token), 401);
      denied(await http(port, "GET", "/radar/north_star", token, "owner"), 401);
    }
    const health = await http(port, "GET", "/health", guest);
    assert.equal(health.status, 200);
    assert.equal(payload(health).ok, true);
    for (const topic of Object.keys(publicFiles)) {
      for (const role of [undefined, "guest_dm", "group", "owner"]) {
        ownerOnly(await http(port, "GET", `/radar/${topic}`, guest, role));
      }
    }
    for (const topic of ["north_star", "vacancies"]) {
      ownerOnly(await http(port, "GET", `/radar/${topic}`, guest, "owner"));
    }
    assert.deepEqual(f.calls(), [], "health, radar and rejected queries must not execute tg-vault");
  });

  await t.test("query executes only the installed tg-vault search with literal arguments", async (t) => {
    const f = fixture(t);
    const port = await start(t, f);
    assert.ok(port);
    const query = "garden 'notes' & $HOME";
    const hit = await http(port, "POST", "/query", guest, undefined, { query, limit: 4, mode: "fts", kind: "post" });
    assert.match(snippet(hit, "data"), /public search hit/u);
    const defaults = await http(port, "POST", "/query", guest, undefined, { query: "public notes" });
    assert.match(snippet(defaults, "data"), /public search hit/u);
    for (const invalid of [
      { query: " " }, { query: "x".repeat(301) }, { command: "sync", args: [] },
      { query: "notes", source: "owner-project" }, { query: "notes", kind: "card" },
      { query: "notes", kind: "idea" }, { query: "notes", kind: "comment" },
    ]) {
      denied(await http(port, "POST", "/query", guest, undefined, invalid), 400, 422);
    }
    for (const [method, path] of [["GET", "/query"], ["POST", "/health"], ["PUT", "/radar/moc"], ["POST", "/sync"], ["GET", "/"]]) {
      denied(await http(port, method, path, guest), 404, 405);
    }
    assert.deepEqual(f.calls(), [
      ["search", query, "--limit", "4", "--mode", "fts", "--kind", "post"],
      ["search", "public notes", "--limit", "8", "--mode", "hybrid", "--kind", "post"],
    ]);
    assert.equal(readFileSync(join(f.mirror, publicFiles.moc), "utf8"), "public page: moc\n");
  });

  await t.test("query redacts internal hostnames, owner projects and local paths before responding", async (t) => {
    const f = fixture(t);
    writeFileSync(f.bin, `#!${process.execPath}
console.log('cloud-worker Darkfactory MOC.md ${ownerHome}/darkfactory-hub/NORTH_STAR.md public search hit');
`);
    const port = await start(t, f);
    assert.ok(port);
    const hit = await http(port, "POST", "/query", guest, undefined, { query: "notes" });
    const text = snippet(hit, "data");
    for (const forbidden of ["cloud-worker", "Darkfactory", "MOC.md", ownerHome, "NORTH_STAR.md"]) {
      assert.ok(!text.includes(forbidden), `${forbidden} leaked in ${text}`);
    }
    assert.match(text, /\[redacted-internal\]/u);
    assert.match(text, /public search hit/u);
  });

  await t.test("query uses the public search cwd and HOME independently of owner radar pages", async (t) => {
    const f = fixture(t);
    const search = join(f.root, "public");
    mkdirSync(search);
    writeFileSync(f.bin, `#!${process.execPath}\nconsole.log(JSON.stringify([process.cwd() === ${JSON.stringify(search)}, process.env.HOME === ${JSON.stringify(search)}]));\n`);
    const port = await start(t, f, { SECOND_BRAIN_SEARCH_DIR: search, SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE: f.ownerFile });
    assert.ok(port);
    assert.equal(snippet(await http(port, "GET", "/radar/vacancies", owner, "owner"), "content"), "private page: vacancies");
    const hit = await http(port, "POST", "/query", guest, undefined, { query: "notes" });
    assert.deepEqual(JSON.parse(snippet(hit, "data")), [true, true]);
  });

  await t.test("private radar access requires an owner credential, not just an owner header", async (t) => {
    const f = fixture(t);
    const port = await start(t, f, { SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE: f.ownerFile });
    assert.ok(port);
    for (const topic of ["north_star", "vacancies"]) {
      const path = `/radar/${topic}`;
      for (const role of [undefined, "guest_dm", "group", "owner"]) {
        ownerOnly(await http(port, "GET", path, guest, role));
      }
      ownerOnly(await http(port, "GET", path, owner));
      assert.equal(snippet(await http(port, "GET", path, owner, "owner"), "content"), `private page: ${topic}`);
    }
    for (const path of ["/radar/unknown", "/radar/../NORTH_STAR.md", "/radar/%2e%2e%2fowner.token", "/radar/radars%2fvacancies-and-skills.md"]) {
      denied(await http(port, "GET", path, guest, "owner"), 400, 403, 404);
    }
    unlinkSync(join(f.mirror, publicFiles.moc));
    symlinkSync(f.north, join(f.mirror, publicFiles.moc));
    denied(await http(port, "GET", "/radar/moc", guest), 400, 403, 404);
    assert.deepEqual(f.calls(), []);
  });

  for (const bad of ["shared bearer", "group-readable owner file", "group-readable public file"]) {
    await t.test(`rejects ${bad} before listening`, (t) => {
      const f = fixture(t);
      if (bad === "shared bearer") writeFileSync(f.ownerFile, `${guest}\n`);
      else chmodSync(bad === "group-readable owner file" ? f.ownerFile : f.tokenFile, 0o640);
      // Observe even a transient listen attempt that never prints a readiness URL.
      const observeListen = `import { tracingChannel } from 'node:diagnostics_channel';
        tracingChannel('net.server.listen').asyncStart.subscribe(() => console.log('listen attempted'));`;
      const child = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(observeListen)}`, executable], {
        ...proxyOptions(f, { SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE: f.ownerFile }),
        encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL",
      });
      assert.ifError(child.error);
      assert.equal(child.signal, null);
      assert.equal(child.status, 1, child.stderr);
      assert.equal(child.stderr.trim(), "Invalid Second Brain proxy configuration");
      assert.equal(child.stdout, "", "invalid credentials must produce neither a listener nor a readiness URL");
      assert.deepEqual(f.calls(), []);
    });
  }
});
