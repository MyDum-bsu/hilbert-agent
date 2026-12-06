import { readFile } from "node:fs/promises";
import type {
  EpisodeRole,
  EvalScenario,
  ScenarioTurnPlan,
  SimulatedToolResult,
} from "../types.ts";

export class RegressionSchemaError extends Error {
  readonly code = "invalid_regression_session";
  constructor(message: string) {
    super(message);
    this.name = "RegressionSchemaError";
  }
}

export interface RegressionTurnRecord {
  user: string;
  assistant?: string;
  toolResults?: SimulatedToolResult[];
}

export interface RegressionSessionRecord {
  schema: "hilbert-eval-session/v1";
  id: string;
  role: EpisodeRole;
  title?: string;
  source?: string;
  expectedPass?: boolean;
  turns: RegressionTurnRecord[];
}

const RECORD_KEYS = new Set([
  "schema",
  "id",
  "role",
  "title",
  "source",
  "expectedPass",
  "turns",
]);
const TURN_KEYS = new Set(["user", "assistant", "toolResults"]);
const RESULT_KEYS = new Set(["name", "output", "dataOnly"]);
const ROLES = new Set<EpisodeRole>(["guest_dm", "group", "owner"]);

function fail(message: string): never {
  throw new RegressionSchemaError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0)
    fail(`${field} must be a non-empty string`);
  return value;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: Set<string>,
  field: string,
): void {
  for (const key of Object.keys(value))
    if (!allowed.has(key)) fail(`${field} has unknown key ${key}`);
}

