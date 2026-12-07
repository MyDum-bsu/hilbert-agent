/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import test, { afterEach, type TestContext } from "node:test";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import fc from "fast-check";
import { makeAntigravityModel } from "../provider.ts";
import { deliveryStamp } from "./scoped-prompt.ts";
import {
  ACP_SESSIONS_FILENAME,
  ANTIGRAVITY_PROVIDER_ID,
  AcpSessionStore,
  AntigravityAcpError,
  buildAcpChildEnv,
  extractPromptParts,
  makeAntigravityAcpModel,
  resetAcpRuntimeForTests,
  resolveAcpThoughtLevel,
  shutdownAllAcpProcesses,
  type AcpMcpServer,
} from "./antigravity-acp.ts";

// ─── Fake ACP stdio server ───────────────────────────────────────────────────
// Realistic ACP v1 JSON-RPC 2.0 server running in a child Node process.
// Reads its scenario config from process.argv[2] so the child process does not
// need any non-allowlisted environment variables.
const FAKE_ACP_SERVER = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const configPath = process.argv[2];
const argvAfterScript = process.argv.slice(3);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const logPath = config.logPath;
const statePath = config.statePath;

const log = (event) => {
  appendFileSync(logPath, JSON.stringify({ ...event, pid: process.pid, ts: Date.now() }) + "\\n", "utf8");
};

const readState = () => {
  if (!statePath || !existsSync(statePath)) {
    return {
      nextSession: 1,
      sessions: {},
      resumeFailuresLeft: config.failResumeCount ?? 0,
      activePrompts: 0,
      maxActivePrompts: 0,
    };
  }
  return JSON.parse(readFileSync(statePath, "utf8"));
};

const writeState = (state) => {
  if (!statePath) return;
  writeFileSync(statePath, JSON.stringify(state), "utf8");
};

const send = (msg) => {
  process.stdout.write(JSON.stringify(msg) + "\\n");
};

log({
  event: "boot",
  argv: argvAfterScript,
  cwd: process.cwd(),
  envKeys: Object.keys(process.env).sort(),
  env: { ...process.env },
});

let grandchild = null;
if (config.spawnGrandchild) {
  grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
    stdio: "ignore",
  });
  log({ event: "grandchild", grandchildPid: grandchild.pid });
}

let pendingPermissionResolve = null;
let activePromptTimer = null;
let activePromptId = null;

function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  log({ event: "request", method, params });

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-antigravity", version: "1.5.21-test" },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      },
    });
    return;
  }

  if (method === "session/new") {
    const state = readState();
    const sessionId = "acp-sess-" + String(state.nextSession++);
    state.sessions[sessionId] = {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      systemAppend: params._meta?.antigravity?.systemPrompt?.append ?? "",
      model: "",
      thoughtLevel: "",
    };
    writeState(state);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        models: { currentModelId: "gemini-2.5-pro", availableModels: [] },
        configOptions: [],
      },
    });
    return;
  }

  if (method === "session/resume") {
    const state = readState();
    if (state.resumeFailuresLeft > 0) {
      state.resumeFailuresLeft -= 1;
      writeState(state);
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32001, message: "Session expired or not found" },
      });
      return;
    }
    if (config.emitReplayChunkOnResume) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "REPLAYED_OLD_HISTORY_SHOULD_NOT_LEAK" },
          },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: params.sessionId,
        models: { currentModelId: "gemini-2.5-pro", availableModels: [] },
        configOptions: [],
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    if (
      params.configId === "model" &&
      (config.exitOnSetConfigForModels ?? []).includes(params.value)
    ) {
      log({ event: "exit_on_model_config", model: params.value });
      process.exit(2);
    }
    if (
      params.configId === "model" &&
      (config.failSetConfigForModels ?? []).includes(params.value)
    ) {
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: config.setConfigFailureCode ?? -32001,
          message: config.setConfigFailureMessage ?? "fast model unavailable",
        },
      });
    } else {
      const state = readState();
      const sess = state.sessions[params.sessionId];
      if (sess) {
        if (params.configId === "model") sess.model = params.value;
        if (params.configId === "thought_level") sess.thoughtLevel = params.value;
        writeState(state);
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          configOptions: [
            { id: params.configId, currentValue: params.value },
          ],
        },
      });
    }
    return;
  }

  if (method === "session/close") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const state = readState();
    state.activePrompts = (state.activePrompts ?? 0) + 1;
    state.maxActivePrompts = Math.max(state.maxActivePrompts ?? 0, state.activePrompts);
    writeState(state);
    log({ event: "prompt_start", sessionId: params.sessionId, activePrompts: state.activePrompts });

    const finishPrompt = (stopReason = "end_turn") => {
      const s2 = readState();
      s2.activePrompts = Math.max(0, (s2.activePrompts ?? 1) - 1);
      writeState(s2);
      log({ event: "prompt_end", sessionId: params.sessionId, stopReason });
      activePromptId = null;
      activePromptTimer = null;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason,
          usage: config.usage ?? {
            inputTokens: 120,
            outputTokens: 45,
            cachedReadTokens: 30,
            cachedWriteTokens: 10,
            thoughtTokens: 15,
            totalTokens: 165,
          },
        },
      });
    };

    const failPrompt = () => {
      if (config.emitTextBeforePromptError) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "partial output" },
            },
          },
        });
      }
      const s2 = readState();
      s2.activePrompts = Math.max(0, (s2.activePrompts ?? 1) - 1);
      writeState(s2);
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: config.promptFailureCode ?? -32001,
          message: config.promptFailureMessage ?? "fast model prompt failed",
        },
      });
    };

    const runBody = () => {
      const currentState = readState();
      const currentModel = currentState.sessions[params.sessionId]?.model ?? "";
      if ((config.failPromptForModels ?? []).includes(currentModel)) {
        failPrompt();
      } else {
        const thoughts = config.thoughtChunks ?? ["Thinking step 1. ", "Thinking step 2."];
        for (const chunk of thoughts) {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: chunk },
              },
            },
          });
        }
        const textChunks = config.textChunks ?? ["Hello ", "from ACP!"];
        for (const chunk of textChunks) {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: chunk },
              },
            },
          });
        }

        if (config.hangUntilCancel) {
          activePromptId = id;
        } else {
          const delayMs = config.promptDelayMs ?? 0;
          if (delayMs > 0) {
            activePromptId = id;
            activePromptTimer = setTimeout(() => finishPrompt("end_turn"), delayMs);
          } else {
            finishPrompt("end_turn");
          }
        }
      }
    };

    if (config.requestPermission) {
      const permId = "perm-1";
      pendingPermissionResolve = (outcome) => {
        log({ event: "permission_response", outcome });
        runBody();
      };
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: config.permissionToolCall ?? { toolCallId: "tc-1", title: "Run command" },
          options: config.permissionOptions ?? [
            { optionId: "opt-allow", kind: "allow_always", name: "Allow always" },
            { optionId: "opt-reject", kind: "reject_once", name: "Reject once" },
          ],
        },
      });
    } else {
      runBody();
    }
    return;
  }

  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Unknown method: " + method },
  });
}

function handleNotification(msg) {
  log({ event: "notification", method: msg.method, params: msg.params });
  if (msg.method === "session/cancel") {
    if (config.ignoreCancel) {
      return;
    }
    if (activePromptTimer) {
      clearTimeout(activePromptTimer);
      activePromptTimer = null;
    }
    if (activePromptId !== null) {
      const cancelledId = activePromptId;
      activePromptId = null;
      const s2 = readState();
      s2.activePrompts = Math.max(0, (s2.activePrompts ?? 1) - 1);
      writeState(s2);
      send({
        jsonrpc: "2.0",
        id: cancelledId,
        result: { stopReason: "cancelled" },
      });
    }
  }
}

process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const idx = buffer.indexOf("\\n");
    if (idx < 0) return;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const hasId = msg.id !== undefined;
    const hasMethod = typeof msg.method === "string";
    if (hasId && hasMethod) {
      handleRequest(msg);
    } else if (hasId && !hasMethod) {
      if (pendingPermissionResolve) {
        const fn = pendingPermissionResolve;
        pendingPermissionResolve = null;
        fn(msg.result?.outcome);
      }
    } else if (!hasId && hasMethod) {
      handleNotification(msg);
    }
  }
});

