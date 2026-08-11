#!/usr/bin/env node
// Scriptable fake ACP agent used by tests. Behavior is driven by the prompt
// text so each test controls the scenario:
//   "ok <text>"        -> chunks <text>, stop end_turn
//   "stop:<reason>"    -> stop with that reason
//   "ask-permission"   -> reverse session/request_permission, then end_turn
//   "die"              -> exit(1) mid-turn
//   "close-stdout"     -> destroy stdout mid-turn
//   "garbage"          -> emit a malformed line, then a valid end_turn
//   "slow <ms> <text>" -> wait, then chunk + end_turn
//   "unknown-update"   -> emit an unrecognized session/update kind, end_turn
//   "interleave"       -> emit chunks before AND while responding
import { agent, ndJsonStream } from "@agentclientprotocol/sdk";
import { Writable, Readable } from "node:stream";
import { randomUUID } from "node:crypto";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const app = agent({ name: "fake-agent" })
  .onRequest("initialize", () => ({
    protocolVersion: 1,
    agentCapabilities: {},
    authMethods: [],
  }))
  .onRequest("session/new", () => ({ sessionId: `fake-${randomUUID()}` }))
  .onNotification("session/cancel", () => {
    cancelled = true;
  })
  .onRequest("session/prompt", async ({ params, client }) => {
    const text = params.prompt
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    const sessionId = params.sessionId;
    const chunk = async (t) => {
      await client.notify("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } },
      });
    };

    if (text.startsWith("ok ")) {
      await chunk(text.slice(3));
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("stop:")) {
      return { stopReason: text.slice(5) };
    }
    if (text === "ask-permission") {
      const response = await client.request("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "tc-1", title: "run rm -rf" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      const outcome = response.outcome;
      await chunk(
        outcome.outcome === "selected" ? `permission:${outcome.optionId}` : "permission:cancelled",
      );
      return { stopReason: "end_turn" };
    }
    if (text === "die") {
      process.exit(1);
    }
    if (text === "close-stdout") {
      const { closeSync } = await import("node:fs");
      process.stdout.destroy();
      try {
        closeSync(1);
      } catch {
        // fd already released by destroy()
      }
      if (process.platform === "win32") {
        // Windows pipes do not signal EOF to the parent until the process
        // exits, so a half-closed stdout is only observable at exit there.
        await sleep(250);
        process.exit(0);
      }
      await sleep(60_000);
    }
    if (text === "garbage") {
      process.stdout.write("this is not json\n");
      await chunk("survived garbage");
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("slow ")) {
      const [, ms, ...rest] = text.split(" ");
      cancelled = false;
      const deadline = Date.now() + Number(ms);
      while (Date.now() < deadline) {
        if (cancelled) return { stopReason: "cancelled" };
        await sleep(20);
      }
      await chunk(rest.join(" "));
      return { stopReason: "end_turn" };
    }
    if (text === "unknown-update") {
      await client.notify("session/update", {
        sessionId,
        update: { sessionUpdate: "brand_new_kind", data: 1 },
      });
      await chunk("done");
      return { stopReason: "end_turn" };
    }
    if (text === "interleave") {
      await chunk("part1 ");
      await chunk("part2");
      return { stopReason: "end_turn" };
    }
    await chunk(`echo:${text}`);
    return { stopReason: "end_turn" };
  });

let cancelled = false;

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
app.connect(stream);
