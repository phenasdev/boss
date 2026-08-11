import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir, userInfo, tmpdir } from "node:os";
import { mkdirSync } from "node:fs";

/**
 * Pipe path derived from user + workspace root, so each workspace gets its
 * own daemon. Windows: named pipe. POSIX: unix domain socket in ~/.boss
 * (kept short; UDS paths are limited to ~104 bytes).
 */
export function pipePathFor(workspaceRoot: string): string {
  const user = safeUser();
  const hash = createHash("sha256")
    .update(`${user}:${workspaceRoot}`)
    .digest("hex")
    .slice(0, 16);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\boss-${user}-${hash}`;
  }
  const dir = socketDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `boss-${hash}.sock`);
}

function socketDir(): string {
  const home = homedir();
  if (home && home.length < 60) return join(home, ".boss", "run");
  return join(tmpdir(), `boss-${safeUser()}`);
}

function safeUser(): string {
  try {
    return userInfo().username.replaceAll(/[^\w.-]/g, "_");
  } catch {
    return "unknown";
  }
}