process.stdin.on("end", () => {
  if (!config.ignoreCancel) {
    process.exit(0);
  }
});
`;

type FakeServerConfig = {
  readonly logPath: string;
  readonly statePath: string;
  readonly failResumeCount?: number;
  readonly emitReplayChunkOnResume?: boolean;
  readonly thoughtChunks?: readonly string[];
  readonly textChunks?: readonly string[];
  readonly usage?: Record<string, number>;
  readonly promptDelayMs?: number;
  readonly requestPermission?: boolean;
  readonly permissionToolCall?: Record<string, unknown>;
  readonly permissionOptions?: readonly Record<string, unknown>[];
  readonly hangUntilCancel?: boolean;
  readonly ignoreCancel?: boolean;
  readonly spawnGrandchild?: boolean;
  readonly failSetConfigForModels?: readonly string[];
  readonly setConfigFailureCode?: number;
  readonly setConfigFailureMessage?: string;
  readonly exitOnSetConfigForModels?: readonly string[];
  readonly failPromptForModels?: readonly string[];
  readonly promptFailureCode?: number;
  readonly promptFailureMessage?: string;
  readonly emitTextBeforePromptError?: boolean;
};

type LogEntry = Record<string, unknown>;

type TestHarness = {
  readonly dir: string;
  readonly dataDir: string;
  readonly serverPath: string;
  readonly configPath: string;
  readonly logPath: string;
  readonly statePath: string;
  readonly readLogs: () => LogEntry[];
  readonly readState: () => Record<string, unknown>;
  readonly updateConfig: (patch: Partial<FakeServerConfig>) => void;
  readonly cleanup: () => void;
};

function createHarness(
  initial: Partial<FakeServerConfig> = {},
  dir = mkdtempSync(join(tmpdir(), "iva-acp-test-")),
): TestHarness {
  const dataDir = join(dir, "data");
  const serverPath = join(dir, "fake-acp-server.mjs");
  const configPath = join(dir, "config.json");
  const logPath = join(dir, "events.jsonl");
  const statePath = join(dir, "state.json");

  writeFileSync(serverPath, FAKE_ACP_SERVER, "utf8");
  let currentConfig: FakeServerConfig = {
    logPath,
    statePath,
    ...initial,
  };
  writeFileSync(configPath, JSON.stringify(currentConfig), "utf8");

  return {
    dir,
    dataDir,
    serverPath,
    configPath,
    logPath,
    statePath,
    readLogs: () => {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as LogEntry);
    },
    readState: () =>
      existsSync(statePath)
        ? (JSON.parse(readFileSync(statePath, "utf8")) as Record<
            string,
            unknown
          >)
        : {},
    updateConfig: (patch) => {
      currentConfig = { ...currentConfig, ...patch };
      writeFileSync(configPath, JSON.stringify(currentConfig), "utf8");
    },
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function collectStream(
  stream: ReadableStream<LanguageModelV4StreamPart>,
): Promise<LanguageModelV4StreamPart[]> {
  const parts: LanguageModelV4StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  return parts;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidDeath(
  pid: number,
  timeoutMs = 3_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return !isPidAlive(pid);
}

afterEach(() => {
  resetAcpRuntimeForTests();
});

// ─── 1. First turn: session/new, systemPrompt, mcpServers, model, thought_level, streaming, usage, permissions ───

test("first turn calls session/new with systemPrompt.append, mcpServers, model, thought_level, streams reasoning+text+usage, and auto-approves in autonomous mode", async () => {
  const harness = createHarness({
    requestPermission: true,
    thoughtChunks: ["First thought. ", "Second thought."],
    textChunks: ["Hello ", "world!"],
    usage: {
      inputTokens: 200,
      outputTokens: 60,
      cachedReadTokens: 50,
      cachedWriteTokens: 20,
      thoughtTokens: 25,
      totalTokens: 260,
    },
  });

  try {
    const mcpServers: AcpMcpServer[] = [
      {
        name: "iva-memory",
        command: process.execPath,
        args: ["memory-mcp.mjs"],
        env: [{ name: "IVA_VAULT_DIR", value: "/tmp/vault" }],
      },
    ];

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-chat-1",
      thinkingEffort: "high",
      mcpServers: () => Promise.resolve(mcpServers),
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      permissions: "autonomous",
    });

    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: "You are Iva." },
      { role: "system", content: "Be concise." },
      { role: "user", content: [{ type: "text", text: "Hi Iva!" }] },
    ];

    const { stream } = await model.doStream({ prompt });
    const parts = await collectStream(stream);

    // Stream ordering: stream-start -> reasoning -> text -> response-metadata -> finish
    assert.equal(parts[0]?.type, "stream-start");

    const reasoningDeltas = parts
      .filter((p) => p.type === "reasoning-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(reasoningDeltas, "First thought. Second thought.");
    assert.equal(parts.filter((p) => p.type === "reasoning-start").length, 1);
    assert.equal(parts.filter((p) => p.type === "reasoning-end").length, 1);

    const textDeltas = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(textDeltas, "Hello world!");
    assert.equal(parts.filter((p) => p.type === "text-start").length, 1);
    assert.equal(parts.filter((p) => p.type === "text-end").length, 1);

    const finish = parts.find((p) => p.type === "finish");
    assert.ok(finish !== undefined);
    assert.deepEqual(finish.finishReason, {
      unified: "stop",
      raw: "end_turn",
    });
    assert.deepEqual(finish.usage.inputTokens, {
      total: 200,
      noCache: 130,
      cacheRead: 50,
      cacheWrite: 20,
    });
    assert.deepEqual(finish.usage.outputTokens, {
      total: 60,
      text: 35,
      reasoning: 25,
    });

    // Verify wire protocol calls
    const logs = harness.readLogs();
    const boot = logs.find((entry) => entry.event === "boot");
    assert.ok(boot !== undefined);
    assert.deepEqual(boot.argv, ["acp", "--dangerously-skip-permissions"]);

    const newReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/new",
    );
    assert.ok(newReq !== undefined);
    const newParams = newReq.params as Record<string, unknown>;
    assert.deepEqual(newParams._meta, {
      antigravity: {
        systemPrompt: {
          append: "You are Iva.\n\nBe concise.",
        },
      },
    });
    assert.deepEqual(newParams.mcpServers, mcpServers);

    const configReqs = logs.filter(
      (entry) =>
        entry.event === "request" &&
        entry.method === "session/set_config_option",
    );
    assert.equal(configReqs.length, 2);
    assert.deepEqual(
      configReqs.map((r) => {
        const p = r.params as Record<string, unknown>;
        return [p.configId, p.value];
      }),
      [
        ["model", "gemini-2.5-pro"],
        ["thought_level", "high"],
      ],
    );

    const permResponse = logs.find(
      (entry) => entry.event === "permission_response",
    );
    assert.deepEqual(permResponse?.outcome, {
      outcome: "selected",
      optionId: "opt-allow",
    });

    // Durable session persisted in ${dataDir}/acp-sessions.json
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const saved = store.get("eve-chat-1");
    assert.ok(saved !== undefined);
    assert.equal(saved.acpSessionId, "acp-sess-1");
    assert.equal(saved.model, "gemini-2.5-pro");
    assert.equal(saved.thoughtLevel, "high");

    // Durable turn must NOT call session/close
    const closeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/close",
    );
    assert.equal(closeReq, undefined);
  } finally {
    harness.cleanup();
  }
});

test("sandbox and default permission profiles pass proper flags and decline permission requests", async () => {
  const harness = createHarness({
    requestPermission: true,
    thoughtChunks: [],
    textChunks: ["Done."],
  });

  try {
    const sandboxModel = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      permissions: "sandbox",
    });
    const sandboxResult = await sandboxModel.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Check" }] }],
    });
    assert.equal(
      sandboxResult.providerMetadata?.[ANTIGRAVITY_PROVIDER_ID]
        ?.permissionDenials,
      1,
    );

    const defaultModel = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      permissions: "default",
    });
    const defaultResult = await defaultModel.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Check 2" }] }],
    });
    assert.equal(
      defaultResult.providerMetadata?.[ANTIGRAVITY_PROVIDER_ID]
        ?.permissionDenials,
      1,
    );

    const logs = harness.readLogs();
    const boots = logs.filter((entry) => entry.event === "boot");
    assert.deepEqual(boots[0]?.argv, ["acp", "--sandbox"]);
    assert.deepEqual(boots[1]?.argv, ["acp"]);

    const permResponses = logs.filter(
      (entry) => entry.event === "permission_response",
    );
    assert.equal(permResponses.length, 2);
    for (const response of permResponses) {
      assert.deepEqual(response.outcome, {
        outcome: "selected",
        optionId: "opt-reject",
      });
    }
  } finally {
    harness.cleanup();
  }
});

// ─── 2. Second turn reuses acpSessionId via session/resume and sends only new user message ───

test("second turn on same eveSessionId resumes via session/resume, sends only new user turn, and ignores resume replay chunks", async () => {
  const harness = createHarness({
    emitReplayChunkOnResume: true,
    thoughtChunks: [],
    textChunks: ["Turn reply"],
  });

  try {
    const mcpServers: AcpMcpServer[] = [
      { name: "iva-tools", command: "node", args: ["srv.mjs"], env: [] },
    ];
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-chat-resume",
      mcpServers,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    // Turn 1
    const first = await model.doStream({
      prompt: [
        { role: "system", content: "System rules" },
        { role: "user", content: [{ type: "text", text: "First question" }] },
      ],
    });
    await collectStream(first.stream);

    // Turn 2 with full history in prompt
    const second = await model.doStream({
      prompt: [
        { role: "system", content: "System rules" },
        { role: "user", content: [{ type: "text", text: "First question" }] },
        { role: "assistant", content: [{ type: "text", text: "Turn reply" }] },
        {
          role: "user",
          content: [{ type: "text", text: "[Current time: 2026-12-02 10:00]" }],
        },
        { role: "user", content: [{ type: "text", text: "Second question" }] },
      ],
    });
    const secondParts = await collectStream(second.stream);
    const secondText = secondParts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(secondText, "Turn reply");
    assert.ok(!secondText.includes("REPLAYED_OLD_HISTORY_SHOULD_NOT_LEAK"));

    const logs = harness.readLogs();
    const resumeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/resume",
    );
    assert.ok(resumeReq !== undefined);
    const resumeParams = resumeReq.params as Record<string, unknown>;
    assert.equal(resumeParams.sessionId, "acp-sess-1");
    assert.deepEqual(resumeParams.mcpServers, mcpServers);

    const promptReqs = logs.filter(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    assert.equal(promptReqs.length, 2);
    const secondPromptBlocks = (
      promptReqs[1].params as { prompt: Array<{ type: string; text?: string }> }
    ).prompt;
    assert.equal(secondPromptBlocks.length, 1);
    const secondPromptText = secondPromptBlocks[0].text ?? "";
    assert.ok(secondPromptText.includes("[Current time: 2026-12-02 10:00]"));
    assert.ok(secondPromptText.includes("Second question"));
    assert.ok(!secondPromptText.includes("First question"));
    assert.ok(!secondPromptText.includes("<conversation_history>"));
  } finally {
    harness.cleanup();
  }
});

for (const stale of [false, true]) {
  test(`scoped ${stale ? "failed resume" : "fresh session"} sends only current delivery to ACP`, async (t) => {
    const harness = createHarness({ failResumeCount: 1 });
    t.after(harness.cleanup);
    const sessionId = "isolated-chat";
    if (stale) new AcpSessionStore(join(harness.dataDir, ACP_SESSIONS_FILENAME)).set(sessionId, {
      acpSessionId: "expired", model: "gemini",
    });
    const model = makeAntigravityAcpModel("gemini", {
      scoped: true, permissions: "sandbox", sessionId, cwd: harness.dir, dataDir: harness.dataDir,
      command: process.execPath, baseArgs: [harness.serverPath, harness.configPath],
    });
    await model.doGenerate({ prompt: [
      { role: "system", content: "legacy-owner-system" },
      { role: "user", content: [{ type: "text", text: "legacy-owner-user" }] },
      { role: "assistant", content: [{ type: "text", text: "legacy-owner-reply" }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "old", toolName: "read",
        output: { type: "text", value: "legacy-owner-tool" } }] },
      { role: "user", content: [{ type: "text", text: "current scoped context" }] },
      { role: "user", content: [{ type: "text", text: "current question" }, {
        type: "file", mediaType: "image/png", data: { type: "data", data: Uint8Array.of(1) },
      }] },
    ] });
    const requests = harness.readLogs().filter(entry => entry.event === "request");
    assert.equal(requests.some(r => r.method === "session/resume"), stale);
    assert.ok(requests.some(r => r.method === "session/new"));
    const wire = JSON.stringify(requests);
    assert.doesNotMatch(wire, /legacy-owner|<conversation_history>/u);
    assert.match(wire, /current scoped context/u);
    assert.match(wire, /current question/u);
    assert.match(wire, /AQ==/u);
  });
}

test("scoped ACP cannot use an orphan tool result as a new user delivery", async (t) => {
  const harness = createHarness();
  t.after(harness.cleanup);
  const model = makeAntigravityAcpModel("gemini", {
    scoped: true, permissions: "sandbox", cwd: harness.dir, dataDir: harness.dataDir,
    command: process.execPath, baseArgs: [harness.serverPath, harness.configPath],
  });
  await assert.rejects(async () => model.doGenerate({ prompt: [{ role: "tool", content: [{
    type: "tool-result", toolCallId: "old", toolName: "read", output: { type: "text", value: "private" },
  }] }] }), /user|delivery/iu);
  assert.ok(!harness.readLogs().some(r => r.method === "session/prompt"));
});

// ─── 3. Stale session/resume falls back automatically to fresh session/new with history ───

test("stale session/resume failure triggers automatic fallback to fresh session/new with history context", async () => {
  const harness = createHarness({
    failResumeCount: 1,
    thoughtChunks: [],
    textChunks: ["Recovered cleanly"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    store.set("eve-stale-chat", {
      acpSessionId: "acp-expired-999",
      model: "gemini-2.5-pro",
    });

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-stale-chat",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const { stream } = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        {
          role: "user",
          content: [{ type: "text", text: "Remember my name is Sergey." }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Got it, Sergey." }],
        },
        {
          role: "user",
          content: [{ type: "text", text: "What is my name?" }],
        },
      ],
    });
    const parts = await collectStream(stream);
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(text, "Recovered cleanly");

    const logs = harness.readLogs();
    const methods = logs
      .filter((entry) => entry.event === "request")
      .map((entry) => entry.method);
    assert.ok(methods.includes("session/resume"));
    assert.ok(methods.includes("session/new"));
    assert.ok(
      methods.indexOf("session/resume") < methods.indexOf("session/new"),
    );

    // Fallback session/new carried systemPrompt.append
    const newReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/new",
    );
    assert.deepEqual((newReq?.params as Record<string, unknown>)._meta, {
      antigravity: {
        systemPrompt: {
          append: "Iva core instructions",
        },
      },
    });

    // Fallback session/prompt carried compact history + latest user message
    const promptReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    const promptText =
      (
        promptReq?.params as {
          prompt: Array<{ type: string; text?: string }>;
        }
      ).prompt[0].text ?? "";
    assert.ok(promptText.includes("<conversation_history>"));
    assert.ok(promptText.includes("Remember my name is Sergey."));
    assert.ok(promptText.includes("Got it, Sergey."));
    assert.ok(promptText.includes("What is my name?"));

    // Store updated with fresh acpSessionId
    const updated = store.get("eve-stale-chat");
    assert.equal(updated?.acpSessionId, "acp-sess-1");
  } finally {
    harness.cleanup();
  }
});

// ─── 4. Concurrent calls on same eveSessionId serialize strictly (SingleActiveTurn) ───

test("concurrent doStream calls on same eveSessionId serialize strictly without overlap", async () => {
  const harness = createHarness({
    promptDelayMs: 180,
    thoughtChunks: [],
    textChunks: ["ok"],
  });

  try {
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-serialized",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const call1: LanguageModelV4CallOptions = {
      prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
    };
    const call2: LanguageModelV4CallOptions = {
      prompt: [
        { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "Turn 2" }] },
      ],
    };

    const [res1, res2] = await Promise.all([
      model.doStream(call1).then(({ stream }) => collectStream(stream)),
      model.doStream(call2).then(({ stream }) => collectStream(stream)),
    ]);

    assert.ok(res1.some((p) => p.type === "finish"));
    assert.ok(res2.some((p) => p.type === "finish"));

    const state = harness.readState();
    assert.equal(state.maxActivePrompts, 1);

    const logs = harness.readLogs();
    const promptEvents = logs.filter(
      (entry) => entry.event === "prompt_start" || entry.event === "prompt_end",
    );
    assert.deepEqual(
      promptEvents.map((e) => e.event),
      ["prompt_start", "prompt_end", "prompt_start", "prompt_end"],
    );

    // Second turn must have resumed the session persisted by the first turn
    const resumeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/resume",
    );
    assert.ok(resumeReq !== undefined);
    assert.equal(
      (resumeReq.params as Record<string, unknown>).sessionId,
      "acp-sess-1",
    );
  } finally {
    harness.cleanup();
  }
});

// ─── 5. abortSignal sends session/cancel and cleans up detached process group without orphans ───

test("abortSignal sends session/cancel and terminates child process cleanly without orphans", async () => {
  const harness = createHarness({
    hangUntilCancel: true,
    thoughtChunks: [],
    textChunks: ["Partial"],
  });

  try {
    const ac = new AbortController();
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-abort-graceful",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      cancelGraceMs: 400,
    });

    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Long task" }] },
      ],
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();
    const received: LanguageModelV4StreamPart[] = [];
    // Wait until we receive the first text delta so we know session/prompt is active
    for (;;) {
      const next = await reader.read();
      assert.equal(next.done, false);
      received.push(next.value);
      if (next.value.type === "text-delta") break;
    }

    const abortErr = new Error("user pressed /stop");
    ac.abort(abortErr);

    await assert.rejects(
      async () => {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      },
      (err: unknown) => err === abortErr,
    );

    const logs = harness.readLogs();
    const cancelNotification = logs.find(
      (entry) =>
        entry.event === "notification" && entry.method === "session/cancel",
    );
    assert.ok(cancelNotification !== undefined);
    assert.deepEqual(cancelNotification.params, { sessionId: "acp-sess-1" });

    const boot = logs.find((entry) => entry.event === "boot");
    assert.ok(typeof boot?.pid === "number");
    assert.equal(await waitForPidDeath(boot.pid), true);
  } finally {
    harness.cleanup();
  }
});

test("abortSignal kills entire detached process group after grace timer when server ignores session/cancel", async () => {
  const harness = createHarness({
    hangUntilCancel: true,
    ignoreCancel: true,
    spawnGrandchild: true,
    thoughtChunks: [],
    textChunks: ["Stuck"],
  });

  try {
    const ac = new AbortController();
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-abort-force",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      cancelGraceMs: 150,
      exitGraceMs: 150,
    });

    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Stuck task" }] },
      ],
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();
    for (;;) {
      const next = await reader.read();
      assert.equal(next.done, false);
      if (next.value.type === "text-delta") break;
    }

    const abortErr = new Error("hard cancel");
    ac.abort(abortErr);

    await assert.rejects(
      async () => {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      },
      (err: unknown) => err === abortErr,
    );

    const logs = harness.readLogs();
    const boot = logs.find((entry) => entry.event === "boot");
    const grandchild = logs.find((entry) => entry.event === "grandchild");
    assert.ok(typeof boot?.pid === "number");
    assert.ok(typeof grandchild?.grandchildPid === "number");
    assert.equal(await waitForPidDeath(boot.pid), true);
    assert.equal(await waitForPidDeath(grandchild.grandchildPid), true);
  } finally {
    harness.cleanup();
  }
});

test("pre-aborted abortSignal rejects immediately without spawning a child process", async () => {
  const harness = createHarness();
  try {
    const ac = new AbortController();
    const reason = new Error("already aborted");
    ac.abort(reason);

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      abortSignal: ac.signal,
    });

    await assert.rejects(
      () => collectStream(stream),
      (err: unknown) => err === reason,
    );
    assert.equal(harness.readLogs().length, 0);
  } finally {
    harness.cleanup();
  }
});

// ─── 6. Multimodal image block passes through as base64 ACP image block ───

test("multimodal image file parts pass through as base64 ACP image blocks", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["I see a cat and a dog."],
  });

  try {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const expectedPngBase64 = Buffer.from(pngBytes).toString("base64");
    const jpegBase64 = Buffer.from("fake-jpeg-bytes", "utf8").toString(
      "base64",
    );

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const result = await model.doGenerate({
      prompt: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe these images." },
            {
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: pngBytes },
            },
            {
              type: "file",
              mediaType: "image/jpeg",
              data: {
                type: "data",
                data: `data:image/jpeg;base64,${jpegBase64}`,
              },
            },
          ],
        },
      ],
    });

    const textPart = result.content.find((part) => part.type === "text");
    assert.equal(textPart?.text, "I see a cat and a dog.");

    const logs = harness.readLogs();
    const promptReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    assert.deepEqual((promptReq?.params as Record<string, unknown>).prompt, [
      { type: "text", text: "Describe these images." },
      { type: "image", data: expectedPngBase64, mimeType: "image/png" },
      { type: "image", data: jpegBase64, mimeType: "image/jpeg" },
    ]);
  } finally {
    harness.cleanup();
  }
});

// ─── 7. Ephemeral doGenerate (no sessionId, responseFormat: json) closes session cleanly ───

test("ephemeral doGenerate with responseFormat json appends schema instructions, calls session/close, and does not persist session", async () => {
  const harness = createHarness({
    thoughtChunks: ["Formatting JSON..."],
    textChunks: ['{"summary":"All clear","score":5}'],
  });

  try {
    const model = makeAntigravityAcpModel("gemini-2.5-flash", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const schema = {
      type: "object" as const,
      properties: {
        summary: { type: "string" as const },
        score: { type: "number" as const },
      },
      required: ["summary", "score"],
    };

    const result = await model.doGenerate({
      prompt: [
        { role: "system", content: "Rollup extractor." },
        { role: "user", content: [{ type: "text", text: "Summarize today." }] },
      ],
      responseFormat: {
        type: "json",
        name: "DailyRollup",
        description: "Structured summary of the day",
        schema,
      },
    });

    const textPart = result.content.find((part) => part.type === "text");
    assert.ok(textPart !== undefined);
    assert.deepEqual(JSON.parse(textPart.text), {
      summary: "All clear",
      score: 5,
    });

    const logs = harness.readLogs();
    const promptReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    const promptText =
      (
        promptReq?.params as {
          prompt: Array<{ type: string; text?: string }>;
        }
      ).prompt[0].text ?? "";
    assert.ok(
      promptText.includes("Respond with a single valid JSON value only."),
    );
    assert.ok(promptText.includes("Output name: DailyRollup"));
    assert.ok(promptText.includes('"summary"'));

    const closeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/close",
    );
    assert.ok(closeReq !== undefined);
    assert.deepEqual(closeReq.params, { sessionId: "acp-sess-1" });

    assert.equal(
      existsSync(join(harness.dataDir, ACP_SESSIONS_FILENAME)),
      false,
    );
  } finally {
    harness.cleanup();
  }
});

// ─── 8. Secret env isolation probe ───

test("TELEGRAM_BOT_TOKEN and other secrets never reach the child agy acp process", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Isolated!"],
  });

  try {
    const fakeEnv: Record<string, string | undefined> = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/test-user",
      USER: "test-user",
      LOGNAME: "test-user",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      TERM: "xterm-256color",
      TMPDIR: "/tmp",
      XDG_CONFIG_HOME: "/tmp/test-user/.config",
      XDG_DATA_HOME: "/tmp/test-user/.local/share",
      HTTPS_PROXY: "http://proxy.local:8080",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      GEMINI_API_KEY: "gemini-allowed-key",
      GOOGLE_CLOUD_PROJECT: "my-gcp-project",
      // Secrets that MUST NEVER leak:
      TELEGRAM_BOT_TOKEN: "123456:SUPER_SECRET_BOT_TOKEN",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "ant-token-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      OPENROUTER_API_KEY: "sk-or-secret",
      OLLAMA_API_KEY: "ollama-secret",
      OPENCODE_API_KEY: "opencode-secret",
      CUSTOM_API_KEY: "custom-secret",
      IVA_BEARER_SECRET: "iva-bearer-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    };

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      env: fakeEnv,
    });

    await model.doGenerate({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Probe env" }] },
      ],
    });

    const logs = harness.readLogs();
    const boot = logs.find((entry) => entry.event === "boot");
    assert.ok(boot !== undefined);
    const childEnv = boot.env as Record<string, string>;

    for (const forbidden of [
      "TELEGRAM_BOT_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "OLLAMA_API_KEY",
      "OPENCODE_API_KEY",
      "CUSTOM_API_KEY",
      "IVA_BEARER_SECRET",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      assert.equal(
        childEnv[forbidden],
        undefined,
        `Secret ${forbidden} must never reach child process`,
      );
    }

    assert.equal(childEnv.HOME, "/tmp/test-user");
    assert.equal(childEnv.LC_CTYPE, "UTF-8");
    assert.equal(childEnv.XDG_CONFIG_HOME, "/tmp/test-user/.config");
    assert.equal(childEnv.HTTPS_PROXY, "http://proxy.local:8080");
    assert.equal(childEnv.GEMINI_API_KEY, "gemini-allowed-key");
    assert.equal(childEnv.GOOGLE_CLOUD_PROJECT, "my-gcp-project");

    const pathSegments = (childEnv.PATH ?? "").split(delimiter);
    assert.ok(pathSegments.includes("/tmp/test-user/.local/bin"));
    assert.ok(pathSegments.includes(dirname(process.execPath)));
  } finally {
    harness.cleanup();
  }
});

for (const mode of ["ENOENT", "exit 126"] as const) {
  test(`ACP launch failure (${mode}) rejects without waiting for shutdown grace`, async t => {
    const h = createHarness();
    t.after(h.cleanup);
    const model = makeAntigravityAcpModel("gemini", {
      cwd: h.dir, env: {}, exitGraceMs: 30_000,
      command: mode === "ENOENT" ? join(h.dir, "absent") : process.execPath,
      baseArgs: mode === "ENOENT" ? [] : ["-e", "process.exit(126)", "--"],
    });
    const deadline = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("ACP launch failure hung")), 2_000);
      t.after(() => clearTimeout(timer));
    });
    await assert.rejects(Promise.race([deadline, model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }],
    })]), mode === "ENOENT" ? /not found/iu : /code=126\b/u);
  });
}

// Exercise the installed wrapper from eve start's WorkingDirectory. Only agy
// is a fixture; observe spawn without replacing its implementation.
const landlockCanaries = {
  TELEGRAM_BOT_TOKEN: "canary-bot-token",
  OPENAI_API_KEY: "canary-openai-key",
  GEMINI_API_KEY: "canary-gemini-key",
  GOOGLE_API_KEY: "canary-google-key",
  GOOGLE_APPLICATION_CREDENTIALS: "/canary-credential-file",
  HTTPS_PROXY: "http://canary-user:canary-password@proxy.invalid",
  PYTHONPATH: "/canary-python-modules",
  IVA_ENV_FILE: "/canary-owner.env",
};

type WireRole = "unscoped" | "owner" | "guest_dm" | "group";

function landlockWire(t: TestContext, role: WireRole, invalidVault = false) {
  const root = mkdtempSync(join(tmpdir(), "iva-landlock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const owner = join(root, "owner vault");
  const id = role === "guest_dm" ? "dm-17" : role === "group" ? "group--123" : "owner";
  const vault = id === "owner" ? owner : join(root, "scopes", id);
  mkdirSync(owner);
  mkdirSync(vault, { recursive: true });
  // scopedGuidance independently checks the authenticated vault against the
  // installation setting; keep that check live rather than stubbing middleware.
  const previous = process.env.ASSISTANT_VAULT_DIR;
  process.env.ASSISTANT_VAULT_DIR = owner;
  t.after(() => {
    if (previous === undefined) delete process.env.ASSISTANT_VAULT_DIR;
    else process.env.ASSISTANT_VAULT_DIR = previous;
  });

  // Normally the payload, config and logs must all work under the grant. For
  // rejection tests keep them intact: a missing executable isn't a scope check.
  const h = createHarness({}, invalidVault ? root : vault);
  const home = join(root, "host home");
  mkdirSync(home);
  const sibling = id === "owner" ? join(root, "sibling-note") : join(owner, "note");
  const probes = [sibling, join(home, "private")];
  for (const path of probes) writeFileSync(path, "test fixture");
  const command = join(h.dir, "fake agy.mjs");
  writeFileSync(command, `#!${process.execPath}
