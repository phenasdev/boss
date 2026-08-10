import { describe, expect, it } from "vitest";
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { AgentSession, type TurnResult } from "../src/protocol/agentSession.js";
import { FAKE_AGENT_PATH } from "./helpers.js";

interface Harness {
  session: AgentSession;
  exits: Array<{ code: number | null; midTurn: boolean }>;
  protocolErrors: string[];
  warnings: string[];
  permission?: (r: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
}

function makeSession(overrides: Partial<Harness> = {}): Harness {
  const harness: Harness = {
    session: null as unknown as AgentSession,
    exits: [],
    protocolErrors: [],
    warnings: [],
    ...overrides,
  };
  harness.session = new AgentSession("fake", {
    onTurnEnd: () => {},
    onPermissionRequest: (request) =>
      harness.permission
        ? harness.permission(request)
        : Promise.resolve({ outcome: { outcome: "cancelled" } }),
    onProgress: () => {},
    onExit: (code, _stderr, midTurn) => harness.exits.push({ code, midTurn }),
    onProtocolError: (message) => harness.protocolErrors.push(message),
    onWarning: (message) => harness.warnings.push(message),
  });
  return harness;
}

async function start(harness: Harness): Promise<void> {
  await harness.session.start(
    { command: process.execPath, args: [FAKE_AGENT_PATH], env: {} },
    process.cwd(),
  );
}

describe("AgentSession against the fake agent", () => {
  it("runs a full turn and collects chunk text", async () => {
    const harness = makeSession();
    await start(harness);
    const result = await harness.session.prompt("ok hello world");
    expect(result).toEqual<TurnResult>({ stopReason: "end_turn", text: "hello world" });
    harness.session.kill();
  });

  it("collects interleaved notification chunks in order", async () => {
    const harness = makeSession();
    await start(harness);
    const result = await harness.session.prompt("interleave");
    expect(result.text).toBe("part1 part2");
    harness.session.kill();
  });

  it("surfaces refusal stop reason unchanged", async () => {
    const harness = makeSession();
    await start(harness);
    const result = await harness.session.prompt("stop:refusal");
    expect(result.stopReason).toBe("refusal");
    harness.session.kill();
  });

  it("routes a mid-prompt permission request and relays the chosen option", async () => {
    const harness = makeSession({
      permission: (request) => {
        expect(request.options.map((o) => o.optionId)).toContain("allow-once");
        return Promise.resolve({
          outcome: { outcome: "selected", optionId: "allow-once" },
        });
      },
    });
    await start(harness);
    const result = await harness.session.prompt("ask-permission");
    expect(result.text).toBe("permission:allow-once");
    harness.session.kill();
  });

  it("reports child death mid-turn", async () => {
    const harness = makeSession();
    await start(harness);
    await expect(harness.session.prompt("die")).rejects.toThrow();
    // The exit event may land just after the request rejects.
    const deadline = Date.now() + 5000;
    while (harness.exits.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(harness.exits.some((e) => e.code === 1 && e.midTurn)).toBe(true);
  });

  it("reports stdout closing without a terminal response", async () => {
    const harness = makeSession();
    await start(harness);
    await expect(harness.session.prompt("close-stdout")).rejects.toThrow();
    harness.session.kill();
  });

  it("survives malformed JSON lines from the agent", async () => {
    const harness = makeSession();
    await start(harness);
    const result = await harness.session.prompt("garbage");
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toBe("survived garbage");
    harness.session.kill();
  });

  it("warns on unrecognized session/update kinds instead of failing", async () => {
    const harness = makeSession();
    await start(harness);
    const result = await harness.session.prompt("unknown-update");
    expect(result.stopReason).toBe("end_turn");
    harness.session.kill();
  });

  it("cancel maps to a cancelled stop reason", async () => {
    const harness = makeSession();
    await start(harness);
    const turn = harness.session.prompt("slow 10000 never");
    await new Promise((r) => setTimeout(r, 300));
    await harness.session.cancel();
    const result = await turn;
    expect(result.stopReason).toBe("cancelled");
    harness.session.kill();
  });
});
