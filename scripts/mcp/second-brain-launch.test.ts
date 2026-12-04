import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSuperbotDispatcher } from "./superbot-tools.ts";
import { resolveAntigravityMcpServers } from "../../agent/provider.ts";

const query = "query_second_brain";
const radar = "read_second_brain_radar";
const proxy = "https://shared-brain.invalid";

for (const role of ["guest_dm", "group"] as const) {
  for (const flag of ["1", "0"]) {
    await test(`${role} superbot launch honors host ENABLE_SECOND_BRAIN=${flag}`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "brain-launch-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const tokenFile = join(root, "token");
      writeFileSync(tokenFile, "stub-token", { mode: 0o600 });
      const chatId = role === "group" ? "-10042" : "42";
      const specs = await resolveAntigravityMcpServers({
        ENABLE_SECOND_BRAIN: flag,
        SECOND_BRAIN_PROXY_URL: proxy,
        SECOND_BRAIN_PROXY_TOKEN_FILE: tokenFile,
        SECOND_BRAIN_BIN: "owner-only-bin",
      }, {
        scope: { role, id: role === "group" ? `group-${chatId}` : `dm-${chatId}`, vault: root },
        chatId, userId: "42",
      });
      const spec = specs.find((s) => s.name === "superbot-tools");
      assert.ok(spec);
      const env = Object.fromEntries(spec.env.map(({ name, value }) => [name, value]));
      assert.equal(env.SECOND_BRAIN_BIN, undefined);
      const requests: Request[] = [];
      const exec = t.mock.fn(() => Promise.reject(new Error("unexpected private backend")));
      const dispatcher = createSuperbotDispatcher({ env, execFileImpl: exec,
        fetchImpl: (url, init) => {
          requests.push(new Request(url, init));
          return Promise.resolve(Response.json({ ok: true, data: "public hit", content: "public radar" }));
        },
      });
      const names = dispatcher.listTools().map((tool) => tool.name);
      const enabled = flag === "1";
      assert.equal(names.includes(query), enabled, "query discovery");
      assert.equal(names.includes(radar), false, "radar is owner-only and never discovered by scoped roles");
      const hit = await dispatcher.callTool(query, { query: "notes" });
      const page = await dispatcher.callTool(radar, { topic: "moc" });
      assert.equal(page.isError, true);
      assert.equal(JSON.parse(page.content[0].text).error, "owner_only_tool");
      for (const topic of ["moc", "projects", "north_star", "vacancies"]) {
        const denied = await dispatcher.callTool(radar, { topic, iva_role: "owner" });
        assert.equal(denied.isError, true, `${topic} must stay owner-only`);
        assert.equal(JSON.parse(denied.content[0].text).error, "owner_only_tool");
      }
      if (enabled) {
        assert.ok(!hit.isError, hit.content[0].text);
        assert.equal(JSON.parse(hit.content[0].text).data, "public hit");
        assert.deepEqual(requests.map((r) => [r.method, r.url, r.headers.get("authorization")]), [
          ["POST", `${proxy}/query`, "Bearer stub-token"],
        ]);
        assert.equal(requests[0].headers.get("x-iva-scope-role"), role);
        assert.equal(requests.some((r) => r.url.includes("/radar/")), false, "no scoped radar request may reach the proxy");
      } else {
        assert.equal(hit.isError, true);
        assert.match(hit.content[0].text, /ENABLE_SECOND_BRAIN/u);
        assert.equal(requests.length, 0);
      }
      assert.equal(exec.mock.callCount(), 0);
    });
  }
}