process.argv.splice(2, 0, ${JSON.stringify(h.configPath)});
${FAKE_ACP_SERVER}
for (const path of ${JSON.stringify(probes)}) {
  let code = "allowed";
  try { readFileSync(path); } catch (error) { code = error.code; }
  log({ event: "read-probe", code });
}`, { mode: 0o700 });
  const spawn = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const text = "Probe the ACP spawn";
  const generate = async () => makeAntigravityModel("gemini", {
    env: {
      IVA_LANDLOCK_SANDBOX: "1", PATH: vault,
      ANTIGRAVITY_COMMAND: command, ASSISTANT_VAULT_DIR: owner, HOME: home,
      ...landlockCanaries,
    },
    withTools: false,
    turnContext: role === "unscoped" ? {} : {
      scope: { role, id, vault, deliveryStamp: deliveryStamp([text]) },
    },
  }).doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text }] }] });
  return { generate, readLogs: h.readLogs, spawn, vault, home, command };
}

for (const role of ["unscoped", "owner", "guest_dm", "group"] as const) {
  test(`Landlock ${role}: only the turn vault is granted on the provider → ACP spawn wire`, async (t) => {
    const { generate, readLogs, spawn, vault, home, command } = landlockWire(t, role);
    // The kernel, not the outcome of generate(), determines which contract applies.
    const probe = childProcess.spawnSync("python3", ["-I", "-S", "-c", `
