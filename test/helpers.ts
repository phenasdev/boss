import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, type Socket } from "node:net";
import { Daemon, type DaemonResponse } from "../src/daemon/daemon.js";
import { onFrames, writeFrame } from "../src/ipc/framing.js";

export const FAKE_AGENT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "fake-agent",
  "fake-agent.mjs",
);

export function makeWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "boss-ws-"));
}

/**
 * Remove a test workspace, tolerating Windows handle-release lag (EBUSY)
 * from just-killed agent child processes.
 */
export function cleanupWorkspace(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Leftover temp dir; the OS temp cleaner will get it.
  }
}

/** Point the registry at a fake agent for tests. */
export function writeFakeRegistry(dir: string): string {
  const file = join(dir, "agents.json");
  writeFileSync(
    file,
    JSON.stringify({
      fake: {
        command: process.execPath,
        args: [FAKE_AGENT_PATH],
        modelArgs: ["--model", "{model}"],
      },
    }),
  );
  return file;
}

export async function startDaemon(
  workspaceRoot: string,
  options: { idleExitMs?: number } = {},
): Promise<Daemon> {
  const daemon = new Daemon(workspaceRoot, { idleExitMs: options.idleExitMs ?? 0 });
  await daemon.listen();
  return daemon;
}

export class TestClient {
  private socket: Socket;
  private nextId = 1;
  private handlers = new Map<number, (r: DaemonResponse) => void>();

  private constructor(socket: Socket) {
    this.socket = socket;
    onFrames(socket, (raw) => {
      const response = raw as DaemonResponse;
      const handler = this.handlers.get(response.id);
      if (handler) {
        this.handlers.delete(response.id);
        handler(response);
      }
    });
  }

  static connect(pipePath: string): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const socket = connect(pipePath);
      socket.once("connect", () => resolve(new TestClient(socket)));
      socket.once("error", reject);
    });
  }

  request(cmd: string, args: Record<string, unknown> = {}): Promise<DaemonResponse> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.handlers.set(id, resolve);
      writeFrame(this.socket, { id, cmd, args });
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

export async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}
