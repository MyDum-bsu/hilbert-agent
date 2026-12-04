import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPrefixStableWorkingMemory,
  computeSystemPrefixHash,
  OBSERVATIONS_FILENAME,
  ScopeObservationLog,
  type WorkingMemoryScope,
  type WorkingMemoryTurn,
} from "./prefix-stable-memory.ts";
import { resolveScopeVaultDir } from "./access-registry.ts";
import { scopedGuidance } from "./scoped-prompt.ts";
import { scanAndRedactInboundSecrets } from "./inbound-secret-filter.ts";

const SYSTEM_PREFIX = [
  "You are Hilbert. This static prefix is fixed for the session.",
  "Tool schemas and safety instructions belong here and must not vary by turn.",
].join("\n");

function tempRoot(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "hilbert-prefix-memory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function scopeFixture(
  root: string,
  role: "owner" | "guest_dm" | "group",
  id: string,
): WorkingMemoryScope {
  const vault = join(
    root,
    role === "owner" ? "vault" : "scopes",
    id === "owner" ? "" : id,
  );
  mkdirSync(vault, { recursive: true, mode: 0o700 });
  return { role, id, vault };
}

function turns(count: number, secretAt = -1): WorkingMemoryTurn[] {
  const secret = ["s", "k-", "testsecret", "1234567890", "abcdef"].join("");
  return Array.from({ length: count }, (_, index) => ({
    user:
      index === secretAt
        ? `please store ${secret}`
        : `user fact ${index}: alpha-${index}`,
    assistant: `assistant answer ${index}: beta-${index}`,
    toolResults: [`tool evidence ${index}`],
    at: `2026-01-01T00:${String(index % 60).padStart(2, "0")}:00.000Z`,
  }));
}

function readObservations(vault: string): string {
  try {
    return readFileSync(join(vault, OBSERVATIONS_FILENAME), "utf8");
  } catch {
    return "";
  }
}

void test("computeSystemPrefixHash is deterministic SHA-256 over exact prefix bytes", () => {
  const expected = /^[0-9a-f]{64}$/u;
  const first = computeSystemPrefixHash(SYSTEM_PREFIX);
  assert.match(first, expected);
  assert.equal(first, computeSystemPrefixHash(SYSTEM_PREFIX));
  assert.notEqual(first, computeSystemPrefixHash(`${SYSTEM_PREFIX}\n`));
  assert.equal(computeSystemPrefixHash(""), computeSystemPrefixHash(""));
});

void test("30+ turn simulation keeps the system prefix byte-identical through retrieval, secrets, and compaction", (t) => {
  const root = tempRoot(t);
  const scope = scopeFixture(root, "guest_dm", "dm-42");
  const hashes: string[] = [];
  const prefixes: string[] = [];
  let sawCompaction = false;
  for (let count = 1; count <= 34; count += 1) {
    const envelope = buildPrefixStableWorkingMemory({
      systemPrompt: SYSTEM_PREFIX,
      scope,
      turns: turns(count, 5),
      maxTurns: 10,
      recentTurns: 7,
      maxTokens: 100_000,
      runtimeBlocks: [
        { label: "retrieved_memory", text: `retrieved delta ${count}` },
        {
          label: "time_delta",
          text: `turn ${count} at 2026-01-02T00:00:${String(count).padStart(2, "0")}Z`,
        },
      ],
      constraints: ["stay inside this scope"],
    });
    hashes.push(envelope.systemPrefixHash);
    prefixes.push(envelope.systemPrompt);
    sawCompaction = sawCompaction || envelope.compactedTurnCount > 0;
    assert.equal(envelope.systemPrompt, SYSTEM_PREFIX);
    assert.ok(!envelope.systemPrompt.includes(`retrieved delta ${count}`));
    assert.ok(envelope.userEnvelope.includes(`retrieved delta ${count}`));
  }
  assert.equal(new Set(hashes).size, 1);
  assert.equal(new Set(prefixes).size, 1);
  assert.equal(hashes[0], computeSystemPrefixHash(SYSTEM_PREFIX));
  assert.ok(sawCompaction);
});

