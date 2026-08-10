import { readFileSync } from "node:fs";
import type { Envelope } from "./protocol/types.js";
import {
  EXIT_COMMAND_FAILED,
  EXIT_CONFIG,
  EXIT_NEEDS_HUMAN,
  EXIT_OK,
  E_NEEDS_HUMAN,
} from "./protocol/types.js";
import { ClientError, connectDaemon, daemonRequest } from "./client/connection.js";
import type { DaemonResponse } from "./daemon/daemon.js";
import { runHook } from "./hook/hooks.js";
import { runDaemonForeground } from "./bin/daemonMain.js";
import { formatItem } from "./protocol/format.js";

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean | string[]>;
  json: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean | string[]>();
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const next = argv[i + 1];
      const boolFlags = new Set([
        "json",
        "worktree",
        "follow",
        "deny",
        "foreground",
        "progress",
      ]);
      if (boolFlags.has(name) || next === undefined || next.startsWith("--")) {
        flags.set(name, true);
        i += 1;
      } else if (name === "arg") {
        const existing = flags.get("arg");
        if (Array.isArray(existing)) existing.push(next);
        else flags.set("arg", [next]);
        i += 2;
      } else {
        flags.set(name, next);
        i += 2;
      }
    } else {
      positional.push(arg);
      i += 1;
    }
  }
  return { positional, flags, json: flags.get("json") === true };
}

function envelope(response: DaemonResponse): Envelope {
  return {
    schema: 1,
    ok: response.ok,
    result: response.result,
    pending: response.pending,
    error: response.error,
  };
}

function printEnvelope(env: Envelope, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(env) + "\n");
    return;
  }
  if (!env.ok && env.error) {
    process.stderr.write(`error [${env.error.code}]: ${env.error.message}\n`);
  } else if (env.result !== null) {
    process.stdout.write(JSON.stringify(env.result, null, 2) + "\n");
  }
  if (env.pending.length > 0) {
    process.stdout.write(`\npending items (${env.pending.length}) — ack with: boss ack --owner <tag> --through ${env.pending[env.pending.length - 1]?.seq}\n`);
    for (const item of env.pending) {
      process.stdout.write(formatItem(item) + "\n");
    }
  }
}

function exitCodeFor(env: Envelope): number {
  if (env.ok) return EXIT_OK;
  if (env.error?.code === E_NEEDS_HUMAN) return EXIT_NEEDS_HUMAN;
  if (env.error?.code === "E_DAEMON" || env.error?.code === "E_CONFIG") return EXIT_CONFIG;
  return EXIT_COMMAND_FAILED;
}

const USAGE = `boss — async ACP agent relay

usage:
  boss spawn --agent <id> [--model <m>] [--cwd <path>] [--worktree] [--owner <tag>] [--arg <a>]...
  boss send <session> <prompt> | --prompt-file <f>
  boss reply <session> <text>
  boss permit <session> --allow <optionId> | --deny
  boss poll [--owner <tag>]
  boss wait [--owner <tag>] [--session <id>] [--timeout <seconds>]
  boss ack --owner <tag> --through <seq>
  boss status [--owner <tag>]
  boss tail <session> [--lines <n>]
  boss cancel <session>
  boss agents list
  boss hook <post-tool-use|stop|user-prompt-submit|session-start>
  boss daemon [--foreground]

all commands accept --json for a stable envelope: {schema,ok,result,pending,error}
exit codes: 0 ok, 1 failed, 2 config/daemon error, 3 E_NEEDS_HUMAN
`;

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help") {
    process.stdout.write(USAGE);
    return EXIT_OK;
  }
  const parsed = parseArgs(rest);
  const workspaceRoot = process.env["BOSS_WORKSPACE"] ?? process.cwd();

  if (command === "hook") {
    const kind = parsed.positional[0];
    if (kind === undefined) {
      process.stderr.write("usage: boss hook <post-tool-use|stop|user-prompt-submit|session-start>\n");
      return EXIT_COMMAND_FAILED;
    }
    return runHook(kind, workspaceRoot);
  }

  if (command === "daemon") {
    await runDaemonForeground(workspaceRoot);
    return EXIT_OK;
  }

  const owner = typeof parsed.flags.get("owner") === "string" ? (parsed.flags.get("owner") as string) : "default";

  let cmd: string;
  const args: Record<string, unknown> = { owner };
  switch (command) {
    case "spawn": {
      cmd = "spawn";
      args["agent"] = parsed.flags.get("agent");
      if (typeof parsed.flags.get("model") === "string") args["model"] = parsed.flags.get("model");
      if (typeof parsed.flags.get("cwd") === "string") args["cwd"] = parsed.flags.get("cwd");
      if (parsed.flags.get("worktree") === true) args["worktree"] = true;
      if (parsed.flags.get("progress") === true) args["progress"] = true;
      const extra = parsed.flags.get("arg");
      if (Array.isArray(extra)) args["args"] = extra;
      break;
    }
    case "send":
    case "reply": {
      cmd = command;
      args["session"] = parsed.positional[0];
      const promptFile = parsed.flags.get("prompt-file");
      args["text"] =
        typeof promptFile === "string"
          ? readFileSync(promptFile, "utf8")
          : parsed.positional.slice(1).join(" ");
      break;
    }
    case "permit": {
      cmd = "permit";
      args["session"] = parsed.positional[0];
      if (typeof parsed.flags.get("allow") === "string") args["allow"] = parsed.flags.get("allow");
      if (parsed.flags.get("deny") === true) args["deny"] = true;
      break;
    }
    case "poll":
      cmd = "poll";
      break;
    case "wait": {
      cmd = "wait";
      const timeout = parsed.flags.get("timeout");
      args["timeoutMs"] = typeof timeout === "string" ? Number(timeout) * 1000 : 60_000;
      if (typeof parsed.flags.get("session") === "string") args["session"] = parsed.flags.get("session");
      break;
    }
    case "ack": {
      cmd = "ack";
      const through = parsed.flags.get("through");
      args["through"] = typeof through === "string" ? Number(through) : undefined;
      break;
    }
    case "status":
      cmd = "status";
      if (typeof parsed.flags.get("owner") === "string") args["filterOwner"] = owner;
      break;
    case "tail": {
      cmd = "tail";
      args["session"] = parsed.positional[0];
      const lines = parsed.flags.get("lines");
      if (typeof lines === "string") args["lines"] = Number(lines);
      break;
    }
    case "cancel":
      cmd = "cancel";
      args["session"] = parsed.positional[0];
      break;
    case "agents":
      if (parsed.positional[0] !== "list") {
        process.stderr.write("usage: boss agents list\n");
        return EXIT_COMMAND_FAILED;
      }
      cmd = "agents-list";
      break;
    default:
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
      return EXIT_COMMAND_FAILED;
  }

  try {
    const socket = await connectDaemon(workspaceRoot);
    const response = await daemonRequest(socket, cmd, args);
    socket.end();
    const env = envelope(response);
    printEnvelope(env, parsed.json);
    return exitCodeFor(env);
  } catch (err) {
    const code = err instanceof ClientError ? err.code : "E_INTERNAL";
    const env: Envelope = {
      schema: 1,
      ok: false,
      result: null,
      pending: [],
      error: { code, message: err instanceof Error ? err.message : String(err) },
    };
    printEnvelope(env, parsed.json);
    return code === "E_DAEMON" ? EXIT_CONFIG : EXIT_COMMAND_FAILED;
  }
}
