import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthorityMode, OutboxItem } from "../protocol/types.js";

/**
 * Authority is fixed when the daemon starts: from BOSS_AUTHORITY or
 * `.boss/config.json`, defaulting to `escalate`. No client command can
 * change it — anything settable from the client invocation would be
 * self-authorisation by the calling model.
 */
export function resolveAuthority(
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
): AuthorityMode {
  const fromEnv = env["BOSS_AUTHORITY"];
  if (fromEnv === "unattended" || fromEnv === "escalate") return fromEnv;
  if (fromEnv !== undefined && fromEnv !== "") {
    throw new Error(
      `invalid BOSS_AUTHORITY value ${JSON.stringify(fromEnv)}; expected "escalate" or "unattended"`,
    );
  }
  const configPath = join(workspaceRoot, ".boss", "config.json");
  if (existsSync(configPath)) {
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      authority?: string;
    };
    if (config.authority === "unattended" || config.authority === "escalate") {
      return config.authority;
    }
  }
  return "escalate";
}

export interface GateResult {
  allowed: boolean;
  reason?: string;
}

/**
 * The human-turn gate. In escalate mode, answering a pending item requires
 * the human-turn counter to have advanced past the value recorded when the
 * item was delivered. Fails closed: missing counter state rejects.
 */
export class AuthorityGate {
  private humanTurn = 0;
  private hasSignal = false;

  constructor(readonly mode: AuthorityMode) {}

  recordHumanTurn(): number {
    this.hasSignal = true;
    this.humanTurn += 1;
    return this.humanTurn;
  }

  get currentHumanTurn(): number {
    return this.humanTurn;
  }

  /** Restore counter state persisted across daemon restarts. */
  restore(counter: number, hasSignal: boolean): void {
    this.humanTurn = counter;
    this.hasSignal = hasSignal;
  }

  /**
   * May the caller answer (reply/permit/send) given the latest pending item
   * for the target session? `item === null` means nothing is pending.
   */
  checkAnswer(item: OutboxItem | null): GateResult {
    if (this.mode === "unattended") return { allowed: true };
    if (item === null) return { allowed: true };
    if (!this.hasSignal) {
      return {
        allowed: false,
        reason:
          "no human-turn signal available (user-prompt-submit hook not installed or daemon state lost); escalate mode fails closed. Surface the question to the developer verbatim and wait.",
      };
    }
    if (this.humanTurn > item.unlockedAtHumanTurn) return { allowed: true };
    return {
      allowed: false,
      reason:
        "answering this item requires a human turn. Surface the inner agent's question to the developer verbatim and wait for their response; do not retry.",
    };
  }
}
