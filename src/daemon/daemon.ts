import { createServer, type Server, type Socket } from "node:net";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { AgentSession } from "../protocol/agentSession.js";
import type { OutboxItem, SessionInfo } from "../protocol/types.js";
import { E_NEEDS_HUMAN, mapStopReason } from "../protocol/types.js";
import { Outbox } from "./outbox.js";
import { AuthorityGate, resolveAuthority } from "./authority.js";
import { loadRegistry, resolveSpawn } from "../registry/agents.js";
import { onFrames, writeFrame } from "../ipc/framing.js";
import { pipePathFor } from "../ipc/paths.js";

export interface DaemonRequest {
  id: number;
  cmd: string;
  args: Record<string, unknown>;
}

export interface DaemonResponse {
  id: number;
  ok: boolean;
  result: unknown;
  error: { code: string; message: string } | null;
  pending: OutboxItem[];
  authority: string;
}

interface ManagedSession {
  info: SessionInfo;
  session: AgentSession;
  pendingPermission: {
    resolve: (r: RequestPermissionResponse) => void;
    request: RequestPermissionRequest;
  } | null;
  /** Human-turn value consumed by the last gated answer for this session. */
  lastConsumedTurn: number;
  cancelRequested: boolean;
  worktreePath: string | null;
}

const DEFAULT_IDLE_EXIT_MS = 10 * 60 * 1000;

export class Daemon {
  private sessions = new Map<string, ManagedSession>();
  private outbox: Outbox;
  private gate: AuthorityGate;
  private server: Server | null = null;
  private clients = new Set<Socket>();
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly idleExitMs: number;
  readonly pipePath: string;

  constructor(
    readonly workspaceRoot: string,
    options: { idleExitMs?: number; pipePath?: string } = {},
  ) {
    this.idleExitMs =
      options.idleExitMs ??
      Number(process.env["BOSS_IDLE_EXIT_MS"] ?? DEFAULT_IDLE_EXIT_MS);
    this.pipePath = options.pipePath ?? pipePathFor(workspaceRoot);
    this.outbox = new Outbox(this.stateDir());
    this.gate = new AuthorityGate(resolveAuthority(process.env, workspaceRoot));
    this.restoreDaemonState();
  }

  private stateDir(): string {
    return join(this.workspaceRoot, ".boss");
  }

  private daemonStateFile(): string {
    return join(this.stateDir(), "daemon-state.json");
  }

  private restoreDaemonState(): void {
    if (!existsSync(this.daemonStateFile())) return;
    try {
      const state = JSON.parse(readFileSync(this.daemonStateFile(), "utf8")) as {
        humanTurn?: number;
        hasSignal?: boolean;
      };
      this.gate.restore(state.humanTurn ?? 0, state.hasSignal ?? false);
    } catch {
      // Fail closed: gate starts with no signal.
    }
  }

  private persistDaemonState(): void {
    mkdirSync(this.stateDir(), { recursive: true });
    writeFileSync(
      this.daemonStateFile(),
      JSON.stringify({
        humanTurn: this.gate.currentHumanTurn,
        hasSignal: this.gate.currentHumanTurn > 0,
      }),
    );
  }

