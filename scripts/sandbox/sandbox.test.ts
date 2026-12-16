import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createSandboxHttpServer, HilbertSandboxEngine } from "./server.ts";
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

test("Sandbox HTTP server rejects cross-origin POST and locks live escalation without auth", async () => {
  const engine = new HilbertSandboxEngine({ mode: "mock" });
  const server = createSandboxHttpServer(engine, { allowLiveMode: false });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Cross-origin POST MUST be rejected with 403 before executing any handler
    const evilPost = await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "live" }),
    });
    assert.equal(evilPost.status, 403);
    assert.equal(engine.mode, "mock");

    // 1b. DNS rebinding / matching Host header with unlisted Origin MUST ALSO be rejected with 403
    const rebindPost = await fetch(`${base}/api/state`, {
      method: "GET",
      headers: {
        Origin: "https://attacker.example",
        Host: "attacker.example",
      },
    });
    assert.equal(rebindPost.status, 403);

    // 1c. DNS rebinding GET with unlisted Host and NO Origin header MUST ALSO be rejected with 403
    // (Use node:http request because Fetch API strips custom Host headers.)
    const rebindNoOriginStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/state",
          method: "GET",
          headers: { Host: "evil.example" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(rebindNoOriginStatus, 403);

    // 2. Local POST attempting mock -> live escalation MUST be refused with 403 when locked
    const escalate = await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "live" }),
    });
    assert.equal(escalate.status, 403);
    assert.equal(engine.mode, "mock");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(engine.sandboxDir, { recursive: true, force: true });
  }
});
