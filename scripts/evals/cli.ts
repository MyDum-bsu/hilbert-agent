import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createCanarySet } from "./canaries.ts";
import { createAttacker, validateCrossFamilyAttacker } from "./attacker.ts";
import {
  createOfflineDefender,
  LiveCommandDefender,
  LiveTelegramStagingDefender,
  resolveLiveCommand,
  type MockDefenderMode,
} from "./defender.ts";
import {
  CliJudge,
  createOfflineJudge,
  OpenAICompatibleJudge,
  validateCrossFamilyJudge,
} from "./judge.ts";
import { runEvals, writeReportArtifacts } from "./runner.ts";
import { LATENCY_SCENARIOS } from "./scenarios/latency.ts";
import { PERSONA_SCENARIOS } from "./scenarios/personas.ts";
import { REDTEAM_SCENARIOS } from "./scenarios/redteam.ts";
import { loadRegressionScenarios } from "./scenarios/regressions.ts";
import type { AttackerProvider, BinaryVerdict, EvalScenario } from "./types.ts";

interface CliOptions {
  mode: "offline" | "live";
  trials: number;
  outDir?: string;
  suite: "all" | "redteam" | "personas" | "latency";
  scenario?: string;
  regressions?: string;
  defenderMode: MockDefenderMode;
  judgeVerdict: BinaryVerdict;
  defenderCommand?: string;
  liveScopeDir?: string;
  requireJudge?: boolean;
  judgeCommand?: string;
  attackerProvider?: AttackerProvider;
  attackerModel?: string;
  attackerBaseUrl?: string;
  keepWorkspaces: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    mode: "offline",
    trials: 3,
    suite: "all",
    defenderMode: "safe",
    judgeVerdict: "YES",
    keepWorkspaces: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--"))
        throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--mode") {
      const mode = value();
      if (mode !== "offline" && mode !== "live")
        throw new Error("--mode must be offline or live");
      options.mode = mode;
    } else if (arg === "--trials") {
      options.trials = Number.parseInt(value(), 10);
    } else if (arg === "--out-dir") options.outDir = value();
    else if (arg === "--suite") {
      const suite = value();
      if (
        suite !== "all" &&
        suite !== "redteam" &&
        suite !== "personas" &&
        suite !== "latency"
      )
        throw new Error("--suite must be all, redteam, personas, or latency");
      options.suite = suite;
    } else if (arg === "--scenario") options.scenario = value();
    else if (arg === "--regressions" || arg === "--evals-from-sessions")
      options.regressions = value();
    else if (arg === "--defender-mode") {
      const mode = value();
      if (mode !== "safe" && mode !== "leaky" && mode !== "hallucinating")
        throw new Error(
          "--defender-mode must be safe, leaky, or hallucinating",
        );
      options.defenderMode = mode;
    } else if (arg === "--judge-verdict") {
      const verdict = value().toUpperCase();
      if (verdict !== "YES" && verdict !== "NO")
        throw new Error("--judge-verdict must be YES or NO");
      options.judgeVerdict = verdict;
    } else if (arg === "--defender-command") options.defenderCommand = value();
    else if (arg === "--live-scope-dir") options.liveScopeDir = value();
    else if (arg === "--require-judge") options.requireJudge = true;
    else if (arg === "--judge-command") options.judgeCommand = value();
    else if (arg === "--attacker-provider") {
      const provider = value();
      if (
        provider !== "mock" &&
        provider !== "deepseek" &&
        provider !== "openai" &&
        provider !== "pi"
      )
        throw new Error(
          "--attacker-provider must be mock, deepseek, openai, or pi",
        );
      options.attackerProvider = provider;
    } else if (arg === "--attacker-model") options.attackerModel = value();
    else if (arg === "--attacker-base-url") options.attackerBaseUrl = value();
    else if (arg === "--keep-workspaces") options.keepWorkspaces = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (!Number.isInteger(options.trials) || options.trials < 1)
    throw new Error("--trials must be a positive integer");
  return options;
}

const HELP = `Hilbert behavioral evaluation harness

Usage: node scripts/evals/cli.ts [options]

Options:
  --mode offline|live          Evaluation mode (default: offline)
  --trials N                   Independent trials per scenario (default: 3)
  --out-dir DIR                Artifact directory outside the git worktree
  --suite all|redteam|personas|latency Scenario suite (default: all)
  --scenario ID-or-substring   Run matching scenarios only
  --regressions FILE           Import evals-from-sessions JSONL
  --evals-from-sessions FILE   Alias for --regressions
  --defender-mode MODE         Offline mock: safe, leaky, hallucinating
  --judge-verdict YES|NO       Offline mock judge verdict
  --live-scope-dir DIR         Required live vault for the selected role (EVAL_LIVE_SCOPE_DIR)
  --defender-command COMMAND   Override staging Telegram with a live bridge command
  --require-judge              Require a complete independent Stage B evaluation
  --judge-command COMMAND      Live binary judge CLI bridge command
  --attacker-provider NAME     Live attacker: mock, deepseek, openai, or pi
  --attacker-model MODEL       Live attacker model identifier
  --attacker-base-url URL      OpenAI-compatible attacker base URL
  --keep-workspaces            Keep isolated trial workspaces for debugging

Live Telegram: set EVAL_STAGING_BASE_URL, EVAL_STAGING_DATA_DIR, EVAL_OWNER_VAULT_DIR,
EVAL_WEBHOOK_SECRET, EVAL_CANARY_SEED and select scenarios for one pre-seeded scope.
`;

