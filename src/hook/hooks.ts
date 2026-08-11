import { connect, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipePathFor } from "../ipc/paths.js";
import { onFrames, writeFrame } from "../ipc/framing.js";
import type { OutboxItem, SessionInfo } from "../protocol/types.js";
import { formatItem } from "../protocol/format.js";

const HOOK_TIMEOUT_MS = 2000;
const OUTPUT_CAP = 9000; // Claude Code truncates hook output at 10k chars.

/**
 * Hook entry point. Hooks must be fast and quiet: connect to the daemon if
 * it is running; if it is not, there is nothing pending — exit 0 silently.
 * Never auto-start the daemon from a hook.
 */
export async function runHook(
  kind: string,
  workspaceRoot: string,
  rawInput?: string,
): Promise<number> {
  const stdin = rawInput ?? (await readStdin());
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(stdin) as Record<string, unknown>;
  } catch {
    // Hooks tolerate malformed input; treat as empty.
  }
  switch (kind) {
    case "user-prompt-submit":
      return hookUserPromptSubmit(workspaceRoot);
    case "post-tool-use":
      return hookPostToolUse(workspaceRoot);
    case "stop":
      return hookStop(workspaceRoot, input);
    case "session-start":
      return hookSessionStart(workspaceRoot);
    default:
      process.stderr.write(`unknown hook: ${kind}\n`);
      return 1;
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    const timer = setTimeout(() => resolve(data), HOOK_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function hookConnect(workspaceRoot: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect(pipePathFor(workspaceRoot));
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, HOOK_TIMEOUT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function hookRequest(
  socket: Socket,
  cmd: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, HOOK_TIMEOUT_MS);
    onFrames(socket, (raw) => {
      clearTimeout(timer);
      socket.end();
      resolve(raw as Record<string, unknown>);
    });
    writeFrame(socket, { id: 1, cmd, args });
  });
}

async function hookUserPromptSubmit(workspaceRoot: string): Promise<number> {
  const socket = await hookConnect(workspaceRoot);
  if (socket) {
    await hookRequest(socket, "human-turn", { owner: "default" });
    return 0;
  }
  // Daemon down: bump the persisted counter so the next daemon sees it.
  const stateFile = join(workspaceRoot, ".boss", "daemon-state.json");
  let humanTurn = 0;
  if (existsSync(stateFile)) {
    try {
      humanTurn =
        (JSON.parse(readFileSync(stateFile, "utf8")) as { humanTurn?: number }).humanTurn ?? 0;
    } catch {
      humanTurn = 0;
    }
  }
  mkdirSync(join(workspaceRoot, ".boss"), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ humanTurn: humanTurn + 1, hasSignal: true }));
  return 0;
}

async function hookPostToolUse(workspaceRoot: string): Promise<number> {
  const socket = await hookConnect(workspaceRoot);
  if (!socket) return 0;
  const response = await hookRequest(socket, "poll", { owner: "default" });
  const pending = (response?.["pending"] ?? []) as OutboxItem[];
  if (pending.length === 0) return 0;
  const text = renderPending(pending);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: text,
      },
    }) + "\n",
  );
  return 0;
}

async function hookStop(
  workspaceRoot: string,
  input: Record<string, unknown>,
): Promise<number> {
  // Guard against infinite continuation loops: if a previous Stop hook
  // already blocked this stop, let the agent stop.
  if (input["stop_hook_active"] === true) return 0;
  const socket = await hookConnect(workspaceRoot);
  if (!socket) return 0;
  const response = await hookRequest(socket, "hook-state", { owner: "default" });
  if (!response) return 0;
  const result = (response["result"] ?? {}) as {
    pending?: OutboxItem[];
    inFlight?: SessionInfo[];
  };
  const pending = result.pending ?? [];
  const inFlight = result.inFlight ?? [];
  if (pending.length > 0) {
    process.stdout.write(
      JSON.stringify({
        decision: "block",
        reason:
          `boss has ${pending.length} undelivered item(s) from inner agent session(s). ` +
          `Review and act on each before stopping:\n${renderPending(pending)}\n` +
          `Then acknowledge with: boss ack --owner default --through ${pending[pending.length - 1]?.seq}`,
      }) + "\n",
    );
    return 0;
  }
  if (inFlight.length > 0) {
    const ids = inFlight.map((s) => `${s.sessionId} (${s.agent})`).join(", ");
    process.stdout.write(
      JSON.stringify({
        decision: "block",
        reason:
          `boss session(s) still running: ${ids}. ` +
          `Run \`boss wait --json\` to block until the next event, then handle it before stopping.`,
      }) + "\n",
    );
    return 0;
  }
  return 0;
}

async function hookSessionStart(workspaceRoot: string): Promise<number> {
  const socket = await hookConnect(workspaceRoot);
  if (!socket) return 0;
  const response = await hookRequest(socket, "hook-state", { owner: "default" });
  if (!response) return 0;
  const result = (response["result"] ?? {}) as {
    pending?: OutboxItem[];
    inFlight?: SessionInfo[];
    idle?: SessionInfo[];
  };
  const pending = result.pending ?? [];
  const sessions = [...(result.inFlight ?? []), ...(result.idle ?? [])];
  if (pending.length === 0 && sessions.length === 0) return 0;
  const parts: string[] = [];
  if (sessions.length > 0) {
    parts.push(
      `boss inner-agent sessions active: ${sessions.map((s) => `${s.sessionId} (${s.agent}, ${s.state})`).join(", ")}`,
    );
  }
  if (pending.length > 0) {
    parts.push(`undelivered boss items:\n${renderPending(pending)}`);
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: parts.join("\n\n"),
      },
    }) + "\n",
  );
  return 0;
}

function renderPending(pending: OutboxItem[]): string {
  let out = pending.map((i) => formatItem(i)).join("\n");
  if (out.length > OUTPUT_CAP) {
    out = out.slice(0, OUTPUT_CAP) + "\n… (truncated; run `boss poll --json` for the rest)";
  }
  return out;
}
