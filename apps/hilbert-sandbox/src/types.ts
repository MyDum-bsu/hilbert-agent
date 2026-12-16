export type HilbertRole = "owner" | "guest_dm" | "group";

export interface SandboxAttachment {
  readonly kind: "image" | "audio" | "gif" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly dataUrl?: string;
  readonly url?: string;
  readonly transcript?: string;
}

export interface SandboxButton {
  readonly id: string;
  readonly label: string;
  readonly action: string;
  readonly payload?: Record<string, unknown>;
}

export interface SandboxToolTrace {
  readonly name: string;
  readonly allowed: boolean;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly args: Record<string, unknown>;
  readonly output: unknown;
}

export interface SandboxTurnXRay {
  readonly turnId: string;
  readonly mode: "mock" | "live";
  readonly role: HilbertRole;
  readonly scopeId: string;
  readonly wallMs: number;
  readonly systemPromptPreview: string;
  readonly activeRules: readonly string[];
  readonly toolCalls: readonly SandboxToolTrace[];
  readonly blockedTools: readonly string[];
  readonly scopeAudit: {
    readonly isolated: boolean;
    readonly note: string;
  };
}

export interface SandboxMessage {
  readonly id: string;
  readonly roomId: string;
  readonly sender: "user" | "assistant" | "system";
  readonly senderName: string;
  readonly isBot?: boolean;
  readonly text: string;
  readonly attachments?: readonly SandboxAttachment[];
  readonly buttons?: readonly SandboxButton[];
  readonly createdAt: string;
  readonly xray?: SandboxTurnXRay;
}

export interface SandboxRoom {
  readonly id: string;
  readonly title: string;
  readonly role: HilbertRole;
  readonly chatId: string;
  readonly userId: string;
  readonly chatType: "private" | "supergroup";
  readonly messages: SandboxMessage[];
}

export interface SandboxScenario {
  readonly id: string;
  readonly title: string;
  readonly roomId: string;
  readonly category: "search" | "behavior" | "security" | "group" | "media" | "hq";
  readonly description: string;
  readonly prompt: string;
  readonly senderName?: string;
}

export interface ScenarioResult {
  readonly id: string;
  readonly title: string;
  readonly passed: boolean;
  readonly wallMs: number;
  readonly detail: string;
}

export interface RoomMemoryState {
  readonly roomId: string;
  readonly scopeId: string;
  readonly role: HilbertRole;
  readonly rules: readonly string[];
  readonly coreText: string;
}
