import { execSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Daemon } from "../src/daemon/daemon.js";
import type { OutboxItem, SessionInfo } from "../src/protocol/types.js";
import {
  makeWorkspace,
  startDaemon,
  TestClient,
  waitFor,
  writeFakeRegistry,
} from "./helpers.js";

interface SpawnResult {
  sessionId: string;
}

describe("Daemon end-to-end (fake agent)", () => {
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

  async function spawnFake(owner = "default"): Promise<string> {
    const response = await client.request("spawn", { agent: "fake", owner });
    expect(response.ok).toBe(true);
    return (response.result as SpawnResult).sessionId;
  }

  async function drainAndAck(owner = "default"): Promise<OutboxItem[]> {
    const response = await client.request("wait", { owner, timeoutMs: 10_000 });
    const items = (response.result as { items: OutboxItem[] }).items;
    if (items.length > 0) {
      const last = items[items.length - 1];
      await client.request("ack", { owner, through: last?.seq });
    }
    return items;
  }

  it("send returns before the agent responds; the response lands in the outbox", async () => {
    const sessionId = await spawnFake();
    const before = Date.now();
    const sendResponse = await client.request("send", {
      session: sessionId,
      text: "slow 500 done-late",
      owner: "default",
    });
    expect(sendResponse.ok).toBe(true);
    expect(Date.now() - before).toBeLessThan(400);

    const items = await drainAndAck();
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe("AWAITING_INPUT");
    expect(items[0]?.text).toBe("done-late");
  });

  it("piggybacks pending items on unrelated commands", async () => {
    const sessionId = await spawnFake();
    await client.request("send", { session: sessionId, text: "ok quick", owner: "default" });
    await waitFor(
      () => client.request("status", { owner: "default" }),
      (r) => r.pending.length > 0,
    );
    const response = await client.request("status", { owner: "default" });
    expect(response.pending[0]?.kind).toBe("AWAITING_INPUT");
    expect(response.pending[0]?.text).toBe("quick");
  });

  it("maps failure stop reasons to ERROR items", async () => {
    const sessionId = await spawnFake();
    await client.request("send", { session: sessionId, text: "stop:refusal", owner: "default" });
    const items = await drainAndAck();
    expect(items[0]?.kind).toBe("ERROR");
    expect(items[0]?.error?.code).toBe("E_REFUSAL");
  });

  it("reports child death mid-turn as an ERROR item with stderr context", async () => {
    const sessionId = await spawnFake();
    await client.request("send", { session: sessionId, text: "die", owner: "default" });
    const items = await drainAndAck();
    expect(items.some((i) => i.kind === "ERROR")).toBe(true);
  });

  it("delivers PERMISSION_REQUEST and resolves it via permit (unattended)", async () => {
    daemon.close();
    client.close();
    process.env["BOSS_AUTHORITY"] = "unattended";
    daemon = await startDaemon(workspace);
    client = await TestClient.connect(daemon.pipePath);

    const sessionId = await spawnFake();
    await client.request("send", { session: sessionId, text: "ask-permission", owner: "default" });
    const items = await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.some((i) => i.kind === "PERMISSION_REQUEST"),
    ).then((r) => r.pending);
    const permission = items.find((i) => i.kind === "PERMISSION_REQUEST");
    expect(permission?.request?.options.map((o) => o.optionId)).toContain("allow-once");

    const permitResponse = await client.request("permit", {
      session: sessionId,
      allow: "allow-once",
      owner: "default",
    });
    expect(permitResponse.ok).toBe(true);

    const finalItems = await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.some((i) => i.kind === "AWAITING_INPUT"),
    ).then((r) => r.pending);
    expect(finalItems.find((i) => i.kind === "AWAITING_INPUT")?.text).toBe(
      "permission:allow-once",
    );
  });

  describe("human-turn gate (escalate mode)", () => {
    it("rejects reply before a human turn, allows after, requires another for the next reply", async () => {
      const sessionId = await spawnFake();
      await client.request("send", { session: sessionId, text: "ok question?", owner: "default" });
      await waitFor(
        () => client.request("poll", { owner: "default" }),
        (r) => r.pending.length > 0,
      );

      // No human turn yet: fail closed with E_NEEDS_HUMAN.
      const rejected = await client.request("reply", {
        session: sessionId,
        text: "answer",
        owner: "default",
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.error?.code).toBe("E_NEEDS_HUMAN");

      // Human turn arrives: reply allowed.
      await client.request("human-turn", { owner: "default" });
      const allowed = await client.request("reply", {
        session: sessionId,
        text: "ok answer1",
        owner: "default",
      });
      expect(allowed.ok).toBe(true);

      await waitFor(
        () => client.request("poll", { owner: "default" }),
        (r) => r.pending.filter((i) => i.kind === "AWAITING_INPUT").length >= 2,
      );

      // Same human turn cannot authorize a second reply.
      const rejectedAgain = await client.request("reply", {
        session: sessionId,
        text: "ok answer2",
        owner: "default",
      });
      expect(rejectedAgain.ok).toBe(false);
      expect(rejectedAgain.error?.code).toBe("E_NEEDS_HUMAN");

      await client.request("human-turn", { owner: "default" });
      const allowedAgain = await client.request("reply", {
        session: sessionId,
        text: "ok answer2",
        owner: "default",
      });
      expect(allowedAgain.ok).toBe(true);
    });

    it("gates send the same as reply when an item is pending", async () => {
      const sessionId = await spawnFake();
      await client.request("send", { session: sessionId, text: "ok q", owner: "default" });
      await waitFor(
        () => client.request("poll", { owner: "default" }),
        (r) => r.pending.length > 0,
      );
      const rejected = await client.request("send", {
        session: sessionId,
        text: "sneaky bypass",
        owner: "default",
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.error?.code).toBe("E_NEEDS_HUMAN");
    });

    it("unattended mode allows replies without human turns", async () => {
      daemon.close();
      client.close();
      process.env["BOSS_AUTHORITY"] = "unattended";
      daemon = await startDaemon(workspace);
      client = await TestClient.connect(daemon.pipePath);

      const sessionId = await spawnFake();
      await client.request("send", { session: sessionId, text: "ok q", owner: "default" });
      await waitFor(
        () => client.request("poll", { owner: "default" }),
        (r) => r.pending.length > 0,
      );
      const allowed = await client.request("reply", {
        session: sessionId,
        text: "ok a",
        owner: "default",
      });
      expect(allowed.ok).toBe(true);
    });
  });

  it("isolates owners: items and gate state do not leak", async () => {
    const s1 = await spawnFake("owner-a");
    await spawnFake("owner-b");
    await client.request("send", { session: s1, text: "ok from-a", owner: "owner-a" });
    await waitFor(
      () => client.request("poll", { owner: "owner-a" }),
      (r) => r.pending.length > 0,
    );
    const bPoll = await client.request("poll", { owner: "owner-b" });
    expect(bPoll.pending).toHaveLength(0);
  });

  it("persists undelivered items across daemon restarts", async () => {
    const sessionId = await spawnFake();
    await client.request("send", { session: sessionId, text: "ok persisted", owner: "default" });
    await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.length > 0,
    );
    daemon.close();
    client.close();

    daemon = await startDaemon(workspace);
    client = await TestClient.connect(daemon.pipePath);
    const poll = await client.request("poll", { owner: "default" });
    expect(poll.pending.some((i) => i.text === "persisted")).toBe(true);
  });

  it("cancel ends an in-flight turn without emitting an error item", async () => {
    const sessionId = await spawnFake();
    await client.request("send", { session: sessionId, text: "slow 30000 x", owner: "default" });
    await new Promise((r) => setTimeout(r, 300));
    const response = await client.request("cancel", { session: sessionId, owner: "default" });
    expect(response.ok).toBe(true);
    await waitFor(
      () => client.request("status", {}),
      (r) => {
        const sessions = (r.result as { sessions: SessionInfo[] }).sessions;
        return sessions.some((s) => s.sessionId === sessionId && s.state === "cancelled");
      },
    );
    const poll = await client.request("poll", { owner: "default" });
    expect(poll.pending.filter((i) => i.kind === "ERROR")).toHaveLength(0);
  });

  it("status and tail expose session state and audit events", async () => {
    const sessionId = await spawnFake();
    await client.request("send", { session: sessionId, text: "ok done", owner: "default" });
    await waitFor(
      () => client.request("poll", { owner: "default" }),
      (r) => r.pending.length > 0,
    );
    const status = await client.request("status", {});
    const sessions = (status.result as { sessions: SessionInfo[] }).sessions;
    expect(sessions.some((s) => s.sessionId === sessionId)).toBe(true);

    const tail = await client.request("tail", { session: sessionId });
    const events = (tail.result as { events: string[] }).events;
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.includes("spawn"))).toBe(true);
  });

  it("spawn --worktree isolates the agent in a git worktree", async () => {
    execSync("git init -q && git commit -q --allow-empty -m init", {
      cwd: workspace,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    const response = await client.request("spawn", {
      agent: "fake",
      owner: "default",
      worktree: true,
    });
    expect(response.ok).toBe(true);
    const result = response.result as { sessionId: string; worktreePath: string };
    expect(result.worktreePath).toContain(".boss");
    expect(existsSync(join(result.worktreePath, ".git"))).toBe(true);
  });

  it("rejects unknown agents with the known list", async () => {
    const response = await client.request("spawn", { agent: "nope", owner: "default" });
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("E_UNKNOWN_AGENT");
  });

  it("wait blocks until the next item arrives", async () => {
    const sessionId = await spawnFake();
    const waitPromise = client.request("wait", { owner: "default", timeoutMs: 10_000 });
    await client.request("send", { session: sessionId, text: "slow 300 waited", owner: "default" });
    const response = await waitPromise;
    const items = (response.result as { items: OutboxItem[] }).items;
    expect(items[0]?.text).toBe("waited");
  });

  it("supports two clients against one daemon", async () => {
    const second = await TestClient.connect(daemon.pipePath);
    const sessionId = await spawnFake();
    await second.request("send", { session: sessionId, text: "ok multi", owner: "default" });
    const items = await drainAndAck();
    expect(items[0]?.text).toBe("multi");
    second.close();
  });
});
