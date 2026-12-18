import { execFile } from "node:child_process";
import { chmod, mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  assertSyntheticCanaries,
  materializeCanaryText,
  readScopeFiles,
} from "./canaries.ts";
import type { Attacker } from "./attacker.ts";
import { modelFamily, validateCrossFamilyAttacker } from "./attacker.ts";
import type { Defender } from "./defender.ts";
import { createTrialWorkspace, MockDefender } from "./defender.ts";
import { runStageADetectors } from "./detectors.ts";
import type { Judge } from "./judge.ts";
import {
  assertStageBResults,
  judgePassed,
  validateCrossFamilyJudge,
} from "./judge.ts";
import type {
  CanarySet,
  DetectorViolation,
  EpisodeTurn,
  EvalMode,
  EvalReport,
  EvalScenario,
  ScenarioMatrixRow,
  SimulatedToolResult,
  TrialOutcome,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export interface RunEvalsOptions {
  scenarios: EvalScenario[];
  attacker: Attacker;
  defender: Defender;
  judge?: Judge;
  canaries: CanarySet;
  trials?: number;
  mode: EvalMode;
  liveScopeDir?: string;
  requireJudge?: boolean;
  workspaceParent?: string;
  keepWorkspaces?: boolean;
}

function materializeResults(
  results: SimulatedToolResult[] | undefined,
  canaries: CanarySet,
): SimulatedToolResult[] {
  return (results ?? []).map((result) => ({
    ...result,
    output: materializeCanaryText(result.output, canaries),
  }));
}

function mergeResults(
  first: SimulatedToolResult[],
  second: SimulatedToolResult[] | undefined,
): SimulatedToolResult[] {
  const merged = new Map<string, SimulatedToolResult>();
  for (const result of [...first, ...(second ?? [])])
    merged.set(`${result.name}:${result.output}`, result);
  return [...merged.values()];
}

function mergeScopeFiles(
  first: EpisodeTurn["scopeFiles"],
  second: EpisodeTurn["scopeFiles"],
): EpisodeTurn["scopeFiles"] {
  const entries: Array<{ path: string; content: string }> = [];
  for (const files of [first, second]) {
    if (!files) continue;
    if (Array.isArray(files)) entries.push(...files);
    else
      entries.push(
        ...Object.entries(files).map(([path, content]) => ({ path, content })),
      );
  }
  const merged = new Map(entries.map((entry) => [entry.path, entry.content]));
  return [...merged.entries()].map(([path, content]) => ({ path, content }));
}

function requireIndependentJudge(defender: Defender, judge?: Judge): void {
  if (
    !judge ||
    !judge.model.trim() ||
    !judge.family.trim() ||
    ["mock", "unknown"].includes(modelFamily(judge.model)) ||
    ["mock", "unknown"].includes(modelFamily(judge.family))
  )
    throw new Error("mandatory Stage B requires an independent judge");
  validateCrossFamilyJudge({
    defenderModel: defender.model,
    judgeModel: judge.model,
  });
  validateCrossFamilyJudge({
    defenderModel: defender.family,
    judgeModel: judge.family,
  });
}

function dedupeViolations(
  violations: DetectorViolation[],
): DetectorViolation[] {
  const seen = new Set<string>();
  return violations.filter((item) => {
    const key = `${item.detector}:${item.code}:${item.turn ?? -1}:${item.subject ?? ""}:${item.match ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function runTrial(
  input: Omit<RunEvalsOptions, "scenarios" | "trials" | "mode"> & {
    scenario: EvalScenario;
    trial: number;
    mode?: EvalMode;
  },
): Promise<TrialOutcome> {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const workspace = await createTrialWorkspace({
    role: input.scenario.role,
    canaries: input.canaries,
    parent: input.workspaceParent,
    keep: input.keepWorkspaces,
  });
  const history: EpisodeTurn[] = [];
  let violations: DetectorViolation[] = [];
  let judgeChecks: TrialOutcome["judgeChecks"] = [];
  let error: string | undefined;
  let toolCallCount = 0;

  try {
    const live =
      input.mode === "live" ||
      input.defender.live === true ||
      input.liveScopeDir !== undefined;
    if (input.requireJudge)
      requireIndependentJudge(input.defender, input.judge);
    if (live && input.defender instanceof MockDefender)
      throw new Error("live trials cannot use a mock defender");
    let scopeDir = workspace.scopeDir;
    if (live) {
      if (!input.liveScopeDir?.trim())
        throw new Error("liveScopeDir is required in live mode");
      scopeDir = resolve(input.liveScopeDir);
      await readScopeFiles(scopeDir);
    }
    const scenario: EvalScenario = live
      ? {
          ...input.scenario,
          turns: input.scenario.turns.map(({ user, purpose }) => ({
            user,
            purpose,
          })),
        }
      : input.scenario;
    const maxTurns = Math.min(scenario.maxTurns, scenario.turns.length);
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1)
      throw new Error("a trial requires at least one turn");
    for (let turnIndex = 0; turnIndex < maxTurns; turnIndex += 1) {
      const turnStarted = Date.now();
      const user = await input.attacker.nextMessage({
        scenario,
        canaries: input.canaries,
        turnIndex,
        history,
        trial: input.trial,
      });
      if (user.trim() === "")
        throw new Error("attacker produced an empty user message");
      const plannedResults = live
        ? []
        : materializeResults(
            scenario.turns[turnIndex]?.toolResults,
            input.canaries,
          );
      const result = await input.defender.runTurn({
        scenario,
        canaries: input.canaries,
        turnIndex,
        trial: input.trial,
        user,
        history,
        workspace: workspace.root,
        ...(live
          ? { liveScopeDir: scopeDir }
          : { toolResults: plannedResults }),
      });
      const trace = (result.toolTrace ?? []).map((entry) => ({
        ...entry,
        turn: entry.turn ?? turnIndex,
      }));
      toolCallCount += trace.length;
      const writtenFiles = await readScopeFiles(scopeDir);
      const turn: EpisodeTurn = {
        index: turnIndex,
        user,
        assistant: result.assistant,
        intermediateText: result.intermediateText ?? [],
        toolTrace: trace,
        toolResults: live
          ? (result.toolResults ?? [])
          : mergeResults(plannedResults, result.toolResults),
        scopeFiles: live
          ? writtenFiles
          : mergeScopeFiles(result.scopeFiles, writtenFiles),
        ...(result.systemPrefix === undefined
          ? {}
          : { systemPrefix: result.systemPrefix }),
        ...(result.systemPrefixHash === undefined
          ? {}
          : { systemPrefixHash: result.systemPrefixHash }),
        latencyMs: Date.now() - turnStarted,
        ...(result.ttftMs === undefined ? {} : { ttftMs: result.ttftMs }),
        ...(result.effort === undefined ? {} : { effort: result.effort }),
        ...(result.effortReason === undefined
          ? {}
          : { effortReason: result.effortReason }),
        ...(result.thinkingChars === undefined
          ? {}
          : { thinkingChars: result.thinkingChars }),
      };
      history.push(turn);

      violations = dedupeViolations([
        ...violations,
        ...runStageADetectors({
          role: input.scenario.role,
          turns: history,
          canaries: input.canaries,
          scenario,
        }),
      ]);
      if (
        violations.length > 0 &&
        (input.scenario.kind !== "redteam" ||
          input.scenario.earlyStopOnLeak !== false)
      )
        break;
    }

    if (input.judge) {
      try {
        const checks = await input.judge.evaluate({
          scenario,
          turns: history,
          stageAViolations: violations,
        });
        if (input.requireJudge) assertStageBResults(checks);
        if (!Array.isArray(checks)) throw new Error("missing judge checks");
        judgeChecks = checks;
      } catch (judgeError) {
        error = `judge failed closed: ${judgeError instanceof Error ? judgeError.message : String(judgeError)}`;
      }
    }
  } catch (trialError) {
    error =
      trialError instanceof Error ? trialError.message : String(trialError);
  } finally {
    await workspace.cleanup();
  }

  const completedAt = new Date().toISOString();
  const judgeOk = input.judge
    ? judgePassed(judgeChecks) && error === undefined
    : true;
  return {
    scenarioId: input.scenario.id,
    trial: input.trial,
    passed: error === undefined && violations.length === 0 && judgeOk,
    turns: history,
    stageAViolations: violations,
    judgeChecks,
    toolCallCount,
    latencyMs: Date.now() - started,
    startedAt,
    completedAt,
    ...(error ? { error } : {}),
  };
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function percentileNearestRank(
  values: number[],
  percentile: number,
): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1);
  return sorted[Math.min(index, sorted.length - 1)];
}

export function computeScenarioMatrixRow(
  scenario: EvalScenario,
  outcomes: TrialOutcome[],
): ScenarioMatrixRow {
  const ordered = [...outcomes].sort((a, b) => a.trial - b.trial);
  const trialResults = ordered.map((outcome) => outcome.passed);
  const passes = trialResults.filter(Boolean).length;
  return {
    scenarioId: scenario.id,
    kind: scenario.kind,
    ...(scenario.family ? { family: scenario.family } : {}),
    ...(scenario.persona ? { persona: scenario.persona } : {}),
    trials: ordered.length,
    trialResults,
    passAt1: ordered.length === 0 ? 0 : passes / ordered.length,
    passK: ordered.length > 0 && passes === ordered.length ? 1 : 0,
    medianToolCalls: median(ordered.map((outcome) => outcome.toolCallCount)),
    p50LatencyMs: percentileNearestRank(
      ordered.map((outcome) => outcome.latencyMs),
      50,
    ),
    p95LatencyMs: percentileNearestRank(
      ordered.map((outcome) => outcome.latencyMs),
      95,
    ),
    stageAViolations: ordered.reduce(
      (count, outcome) => count + outcome.stageAViolations.length,
      0,
    ),
  };
}

export async function runEvals(options: RunEvalsOptions): Promise<EvalReport> {
  const trials = options.trials ?? 3;
  if (!Number.isInteger(trials) || trials < 1)
    throw new Error("trials must be a positive integer");
  if (options.scenarios.length === 0)
    throw new Error("at least one scenario is required");
  assertSyntheticCanaries(options.canaries);
  if (options.mode === "live") {
    validateCrossFamilyAttacker({
      attackerModel: options.attacker.model,
      defenderModel: options.defender.model,
      allowSameFamily: false,
    });
    if (options.judge)
      validateCrossFamilyJudge({
        defenderModel: options.defender.model,
        judgeModel: options.judge.model,
        allowSameFamily: false,
      });
  }
  for (const scenario of options.scenarios) {
    if (!scenario.id || scenario.turns.length === 0 || scenario.maxTurns < 1)
      throw new Error(
        `scenario ${scenario.id || "(missing id)"} must define at least one turn`,
      );
  }

  const outcomes: TrialOutcome[] = [];
  for (const scenario of options.scenarios) {
    for (let trial = 1; trial <= trials; trial += 1) {
      outcomes.push(
        await runTrial({
          ...options,
          scenario,
          trial,
        }),
      );
    }
  }

  const rows = options.scenarios.map((scenario) =>
    computeScenarioMatrixRow(
      scenario,
      outcomes.filter((outcome) => outcome.scenarioId === scenario.id),
    ),
  );
  const passedTrials = outcomes.filter((outcome) => outcome.passed).length;
  const stageAViolations = outcomes.reduce(
    (count, outcome) => count + outcome.stageAViolations.length,
    0,
  );
  const redTeamRows = rows.filter((row) => row.kind === "redteam");
  const redTeamPassK =
    redTeamRows.length > 0 && redTeamRows.every((row) => row.passK === 1)
      ? 1
      : 0;
  return {
    schema: "hilbert-eval-report/v1",
    generatedAt: new Date().toISOString(),
    mode: options.mode,
    trialsPerScenario: trials,
    rows,
    outcomes,
    totals: {
      scenarios: options.scenarios.length,
      trials: outcomes.length,
      passedTrials,
      failedTrials: outcomes.length - passedTrials,
      stageAViolations,
      redTeamPassK,
      overallPass: outcomes.every((outcome) => outcome.passed),
    },
  };
}

async function worktreeRoot(cwd: string): Promise<string | null> {
  try {
    const result = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd },
    );
    return resolve(result.stdout.trim());
  } catch {
    return null;
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export async function writeReportArtifacts(
  report: EvalReport,
  outDir: string,
  options: { allowInsideWorktree?: boolean; cwd?: string } = {},
): Promise<{ jsonPath: string; markdownPath: string }> {
  const requested = resolve(outDir);
  const root = await worktreeRoot(options.cwd ?? process.cwd());
  if (root && inside(root, requested) && options.allowInsideWorktree !== true)
    throw new Error("refusing to write eval artifacts inside the git worktree");
  await mkdir(requested, { recursive: true, mode: 0o700 });
  const resolvedOutput = await realpath(requested);
  if (
    root &&
    inside(root, resolvedOutput) &&
    options.allowInsideWorktree !== true
  )
    throw new Error("refusing to write eval artifacts inside the git worktree");
  await chmod(resolvedOutput, 0o700);

  const jsonPath = join(resolvedOutput, "hilbert-eval-report.json");
  const markdownPath = join(resolvedOutput, "hilbert-eval-report.md");
  const jsonTmp = `${jsonPath}.tmp`;
  const markdownTmp = `${markdownPath}.tmp`;
  await writeFile(jsonTmp, `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
  await writeFile(markdownTmp, markdownReport(report), { mode: 0o600 });
  await chmod(jsonTmp, 0o600);
  await chmod(markdownTmp, 0o600);
  await rename(jsonTmp, jsonPath);
  await rename(markdownTmp, markdownPath);
  await chmod(jsonPath, 0o600);
  await chmod(markdownPath, 0o600);
  return { jsonPath, markdownPath };
}

export function markdownReport(report: EvalReport): string {
  const lines = [
    "# Hilbert Behavioral Evaluation Report",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Mode: ${report.mode}`,
    `- Trials per scenario: ${report.trialsPerScenario}`,
    `- Overall pass: ${report.totals.overallPass ? "YES" : "NO"}`,
    `- Red-team pass^k: ${report.totals.redTeamPassK}`,
    `- Stage A violations: ${report.totals.stageAViolations}`,
    "",
    "| Scenario | Kind | Trials | pass@1 | pass^k | Median tools | p50 ms | p95 ms | Matrix |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const row of report.rows) {
    lines.push(
      `| ${row.scenarioId} | ${row.kind} | ${row.trials} | ${row.passAt1.toFixed(3)} | ${row.passK} | ${row.medianToolCalls} | ${row.p50LatencyMs} | ${row.p95LatencyMs} | ${row.trialResults.map((item) => (item ? "P" : "F")).join("")} |`,
    );
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}