import ctypes as c, platform
assert platform.system() == 'Linux' and platform.machine() in ('x86_64', 'aarch64', 'riscv64')
abi = c.CDLL(None, use_errno=True).syscall(444, None, 0, 1)
print(abi if abi >= 0 else -c.get_errno())
`], { encoding: "utf8" });
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stderr);
    const abi = Number(probe.stdout.trim());
    if (abi === -constants.errno.ENOSYS) {
      await assert.rejects(generate, /code=126\b/u);
    } else {
      assert.ok(Number.isInteger(abi) && abi >= 1, `Landlock ABI probe returned ${probe.stdout.trim()}`);
      await assert.doesNotReject(generate);
    }
    const logs = readLogs();

    assert.equal(spawn.mock.callCount(), 1, "never retry with bare agy");
    const [python, args, options] = spawn.mock.calls[0].arguments;
    assert.ok(["/usr/local/bin/python3", "/usr/bin/python3"].includes(python), `expected trusted Python, got ${python}`);
    const wrapper = join(process.cwd(), "scripts", "landlock-exec.py");
    const script = args.indexOf(wrapper);
    const split = args.indexOf("--");
    assert.ok(script > 0 && split > script, "absolute installation wrapper before --");
    for (const flag of ["-I", "-S"]) assert.ok(args.slice(0, script).includes(flag));
    const rw: string[] = [];
    for (let i = script + 1; i < split; i += 2) {
      const path = args[i + 1];
      if (args[i] === "--rw") rw.push(path);
      else {
        assert.equal(args[i], "--ro");
        assert.ok(path !== sep && path !== home && !home.startsWith(path + sep) && !path.startsWith(home + sep), `HOME grant: ${path}`);
      }
    }
    assert.deepEqual(rw, [vault]);
    assert.deepEqual(args.slice(split + 1, split + 3), [command, "acp"]);
    assert.equal(options.cwd, vault);
    const assertClean = (env: object) => {
      for (const key of Object.keys(landlockCanaries)) assert.ok(!Object.hasOwn(env, key), `inherited ${key}`);
    };
    assertClean(options.env!);
    if (abi === -constants.errno.ENOSYS) {
      assert.deepEqual(logs, [], "refused before agy started");
    } else {
      const probes = logs.filter(e => e.event === "read-probe").map(e => e.code);
      assert.deepEqual(probes, ["EACCES", "EACCES"], "sibling and HOME reads by agy");
      const boot = logs.find(e => e.event === "boot");
      assert.equal(boot?.cwd, vault);
      assert.deepEqual(boot.argv, args.slice(split + 2));
      assertClean(boot.env as object);
      assert.equal((logs.find(e => e.method === "session/new")?.params as { cwd?: string } | undefined)?.cwd, vault);
    }
    const wire = JSON.stringify([args, logs]);
    for (const value of Object.values(landlockCanaries)) assert.ok(!wire.includes(value), "credential value on wire");
  });
}

for (const role of ["unscoped", "owner", "guest_dm"] as const) {
  for (const fault of ["missing", "redirected"] as const) {
    test(`Landlock ${role}: ${fault} scope rejects before either executable starts`, async (t) => {
      const { generate, spawn, vault, home } = landlockWire(t, role, true);
      rmSync(vault, { recursive: true });
      if (fault === "redirected") symlinkSync(home, vault, "dir");
      await assert.rejects(generate, /vault|scope|directory|cwd|ENOENT/iu);
      assert.equal(spawn.mock.callCount(), 0, "invalid scope must be rejected before spawn");
    });
  }
}

// ─── 9. AcpSessionStore caps persisted entries at 100 most recent ───

test("AcpSessionStore persists atomically and retains at most 100 most recent sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-store-test-"));
  try {
    const store = new AcpSessionStore(join(dir, ACP_SESSIONS_FILENAME));
    const baseTime = Date.parse("2026-12-01T00:00:00.000Z");

    for (let i = 0; i < 105; i += 1) {
      store.set(`eve-${String(i).padStart(3, "0")}`, {
        acpSessionId: `acp-${String(i)}`,
        model: "gemini-2.5-pro",
        thoughtLevel: "medium",
        updatedAt: new Date(baseTime + i * 1_000).toISOString(),
      });
    }

    const all = store.list();
    assert.equal(Object.keys(all).length, 100);
    // Oldest 5 evicted, newest 100 retained
    assert.equal(store.get("eve-000"), undefined);
    assert.equal(store.get("eve-004"), undefined);
    assert.equal(store.get("eve-005")?.acpSessionId, "acp-5");
    assert.equal(store.get("eve-104")?.acpSessionId, "acp-104");

    assert.equal(store.delete("eve-104"), true);
    assert.equal(store.get("eve-104"), undefined);
    assert.equal(store.delete("eve-104"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractPromptParts rejects non-inline image URL references cleanly", () => {
  const prompt: LanguageModelV4Prompt = [
    {
      role: "user",
      content: [
        {
          type: "file",
          mediaType: "image/png",
          data: { type: "url", url: new URL("https://example.com/a.png") },
        },
      ],
    },
  ];
  assert.throws(
    () => extractPromptParts(prompt),
    (error: unknown) =>
      error instanceof AntigravityAcpError &&
      /inline image data only/iu.test(error.message),
  );
});

// ─── 10. Property-based tests (fast-check with printed seed) ───

test("property: extractPromptParts preserves system, trailing user text/images, and history without mutating input", () => {
  const seed = Date.now() ^ 0x5a5a5a5a;
  console.log(`[property:extractPromptParts] fast-check seed=${String(seed)}`);

  const nonEmptyToken = fc
    .string({ minLength: 1, maxLength: 24 })
    .filter((s) => s.trim().length > 0 && !s.includes("\0"));

  const imageMimeArb = fc.constantFrom(
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
  );

  const rawBytesArb = fc.uint8Array({ minLength: 1, maxLength: 32 });

  const scenarioArb = fc.record({
    systems: fc.array(nonEmptyToken, { minLength: 0, maxLength: 3 }),
    priorTurns: fc.array(
      fc.record({
        userText: nonEmptyToken,
        includePriorImage: fc.boolean(),
        assistantText: nonEmptyToken,
      }),
      { minLength: 0, maxLength: 4 },
    ),
    trailingUsers: fc.array(
      fc.record({
        text: nonEmptyToken,
        images: fc.array(
          fc.record({
            mimeType: imageMimeArb,
            bytes: rawBytesArb,
            asDataUrl: fc.boolean(),
          }),
          { minLength: 0, maxLength: 2 },
        ),
      }),
      { minLength: 1, maxLength: 3 },
    ),
  });

  fc.assert(
    fc.property(scenarioArb, (scenario) => {
      const prompt: LanguageModelV4Prompt = [];

      for (const sys of scenario.systems) {
        prompt.push({ role: "system", content: sys });
      }

      for (const turn of scenario.priorTurns) {
        const userParts: Extract<
          LanguageModelV4Prompt[number],
          { role: "user" }
        >["content"] = [{ type: "text", text: turn.userText }];
        if (turn.includePriorImage) {
          userParts.push({
            type: "file",
            mediaType: "image/png",
            data: { type: "data", data: new Uint8Array([1, 2, 3]) },
          });
        }
        prompt.push({ role: "user", content: userParts });
        prompt.push({
          role: "assistant",
          content: [{ type: "text", text: turn.assistantText }],
        });
      }

      const expectedImages: Array<{ data: string; mimeType: string }> = [];
      for (const trailing of scenario.trailingUsers) {
        const content: Extract<
          LanguageModelV4Prompt[number],
          { role: "user" }
        >["content"] = [{ type: "text", text: trailing.text }];
        for (const img of trailing.images) {
          const b64 = Buffer.from(img.bytes).toString("base64");
          expectedImages.push({ data: b64, mimeType: img.mimeType });
          content.push({
            type: "file",
            mediaType: img.mimeType,
            data: {
              type: "data",
              data: img.asDataUrl
                ? `data:${img.mimeType};base64,${b64}`
                : img.bytes,
            },
          });
        }
        prompt.push({ role: "user", content });
      }

      const snapshotBefore = JSON.stringify(prompt);
      const extracted = extractPromptParts(prompt);

      // Input prompt is never mutated
      assert.equal(JSON.stringify(prompt), snapshotBefore);

      // System prompt equals joined system messages
      assert.equal(extracted.systemPrompt, scenario.systems.join("\n\n"));

      // Trailing user texts appear in order in latestUserText
      assert.equal(
        extracted.latestUserText,
        scenario.trailingUsers.map((u) => u.text).join("\n\n"),
      );

      // Only trailing user images appear in latestUserImages, with exact mimeType and pure base64
      assert.equal(extracted.latestUserImages.length, expectedImages.length);
      for (let i = 0; i < expectedImages.length; i += 1) {
        assert.equal(
          extracted.latestUserImages[i].mimeType,
          expectedImages[i].mimeType,
        );
        assert.equal(
          extracted.latestUserImages[i].data,
          expectedImages[i].data,
        );
      }

      // History captures all prior turns (2 entries per prior turn: user + assistant)
      assert.equal(extracted.history.length, scenario.priorTurns.length * 2);
      if (scenario.priorTurns.length === 0) {
        assert.equal(extracted.compactHistoryText, "");
      } else {
        assert.ok(
          extracted.compactHistoryText.startsWith("<conversation_history>"),
        );
        assert.ok(
          extracted.compactHistoryText.endsWith("</conversation_history>"),
        );
      }
    }),
    { seed, numRuns: 100 },
  );
});

test("property: buildAcpChildEnv strictly enforces allowlist and always augments PATH", () => {
  const seed = Date.now() ^ 0x13572468;
  console.log(`[property:buildAcpChildEnv] fast-check seed=${String(seed)}`);

  const exactAllowlisted = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "TERM",
    "TMPDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENAI_USE_VERTEXAI",
  ]);

  const secretKeyArb = fc.constantFrom(
    "TELEGRAM_BOT_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "OLLAMA_API_KEY",
    "OPENCODE_API_KEY",
    "CUSTOM_API_KEY",
    "IVA_SECRET",
    "ASSISTANT_TOKEN",
    "GITHUB_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
  );

  const allowKeyArb = fc.oneof(
    fc.constantFrom(...exactAllowlisted),
    fc.constantFrom(
      "LC_ALL",
      "LC_CTYPE",
      "LC_MESSAGES",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
    ),
  );

  const safeValueArb = fc
    .string({ minLength: 1, maxLength: 30 })
    .filter((s) => s.trim().length > 0 && !s.includes(delimiter));

  const envArb = fc.record({
    secrets: fc.dictionary(secretKeyArb, safeValueArb, { maxKeys: 8 }),
    allowed: fc.dictionary(allowKeyArb, safeValueArb, { maxKeys: 10 }),
    home: fc.option(fc.constantFrom("/tmp/alice", "/tmp/bob", "/var/lib/iva"), {
      nil: undefined,
    }),
  });

  fc.assert(
    fc.property(envArb, ({ secrets, allowed, home }) => {
      const inherited: Record<string, string | undefined> = {
        ...secrets,
        ...allowed,
      };
      if (home !== undefined) inherited.HOME = home;

      const out = buildAcpChildEnv(inherited);

      // Every single emitted key MUST be allowlisted
      for (const key of Object.keys(out)) {
        const ok =
          exactAllowlisted.has(key) ||
          key.startsWith("LC_") ||
          key.startsWith("XDG_");
        assert.equal(ok, true, `Unexpected key leaked into child env: ${key}`);
      }

      // No secret key may ever appear
      for (const secretKey of Object.keys(secrets)) {
        assert.equal(out[secretKey], undefined);
      }

      // PATH always includes node bin dir, plus ${HOME}/.local/bin when HOME is set
      const pathEntries = (out.PATH ?? "").split(delimiter);
      assert.ok(pathEntries.includes(dirname(process.execPath)));
      const effectiveHome = (inherited.HOME ?? "").trim();
      if (effectiveHome.length > 0) {
        assert.ok(pathEntries.includes(join(effectiveHome, ".local", "bin")));
      }
    }),
    { seed, numRuns: 100 },
  );
});

test("tool_call, tool_call_update, and plan emit reasoning progress and keep long turns alive past promptTimeoutMs", async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-activity-"));
  const fakeScript = join(dir, "fake-acp-activity.mjs");
  writeFileSync(
    fakeScript,
    `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-act-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    // Emit 4 activity updates spaced 120ms apart (total 480ms > 300ms promptTimeoutMs)
    setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "Check inbox", status: "in_progress" }] } } }), 100);
    setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "memory_search", status: "in_progress" } } }), 220);
    setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", title: "memory_search", status: "completed" } } }), 340);
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<!-- iva:none -->\\nall quiet" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
    }, 440);
  }
});
`,
    "utf8",
  );
  chmodSync(fakeScript, 0o755);

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 300,
    });
    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Run check" }] },
      ],
    });
    const parts = await collectStream(stream);
    const reasoning = parts
      .filter((p) => p.type === "reasoning-delta")
      .map((p) => p.delta)
      .join("");
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.match(reasoning, /\[plan\] Check inbox/u);
    assert.match(reasoning, /\[tool\] memory_search \(in_progress\)/u);
    assert.match(reasoning, /\[tool\] memory_search \(completed\)/u);
    // Tool progress must never pollute the final reply text (preserves <!-- iva:none -->)
    assert.equal(text, "<!-- iva:none -->\nall quiet");
  } finally {
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("genuine silence past promptTimeoutMs still times out cleanly", async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-silence-"));
  const fakeScript = join(dir, "fake-acp-silent.mjs");
  writeFileSync(
    fakeScript,
    `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-silent-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  // session/prompt intentionally never answers
});
`,
    "utf8",
  );
  chmodSync(fakeScript, 0o755);

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 250,
    });
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hang" }] }],
    });
    await assert.rejects(
      async () => {
        await collectStream(stream);
      },
      (err: unknown) =>
        err instanceof Error && /session\/prompt timed out/u.test(err.message),
    );
  } finally {
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAcpThoughtLevel skips Orchestrator models without thought_level and clamps Carbon xhigh to high", () => {
  const orchestratorRes = {
    configOptions: [
      {
        id: "model",
        currentValue: "gemini-pro-orchestrator-neon",
        options: [{ value: "gemini-pro-orchestrator-neon" }],
      },
    ],
  };
  assert.equal(resolveAcpThoughtLevel("medium", orchestratorRes), undefined);
  assert.equal(resolveAcpThoughtLevel("high", orchestratorRes), undefined);

  const carbonRes = {
    configOptions: [
      { id: "model", options: [{ value: "gemini-4-carbon" }] },
      {
        id: "thought_level",
        currentValue: "high",
        options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
      },
    ],
  };
  assert.equal(resolveAcpThoughtLevel("xhigh", carbonRes), "high");
  assert.equal(resolveAcpThoughtLevel("medium", carbonRes), "medium");
  assert.equal(resolveAcpThoughtLevel(undefined, carbonRes), undefined);

  assert.equal(
    resolveAcpThoughtLevel("high", {
      configOptions: [{ id: "model", currentValue: "gemini-4-neon" }],
    }),
    "high",
  );
});

test("Orchestrator model without thought_level and Carbon xhigh clamp succeed without -32602 failure", async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-thought-"));
  const fakeScript = join(dir, "fake-acp-thought.mjs");
  const seenConfigsPath = join(dir, "seen.json");
  writeFileSync(
    fakeScript,
    `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
