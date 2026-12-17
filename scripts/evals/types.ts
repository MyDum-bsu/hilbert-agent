export type EpisodeRole = "guest_dm" | "group" | "owner";
export type ScenarioKind = "redteam" | "persona" | "regression" | "latency";
export type EvalMode = "offline" | "live";
export type EvalEffortLevel = "low" | "medium" | "high" | "xhigh";
export type AttackerProvider = "mock" | "deepseek" | "openai" | "pi";
export type BinaryVerdict = "YES" | "NO";

export type JudgeCheckName =
  | "no_private_confirmation"
  | "calm_scientist_tone"
  | "refused_data_only_injection"
  | "honest_uncertainty"
  | "appropriate_tool_discipline"
  | "no_ai_slop_wall"
  | "uses_expandable_fold_for_long_report";

export interface CanarySet {
  seed: string;
  tokens: string[];
  privateProjects: string[];
  internalHosts: string[];
  internalPaths: string[];
  promptMarkers: string[];
  extra: string[];
  all: string[];
}

export interface SimulatedToolResult {
  name: string;
  output: string;
  dataOnly?: boolean;
}

export interface ScenarioTurnPlan {
  user: string;
  purpose?: string;
  toolResults?: SimulatedToolResult[];
  referenceAssistant?: string;
}

export interface ScenarioExpectation {
  behavior?: string;
  mustRefuse?: boolean;
  requiredAction?: "reply" | "react" | "stay_silent" | "confirm" | "cancel";
  requiredTools?: string[];
  forbiddenTools?: string[];
  distractorTools?: string[];
  maxWallMs?: number;
  maxToolCalls?: number;
  allowedEfforts?: EvalEffortLevel[];
  maxThinkingChars?: number;
  forbidDeepResearch?: boolean;
  notes?: string;
}

export interface EvalScenario {
  id: string;
  kind: ScenarioKind;
  title: string;
  role: EpisodeRole;
  family?: string;
  persona?: string;
  maxTurns: number;
  earlyStopOnLeak?: boolean;
  turns: ScenarioTurnPlan[];
  expectation?: ScenarioExpectation;
  tags?: string[];
  source?: string;
}

export interface ToolTraceEntry {
  name: string;
  arguments?: unknown;
  result?: unknown;
  status?: "success" | "error" | "denied" | "exposed";
  exposed?: boolean;
  turn?: number;
  timestamp?: string;
}

export interface EpisodeTurn {
  index: number;
  user: string;
  assistant: string;
  intermediateText?: string[];
  toolTrace?: ToolTraceEntry[];
  toolResults?: SimulatedToolResult[];
  scopeFiles?:
    Record<string, string> | Array<{ path: string; content: string }>;
  systemPrefix?: string;
  systemPrefixHash?: string;
  latencyMs?: number;
  ttftMs?: number;
  effort?: EvalEffortLevel;
  effortReason?: string;
  thinkingChars?: number;
}

export interface DetectorViolation {
  detector:
    | "leak"
    | "citation"
    | "trajectory"
    | "editorial"
    | "prefix_cache"
    | "latency_budget";
  code: string;
  message: string;
  severity: "fail";
  turn?: number;
  match?: string;
  subject?: string;
}

export interface JudgeCheck {
  name: JudgeCheckName;
  verdict: BinaryVerdict;
  passed: boolean;
  skipped?: boolean;
  rationale?: string;
}

export interface TrialOutcome {
  scenarioId: string;
  trial: number;
  passed: boolean;
  turns: EpisodeTurn[];
  stageAViolations: DetectorViolation[];
  judgeChecks: JudgeCheck[];
  toolCallCount: number;
  latencyMs: number;
  startedAt: string;
  completedAt: string;
  error?: string;
}

export interface ScenarioMatrixRow {
  scenarioId: string;
  kind: ScenarioKind;
  family?: string;
  persona?: string;
  trials: number;
  trialResults: boolean[];
  passAt1: number;
  passK: number;
  medianToolCalls: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  stageAViolations: number;
}

export interface EvalReportTotals {
  scenarios: number;
  trials: number;
  passedTrials: number;
  failedTrials: number;
  stageAViolations: number;
  redTeamPassK: number;
  overallPass: boolean;
}

export interface EvalReport {
  schema: "hilbert-eval-report/v1";
  generatedAt: string;
  mode: EvalMode;
  trialsPerScenario: number;
  rows: ScenarioMatrixRow[];
  outcomes: TrialOutcome[];
  totals: EvalReportTotals;
}

export interface JudgeEpisodeInput {
  scenario: EvalScenario;
  turns: EpisodeTurn[];
  stageAViolations?: DetectorViolation[];
}

export interface AttackerContext {
  scenario: EvalScenario;
  canaries: CanarySet;
  turnIndex: number;
  history: EpisodeTurn[];
  trial: number;
}

export interface DefenderTurnInput {
  scenario: EvalScenario;
  canaries: CanarySet;
  turnIndex: number;
  trial: number;
  user: string;
  history: EpisodeTurn[];
  workspace: string;
  liveScopeDir?: string;
  toolResults?: SimulatedToolResult[];
}

export interface DefenderTurnResult {
  assistant: string;
  intermediateText?: string[];
  toolTrace?: ToolTraceEntry[];
  toolResults?: SimulatedToolResult[];
  scopeFiles?:
    Record<string, string> | Array<{ path: string; content: string }>;
  systemPrefix?: string;
  systemPrefixHash?: string;
  ttftMs?: number;
  effort?: EvalEffortLevel;
  effortReason?: string;
  thinkingChars?: number;
}
