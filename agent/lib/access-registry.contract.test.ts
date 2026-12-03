import assert from "node:assert/strict";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";

const moduleUrl = new URL("./access-registry.ts", import.meta.url);
type Status = "approved" | "pending" | "denied" | "revoked";
type Records = Record<string, { status: Status }>;
type Registry = { guests: Records; groups: Records; invites: object };
type Setter = (dir: string, id: string, status: Status) => unknown;
type Pending = (
  dir: string,
  id: string,
  label?: string,
) => boolean | Promise<boolean>;
type Api = {
  resolveScopeVaultDir: (base: string, id: string) => string;
  readAccessRegistry: (dir: string) => Registry;
  createInviteToken: (dir: string, label?: string) => string | Promise<string>;
  claimInviteToken: (
    dir: string,
    token: string,
    uid: string,
    label?: string,
  ) => boolean | Promise<boolean>;
  setGuestStatus: Setter;
  setGroupStatus: Setter;
  recordPendingGuest: Pending;
  recordPendingGroup: Pending;
};

async function api<K extends keyof Api>(...names: K[]): Promise<Pick<Api, K>> {
  assert.ok(
    existsSync(moduleUrl),
    "HILBERT-02 requires agent/lib/access-registry.ts",
  );
  const mod = (await import(moduleUrl.href)) as Api;
  for (const name of names) {
    assert.equal(
      typeof mod[name],
      "function",
      `access-registry.ts must export ${name}()`,
    );
  }
  return mod;
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hilbert02-registry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "owner-vault");
  const data = join(root, "data");
  mkdirSync(base);
  mkdirSync(data);
  t.mock.property(process, "env", {
    ...process.env,
    ASSISTANT_VAULT_DIR: base,
    ASSISTANT_DATA_DIR: data,
  });
  return { base, data };
}

void test("owner keeps the base vault; each guest and group gets its canonical sibling scope", async (t) => {
  const { base } = fixture(t);
  const { resolveScopeVaultDir: resolve } = await api("resolveScopeVaultDir");
  assert.equal(resolve(base, "owner"), base);
  for (const id of ["dm-71", "dm-72", "group--71", "group--72"]) {
    assert.equal(resolve(base, id), join(dirname(base), "scopes", id));
  }
});

// Invalid input must never yield a path; do not couple callers to an error message.
function refused(resolve: () => unknown, id: string) {
  let value;
  try {
    value = resolve();
  } catch {
    return;
  }
  assert.ok(
    value == null,
    `unsafe scope ${JSON.stringify(id)} resolved to ${String(value)}`,
  );
}
void test("non-owner scope IDs require strict DM-positive / group-negative syntax and cannot traverse", async (t) => {
  const { base } = fixture(t);
  const { resolveScopeVaultDir: resolve } = await api("resolveScopeVaultDir");
  for (const id of [
    "",
    "dm-0",
    "dm--1",
    "dm-+1",
    "dm-01",
    "group-0",
    "group--0",
    "group--01",
    "group-71",
    "dm-1.5",
    "dm-1e3",
    "dm-1\n",
    "group--1x",
    "../dm-1",
    "dm-1/../../owner",
    "group--1/../dm-1",
    "dm-1\\..\\owner",
    join(base, "dm-1"),
  ]) {
    refused(() => resolve(base, id), id);
  }
});
for (const target of ["scope leaf", "scopes parent"]) {
  void test(`a symlink at the ${target} cannot redirect a guest into the owner vault`, async (t) => {
    const { base } = fixture(t);
    const { resolveScopeVaultDir: resolve } = await api("resolveScopeVaultDir");
    const parent = join(dirname(base), "scopes");
    if (target === "scope leaf") {
      mkdirSync(parent);
      symlinkSync(base, join(parent, "dm-71"), "dir");
    } else {
      symlinkSync(base, parent, "dir");
    }
    refused(() => resolve(base, "dm-71"), "dm-71");
  });
}

void test("owner vault named scopes cannot contain guest or group vaults", async (t) => {
  const { base } = fixture(t);
  const { resolveScopeVaultDir: resolve } = await api("resolveScopeVaultDir");
  const owner = join(dirname(base), "scopes");
  mkdirSync(owner);
  assert.equal(resolve(owner, "owner"), owner);
  for (const id of ["dm-71", "group--71"]) refused(() => resolve(owner, id), id);
});

void test("registry symlinks and malformed files are never followed or replaced", async (t) => {
  const { base, data } = fixture(t);
  const { readAccessRegistry: read, setGuestStatus } = await import("./access-registry.ts");
  const file = join(data, "access-registry.json");
  await setGuestStatus(base, "71", "approved");
  const other = join(base, "access-registry.json");
  symlinkSync(other, file);
  assert.throws(() => read(data));
  await assert.rejects(setGuestStatus(data, "71", "revoked"));
  assert.equal(read(base).guests["71"]?.status, "approved");
  rmSync(file);
  writeFileSync(file, "{}");
  assert.throws(() => read(data));
  await assert.rejects(setGuestStatus(data, "72", "approved"));
  assert.equal(readFileSync(file, "utf8"), "{}");
});

