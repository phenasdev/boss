import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/**
 * How a `--model` value reaches the agent: substituted into args
 * (`{model}` placeholder) or exported as an environment variable.
 */
export interface AgentRegistryEntry {
  /** Binary resolved from PATH. Never downloaded. */
  command: string;
  /** Base args for ACP mode. */
  args: string[];
  /** Args appended when --model is given; `{model}` is substituted. */
  modelArgs?: string[];
  /** Env var set when --model is given (alternative to modelArgs). */
  modelEnv?: string;
  /** Notes shown by `boss agents list`. */
  notes?: string;
}

/**
 * Invocations verified against vendor docs (see docs/protocol-notes.md §4).
 * `claude` and `codex` are reached through their official ACP adapters —
 * the CLIs themselves have no ACP mode.
 */
export const BUILTIN_AGENTS: Record<string, AgentRegistryEntry> = {
  devin: {
    command: "devin",
    args: ["acp"],
    modelArgs: ["--model", "{model}"],
    notes: "Devin CLI native ACP; also supports --arg --agent-type=<t>",
  },
  claude: {
    command: "claude-agent-acp",
    args: [],
    modelEnv: "ANTHROPIC_MODEL",
    notes:
      "Official adapter (@agentclientprotocol/claude-agent-acp); `claude --acp` does not exist",
  },
  codex: {
    command: "codex-acp",
    args: [],
    modelEnv: "MODEL",
    notes:
      "Official adapter (@agentclientprotocol/codex-acp); `codex acp` does not exist",
  },
  gemini: {
    command: "gemini",
    args: ["--acp"],
    modelArgs: ["--model", "{model}"],
    notes: "Gemini CLI native ACP (binary is `gemini`, not `gemini-cli`)",
  },
  opencode: {
    command: "opencode",
    args: ["acp"],
    notes: "Native ACP; model comes from opencode config",
  },
  cursor: {
    command: "cursor-agent",
    args: ["acp"],
    modelArgs: ["--model", "{model}"],
    notes: "Cursor CLI ACP",
  },
};

export function loadRegistry(): Record<string, AgentRegistryEntry> {
  const merged = { ...BUILTIN_AGENTS };
  const userPath =
    process.env["BOSS_AGENTS_FILE"] ?? join(homedir(), ".boss", "agents.json");
  if (existsSync(userPath)) {
    const user = JSON.parse(readFileSync(userPath, "utf8")) as Record<
      string,
      AgentRegistryEntry
    >;
    Object.assign(merged, user);
  }
  return merged;
}

export interface ResolvedSpawn {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export function resolveSpawn(
  entry: AgentRegistryEntry,
  model: string | null,
  extraArgs: string[],
): ResolvedSpawn {
  const args = [...entry.args];
  const env: Record<string, string> = {};
  if (model !== null) {
    if (entry.modelArgs) {
      args.push(...entry.modelArgs.map((a) => a.replaceAll("{model}", model)));
    } else if (entry.modelEnv) {
      env[entry.modelEnv] = model;
    } else {
      throw new Error(
        "agent does not support model selection via boss; configure it in the agent's own config",
      );
    }
  }
  args.push(...extraArgs);
  return { command: entry.command, args, env };
}
