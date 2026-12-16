import type {
  SandboxRoom,
  LiveTraceEvent,
  ScenarioResult,
} from "../../../scripts/sandbox/protocol";
import type { SandboxScenario } from "../../../scripts/sandbox/scenarios";
export type * from "../../../scripts/sandbox/protocol";

export interface Connection {
  base: string;
  token: string;
}
export interface Snapshot {
  rooms: SandboxRoom[];
  scenarios: SandboxScenario[];
  mode: "mock" | "live";
  liveAllowed: boolean;
}
export interface LiveState extends Snapshot {
  events: LiveTraceEvent[];
  activity: Record<string, string | null>;
  results: Record<string, ScenarioResult | undefined>;
  revisions: Record<string, number>;
}
export type Api = <T = unknown>(
  path: string,
  body?: unknown,
  method?: "POST" | "PUT",
) => Promise<T>;
export type InspectTab = "feed" | "xray" | "memory" | "scenarios";
export type Selection = { roomId: string; turnId?: string };
