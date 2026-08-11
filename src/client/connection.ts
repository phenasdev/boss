import { connect, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { onFrames, writeFrame } from "../ipc/framing.js";
import { pipePathFor } from "../ipc/paths.js";
import type { DaemonResponse } from "../daemon/daemon.js";

const CONNECT_TIMEOUT_MS = 500;
const AUTOSTART_WAIT_MS = 8000;

function tryConnect(pipePath: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect(pipePath);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, CONNECT_TIMEOUT_MS);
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

function daemonEntry(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "bossd.js");
}

/** Connect to the workspace daemon, auto-starting it if necessary. */
export async function connectDaemon(workspaceRoot: string): Promise<Socket> {
  const pipePath = pipePathFor(workspaceRoot);
  let socket = await tryConnect(pipePath);
  if (socket) return socket;

  const child = spawn(process.execPath, [daemonEntry(), workspaceRoot], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + AUTOSTART_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    socket = await tryConnect(pipePath);
    if (socket) return socket;
  }
  throw new ClientError("E_DAEMON", `could not start boss daemon (pipe: ${pipePath})`);
}

let requestId = 0;

export async function daemonRequest(
  socket: Socket,
  cmd: string,
  args: Record<string, unknown>,
): Promise<DaemonResponse> {
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.removeListener("close", onClose);
    };
    const onClose = (): void => {
      cleanup();
      reject(new ClientError("E_DAEMON", "daemon connection closed"));
    };
    socket.on("close", onClose);
    onFrames(socket, (raw) => {
      const response = raw as DaemonResponse;
      if (response.id !== id) return;
      cleanup();
      resolve(response);
    });
    writeFrame(socket, { id, cmd, args });
  });
}

export class ClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