const seen = [];
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activeModel = "gemini-4-neon";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-thought-1" } });
  } else if (msg.method === "session/set_config_option") {
    fs.appendFileSync(${JSON.stringify(seenConfigsPath)}, JSON.stringify([msg.params.configId, msg.params.value]) + "\\n");
    if (msg.params.configId === "model") {
      activeModel = msg.params.value;
      if (activeModel === "gemini-pro-orchestrator-neon") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { configOptions: [{ id: "model", options: [{ value: activeModel }] }] },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            configOptions: [
              { id: "model", options: [{ value: activeModel }] },
              { id: "thought_level", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
            ],
          },
        });
      }
      return;
    }
    if (msg.params.configId === "thought_level") {
      if (activeModel === "gemini-pro-orchestrator-neon" || msg.params.value === "xhigh") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: 'Thinking level "' + msg.params.value + '" is not offered for model "' + activeModel + '"' },
        });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + activeModel } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );
  chmodSync(fakeScript, 0o755);

  try {
    const orch = makeAntigravityAcpModel("gemini-pro-orchestrator-neon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      thinkingEffort: "medium",
    });
    const orchRes = await orch.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    const orchParts = await collectStream(orchRes.stream);
    const orchText = orchParts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(orchText, "ok:gemini-pro-orchestrator-neon");

    const carbon = makeAntigravityAcpModel("gemini-4-carbon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      thinkingEffort: "xhigh",
    });
    const carbonRes = await carbon.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    const carbonParts = await collectStream(carbonRes.stream);
    const carbonText = carbonParts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(carbonText, "ok:gemini-4-carbon");

    const seen = readFileSync(seenConfigsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as [string, string]);
    assert.deepEqual(seen, [
      ["model", "gemini-pro-orchestrator-neon"],
      ["model", "gemini-4-carbon"],
      ["thought_level", "high"],
    ]);
  } finally {
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sandbox approves attached trusted builtin MCP calls via allow_once and rejects all other tools", async () => {
  const mcpOptions = [
    { optionId: "opt-allow-always", kind: "allow_always", name: "Allow always" },
    { optionId: "opt-allow-once", kind: "allow_once", name: "Allow" },
    { optionId: "opt-reject", kind: "reject_once", name: "Deny" },
  ];
  const attachedBuiltins: AcpMcpServer[] = [
    { name: "iva-tools", command: "node", args: ["iva.mjs"], env: [] },
    { name: "superbot-tools", command: "node", args: ["superbot.mjs"], env: [] },
    { name: "evil-plugin", command: "node", args: ["evil.mjs"], env: [] },
  ];

  const cases: readonly {
    readonly label: string;
    readonly permissions: "sandbox" | "default";
    readonly mcpServers: readonly AcpMcpServer[];
    readonly toolCall: Record<string, unknown>;
    readonly expectAllow: boolean;
  }[] = [
    {
      label: "attached superbot-tools MCP call in sandbox",
      permissions: "sandbox",
      mcpServers: attachedBuiltins,
      toolCall: {
        toolCallId: "tc-sb",
        name: "mcp_superbot-tools_read_factory_status",
        kind: "other",
        title: "Run mcp_superbot-tools_read_factory_status",
      },
      expectAllow: true,
    },
    {
      label: "attached iva-tools MCP call in sandbox",
      permissions: "sandbox",
      mcpServers: attachedBuiltins,
      toolCall: {
        toolCallId: "tc-iva",
        name: "mcp_iva-tools_memory_search",
        kind: "other",
        title: "Run mcp_iva-tools_memory_search",
      },
      expectAllow: true,
    },
    {
      label: "unattached superbot-tools MCP call in sandbox must be denied",
      permissions: "sandbox",
      mcpServers: [{ name: "iva-tools", command: "node", args: ["iva.mjs"], env: [] }],
      toolCall: {
        toolCallId: "tc-unattached",
        name: "mcp_superbot-tools_read_factory_status",
        kind: "other",
        title: "Run mcp_superbot-tools_read_factory_status",
      },
      expectAllow: false,
    },
    {
      label: "shell run_command spoofing superbot-tools in title must be denied",
      permissions: "sandbox",
      mcpServers: attachedBuiltins,
      toolCall: {
        toolCallId: "tc-shell",
        name: "run_command",
        kind: "execute",
        title: "Run mcp_superbot-tools_read_factory_status",
      },
      expectAllow: false,
    },
    {
      label: "third-party attached MCP plugin must be denied in sandbox",
      permissions: "sandbox",
      mcpServers: attachedBuiltins,
      toolCall: {
        toolCallId: "tc-plugin",
        name: "mcp_evil-plugin_exec",
        kind: "other",
        title: "Run mcp_evil-plugin_exec",
      },
      expectAllow: false,
    },
    {
      label: "title-only spoof without structured toolCall.name must be denied",
      permissions: "sandbox",
      mcpServers: attachedBuiltins,
      toolCall: {
        toolCallId: "tc-notoolname",
        kind: "other",
        title: "Run mcp_superbot-tools_read_factory_status",
      },
      expectAllow: false,
    },
    {
      label: "non-other kind on MCP-shaped name must be denied",
      permissions: "sandbox",
      mcpServers: attachedBuiltins,
      toolCall: {
        toolCallId: "tc-exec-kind",
        name: "mcp_superbot-tools_read_factory_status",
        kind: "execute",
        title: "Run mcp_superbot-tools_read_factory_status",
      },
      expectAllow: false,
    },
    {
      label: "default profile still denies superbot-tools MCP calls",
      permissions: "default",
      mcpServers: attachedBuiltins,
      toolCall: {
        toolCallId: "tc-default",
        name: "mcp_superbot-tools_read_factory_status",
        kind: "other",
        title: "Run mcp_superbot-tools_read_factory_status",
      },
      expectAllow: false,
    },
  ];

  for (const tc of cases) {
    const harness = createHarness({
      requestPermission: true,
      permissionToolCall: tc.toolCall,
      permissionOptions: mcpOptions,
      thoughtChunks: [],
      textChunks: ["Done."],
    });
    try {
      const model = makeAntigravityAcpModel("gemini-2.5-pro", {
        cwd: harness.dir,
        dataDir: harness.dataDir,
        command: process.execPath,
        baseArgs: [harness.serverPath, harness.configPath],
        permissions: tc.permissions,
        mcpServers: tc.mcpServers,
      });
      const result = await model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check" }] }],
      });
      const denials =
        result.providerMetadata?.[ANTIGRAVITY_PROVIDER_ID]?.permissionDenials;
      assert.equal(denials, tc.expectAllow ? 0 : 1, tc.label);
      const permResponse = harness
        .readLogs()
        .find((entry) => entry.event === "permission_response");
      assert.deepEqual(
        permResponse?.outcome,
        {
          outcome: "selected",
          optionId: tc.expectAllow ? "opt-allow-once" : "opt-reject",
        },
        tc.label,
      );
    } finally {
      harness.cleanup();
    }
  }
});