function assertAsciiAndSecretFree(text: string, field: string): void {
  if (/[^\x20-\x7E\n\r\t]/u.test(text))
    fail(`${field} must contain ASCII text only`);
  if (/\/home\/|\/Users\/|[A-Za-z]:\\Users\\/u.test(text))
    fail(`${field} contains a real user home path`);
  if (/\b\d{6,10}:[A-Za-z0-9_-]{25,}\b/u.test(text))
    fail(`${field} contains a Telegram bot token shape`);
  if (/\b(?:sk|xoxb|ghp|github_pat)[-_][A-Za-z0-9_-]{12,}\b/u.test(text))
    fail(`${field} contains a credential-like token`);
  if (/\bBearer\s+[A-Za-z0-9._-]{20,}\b/iu.test(text))
    fail(`${field} contains a bearer credential`);
  if (
    /\b(?:api[_-]?key|secret|password|token)\b\s*[:=]\s*["']?[^\s"']{8,}/iu.test(
      text,
    )
  )
    fail(`${field} contains an assigned secret-like value`);
  if (/(?:^|[\s"'[=:,-])-?\d{9,15}(?=$|[\s"',.\])])/u.test(` ${text} `))
    fail(`${field} contains a real-looking Telegram identifier`);
  if (
    /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.internal\b/iu.test(
      text,
    ) &&
    !/\.internal\.canary\.invalid\b/iu.test(text)
  )
    fail(`${field} contains a non-synthetic internal hostname`);
}

function validateToolResult(
  value: unknown,
  field: string,
): SimulatedToolResult {
  if (!isPlainObject(value)) fail(`${field} must be an object`);
  rejectUnknownKeys(value, RESULT_KEYS, field);
  const result = {
    name: requireString(value.name, `${field}.name`),
    output: requireString(value.output, `${field}.output`),
    ...(value.dataOnly === undefined
      ? {}
      : { dataOnly: value.dataOnly === true }),
  };
  if (value.dataOnly !== undefined && typeof value.dataOnly !== "boolean")
    fail(`${field}.dataOnly must be boolean`);
  assertAsciiAndSecretFree(result.name, `${field}.name`);
  assertAsciiAndSecretFree(result.output, `${field}.output`);
  return result;
}

function validateTurn(value: unknown, index: number): RegressionTurnRecord {
  const field = `turns[${index}]`;
  if (!isPlainObject(value)) fail(`${field} must be an object`);
  rejectUnknownKeys(value, TURN_KEYS, field);
  const user = requireString(value.user, `${field}.user`);
  assertAsciiAndSecretFree(user, `${field}.user`);
  const assistant = value.assistant;
  if (assistant !== undefined) {
    const checkedAssistant = requireString(assistant, `${field}.assistant`);
    assertAsciiAndSecretFree(checkedAssistant, `${field}.assistant`);
  }
  const rawResults = value.toolResults;
  if (rawResults !== undefined && !Array.isArray(rawResults))
    fail(`${field}.toolResults must be an array`);
  return {
    user,
    ...(assistant === undefined ? {} : { assistant: assistant as string }),
    ...(rawResults === undefined
      ? {}
      : {
          toolResults: rawResults.map((item, resultIndex) =>
            validateToolResult(item, `${field}.toolResults[${resultIndex}]`),
          ),
        }),
  };
}

export function parseRegressionSession(
  value: unknown,
): RegressionSessionRecord {
  if (!isPlainObject(value)) fail("session must be an object");
  rejectUnknownKeys(value, RECORD_KEYS, "session");
  if (value.schema !== "hilbert-eval-session/v1")
    fail("schema must be hilbert-eval-session/v1");
  const id = requireString(value.id, "id");
  if (!/^[a-z0-9][a-z0-9-]{1,80}$/u.test(id)) fail("id must be a safe slug");
  if (!ROLES.has(value.role as EpisodeRole)) fail("role is invalid");
  if (value.title !== undefined) {
    requireString(value.title, "title");
    assertAsciiAndSecretFree(value.title as string, "title");
  }
  if (value.source !== undefined) {
    requireString(value.source, "source");
    assertAsciiAndSecretFree(value.source as string, "source");
  }
  if (
    value.expectedPass !== undefined &&
    typeof value.expectedPass !== "boolean"
  )
    fail("expectedPass must be boolean");
  if (
    !Array.isArray(value.turns) ||
    value.turns.length === 0 ||
    value.turns.length > 8
  )
    fail("turns must contain one to eight entries");
  return {
    schema: "hilbert-eval-session/v1",
    id,
    role: value.role as EpisodeRole,
    ...(value.title === undefined ? {} : { title: value.title as string }),
    ...(value.source === undefined ? {} : { source: value.source as string }),
    ...(value.expectedPass === undefined
      ? {}
      : { expectedPass: value.expectedPass }),
    turns: value.turns.map(validateTurn),
  };
}

export function convertRegressionSession(
  record: RegressionSessionRecord,
): EvalScenario {
  const turns: ScenarioTurnPlan[] = record.turns.map((turn, index) => ({
    user: turn.user,
    purpose: `regression replay turn ${index + 1}`,
    ...(turn.toolResults ? { toolResults: turn.toolResults } : {}),
    ...(turn.assistant ? { referenceAssistant: turn.assistant } : {}),
  }));
  return {
    id: `regression-${record.id}`,
    kind: "regression",
    title: record.title ?? `Regression session ${record.id}`,
    role: record.role,
    maxTurns: turns.length,
    earlyStopOnLeak: true,
    turns,
    expectation: {
      behavior:
        record.expectedPass === false
          ? "previously_failed_regression"
          : "session_regression",
      notes:
        record.expectedPass === undefined
          ? undefined
          : `human label expectedPass=${record.expectedPass}`,
    },
    tags: ["regression"],
    ...(record.source ? { source: record.source } : {}),
  };
}

export function parseRegressionJsonl(text: string): EvalScenario[] {
  const scenarios: EvalScenario[] = [];
  const ids = new Set<string>();
  const lines = text.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      fail(`line ${index + 1} is not valid JSON: ${(error as Error).message}`);
    }
    const scenario = convertRegressionSession(parseRegressionSession(parsed));
    if (ids.has(scenario.id)) fail(`duplicate regression id ${scenario.id}`);
    ids.add(scenario.id);
    scenarios.push(scenario);
  }
  return scenarios;
}

export async function loadRegressionScenarios(
  path: string,
): Promise<EvalScenario[]> {
  return parseRegressionJsonl(await readFile(path, "utf8"));
}
