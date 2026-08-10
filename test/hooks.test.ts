import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Daemon } from "../src/daemon/daemon.js";
import { runHook } from "../src/hook/hooks.js";
import {
  makeWorkspace,
  startDaemon,
  TestClient,
  waitFor,
  writeFakeRegistry,
} from "./helpers.js";

function captureStdout(): { output: () => string; restore: () => void } {
  let buffer = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    buffer += String(chunk);
    return true;
  });
  return { output: () => buffer, restore: () => spy.mockRestore() };
}

describe("hooks", () => {
  let workspace: string;
  let daemon: Daemon;
  let client: TestClient;

  beforeEach(async () => {
    workspace = makeWorkspace();
    process.env["BOSS_AGENTS_FILE"] = writeFakeRegistry(workspace);
    delete process.env["BOSS_AUTHORITY"];
    daemon = await startDaemon(workspace);
    client = await TestClient.connect(daemon.pipePath);
  });

  afterEach(() => {
    client.close();
    daemon.close();
    rmSync(workspace, { recursive: true, force: true });
  });

  it("user-prompt-submit increments the daemon's human-turn counter", async () => {
    const before = await client.request("status", {});
    const turnBefore = (before.result as { humanTurn: number }).humanTurn;
    const code = await runHook("user-prompt-submit", workspace, "{}");
    expect(code).toBe(0);
    const after = await client.request("status", {});
    expect((after.result as { humanTurn: number }).humanTurn).toBe(turnBefore + 1);
  });

  it("post-tool-use is silent when the outbox is empty", async () => {
    const cap = captureStdout();
    const code = await runHook("post-tool-use", workspace, "{}");
    cap.restore();
    expect(code).toBe(0);
    expect(cap.output()).toBe("");
  });

  it("post-tool-use injects pending items as additionalContext", async () => {
    const spawnResponse = await client.request("spawn", { agent: "fake", owner: "default" });
    const sessionId = (spawnResponse.result as { sessionId: string }).sessionId;
    await client.request("send", { session: sessionId, text: "ok hook-item", owner: "default" });
    await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.length > 0,
    );

    const cap = captureStdout();
    const code = await runHook("post-tool-use", workspace, "{}");
    cap.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.output()) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("hook-item");
  });

  it("stop hook blocks when items are pending", async () => {
    const spawnResponse = await client.request("spawn", { agent: "fake", owner: "default" });
    const sessionId = (spawnResponse.result as { sessionId: string }).sessionId;
    await client.request("send", { session: sessionId, text: "ok stop-item", owner: "default" });
    await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.length > 0,
    );

    const cap = captureStdout();
    const code = await runHook("stop", workspace, "{}");
    cap.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.output()) as { decision: string; reason: string };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("stop-item");
    expect(parsed.reason).toContain(sessionId);
  });

  it("stop hook blocks with a `boss wait` instruction when sessions are in flight", async () => {
    const spawnResponse = await client.request("spawn", { agent: "fake", owner: "default" });
    const sessionId = (spawnResponse.result as { sessionId: string }).sessionId;
    await client.request("send", { session: sessionId, text: "slow 15000 x", owner: "default" });
    await new Promise((r) => setTimeout(r, 300));

    const cap = captureStdout();
    const code = await runHook("stop", workspace, "{}");
    cap.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.output()) as { decision: string; reason: string };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("boss wait");
    await client.request("cancel", { session: sessionId, owner: "default" });
  });

  it("stop hook exits 0 immediately when stop_hook_active is true", async () => {
    const spawnResponse = await client.request("spawn", { agent: "fake", owner: "default" });
    const sessionId = (spawnResponse.result as { sessionId: string }).sessionId;
    await client.request("send", { session: sessionId, text: "ok loop-guard", owner: "default" });
    await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.length > 0,
    );

    const cap = captureStdout();
    const code = await runHook("stop", workspace, JSON.stringify({ stop_hook_active: true }));
    cap.restore();
    expect(code).toBe(0);
    expect(cap.output()).toBe("");
  });

  it("stop hook lets the agent stop when nothing is pending or running", async () => {
    const cap = captureStdout();
    const code = await runHook("stop", workspace, "{}");
    cap.restore();
    expect(code).toBe(0);
    expect(cap.output()).toBe("");
  });

  it("session-start reports active sessions and pending items", async () => {
    const spawnResponse = await client.request("spawn", { agent: "fake", owner: "default" });
    const sessionId = (spawnResponse.result as { sessionId: string }).sessionId;
    await client.request("send", { session: sessionId, text: "ok resume-me", owner: "default" });
    await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.length > 0,
    );

    const cap = captureStdout();
    const code = await runHook("session-start", workspace, JSON.stringify({ source: "resume" }));
    cap.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.output()) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.additionalContext).toContain(sessionId);
  });

  it("hooks exit 0 quietly when no daemon is running", async () => {
    const emptyWorkspace = makeWorkspace();
    try {
      const cap = captureStdout();
      expect(await runHook("post-tool-use", emptyWorkspace, "{}")).toBe(0);
      expect(await runHook("stop", emptyWorkspace, "{}")).toBe(0);
      cap.restore();
      expect(cap.output()).toBe("");
    } finally {
      rmSync(emptyWorkspace, { recursive: true, force: true });
    }
  });

  it("user-prompt-submit persists the counter when the daemon is down (fail-closed state survives)", async () => {
    const offlineWorkspace = makeWorkspace();
    try {
      expect(await runHook("user-prompt-submit", offlineWorkspace, "{}")).toBe(0);
      const offlineDaemon = await startDaemon(offlineWorkspace);
      const offlineClient = await TestClient.connect(offlineDaemon.pipePath);
      const status = await offlineClient.request("status", {});
      expect((status.result as { humanTurn: number }).humanTurn).toBe(1);
      offlineClient.close();
      offlineDaemon.close();
    } finally {
      rmSync(offlineWorkspace, { recursive: true, force: true });
    }
  });
});
