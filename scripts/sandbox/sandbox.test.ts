import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { HilbertSandboxEngine } from "./server.ts";
import { BUILTIN_SCENARIOS } from "./scenarios.ts";

test("HilbertSandboxEngine runs all 7 built-in scenarios with strict isolation and live rules", async () => {
  const engine = new HilbertSandboxEngine({ mode: "mock" });
  try {
    for (const scenario of BUILTIN_SCENARIOS) {
      const res = await engine.runScenario(scenario);
      assert.equal(
        res.passed,
        true,
        `Scenario ${scenario.id} failed: ${res.detail}`,
      );
    }

    // Verify guest rule did NOT leak to owner, and owner rule applied without em-dash
    const ownerMem = engine.getRoomMemory("owner_dm");
    const guestBobMem = engine.getRoomMemory("guest_bob");
    assert.ok(ownerMem?.rules.some((r) => r.includes("длинные тире")));
    assert.equal(ownerMem?.rules.some((r) => r.includes("в одну строку")), false);
    assert.ok(guestBobMem?.rules.some((r) => r.includes("в одну строку")));
    assert.equal(guestBobMem?.coreText.includes("БГУ"), false);
  } finally {
    rmSync(engine.sandboxDir, { recursive: true, force: true });
  }
});
