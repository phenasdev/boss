import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Writable, Readable, PassThrough } from "node:stream";
import {
  client,
  ndJsonStream,
  type ClientConnection,
  type ClientContext,
} from "@agentclientprotocol/sdk";
import type {
  ContentBlock,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import type { ResolvedSpawn } from "../registry/agents.js";

const STDERR_TAIL_BYTES = 4096;

export interface TurnResult {
  stopReason: string;
  text: string;
}

export interface AgentSessionEvents {
  /** A prompt turn ended (the session/prompt response arrived). */
  onTurnEnd(result: TurnResult): void;
  /** Agent asked for permission; resolve with the chosen outcome. */
  onPermissionRequest(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse>;
  /** Coarse progress signal (tool calls started). */
  onProgress(description: string): void;
  /** The agent subprocess exited. */
  onExit(code: number | null, stderrTail: string, midTurn: boolean): void;
  /** Protocol-level error (unparseable frame, transport failure). */
  onProtocolError(message: string, stderrTail: string): void;
  /** Unrecognized session/update kind (logged as a warning, not thrown). */
  onWarning(message: string): void;
}

/**
 * Owns one agent subprocess and its ACP session. A dedicated reader task
 * (inside the SDK connection) consumes frames from stdout onto handlers —
 * notifications and reverse requests arrive at arbitrary times and must
 * never be treated as the response to an outstanding request.
 */
export class AgentSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientConnection | null = null;
  private context: ClientContext | null = null;
  private acpSessionId: string | null = null;
  private stderrChunks: string[] = [];
  private stderrLen = 0;
  private turnActive = false;
  private midTurnFailure = false;
  private failTurn: ((err: Error) => void) | null = null;
  private currentTurnText: string[] = [];
  private currentMessageId: string | null = null;
  private exited = false;

  constructor(
    readonly agentId: string,
    private readonly events: AgentSessionEvents,
  ) {}

  get sessionIdOnAgent(): string | null {
    return this.acpSessionId;
  }

  get isTurnActive(): boolean {
    return this.turnActive;
  }

  stderrTail(): string {
    return this.stderrChunks.join("").slice(-STDERR_TAIL_BYTES);
  }

  async start(spec: ResolvedSpawn, cwd: string): Promise<void> {
    const child = spawn(spec.command, spec.args, {
      cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrChunks.push(chunk);
      this.stderrLen += chunk.length;
      while (this.stderrLen > STDERR_TAIL_BYTES * 2 && this.stderrChunks.length > 1) {
        const dropped = this.stderrChunks.shift();
        this.stderrLen -= dropped?.length ?? 0;
      }
    });

    child.on("exit", (code) => {
      if (this.exited) return;
      this.exited = true;
      this.failTurn?.(new Error(`agent process exited with code ${code === null ? "unknown" : code}`));
      this.events.onExit(code, this.stderrTail(), this.turnActive || this.midTurnFailure);
    });
    child.on("error", (err) => {
      if (this.exited) return;
      this.exited = true;
      this.failTurn?.(new Error(err.message));
      this.events.onExit(null, `${err.message}\n${this.stderrTail()}`, this.turnActive || this.midTurnFailure);
    });

    // Interpose a PassThrough so stdout EOF is observable even after the
    // stream is handed to the web-stream adapter: an agent whose stdout
    // closes without a terminal response must fail the turn, not hang it.
    const stdoutTap = new PassThrough();
    child.stdout.pipe(stdoutTap);
    const onStdoutGone = (): void => {
      this.failTurn?.(new Error("agent stdout closed without a terminal response"));
      if (!this.exited && this.turnActive) {
        this.events.onProtocolError(
          "agent stdout closed without a terminal response",
          this.stderrTail(),
        );
      }
    };
    child.stdout.once("end", onStdoutGone);
    child.stdout.once("close", onStdoutGone);

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(stdoutTap) as ReadableStream<Uint8Array>,
    );

    const app = client({ name: "boss" })
      .onNotification("session/update", ({ params }) => {
        this.handleUpdate(params);
      })
      .onRequest("session/request_permission", async ({ params }) => {
        return this.events.onPermissionRequest(params);
      });

    const connection = app.connect(stream);
    this.connection = connection;
    connection.closed.then(() => {
      this.failTurn?.(new Error("agent stream closed with a turn in flight"));
      if (!this.exited && this.turnActive) {
        this.events.onProtocolError(
          "agent stream closed with a turn in flight",
          this.stderrTail(),
        );
      }
    });

    this.context = connection.agent;

    await this.context.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "boss", title: "boss agent relay", version: "0.1.0" },
    });

    const newSession = await this.context.request("session/new", {
      cwd,
      mcpServers: [],
    });
    this.acpSessionId = newSession.sessionId;
  }

  private handleUpdate(params: SessionNotification): void {
    if (params.sessionId !== this.acpSessionId) return;
    const update = params.update;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const messageId =
          "messageId" in update && typeof update.messageId === "string"
            ? update.messageId
            : null;
        if (messageId !== null && messageId !== this.currentMessageId) {
          this.currentMessageId = messageId;
          this.currentTurnText = [];
        }
        const content = update.content;
        if (content.type === "text") this.currentTurnText.push(content.text);
        break;
      }
      case "tool_call":
        this.events.onProgress(update.title ?? "tool call");
        break;
      case "agent_thought_chunk":
      case "tool_call_update":
      case "plan":
      case "available_commands_update":
      case "current_mode_update":
      case "config_option_update":
      case "session_info_update":
      case "usage_update":
      case "user_message_chunk":
        break;
      default:
        this.events.onWarning(
          `unrecognized session/update kind: ${(update as { sessionUpdate: string }).sessionUpdate}`,
        );
    }
  }

  /**
   * Send a prompt. Resolves when the *turn* ends (which may be much later);
   * callers must not await this on the client path — the daemon runs it as a
   * background task and routes the result to the outbox.
   */
  async prompt(text: string): Promise<TurnResult> {
    if (this.context === null || this.acpSessionId === null) {
      throw new Error("session not started");
    }
    if (this.turnActive) throw new Error("a turn is already in flight");
    if (this.exited) throw new Error("agent process has exited");
    this.turnActive = true;
    this.midTurnFailure = false;
    this.currentTurnText = [];
    this.currentMessageId = null;
    // Race the request against connection/process failure so a silently
    // closing stdout can never leave the turn hanging forever.
    const failure = new Promise<never>((_resolve, reject) => {
      this.failTurn = reject;
    });
    failure.catch(() => {
      /* observed via the race below */
    });
    try {
      const blocks: ContentBlock[] = [{ type: "text", text }];
      const response: PromptResponse = await Promise.race([
        this.context.request("session/prompt", {
          sessionId: this.acpSessionId,
          prompt: blocks,
        }),
        failure,
      ]);
      return { stopReason: response.stopReason, text: this.currentTurnText.join("") };
    } catch (err) {
      this.midTurnFailure = true;
      throw err;
    } finally {
      this.turnActive = false;
      this.failTurn = null;
    }
  }

  async cancel(): Promise<void> {
    if (this.context === null || this.acpSessionId === null) return;
    await this.context.notify("session/cancel", { sessionId: this.acpSessionId });
  }

  kill(): void {
    this.connection?.close();
    if (this.child && !this.exited) this.child.kill();
  }
}