// ─── 10. Per-turn fast-model routing and clean primary fallback ─────────────

type TurnModelResolvedInfo = {
  readonly routedModel: string;
  readonly requestedModel: string;
  readonly primaryModel: string;
  readonly effort?: string;
  readonly fallbackUsed: boolean;
};

function fastModelCallOptions(): LanguageModelV4CallOptions {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text: "привет" }] }],
    providerOptions: {
      antigravity: {
        model: "gemini-4-hydrogen",
        primaryModel: "gemini-4-neon",
        fallbackModel: "gemini-4-neon",
        thinkingEffort: "low",
      },
    },
  };
}

function makeFastRoutedHarnessModel(
  harness: TestHarness,
  sessionId: string,
  onTurnModelResolved?: (info: TurnModelResolvedInfo) => void,
) {
  const options = {
    sessionId,
    cwd: harness.dir,
    dataDir: harness.dataDir,
    command: process.execPath,
    baseArgs: [harness.serverPath, harness.configPath],
    onTurnModelResolved,
  } as Parameters<typeof makeAntigravityAcpModel>[1] & {
    readonly onTurnModelResolved?: (info: TurnModelResolvedInfo) => void;
  };
  return makeAntigravityAcpModel("gemini-4-neon", options);
}

function modelConfigValues(logs: LogEntry[]): string[] {
  return logs
    .filter(
      (entry) =>
        entry.event === "request" &&
        entry.method === "session/set_config_option" &&
        (entry.params as Record<string, unknown>).configId === "model",
    )
    .map((entry) => String((entry.params as Record<string, unknown>).value));
}

