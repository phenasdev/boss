import { spawnSync, execSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Envelope } from "../src/protocol/types.js";
import { makeWorkspace, writeFakeRegistry } from "./helpers.js";

const BOSS_BIN = join(process.cwd(), "dist", "bin", "boss.js");

describe.skipIf(!existsSync(BOSS_BIN))("CLI end-to-end (built dist, daemon auto-start)", () => {
  let workspace: string;
  let agentsFile: string;

  function boss(args: string[], input?: string): { envelope: Envelope; code: number } {
    const result = spawnSync(process.execPath, [BOSS_BIN, ...args, "--json"], {
      cwd: workspace,
      encoding: "utf8",
      ...(input !== undefined ? { input } : {}),
      env: {
        ...process.env,
        BOSS_WORKSPACE: workspace,
        BOSS_AGENTS_FILE: agentsFile,
        BOSS_IDLE_EXIT_MS: "30000",
      },
    });
    expect(result.error).toBeUndefined();
    return {
      envelope: JSON.parse(result.stdout) as Envelope,
      code: result.status ?? -1,
    };
  }

  beforeAll(() => {
    workspace = makeWorkspace();
    agentsFile = writeFakeRegistry(workspace);
  });

  afterAll(() => {
    const shutdown = spawnSync(
      process.execPath,
      [
        "-e",
        `
        const { connect } = require("node:net");
        const path = process.argv[1];
        const s = connect(path, () => {
          s.write(JSON.stringify({ id: 1, cmd: "shutdown", args: {} }) + "\\n");
          setTimeout(() => process.exit(0), 200);
        });
        s.on("error", () => process.exit(0));
        `,
        daemonPipePath(),
      ],
      { encoding: "utf8" },
    );
    expect(shutdown.status).toBe(0);
    rmSync(workspace, { recursive: true, force: true });
  });

  function daemonPipePath(): string {
    const out = execSync(
      `node -e "const {pipePathFor} = require('${join(process.cwd(), "dist", "ipc", "paths.js").replace(/\\/g, "/")}'); console.log(pipePathFor(process.argv[1]))" "${workspace}"`,
      { encoding: "utf8" },
    );
    return out.trim();
  }

  it("auto-starts the daemon and lists agents", () => {
    const { envelope, code } = boss(["agents", "list"]);
    expect(code).toBe(0);
    expect(envelope.schema).toBe(1);
    expect(envelope.ok).toBe(true);
    expect((envelope.result as { agents: Record<string, unknown> }).agents["fake"]).toBeDefined();
  });

  it("spawn → send → wait across separate CLI invocations against one daemon", () => {
    const spawnOut = boss(["spawn", "--agent", "fake"]);
    expect(spawnOut.code).toBe(0);
    const sessionId = (spawnOut.envelope.result as { sessionId: string }).sessionId;

    const sendOut = boss(["send", sessionId, "ok", "cli-answer"]);
    expect(sendOut.code).toBe(0);

    const waitOut = boss(["wait", "--timeout", "15"]);
    expect(waitOut.code).toBe(0);
    const items = (waitOut.envelope.result as { items: Array<{ seq: number; text: string }> }).items;
    expect(items.some((i) => i.text === "cli-answer")).toBe(true);

    const last = items[items.length - 1];
    const ackOut = boss(["ack", "--through", String(last?.seq)]);
    expect(ackOut.code).toBe(0);
  });

  it("send --prompt-file reads the prompt from disk", () => {
    const spawnOut = boss(["spawn", "--agent", "fake"]);
    const sessionId = (spawnOut.envelope.result as { sessionId: string }).sessionId;
    const promptFile = join(workspace, "prompt.txt");
    writeFileSync(promptFile, "ok from-file");
    const sendOut = boss(["send", sessionId, "--prompt-file", promptFile]);
    expect(sendOut.code).toBe(0);
    const waitOut = boss(["wait", "--timeout", "15"]);
    const items = (waitOut.envelope.result as { items: Array<{ seq: number; text: string }> }).items;
    expect(items.some((i) => i.text === "from-file")).toBe(true);
    const last = items[items.length - 1];
    boss(["ack", "--through", String(last?.seq)]);
  });

  it("gated reply exits 3 with E_NEEDS_HUMAN in escalate mode", () => {
    const spawnOut = boss(["spawn", "--agent", "fake"]);
    const sessionId = (spawnOut.envelope.result as { sessionId: string }).sessionId;
    boss(["send", sessionId, "ok", "question?"]);
    const waitOut = boss(["wait", "--timeout", "15"]);
    expect(waitOut.envelope.pending.length + ((waitOut.envelope.result as { items: unknown[] }).items?.length ?? 0)).toBeGreaterThan(0);

    const replyOut = boss(["reply", sessionId, "model-answer"]);
    expect(replyOut.code).toBe(3);
    expect(replyOut.envelope.error?.code).toBe("E_NEEDS_HUMAN");
  });

  it("unknown command exits 1 with usage", () => {
    const result = spawnSync(process.execPath, [BOSS_BIN, "frobnicate"], {
      cwd: workspace,
      encoding: "utf8",
      env: { ...process.env, BOSS_WORKSPACE: workspace },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown command");
  });
});