void test("compaction bounds context and preserves the verbatim recent tail", (t) => {
  const root = tempRoot(t);
  const scope = scopeFixture(root, "owner", "owner");
  const all = turns(32);
  const envelope = buildPrefixStableWorkingMemory({
    systemPrompt: SYSTEM_PREFIX,
    scope,
    turns: all,
    maxTurns: 10,
    recentTurns: 7,
    maxTokens: 100_000,
    constraints: ["owner scope constraint"],
  });
  assert.equal(envelope.verbatimRecentTurns.length, 7);
  assert.deepEqual(envelope.verbatimRecentTurns, all.slice(-7));
  assert.equal(envelope.compactedTurnCount, 25);
  assert.ok(
    envelope.userEnvelope.length < 15_000,
    `unbounded envelope: ${envelope.userEnvelope.length}`,
  );
  assert.ok(
    envelope.tokenEstimate < 4_000,
    `unbounded estimate: ${envelope.tokenEstimate}`,
  );
  assert.ok(envelope.userEnvelope.includes("owner scope constraint"));
  assert.ok(envelope.userEnvelope.includes("user fact 31"));
  assert.equal(
    envelope.userEnvelope.split("assistant answer 0: beta-0").length - 1,
    1,
  );
});

void test("repeated deterministic invocation does not duplicate compacted observations", (t) => {
  const root = tempRoot(t);
  const scope = scopeFixture(root, "guest_dm", "dm-7");
  const input = {
    systemPrompt: SYSTEM_PREFIX,
    scope,
    turns: turns(15),
    maxTurns: 8,
    recentTurns: 6,
    maxTokens: 100_000,
  } as const;
  const first = buildPrefixStableWorkingMemory(input);
  const afterFirst = readObservations(scope.vault);
  const second = buildPrefixStableWorkingMemory(input);
  const afterSecond = readObservations(scope.vault);
  assert.equal(first.compactedTurnCount, second.compactedTurnCount);
  assert.equal(afterSecond, afterFirst);
  assert.ok(afterFirst.trim().length > 0);
});

void test("empty and minimal histories are safe and do not write observation state", (t) => {
  const root = tempRoot(t);
  const scope = scopeFixture(root, "guest_dm", "dm-8");
  for (const history of [[], turns(1)] as const) {
    const envelope = buildPrefixStableWorkingMemory({
      systemPrompt: SYSTEM_PREFIX,
      scope,
      turns: history,
      maxTurns: 8,
      recentTurns: 6,
    });
    assert.equal(envelope.compactedTurnCount, 0);
    assert.deepEqual(envelope.verbatimRecentTurns, history);
    assert.equal(
      envelope.systemPrefixHash,
      computeSystemPrefixHash(SYSTEM_PREFIX),
    );
  }
  assert.equal(readObservations(scope.vault), "");
});

void test("scope isolation keeps guest A, guest B, and group observations disjoint", (t) => {
  const root = tempRoot(t);
  const guestA = scopeFixture(root, "guest_dm", "dm-101");
  const guestB = scopeFixture(root, "guest_dm", "dm-202");
  const group = scopeFixture(root, "group", "group--300");
  for (const [scope, marker] of [
    [guestA, "guest-a-private-marker"],
    [guestB, "guest-b-private-marker"],
    [group, "group-shared-marker"],
  ] as const) {
    buildPrefixStableWorkingMemory({
      systemPrompt: SYSTEM_PREFIX,
      scope,
      turns: [
        { user: `remember ${marker}`, assistant: "acknowledged" },
        ...turns(10),
      ],
      maxTurns: 8,
      recentTurns: 6,
      maxTokens: 100_000,
    });
  }
  const a = readObservations(guestA.vault);
  const b = readObservations(guestB.vault);
  const g = readObservations(group.vault);
  assert.ok(a.includes("guest-a-private-marker"));
  assert.ok(b.includes("guest-b-private-marker"));
  assert.ok(g.includes("group-shared-marker"));
  assert.ok(
    !a.includes("guest-b-private-marker") && !a.includes("group-shared-marker"),
  );
  assert.ok(
    !b.includes("guest-a-private-marker") && !b.includes("group-shared-marker"),
  );
  assert.ok(
    !g.includes("guest-a-private-marker") &&
      !g.includes("guest-b-private-marker"),
  );
  copyFileSync(
    join(guestA.vault, OBSERVATIONS_FILENAME),
    join(guestB.vault, "foreign-copy.jsonl"),
  );
  const foreignRows = readFileSync(
    join(guestB.vault, "foreign-copy.jsonl"),
    "utf8",
  );
  writeFileSync(join(guestB.vault, OBSERVATIONS_FILENAME), foreignRows, {
    mode: 0o600,
  });
  assert.throws(
    () => new ScopeObservationLog(guestB).read(),
    /scope|mismatch|isolation/iu,
  );
});