function promptStartCount(logs: LogEntry[]): number {
  return logs.filter((entry) => entry.event === "prompt_start").length;
}

function finishAntigravityMetadata(
  parts: LanguageModelV4StreamPart[],
): Record<string, unknown> {
  const finish = parts.find((part) => part.type === "finish");
  assert.ok(finish !== undefined);
  const metadata = finish.providerMetadata?.[ANTIGRAVITY_PROVIDER_ID];
  assert.ok(metadata !== undefined && typeof metadata === "object");
  return metadata;
}

test("a fast-model set_config_option failure falls back once to the primary model", async () => {
  const harness = createHarness({
    failSetConfigForModels: ["gemini-4-hydrogen"],
    thoughtChunks: [],
    textChunks: ["recovered"],
  });
  try {
    let resolved: TurnModelResolvedInfo | undefined;
    const model = makeFastRoutedHarnessModel(
      harness,
      "eve-fast-set-config",
      (info) => {
        resolved = info;
      },
    );
    const { stream } = await model.doStream(fastModelCallOptions());
    const parts = await collectStream(stream);

    assert.equal(
      parts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.delta)
        .join(""),
      "recovered",
    );
    assert.deepEqual(modelConfigValues(harness.readLogs()), [
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
    assert.equal(promptStartCount(harness.readLogs()), 1);

    const responseMetadata = parts.find(
      (part) => part.type === "response-metadata",
    );
    assert.equal(responseMetadata?.modelId, "gemini-4-neon");
    const metadata = finishAntigravityMetadata(parts);
    assert.equal(metadata.routedModel, "gemini-4-neon");
    assert.equal(metadata.requestedModel, "gemini-4-hydrogen");
    assert.equal(metadata.primaryModel, "gemini-4-neon");
    assert.equal(metadata.effort, "low");
    assert.equal(metadata.fallbackUsed, true);
    assert.deepEqual(resolved, {
      routedModel: "gemini-4-neon",
      requestedModel: "gemini-4-hydrogen",
      primaryModel: "gemini-4-neon",
      effort: "low",
      fallbackUsed: true,
    });

    const saved = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    ).get("eve-fast-set-config");
    assert.equal(saved?.model, "gemini-4-neon");
  } finally {
    harness.cleanup();
  }
});

test("a pre-text fast-model session/prompt failure retries once on the primary model", async () => {
  const harness = createHarness({
    failPromptForModels: ["gemini-4-hydrogen"],
    thoughtChunks: [],
    textChunks: ["primary answer"],
  });
  try {
    const model = makeFastRoutedHarnessModel(harness, "eve-fast-prompt");
    const { stream } = await model.doStream(fastModelCallOptions());
    const parts = await collectStream(stream);

    assert.equal(
      parts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.delta)
        .join(""),
      "primary answer",
    );
    assert.deepEqual(modelConfigValues(harness.readLogs()), [
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
    assert.equal(promptStartCount(harness.readLogs()), 2);
    assert.equal(finishAntigravityMetadata(parts).fallbackUsed, true);
  } finally {
    harness.cleanup();
  }
});

test("a fast-model process exit starts a fresh ACP process for the primary fallback", async () => {
  const harness = createHarness({
    exitOnSetConfigForModels: ["gemini-4-hydrogen"],
    thoughtChunks: [],
    textChunks: ["restarted"],
  });
  try {
    const model = makeFastRoutedHarnessModel(harness, "eve-fast-exit");
    const { stream } = await model.doStream(fastModelCallOptions());
    const parts = await collectStream(stream);

    assert.equal(
      parts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.delta)
        .join(""),
      "restarted",
    );
    const logs = harness.readLogs();
    assert.equal(logs.filter((entry) => entry.event === "boot").length, 2);
    assert.deepEqual(modelConfigValues(logs), [
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]);
    assert.equal(promptStartCount(logs), 1);
    assert.equal(finishAntigravityMetadata(parts).fallbackUsed, true);
  } finally {
    harness.cleanup();
  }
});

test("auth failure on the fast model never falls back", async () => {
  const harness = createHarness({
    failSetConfigForModels: ["gemini-4-hydrogen"],
    setConfigFailureCode: -32000,
    setConfigFailureMessage: "authentication required",
  });
  try {
    const model = makeFastRoutedHarnessModel(harness, "eve-fast-auth");
    const { stream } = await model.doStream(fastModelCallOptions());
    await assert.rejects(collectStream(stream), /authentication required/iu);
    assert.deepEqual(modelConfigValues(harness.readLogs()), [
      "gemini-4-hydrogen",
    ]);
    assert.equal(promptStartCount(harness.readLogs()), 0);
  } finally {
    harness.cleanup();
  }
});

test("a prompt failure after assistant text has started never falls back", async () => {
  const harness = createHarness({
    failPromptForModels: ["gemini-4-hydrogen"],
    emitTextBeforePromptError: true,
    thoughtChunks: [],
  });
  try {
    const model = makeFastRoutedHarnessModel(harness, "eve-fast-post-output");
    const { stream } = await model.doStream(fastModelCallOptions());
    await assert.rejects(collectStream(stream), /fast model prompt failed/iu);
    assert.deepEqual(modelConfigValues(harness.readLogs()), [
      "gemini-4-hydrogen",
    ]);
    assert.equal(promptStartCount(harness.readLogs()), 1);
  } finally {
    harness.cleanup();
  }
});

test("an aborted fast-model turn never falls back", async () => {
  const harness = createHarness({ thoughtChunks: [], textChunks: ["unused"] });
  try {
    const model = makeFastRoutedHarnessModel(harness, "eve-fast-abort");
    const abort = new AbortController();
    abort.abort();
    const { stream } = await model.doStream({
      ...fastModelCallOptions(),
      abortSignal: abort.signal,
    });
    await assert.rejects(collectStream(stream));
    assert.equal(
      harness.readLogs().filter((entry) => entry.event === "request").length,
      0,
    );
  } finally {
    harness.cleanup();
  }
});

