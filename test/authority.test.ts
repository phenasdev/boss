import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthorityGate, resolveAuthority } from "../src/daemon/authority.js";
import type { OutboxItem } from "../src/protocol/types.js";

function gatedItem(unlockedAtHumanTurn: number): OutboxItem {
  return {
    seq: 1,
    sessionId: "s1",
    agent: "fake",
    ts: new Date().toISOString(),
    kind: "AWAITING_INPUT",
    authority: "escalate",
    unlockedAtHumanTurn,
    text: "which db?",
    request: null,
    error: null,
  };
}

describe("resolveAuthority", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "boss-auth-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults to escalate", () => {
    expect(resolveAuthority({}, dir)).toBe("escalate");
  });

  it("reads BOSS_AUTHORITY", () => {
    expect(resolveAuthority({ BOSS_AUTHORITY: "unattended" }, dir)).toBe("unattended");
  });

  it("rejects invalid BOSS_AUTHORITY values", () => {
    expect(() => resolveAuthority({ BOSS_AUTHORITY: "yolo" }, dir)).toThrow();
  });

  it("reads .boss/config.json", () => {
    mkdirSync(join(dir, ".boss"), { recursive: true });
    writeFileSync(join(dir, ".boss", "config.json"), JSON.stringify({ authority: "unattended" }));
    expect(resolveAuthority({}, dir)).toBe("unattended");
  });

  it("env wins over config", () => {
    mkdirSync(join(dir, ".boss"), { recursive: true });
    writeFileSync(join(dir, ".boss", "config.json"), JSON.stringify({ authority: "unattended" }));
    expect(resolveAuthority({ BOSS_AUTHORITY: "escalate" }, dir)).toBe("escalate");
  });
});

describe("AuthorityGate (escalate)", () => {
  it("allows when nothing is pending", () => {
    const gate = new AuthorityGate("escalate");
    expect(gate.checkAnswer(null).allowed).toBe(true);
  });

  it("fails closed when no human-turn signal exists", () => {
    const gate = new AuthorityGate("escalate");
    expect(gate.checkAnswer(gatedItem(0)).allowed).toBe(false);
  });

  it("rejects before a human turn newer than the item", () => {
    const gate = new AuthorityGate("escalate");
    const turn = gate.recordHumanTurn();
    // Item delivered at the current turn: still locked.
    expect(gate.checkAnswer(gatedItem(turn)).allowed).toBe(false);
  });

  it("allows after a later human turn", () => {
    const gate = new AuthorityGate("escalate");
    const turn = gate.recordHumanTurn();
    gate.recordHumanTurn();
    expect(gate.checkAnswer(gatedItem(turn)).allowed).toBe(true);
  });

  it("restores counter state", () => {
    const gate = new AuthorityGate("escalate");
    gate.restore(5, true);
    expect(gate.checkAnswer(gatedItem(4)).allowed).toBe(true);
    expect(gate.checkAnswer(gatedItem(5)).allowed).toBe(false);
  });
});

describe("AuthorityGate (unattended)", () => {
  it("always allows", () => {
    const gate = new AuthorityGate("unattended");
    expect(gate.checkAnswer(gatedItem(99)).allowed).toBe(true);
  });
});
