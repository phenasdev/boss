---
name: boss-agent-relay
description: Delegate work to long-lived inner coding agents (Devin, Claude, Codex, Gemini, OpenCode, Cursor) over ACP without blocking your session. Use when the user asks to run a task on/with another agent, delegate work, or spawn a subagent.
---

# boss: async agent relay

`boss` lets you spawn inner coding agents and exchange messages with them
asynchronously. `boss send` returns immediately; results arrive later in an
outbox that is piggybacked onto your next `boss` command, injected by hooks,
or fetched with `boss wait`.

## Core workflow

```bash
# 1. Spawn (agent binary must be on PATH)
boss spawn --agent devin --model gpt5.6-terra --json
# → {"ok":true,"result":{"sessionId":"<session>"},...}

# 2. Send the task — returns immediately
boss send <session> "Refactor the auth module to use JWTs." --json

# 3. Continue your own work. Check in when convenient:
boss poll --json          # non-blocking
boss wait --timeout 120 --json   # blocking, returns on next item

# 4. Acknowledge items you have processed
boss ack --through <seq> --json
```

Every command's JSON envelope has a `pending` array: outbox items that arrived
since your last ack. Always read it — completions, questions, permission
requests, and errors from *any* of your sessions show up there.

## Outbox item kinds

- `PROGRESS` — inner agent activity; informational.
- `COMPLETED` / `AWAITING_INPUT` — turn finished; the text is the agent's
  answer or question.
- `PERMISSION_REQUEST` — the agent wants permission; `request.options` lists
  the option ids for `boss permit`.
- `ERROR` — turn failed (refusal, token limit, crash). Read `error.code`.

## The human-turn gate (important)

In the default `escalate` authority mode you CANNOT answer an inner agent's
question or approve a permission yourself. `boss reply`, `boss permit`, and
further `boss send` to that session will fail with `E_NEEDS_HUMAN` (exit 3)
until the human sends a new message.

When you hit exit code 3:
1. Surface the inner agent's question to the human, verbatim.
2. Stop and wait for the human's answer.
3. After the human replies, relay their decision:
   `boss reply <session> "<the human's answer>"` or
   `boss permit <session> --allow <optionId>`.

Never attempt to work around the gate; it exists so the human makes these
calls.

## Other commands

```bash
boss status --json            # sessions + authority + pending
boss tail <session>           # per-session audit log
boss cancel <session>         # cancel the in-flight turn
boss spawn ... --worktree     # isolate the agent in a git worktree
boss agents list --json
```

## Hooks (Claude Code)

If `claude-code-settings-fragment.json` from this skill is merged into
`.claude/settings.json`, outbox items are injected automatically after tool
calls, and the Stop hook will block you from finishing while inner sessions
are pending or in flight — follow its instructions (usually `boss wait`).
