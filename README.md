# boss

Async ACP agent relay: spawn long-lived inner coding agents (Devin, Claude, Codex, Gemini, OpenCode, Cursor) from an outer agent session and communicate with them **without blocking**.

```
you>  Refactor the auth module. Use Devin with gpt5.6-terra.

outer agent>
  boss spawn --agent devin --model gpt5.6-terra
  boss send <session> "Refactor the auth module..."
  # returns immediately; the inner agent keeps working
```

Inner-agent progress, questions, permission requests, completions, and errors land in a persistent **outbox** and reach the outer agent via piggybacked command output, Claude Code hooks, or an explicit `boss wait`.

## Install

```
npm install -g @phenasdev/boss
```

Requires Node >= 22. Agent binaries are resolved from `PATH` (never downloaded): `devin`, `claude-agent-acp`, `codex-acp`, `gemini`, `opencode`, `cursor-agent`.

## Commands

```
boss spawn --agent <id> [--model <m>] [--cwd <path>] [--worktree] [--owner <tag>]
boss send <session> <prompt> | --prompt-file <f>     # non-blocking
boss reply <session> <text>                          # non-blocking; gated
boss permit <session> --allow <optionId> | --deny    # gated
boss poll / boss wait [--timeout <s>] / boss ack --through <seq>
boss status / boss tail <session> / boss cancel <session>
boss agents list
boss hook <post-tool-use|stop|user-prompt-submit|session-start>
boss daemon --foreground
```

All commands accept `--json` for a stable envelope `{schema, ok, result, pending, error}`. Exit codes: `0` ok, `1` failed, `2` config/daemon error, `3` `E_NEEDS_HUMAN`.

## Architecture

- A per-workspace **daemon** owns agent child processes and ACP sessions; CLI invocations are thin clients over a Unix domain socket (POSIX) or named pipe (Windows). The first client auto-starts the daemon; it exits when idle.
- Every session outcome is appended to the **outbox** (`.boss/outbox/items.jsonl`) with a monotonic `seq`. Delivery is at-least-once: items stay pending until `boss ack --through <seq>` moves the owner's cursor. Per-session audit events live in `.boss/<sessionId>/events.jsonl`.
- ACP transport/types come from the official `@agentclientprotocol/sdk`. Unknown stop reasons are errors, never silent success.

## Authority: the human-turn gate

`boss` never answers an inner agent's question by itself, and in the default `escalate` mode it structurally prevents the *outer model* from doing so too:

- When an inner agent asks a question or requests permission, the item is gated at the current human-turn counter.
- `boss reply`, `boss permit`, and `boss send` to that session fail with `E_NEEDS_HUMAN` (exit 3) until a **later human turn** occurs — signalled by the `UserPromptSubmit` hook (a real human typed a new message).
- Missing human-turn state fails closed. Gated decisions are audited.

Authority is fixed at daemon start (`BOSS_AUTHORITY` env or `.boss/config.json`); clients cannot change it. `unattended` mode (for unattended runners you start yourself) removes the gate.

The gate proves only that a human spoke after the question arrived — not that they addressed it. See `docs/adr/0003-human-turn-gate.md`.

## Claude Code hooks

Merge `skill/claude-code-settings-fragment.json` into `.claude/settings.json`:

- **PostToolUse** — injects newly arrived outbox items as `additionalContext` after each tool call.
- **Stop** — blocks the outer agent from stopping while inner work is pending or in flight (respects `stop_hook_active` to avoid loops).
- **UserPromptSubmit** — increments the human-turn counter that unlocks gated replies.
- **SessionStart** — re-injects in-flight sessions and pending items on resume.

Hooks fail open (exit 0, silent) when no daemon is running, and never auto-start one.

See `skill/SKILL.md` for the outer-agent workflow, `docs/protocol-notes.md` for ACP details, and `docs/adr/` for design decisions.

## Development

```
npm install
npm run lint && npm run typecheck && npm run build
npm test            # vitest against a scriptable fake ACP agent
npm run smoke       # npm pack → clean install → bin shim smoke test
npm run hook-latency
```