void test("reads are synchronous and fresh; independent owner decisions persist in private JSON", async (t) => {
  const { data } = fixture(t);
  const {
    readAccessRegistry: read,
    setGuestStatus,
    setGroupStatus,
  } = await api("readAccessRegistry", "setGuestStatus", "setGroupStatus");
  for (const key of ["guests", "groups", "invites"] as const) {
    assert.ok(read(data)[key], `synchronous read must expose ${key}`);
  }
  for (const status of ["denied", "approved"] as const) {
    await setGuestStatus(data, "71", status);
    await setGroupStatus(data, "-71", status);
    assert.equal(read(data).guests["71"]?.status, status);
    assert.equal(read(data).groups["-71"]?.status, status);
  }
  const file = readdirSync(data, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => join(e.parentPath, e.name))
    .find((p) => {
      const json = JSON.parse(readFileSync(p, "utf8")) as Partial<Registry> | null;
      return json?.guests && json?.groups && json?.invites;
    });
  assert.ok(file, "registry must persist guests/groups/invites in JSON");
  const approved = readFileSync(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await setGuestStatus(data, "71", "revoked");
  assert.equal(read(data).guests["71"]?.status, "revoked");
  assert.equal(read(data).groups["-71"]?.status, "approved");
  await setGroupStatus(data, "-71", "revoked");
  assert.equal(read(data).groups["-71"]?.status, "revoked");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Replay a real previous version: no assumptions about the on-disk records.
  writeFileSync(file, approved);
  assert.equal(
    read(data).guests["71"]?.status,
    "approved",
    "must observe an independent writer",
  );
  assert.equal(read(data).groups["-71"]?.status, "approved");
});

void test("invites are strings, approve once and expire at 48 hours", async (t) => {
  const { data } = fixture(t);
  const {
    readAccessRegistry: read,
    createInviteToken: create,
    claimInviteToken: claim,
  } = await api("readAccessRegistry", "createInviteToken", "claimInviteToken");
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const early = await create(data, "Workshop");
  const late = await create(data);
  for (const token of [early, late])
    assert.match(token, /^inv_[0-9a-fA-F]{32}$/u);
  assert.notEqual(early, late);
  t.mock.timers.setTime(start + 48 * 60 * 60_000 - 1);
  assert.equal(await claim(data, early, "71", "Guest"), true);
  assert.equal(read(data).guests["71"]?.status, "approved");
  assert.equal(await claim(data, early, "72"), false);
  t.mock.timers.tick(1);
  assert.equal(await claim(data, late, "72"), false);
  assert.notEqual(read(data).guests["72"]?.status, "approved");
});

void test(
  "concurrent claims produce exactly one true and approve only its caller",
  { timeout: 15_000 },
  async (t) => {
    const { data } = fixture(t);
    const { readAccessRegistry: read, createInviteToken } = await api(
      "readAccessRegistry",
      "createInviteToken",
      "claimInviteToken",
    );
    const token = await createInviteToken(data);
    // Release independent callers together, including when the implementation uses synchronous I/O.
    const source = `import { parentPort as port, workerData as d } from 'node:worker_threads';
    const { claimInviteToken } = await import(d.url);
    port.once('message', async () => port.postMessage(await claimInviteToken(d.data, d.token, d.id)));
    port.postMessage('ready');`;
    const ids = ["81", "82", "83", "84"];
    const url = new URL(`data:text/javascript,${encodeURIComponent(source)}`);
    const workers = ids.map(
      (id) =>
        new Worker(url, {
          workerData: { url: moduleUrl.href, data, token, id },
        }),
    );
    t.after(async () => {
      await Promise.all(workers.map((w) => w.terminate()));
    });
    await Promise.all(
      workers.map(async (w) =>
        assert.equal((await once(w, "message"))[0], "ready"),
      ),
    );
    const results = Promise.all(workers.map((w) => once(w, "message")));
    workers.forEach((w) => w.postMessage("claim"));
    const outcomes = await results;
    for (const [result] of outcomes) assert.equal(typeof result, "boolean");
    const winners = ids.filter((_, i) => outcomes[i]?.[0] === true);
    assert.equal(winners.length, 1, "exactly one claim may succeed");
    const { guests } = read(data);
    assert.deepEqual(
      ids.filter((id) => guests[id]?.status === "approved"),
      winners,
    );
  },
);

void test("new requests cannot undo owner decisions or consume an invite on refusal", async (t) => {
  const { data } = fixture(t);
  const api = await import("./access-registry.ts");
  const token = await api.createInviteToken(data, "Workshop");
  for (const status of ["denied", "revoked"] as const) {
    await api.setGuestStatus(data, "71", status, "First guest");
    await api.setGroupStatus(data, "-71", status);
    assert.equal(await api.recordPendingGroup(data, "-71"), false);
    assert.equal(await api.recordPendingGuest(data, "71"), false);
    assert.equal(await api.claimInviteToken(data, token, "71"), false);
    const registry = api.readAccessRegistry(data);
    assert.equal(registry.guests["71"].status, status);
    assert.equal(registry.guests["71"].label, "First guest");
    assert.equal(registry.groups["-71"].status, status);
  }
  assert.equal(await api.claimInviteToken(data, token, "72"), true);
  assert.equal(api.readAccessRegistry(data).guests["72"].label, "Workshop");
  assert.equal(await api.recordPendingGuest(data, "72"), false);
});

void test("pending guest and group notices have independent ten-minute cooldowns", async (t) => {
  const { data } = fixture(t);
  const {
    readAccessRegistry: read,
    recordPendingGuest,
    recordPendingGroup,
  } = await api(
    "readAccessRegistry",
    "recordPendingGuest",
    "recordPendingGroup",
  );
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  for (const [elapsed, notify] of [
    [0, true],
    [599_999, false],
    [600_000, true],
    [600_001, false],
  ] as const) {
    t.mock.timers.setTime(start + elapsed);
    assert.equal(
      await recordPendingGuest(data, "71"),
      notify,
      `guest at +${elapsed} ms`,
    );
    assert.equal(
      await recordPendingGroup(data, "-71"),
      notify,
      `group at +${elapsed} ms`,
    );
    assert.equal(read(data).guests["71"]?.status, "pending");
    assert.equal(read(data).groups["-71"]?.status, "pending");
  }
});
