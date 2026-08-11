import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Outbox } from "../src/daemon/outbox.js";
import type { OutboxItem } from "../src/protocol/types.js";

function item(sessionId: string, kind: OutboxItem["kind"] = "PROGRESS"): Omit<OutboxItem, "seq"> {
  return {
    sessionId,
    agent: "fake",
    ts: new Date().toISOString(),
    kind,
    authority: "escalate",
    unlockedAtHumanTurn: 0,
    text: "hello",
    request: null,
    error: null,
  };
}

describe("Outbox", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "boss-outbox-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("assigns monotonic seqs and returns pending above the cursor", () => {
    const outbox = new Outbox(dir);
    const a = outbox.push("owner1", item("s1"));
    const b = outbox.push("owner1", item("s1"));
    expect(b.seq).toBe(a.seq + 1);
    expect(outbox.pending("owner1")).toHaveLength(2);
    outbox.ack("owner1", a.seq);
    expect(outbox.pending("owner1")).toHaveLength(1);
    expect(outbox.pending("owner1")[0]?.seq).toBe(b.seq);
  });

  it("isolates owners", () => {
    const outbox = new Outbox(dir);
    outbox.push("owner1", item("s1"));
    outbox.push("owner2", item("s2"));
    expect(outbox.pending("owner1")).toHaveLength(1);
    expect(outbox.pending("owner2")).toHaveLength(1);
    expect(outbox.pending("owner1")[0]?.sessionId).toBe("s1");
  });

  it("persists items and cursors across restarts (at-least-once)", () => {
    const first = new Outbox(dir);
    const a = first.push("owner1", item("s1"));
    first.push("owner1", item("s1"));
    first.ack("owner1", a.seq);

    const second = new Outbox(dir);
    const pending = second.pending("owner1");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.seq).toBe(a.seq + 1);
    // New seqs continue after the persisted ones.
    const c = second.push("owner1", item("s1"));
    expect(c.seq).toBe(a.seq + 2);
  });

  it("ack is monotonic (cannot move backwards)", () => {
    const outbox = new Outbox(dir);
    outbox.push("owner1", item("s1"));
    outbox.push("owner1", item("s1"));
    outbox.ack("owner1", 2);
    outbox.ack("owner1", 1);
    expect(outbox.pending("owner1")).toHaveLength(0);
  });

  it("waitForItems resolves when an item arrives", async () => {
    const outbox = new Outbox(dir);
    const wait = outbox.waitForItems("owner1", 5000);
    setTimeout(() => outbox.push("owner1", item("s1")), 50);
    const items = await wait;
    expect(items).toHaveLength(1);
  });

  it("waitForItems times out with an empty list", async () => {
    const outbox = new Outbox(dir);
    const items = await outbox.waitForItems("owner1", 100);
    expect(items).toEqual([]);
  });

  it("filters pending by session", () => {
    const outbox = new Outbox(dir);
    outbox.push("owner1", item("s1"));
    outbox.push("owner1", item("s2"));
    expect(outbox.pending("owner1", "s2")).toHaveLength(1);
    expect(outbox.latestPendingForSession("owner1", "s1")?.sessionId).toBe("s1");
  });
});
