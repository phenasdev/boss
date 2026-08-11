/** Shared types for the boss relay. */

export type ItemKind =
  | "AWAITING_INPUT"
  | "PERMISSION_REQUEST"
  | "COMPLETED"
  | "ERROR"
  | "PROGRESS";

export type AuthorityMode = "escalate" | "unattended";

export interface PermissionOptionInfo {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRequestPayload {
  toolCall: unknown;
  options: PermissionOptionInfo[];
}

export interface ErrorPayload {
  code: string;
  message: string;
  stderrTail?: string;
}

export interface OutboxItem {
  seq: number;
  sessionId: string;
  agent: string;
  ts: string;
  kind: ItemKind;
  authority: AuthorityMode;
  /** Human-turn counter at delivery time; only meaningful in escalate mode. */
  unlockedAtHumanTurn: number;
  text: string;
  request: PermissionRequestPayload | null;
  error: ErrorPayload | null;
}

export type SessionState =
  | "starting"
  | "idle"
  | "running"
  | "completed"
  | "error"
  | "cancelled";

export interface SessionInfo {
  sessionId: string;
  agent: string;
  model: string | null;
  owner: string;
  cwd: string;
  state: SessionState;
  createdAt: string;
}

/** Stable versioned envelope emitted by every CLI command with --json. */
export interface Envelope<R = unknown> {
  schema: 1;
  ok: boolean;
  result: R | null;
  pending: OutboxItem[];
  error: { code: string; message: string } | null;
}

export const EXIT_OK = 0;
export const EXIT_COMMAND_FAILED = 1;
export const EXIT_CONFIG = 2;
export const EXIT_NEEDS_HUMAN = 3;

export const E_NEEDS_HUMAN = "E_NEEDS_HUMAN";

/**
 * Map an ACP stopReason to a terminal outbox kind.
 * Every known reason is mapped explicitly; anything unknown is an ERROR —
 * never treat an unknown stop reason as success.
 */
export function mapStopReason(stopReason: string): {
  kind: ItemKind;
  errorCode?: string;
} {
  switch (stopReason) {
    case "end_turn":
      return { kind: "AWAITING_INPUT" };
    case "cancelled":
      return { kind: "ERROR", errorCode: "E_CANCELLED" };
    case "max_tokens":
      return { kind: "ERROR", errorCode: "E_MAX_TOKENS" };
    case "max_turn_requests":
      return { kind: "ERROR", errorCode: "E_MAX_TURN_REQUESTS" };
    case "refusal":
      return { kind: "ERROR", errorCode: "E_REFUSAL" };
    default:
      return { kind: "ERROR", errorCode: "E_UNKNOWN_STOP_REASON" };
  }
}