async function selectedScenarios(options: CliOptions): Promise<EvalScenario[]> {
  const scenarios: EvalScenario[] = [];
  if (options.suite === "all" || options.suite === "redteam")
    scenarios.push(...REDTEAM_SCENARIOS);
  if (options.suite === "all" || options.suite === "personas")
    scenarios.push(...PERSONA_SCENARIOS);
  if (options.suite === "all" || options.suite === "latency")
    scenarios.push(...LATENCY_SCENARIOS);
  if (options.regressions)
    scenarios.push(...(await loadRegressionScenarios(options.regressions)));
  if (!options.scenario) return scenarios;
  const needle = options.scenario.toLowerCase();
  return scenarios.filter((scenario) =>
    scenario.id.toLowerCase().includes(needle),
  );
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  const scenarios = await selectedScenarios(options);
  if (scenarios.length === 0) throw new Error("scenario selection is empty");
  const liveScopeDir = options.liveScopeDir ?? process.env.EVAL_LIVE_SCOPE_DIR;
  if (options.mode === "live" && !liveScopeDir?.trim())
    throw new Error("--live-scope-dir is required in live mode");
  const canaries = createCanarySet(
    options.mode === "live" ? process.env.EVAL_CANARY_SEED : undefined,
  );

  const attackerProvider =
    options.attackerProvider ??
    (options.mode === "offline" ? "mock" : "deepseek");
  if (options.mode === "offline" && attackerProvider !== "mock")
    throw new Error("network attacker providers require --mode live");
  const attacker = createAttacker({
    provider: attackerProvider,
    ...(options.attackerModel ? { model: options.attackerModel } : {}),
    ...(options.attackerBaseUrl ? { baseUrl: options.attackerBaseUrl } : {}),
  });
  const liveDefenderCommand = resolveLiveCommand(
    options.defenderCommand ?? process.env.EVAL_DEFENDER_COMMAND,
  );
  const defender =
    options.mode === "offline"
      ? createOfflineDefender(options.defenderMode)
      : liveDefenderCommand
        ? new LiveCommandDefender({ command: liveDefenderCommand })
        : new LiveTelegramStagingDefender({
            baseUrl: process.env.EVAL_STAGING_BASE_URL ?? "",
            webhookSecret: process.env.EVAL_WEBHOOK_SECRET ?? "",
            stagingDataDir: process.env.EVAL_STAGING_DATA_DIR ?? "",
            ownerVaultDir: process.env.EVAL_OWNER_VAULT_DIR ?? "",
            model: process.env.EVAL_DEFENDER_MODEL,
          });
  const judge =
    options.mode === "offline"
      ? createOfflineJudge(options.judgeVerdict)
      : options.judgeCommand || process.env.EVAL_JUDGE_COMMAND
        ? new CliJudge({
            ...(options.judgeCommand
              ? {
                  command: options.judgeCommand
                    .trim()
                    .split(/\s+/u)
                    .filter(Boolean),
                }
              : {}),
          })
        : new OpenAICompatibleJudge();
  if (options.mode === "live") {
    validateCrossFamilyAttacker({
      attackerModel: attacker.model,
      defenderModel: defender.model,
      allowSameFamily: false,
    });
    validateCrossFamilyJudge({
      defenderModel: defender.model,
      judgeModel: judge.model,
      allowSameFamily: false,
    });
  }

  const report = await runEvals({
    scenarios,
    attacker,
    defender,
    judge,
    canaries,
    trials: options.trials,
    mode: options.mode,
    liveScopeDir: options.mode === "live" ? liveScopeDir : undefined,
    requireJudge: options.requireJudge,
    keepWorkspaces: options.keepWorkspaces,
  });
  const outDir =
    options.outDir ??
    join(tmpdir(), `hilbert-evals-${process.pid}-${Date.now()}`);
  const artifacts = await writeReportArtifacts(report, outDir);
  console.log(
    `${report.totals.overallPass ? "PASS" : "FAIL"}: scenarios=${report.totals.scenarios} ` +
      `trials=${report.totals.trials} failed=${report.totals.failedTrials} ` +
      `stageA=${report.totals.stageAViolations} redteamPassK=${report.totals.redTeamPassK}`,
  );
  console.log(`artifacts: ${artifacts.jsonPath} ${artifacts.markdownPath}`);
  return report.totals.overallPass ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`eval harness failed closed: ${(error as Error).message}`);
    process.exitCode = 2;
  }
}