void test("secret material is scrubbed before observations.jsonl is written and file mode is 0600", (t) => {
  const root = tempRoot(t);
  const scope = scopeFixture(root, "guest_dm", "dm-77");
  const rawSecret = ["s", "k-", "livesecret", "1234567890", "abcdef"].join("");
  const probe = scanAndRedactInboundSecrets(rawSecret);
  assert.ok(probe.detected);
  buildPrefixStableWorkingMemory({
    systemPrompt: SYSTEM_PREFIX,
    scope,
    turns: [
      { user: `the leaked key is ${rawSecret}`, assistant: "rotate it now" },
      ...turns(10),
    ],
    maxTurns: 8,
    recentTurns: 6,
    maxTokens: 100_000,
  });
  const file = join(scope.vault, OBSERVATIONS_FILENAME);
  const body = readFileSync(file, "utf8");
  assert.ok(body.length > 0);
  assert.ok(!body.includes(rawSecret));
  assert.ok(body.includes("[REDACTED_SECRET]"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o600);
});

void test("observation rotation is bounded and keeps valid JSONL generations", (t) => {
  const root = tempRoot(t);
  const scope = scopeFixture(root, "owner", "owner");
  for (let count = 9; count <= 15; count += 1) {
    buildPrefixStableWorkingMemory({
      systemPrompt: SYSTEM_PREFIX,
      scope,
      turns: turns(count),
      maxTurns: 8,
      recentTurns: 6,
      maxTokens: 100_000,
      maxObservationLogBytes: 1_200,
      observationRotationGenerations: 2,
    });
  }
  const files = readdirSync(scope.vault).filter((name) =>
    name.startsWith(`${OBSERVATIONS_FILENAME}`),
  );
  assert.ok(files.length <= 3, files.join(","));
  for (const name of files) {
    const path = join(scope.vault, name);
    assert.ok(statSync(path).size <= 1_200, `${name} exceeded rotation budget`);
    for (const line of readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)) {
      const parsed = JSON.parse(line) as { schema?: string };
      assert.equal(parsed.schema, "hilbert-scope-observation/v1");
    }
  }
});

void test("scoped guidance is a byte-stable static prefix even when scoped memory files change", (t) => {
  const root = tempRoot(t);
  const ownerVault = join(root, "vault");
  const scopeVault = resolveScopeVaultDir(ownerVault, "dm-42");
  mkdirSync(scopeVault, { recursive: true });
  writeFileSync(join(scopeVault, "CORE.md"), "initial scoped goal");
  writeFileSync(join(scopeVault, "PERSONA.md"), "initial scoped persona");
  const previous = process.env.ASSISTANT_VAULT_DIR;
  process.env.ASSISTANT_VAULT_DIR = ownerVault;
  t.after(() => {
    if (previous === undefined) delete process.env.ASSISTANT_VAULT_DIR;
    else process.env.ASSISTANT_VAULT_DIR = previous;
  });
  const scope = { role: "guest_dm" as const, id: "dm-42", vault: scopeVault };
  const first = scopedGuidance(scope);
  writeFileSync(join(scopeVault, "CORE.md"), "changed scoped goal");
  writeFileSync(join(scopeVault, "PERSONA.md"), "changed scoped persona");
  const second = scopedGuidance(scope);
  assert.equal(second, first);
  assert.equal(computeSystemPrefixHash(second), computeSystemPrefixHash(first));
  assert.ok(!first.includes("initial scoped goal"));
  assert.ok(!first.includes("changed scoped goal"));
});