  private audit(sessionId: string, event: Record<string, unknown>): void {
    if (this.closed) return;
    const dir = join(this.stateDir(), sessionId);
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "events.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n",
    );
  }

  async listen(): Promise<void> {
    if (process.platform !== "win32" && existsSync(this.pipePath)) {
      // Stale socket from a previous daemon; connect() failing is how the
      // client decided to autostart us, so it is safe to remove.
      rmSync(this.pipePath, { force: true });
    }
    this.server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(this.pipePath, resolve);
    });
    this.scheduleIdleCheck();
  }

  close(): void {
    this.closed = true;
    for (const managed of this.sessions.values()) managed.session.kill();
    this.server?.close();
    for (const socket of this.clients) socket.destroy();
    if (this.idleTimer) clearTimeout(this.idleTimer);
  }

  private scheduleIdleCheck(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleExitMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      const live = [...this.sessions.values()].some(
        (s) => s.info.state === "running" || s.info.state === "idle" || s.info.state === "starting",
      );
      if (!live && this.clients.size === 0) {
        this.close();
        process.exitCode = 0;
      } else {
        this.scheduleIdleCheck();
      }
    }, this.idleExitMs);
    this.idleTimer.unref?.();
  }

  private handleConnection(socket: Socket): void {
    this.clients.add(socket);
    socket.on("close", () => {
      this.clients.delete(socket);
      this.scheduleIdleCheck();
    });
    socket.on("error", () => {
      /* client went away */
    });
    onFrames(socket, (raw) => {
      const request = raw as DaemonRequest;
      void this.dispatch(request)
        .then((response) => {
          if (!socket.destroyed) writeFrame(socket, response);
        })
        .catch((err: unknown) => {
          if (!socket.destroyed) {
            writeFrame(socket, this.errorResponse(request, "E_INTERNAL", String(err)));
          }
        });
    });
  }

  private errorResponse(
    request: DaemonRequest,
    code: string,
    message: string,
  ): DaemonResponse {
    const owner = typeof request.args?.["owner"] === "string" ? (request.args["owner"] as string) : "";
    return {
      id: request.id,
      ok: false,
      result: null,
      error: { code, message },
      pending: owner ? this.outbox.pending(owner) : [],
      authority: this.gate.mode,
    };
  }

  private async dispatch(request: DaemonRequest): Promise<DaemonResponse> {
    const args = request.args ?? {};
    const owner = typeof args["owner"] === "string" ? (args["owner"] as string) : "default";
    let result: unknown = null;
    let error: { code: string; message: string } | null = null;
    try {
      result = await this.execute(request.cmd, args, owner);
    } catch (err) {
      if (err instanceof DaemonError) {
        error = { code: err.code, message: err.message };
      } else {
        error = { code: "E_INTERNAL", message: err instanceof Error ? err.message : String(err) };
      }
    }
    this.scheduleIdleCheck();
    return {
      id: request.id,
      ok: error === null,
      result,
      error,
      // Piggyback: every response carries the owner's undelivered items.
      pending: this.outbox.pending(owner),
      authority: this.gate.mode,
    };
  }

  private async execute(
    cmd: string,
    args: Record<string, unknown>,
    owner: string,
  ): Promise<unknown> {
    switch (cmd) {
      case "spawn":
        return this.cmdSpawn(args, owner);
      case "send":
        return this.cmdSend(args, owner);
      case "reply":
        return this.cmdSend(args, owner); // reply is send with gate semantics shared
      case "permit":
        return this.cmdPermit(args, owner);
      case "poll":
        return { items: this.outbox.pending(owner) };
      case "wait": {
        const timeoutMs = typeof args["timeoutMs"] === "number" ? args["timeoutMs"] : 60_000;
        const sessionFilter = typeof args["session"] === "string" ? (args["session"] as string) : undefined;
        const items = await this.outbox.waitForItems(owner, timeoutMs, sessionFilter);
        return { items };
      }
      case "ack": {
        const through = args["through"];
        if (typeof through !== "number") throw new DaemonError("E_ARGS", "ack requires --through <seq>");
        this.outbox.ack(owner, through);
        return { acked: through };
      }
      case "status":
        return this.cmdStatus(owner, args);
      case "tail":
        return this.cmdTail(args);
      case "cancel":
        return this.cmdCancel(args);
      case "agents-list":
        return { agents: loadRegistry() };
      case "human-turn": {
        const turn = this.gate.recordHumanTurn();
        this.persistDaemonState();
        return { humanTurn: turn };
      }
      case "hook-state": {
        const inFlight = [...this.sessions.values()]
          .filter((s) => s.info.state === "running" || s.info.state === "starting")
          .map((s) => s.info);
        const idle = [...this.sessions.values()]
          .filter((s) => s.info.state === "idle")
          .map((s) => s.info);
        return { pending: this.outbox.pending(owner), inFlight, idle };
      }
      case "shutdown":
        setImmediate(() => {
          this.close();
        });
        return { ok: true };
      default:
        throw new DaemonError("E_ARGS", `unknown command: ${cmd}`);
    }
  }

  private cmdSpawn(args: Record<string, unknown>, owner: string): unknown {
    const agentId = args["agent"];
    if (typeof agentId !== "string") throw new DaemonError("E_ARGS", "spawn requires --agent");
    const registry = loadRegistry();
    const entry = registry[agentId];
    if (!entry) {
      throw new DaemonError(
        "E_UNKNOWN_AGENT",
        `unknown agent ${JSON.stringify(agentId)}; known: ${Object.keys(registry).join(", ")}`,
      );
    }
    const model = typeof args["model"] === "string" ? (args["model"] as string) : null;
    const extraArgs = Array.isArray(args["args"]) ? (args["args"] as string[]) : [];
    let cwd = typeof args["cwd"] === "string" ? (args["cwd"] as string) : this.workspaceRoot;
    const spec = resolveSpawn(entry, model, extraArgs);

    const sessionId = `b-${randomBytes(4).toString("hex")}`;
    let worktreePath: string | null = null;
    if (args["worktree"] === true) {
      worktreePath = this.createWorktree(cwd, sessionId);
      cwd = worktreePath;
    }

    const managed: ManagedSession = {
      info: {
        sessionId,
        agent: agentId,
        model,
        owner,
        cwd,
        state: "starting",
        createdAt: new Date().toISOString(),
      },
      session: null as unknown as AgentSession,
      pendingPermission: null,
      lastConsumedTurn: 0,
      cancelRequested: false,
      worktreePath,
    };

    const session = new AgentSession(agentId, {
      onTurnEnd: () => {
        /* handled via prompt() promise in runTurn */
      },
      onPermissionRequest: (request) => this.handlePermissionRequest(managed, request),
      onProgress: (description) => {
        if (args["progress"] === true) {
          this.pushItem(managed, "PROGRESS", description, null, null);
        }
      },
      onExit: (code, stderrTail, midTurn) => {
        if (managed.info.state === "completed" || managed.info.state === "error") return;
        if (code === 0 && !midTurn) {
          managed.info.state = "completed";
          this.pushItem(managed, "COMPLETED", "agent exited cleanly", null, null);
        } else {
          managed.info.state = "error";
          this.pushItem(managed, "ERROR", "agent process exited", null, {
            code: "E_AGENT_EXIT",
            message: `agent process exited with code ${code === null ? "unknown" : code}${midTurn ? " mid-turn" : ""}`,
            stderrTail,
          });
        }
      },
      onProtocolError: (message, stderrTail) => {
        managed.info.state = "error";
        this.pushItem(managed, "ERROR", message, null, {
          code: "E_PROTOCOL",
          message,
          stderrTail,
        });
      },
      onWarning: (message) => this.audit(sessionId, { event: "warning", message }),
    });
    managed.session = session;
    this.sessions.set(sessionId, managed);
    this.audit(sessionId, { event: "spawn", agent: agentId, model, owner, cwd });

    // Async startup: errors land in the outbox, never swallowed.
    void session
      .start(spec, cwd)
      .then(() => {
        if (managed.info.state === "starting") managed.info.state = "idle";
      })
      .catch((err: unknown) => {
        managed.info.state = "error";
        this.pushItem(managed, "ERROR", "failed to start agent", null, {
          code: "E_SPAWN",
          message: err instanceof Error ? err.message : String(err),
          stderrTail: session.stderrTail(),
        });
      });

    return { sessionId, agent: agentId, model, owner, worktreePath };
  }

  private createWorktree(baseCwd: string, sessionId: string): string {
    const path = join(this.stateDir(), "worktrees", sessionId);
    mkdirSync(join(this.stateDir(), "worktrees"), { recursive: true });
    try {
      execFileSync(
        "git",
        ["worktree", "add", "--detach", path],
        { cwd: baseCwd, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      throw new DaemonError(
        "E_WORKTREE",
        `failed to create git worktree: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return path;
  }

  private handlePermissionRequest(
    managed: ManagedSession,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    return new Promise((resolve) => {
      managed.pendingPermission = { resolve, request };
      this.pushItem(
        managed,
        "PERMISSION_REQUEST",
        `permission requested for tool call`,
        {
          toolCall: request.toolCall,
          options: request.options.map((o) => ({
            optionId: o.optionId,
            name: o.name,
            kind: o.kind,
          })),
        },
        null,
      );
    });
  }

  private pushItem(
    managed: ManagedSession,
    kind: OutboxItem["kind"],
    text: string,
    request: OutboxItem["request"],
    error: OutboxItem["error"],
  ): OutboxItem | null {
    if (this.closed) return null;
    const item = this.outbox.push(managed.info.owner, {
      sessionId: managed.info.sessionId,
      agent: managed.info.agent,
      ts: new Date().toISOString(),
      kind,
      authority: this.gate.mode,
      unlockedAtHumanTurn: this.gate.currentHumanTurn,
      text,
      request,
      error,
    });
    this.audit(managed.info.sessionId, { event: "outbox-item", item });
    return item;
  }

  private requireSession(args: Record<string, unknown>): ManagedSession {
    const sessionId = args["session"];
    if (typeof sessionId !== "string") throw new DaemonError("E_ARGS", "missing <session>");
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new DaemonError("E_NO_SESSION", `unknown session ${sessionId}`);
    return managed;
  }

  /**
   * The human-turn gate applies to reply, permit, AND send-to-a-session with
   * an unanswered pending item (otherwise send is a one-line bypass of reply).
   */
  private checkGate(managed: ManagedSession, owner: string): void {
    const item = this.outbox.latestPendingForSession(owner, managed.info.sessionId);
    const effectiveItem =
      item !== null && item.unlockedAtHumanTurn < managed.lastConsumedTurn
        ? { ...item, unlockedAtHumanTurn: managed.lastConsumedTurn }
        : item;
    const gate = this.gate.checkAnswer(effectiveItem);
    if (!gate.allowed) {
      this.audit(managed.info.sessionId, {
        event: "gate-rejected",
        item: item?.seq ?? null,
        humanTurn: this.gate.currentHumanTurn,
      });
      throw new DaemonError(E_NEEDS_HUMAN, gate.reason ?? "requires a human turn");
    }
    if (this.gate.mode === "escalate" && item !== null) {
      managed.lastConsumedTurn = this.gate.currentHumanTurn;
      this.audit(managed.info.sessionId, {
        event: "gate-allowed",
        item: item.seq,
        humanTurnUnlocked: this.gate.currentHumanTurn,
      });
    }
  }

  private cmdSend(args: Record<string, unknown>, owner: string): unknown {
    const managed = this.requireSession(args);
    const text = args["text"];
    if (typeof text !== "string" || text.length === 0) {
      throw new DaemonError("E_ARGS", "missing prompt text");
    }
    if (managed.info.state === "error" || managed.info.state === "completed") {
      throw new DaemonError("E_SESSION_DONE", `session is ${managed.info.state}`);
    }
    if (managed.session.isTurnActive) {
      throw new DaemonError("E_BUSY", "a turn is already in flight for this session");
    }
    this.checkGate(managed, owner);
    this.audit(managed.info.sessionId, {
      event: "send",
      humanTurn: this.gate.currentHumanTurn,
      text,
    });
    void this.runTurn(managed, text);
    return { sessionId: managed.info.sessionId, accepted: true };
  }

  private async runTurn(managed: ManagedSession, text: string): Promise<void> {
    managed.info.state = "running";
    try {
      const startWait = async (): Promise<void> => {
        // If the session is still starting, wait for session/new to finish.
        const deadline = Date.now() + 120_000;
        while (managed.session.sessionIdOnAgent === null) {
          if (managed.info.state === "error") throw new Error("agent failed to start");
          if (managed.cancelRequested || managed.info.state === "cancelled") {
            throw new Error("cancelled before agent startup completed");
          }
          if (Date.now() > deadline) throw new Error("timed out waiting for agent startup");
          await new Promise((r) => setTimeout(r, 50));
        }
      };
      await startWait();
      const result = await managed.session.prompt(text);
      const mapped = mapStopReason(result.stopReason);
      if (mapped.kind === "AWAITING_INPUT") {
        managed.info.state = "idle";
        this.pushItem(managed, "AWAITING_INPUT", result.text, null, null);
      } else if (mapped.errorCode === "E_CANCELLED" && managed.cancelRequested) {
        managed.cancelRequested = false;
        managed.info.state = "cancelled";
        this.audit(managed.info.sessionId, { event: "cancelled-by-owner" });
      } else {
        managed.info.state = "error";
        this.pushItem(managed, "ERROR", result.text, null, {
          code: mapped.errorCode ?? "E_UNKNOWN_STOP_REASON",
          message: `turn ended with stopReason=${result.stopReason}`,
          stderrTail: managed.session.stderrTail(),
        });
      }
    } catch (err) {
      if (managed.cancelRequested || managed.info.state === "cancelled") {
        managed.cancelRequested = false;
        managed.info.state = "cancelled";
        this.audit(managed.info.sessionId, { event: "cancelled-by-owner" });
      } else if (managed.info.state !== "error") {
        managed.info.state = "error";
        this.pushItem(managed, "ERROR", "prompt failed", null, {
          code: "E_PROMPT",
          message: err instanceof Error ? err.message : String(err),
          stderrTail: managed.session.stderrTail(),
        });
      }
    }
  }

  private cmdPermit(args: Record<string, unknown>, owner: string): unknown {
    const managed = this.requireSession(args);
    const pending = managed.pendingPermission;
    if (!pending) throw new DaemonError("E_NO_PERMISSION", "no pending permission request");
    this.checkGate(managed, owner);
    let response: RequestPermissionResponse;
    if (typeof args["allow"] === "string") {
      const optionId = args["allow"] as string;
      if (!pending.request.options.some((o) => o.optionId === optionId)) {
        throw new DaemonError("E_ARGS", `unknown optionId ${optionId}`);
      }
      response = { outcome: { outcome: "selected", optionId } };
    } else if (args["deny"] === true) {
      const reject = pending.request.options.find(
        (o) => o.kind === "reject_once" || o.kind === "reject_always",
      );
      if (reject) {
        response = { outcome: { outcome: "selected", optionId: reject.optionId } };
      } else {
        response = { outcome: { outcome: "cancelled" } };
      }
    } else {
      throw new DaemonError("E_ARGS", "permit requires --allow <optionId> or --deny");
    }
    managed.pendingPermission = null;
    this.audit(managed.info.sessionId, {
      event: "permit",
      humanTurn: this.gate.currentHumanTurn,
      response,
    });
    pending.resolve(response);
    return { sessionId: managed.info.sessionId, resolved: true };
  }

  private cmdStatus(owner: string, args: Record<string, unknown>): unknown {
    const filterOwner = typeof args["filterOwner"] === "string" ? (args["filterOwner"] as string) : null;
    const sessions = [...this.sessions.values()]
      .map((s) => s.info)
      .filter((info) => filterOwner === null || info.owner === filterOwner);
    return { authority: this.gate.mode, humanTurn: this.gate.currentHumanTurn, sessions, owner };
  }

  private cmdTail(args: Record<string, unknown>): unknown {
    const managed = this.requireSession(args);
    const file = join(this.stateDir(), managed.info.sessionId, "events.jsonl");
    const lines = existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim())
      : [];
    const count = typeof args["lines"] === "number" ? (args["lines"] as number) : 50;
    return { sessionId: managed.info.sessionId, events: lines.slice(-count) };
  }

  private async cmdCancel(args: Record<string, unknown>): Promise<unknown> {
    const managed = this.requireSession(args);
    managed.cancelRequested = true;
    if (managed.pendingPermission) {
      managed.pendingPermission.resolve({ outcome: { outcome: "cancelled" } });
      managed.pendingPermission = null;
    }
    if (managed.session.isTurnActive) {
      await managed.session.cancel();
    } else {
      managed.info.state = "cancelled";
      managed.session.kill();
    }
    this.audit(managed.info.sessionId, { event: "cancel" });
    if (managed.worktreePath !== null) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", managed.worktreePath], {
          cwd: this.workspaceRoot,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        // Leave the worktree for manual cleanup; report in tail.
        this.audit(managed.info.sessionId, { event: "worktree-cleanup-failed" });
      }
    }
    return { sessionId: managed.info.sessionId, cancelled: true };
  }
}

export class DaemonError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
