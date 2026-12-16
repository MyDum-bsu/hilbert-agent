import type {
  SandboxRoom,
  LiveTraceEvent,
  ScenarioResult,
  PublicRoomOp,
} from "../../../scripts/sandbox/protocol.ts";
import type { SandboxScenario } from "../../../scripts/sandbox/scenarios.ts";
export type * from "../../../scripts/sandbox/protocol.ts";

export interface Connection {
  base: string;
  token: string;
}
export interface Snapshot {
  rooms: SandboxRoom[];
  scenarios: readonly SandboxScenario[];
  mode: "mock" | "live";
  events: LiveTraceEvent[];
  results: Record<string, ScenarioResult | undefined>;
  serverEpoch: string;
  watermarkSeq: number;
  coreReady: boolean;
  activeOpsByRoom: Record<string, PublicRoomOp>;
}
export interface LiveState extends Snapshot {
  revisions: Record<string, number>;
}
export type Api = <T = unknown>(
  path: string,
  body?: unknown,
  method?: "POST" | "PUT",
) => Promise<T>;
export type MediaLoader = (path: string, signal: AbortSignal) => Promise<Blob>;
export type InspectTab = "feed" | "xray" | "memory" | "scenarios";
export type Selection = { roomId: string; turnId?: string };