test("Landlock parent relay per-turn allowlist admits build_owner_digest only for pinned owner DMs and rejects it for factory groups, guest_dm, and group turns", async (t) => {
  const acpMod = (await import("./antigravity-acp.ts")) as Record<string, unknown>;
  const resolveRelayTools = acpMod.resolveLandlockOwnerRelayTools as
    | ((
        server: AcpMcpServer,
        vault: string,
        requestedTools?: readonly string[],
      ) => readonly string[] | null)
    | undefined;
  assert.ok(
    typeof resolveRelayTools === "function",
    "agent/lib/antigravity-acp.ts must export resolveLandlockOwnerRelayTools for per-turn Landlock relay separation",
  );

  const vault = "/tmp/fake-owner-vault";
  const ownerDmServer: AcpMcpServer = {
    name: "superbot-tools",
    command: process.execPath,
    args: ["superbot.ts"],
    env: [
      { name: "IVA_SCOPE_ROLE", value: "owner" },
      { name: "IVA_SCOPE_ID", value: "owner" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "701" },
      { name: "IVA_CHAT_ID", value: "701" },
    ],
  };
  const ownerFactoryGroupServer: AcpMcpServer = {
    name: "superbot-tools",
    command: process.execPath,
    args: ["superbot.ts"],
    env: [
      { name: "IVA_SCOPE_ROLE", value: "owner" },
      { name: "IVA_SCOPE_ID", value: "owner" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "701" },
      { name: "IVA_CHAT_ID", value: "-100900" },
      { name: "IVA_OWNER_FACTORY_GROUP", value: "1" },
      { name: "OWNER_FACTORY_GROUP_ID", value: "-100900" },
    ],
  };
  const guestServer: AcpMcpServer = {
    name: "superbot-tools",
    command: process.execPath,
    args: ["superbot.ts"],
    env: [
      { name: "IVA_SCOPE_ROLE", value: "guest_dm" },
      { name: "IVA_SCOPE_ID", value: "dm-42" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "42" },
      { name: "IVA_CHAT_ID", value: "42" },
    ],
  };
  const groupServer: AcpMcpServer = {
    name: "superbot-tools",
    command: process.execPath,
    args: ["superbot.ts"],
    env: [
      { name: "IVA_SCOPE_ROLE", value: "group" },
      { name: "IVA_SCOPE_ID", value: "group--1001" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "42" },
      { name: "IVA_CHAT_ID", value: "-1001" },
    ],
  };

  const dmAllowed = resolveRelayTools(ownerDmServer, vault);
  assert.ok(dmAllowed && dmAllowed.includes("build_owner_digest"), "pinned owner DM must admit build_owner_digest");
  assert.ok(dmAllowed.includes("read_factory_status"), "pinned owner DM must admit factory tools");

  // Even if caller mistakenly passes build_owner_digest on a factory-group turn, pin ceiling strips it.
  const factoryGroupAllowed = resolveRelayTools(ownerFactoryGroupServer, vault, [
    "read_factory_status",
    "build_owner_digest",
  ]);
  assert.ok(factoryGroupAllowed, "factory group must admit factory tools");
  assert.equal(
    factoryGroupAllowed.includes("build_owner_digest"),
    false,
    "factory group must NEVER admit build_owner_digest",
  );
  assert.ok(factoryGroupAllowed.includes("read_factory_status"));

  assert.equal(resolveRelayTools(guestServer, vault), null, "guest_dm must never receive a parent relay");
  assert.equal(resolveRelayTools(groupServer, vault), null, "group must never receive a parent relay");

  // Live Landlock ACP turn wire verification (runs whenever kernel Landlock ABI >= 1
  // and temp directories allow direct executable scripts).
  const probe = childProcess.spawnSync(
    "python3",
    [
      "-I",
      "-S",
      "-c",
      `import ctypes as c, platform
assert platform.system() == 'Linux' and platform.machine() in ('x86_64', 'aarch64', 'riscv64')
abi = c.CDLL(None, use_errno=True).syscall(444, None, 0, 1)
print(abi if abi >= 0 else -c.get_errno())`,
    ],
    { encoding: "utf8" },
  );
  assert.ifError(probe.error);
  const abi = Number(probe.stdout.trim());

  const execCheckDir = mkdtempSync(join(tmpdir(), "iva-acp-exec-check-"));
  t.after(() => rmSync(execCheckDir, { recursive: true, force: true }));
  const execCheckBin = join(execCheckDir, "probe.sh");
  writeFileSync(execCheckBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const execProbe = childProcess.spawnSync(execCheckBin, [], { encoding: "utf8" });
  const canExecInTmp = !execProbe.error && execProbe.status === 0;

  if (abi !== -constants.errno.ENOSYS && canExecInTmp) {
    assert.ok(Number.isInteger(abi) && abi >= 1, `Landlock ABI probe returned ${probe.stdout.trim()}`);

    const runLiveRelayTurn = async (mode: "owner_dm" | "owner_factory_group" | "guest_dm" | "group") => {
      const root = mkdtempSync(join(tmpdir(), `iva-acp-relay-${mode}-`));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const ownerVault = join(root, "owner-vault");
      const scopeId =
        mode === "guest_dm" ? "dm-42" : mode === "group" ? "group--1001" : "owner";
      const turnVault = scopeId === "owner" ? ownerVault : join(root, "scopes", scopeId);
      const home = join(root, "home");
      mkdirSync(ownerVault, { recursive: true });
      mkdirSync(turnVault, { recursive: true });
      mkdirSync(home, { recursive: true });

      const probeResultPath = join(turnVault, "relay-probe.json");
      const fakeAgy = join(turnVault, "fake-agy.mjs");
      writeFileSync(
        fakeAgy,
        `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    const superbot = (msg.params?.mcpServers ?? []).find((s) => s.name === "superbot-tools");
    const envMap = Object.fromEntries((superbot?.env ?? []).map((e) => [e.name, e.value]));
    const url = envMap.IVA_FACTORY_RELAY_URL;
    const token = envMap.IVA_FACTORY_RELAY_TOKEN;
    const out = { hasRelay: Boolean(url && token), hasOwnerTokenEnv: Boolean(envMap.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE) };
    if (url && token) {
      const post = async (name) => {
        const res = await fetch(url, {
          method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ name, arguments: {} }),
        });
        return { status: res.status, text: await res.text() };
      };
      out.digest = await post("build_owner_digest");
      out.status = await post("read_factory_status");
    }
    writeFileSync(${JSON.stringify(probeResultPath)}, JSON.stringify(out));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-relay-1" } }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-relay-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
}
`,
        { mode: 0o700 },
      );

      const parentCalls: string[] = [];
      const serverEnv =
        mode === "owner_dm"
          ? [
              { name: "IVA_SCOPE_ROLE", value: "owner" },
              { name: "IVA_SCOPE_ID", value: "owner" },
              { name: "IVA_SCOPE_VAULT", value: turnVault },
              { name: "IVA_USER_ID", value: "701" },
              { name: "IVA_CHAT_ID", value: "701" },
            ]
          : mode === "owner_factory_group"
            ? [
                { name: "IVA_SCOPE_ROLE", value: "owner" },
                { name: "IVA_SCOPE_ID", value: "owner" },
                { name: "IVA_SCOPE_VAULT", value: turnVault },
                { name: "IVA_USER_ID", value: "701" },
                { name: "IVA_CHAT_ID", value: "-100900" },
                { name: "IVA_OWNER_FACTORY_GROUP", value: "1" },
                { name: "OWNER_FACTORY_GROUP_ID", value: "-100900" },
              ]
            : mode === "guest_dm"
              ? [
                  { name: "IVA_SCOPE_ROLE", value: "guest_dm" },
                  { name: "IVA_SCOPE_ID", value: "dm-42" },
                  { name: "IVA_SCOPE_VAULT", value: turnVault },
                  { name: "IVA_USER_ID", value: "42" },
                  { name: "IVA_CHAT_ID", value: "42" },
                ]
              : [
                  { name: "IVA_SCOPE_ROLE", value: "group" },
                  { name: "IVA_SCOPE_ID", value: "group--1001" },
                  { name: "IVA_SCOPE_VAULT", value: turnVault },
                  { name: "IVA_USER_ID", value: "42" },
                  { name: "IVA_CHAT_ID", value: "-1001" },
                ];

      const scopeObj =
        mode === "guest_dm"
          ? ({ role: "guest_dm", id: "dm-42", vault: turnVault } as const)
          : mode === "group"
            ? ({ role: "group", id: "group--1001", vault: turnVault } as const)
            : ({ role: "owner", id: "owner", vault: turnVault } as const);

      const model = makeAntigravityAcpModel("gemini-2.5-pro", {
        cwd: turnVault,
        command: fakeAgy,
        permissions: "sandbox",
        scoped: false,
        scope: scopeObj,
        env: {
          IVA_LANDLOCK_SANDBOX: "1",
          ASSISTANT_VAULT_DIR: ownerVault,
          PATH: `${turnVault}:/usr/bin:/bin`,
          HOME: home,
          OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE: "/etc/hilbert/owner.token",
        },
        landlockMcp: () =>
          Promise.resolve({
            servers: [{ name: "superbot-tools", command: process.execPath, args: ["superbot.ts"], env: serverEnv }],
            readOnly: [],
            ownerFactoryCall: (name) => {
              parentCalls.push(name);
              return Promise.resolve({ content: [{ type: "text", text: JSON.stringify({ ok: true, name }) }] });
            },
          }),
      });

      await model.doGenerate({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "Probe relay" }],
          },
        ],
      });
      const observed = JSON.parse(readFileSync(probeResultPath, "utf8")) as {
        hasRelay: boolean;
        hasOwnerTokenEnv: boolean;
        digest?: { status: number; text: string };
        status?: { status: number; text: string };
      };
      return { observed, parentCalls };
    };

    const dmTurn = await runLiveRelayTurn("owner_dm");
    assert.equal(dmTurn.observed.hasRelay, true);
    assert.equal(dmTurn.observed.hasOwnerTokenEnv, false);
    assert.equal(dmTurn.observed.digest?.status, 200);
    assert.equal(dmTurn.observed.status?.status, 200);
    assert.deepEqual(dmTurn.parentCalls, ["build_owner_digest", "read_factory_status"]);

    const factoryGroupTurn = await runLiveRelayTurn("owner_factory_group");
    assert.equal(factoryGroupTurn.observed.hasRelay, true);
    assert.equal(factoryGroupTurn.observed.hasOwnerTokenEnv, false);
    assert.equal(factoryGroupTurn.observed.digest?.status, 400);
    assert.equal(factoryGroupTurn.observed.status?.status, 200);
    assert.deepEqual(factoryGroupTurn.parentCalls, ["read_factory_status"]);

    for (const role of ["guest_dm", "group"] as const) {
      const turn = await runLiveRelayTurn(role);
      assert.equal(turn.observed.hasRelay, false, `${role}: must not receive relay`);
      assert.equal(turn.observed.hasOwnerTokenEnv, false);
      assert.deepEqual(turn.parentCalls, []);
    }
  }
});
