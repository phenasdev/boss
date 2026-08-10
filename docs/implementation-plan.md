# Implementation plan (for review before coding)

Build order follows brief §9. Each stage lands as a commit with green tests.

## Package layout

Single npm package `@<scope>/boss` (scope TBD — awaiting answer), TypeScript
strict, Node ≥ 22, ESM. Three bins:

- `boss` — full CLI (client; `boss daemon` runs the server role).
- `boss-hook` — minimal hook bin (`boss-hook post-tool-use|stop|user-prompt-submit|session-start`).
  No arg parser, no SDK import, no config framework: reads stdin JSON, connects
  to the pipe with raw `net`, one JSON exchange, prints, exits. <100ms budget,
  CI-measured. (`boss hook ...` stays as an alias that execs the same module.)
- `bossd` — daemon entry (spawned detached by the client; also `boss daemon --foreground`).

```
src/
  protocol/   ACP session wrapper on @agentclientprotocol/sdk 1.3.0:
              spawn agent, initialize, session/new, prompt, cancel,
              permission bridging, stop-reason mapping, stderr tail capture
  daemon/     session registry, outbox store (+ack cursors), owner routing,
              authority gate, events.jsonl audit log, ipc server, idle exit
  ipc/        framing + named pipe (\\.\pipe\boss-<hash>) / unix socket
              (~/.boss or $XDG_RUNTIME_DIR), pipe path derived from
              user + workspace root
  client/     thin command implementations, daemon autostart (detached spawn)
  hook/       the four hook handlers (shared with boss-hook bin)
  registry/   built-in agents.json + user overrides (~/.boss/agents.json)
  cli.ts      arg parsing for the full CLI only
test/
  fake-agent/ in-memory ACP agent for TDD (notifications interleaved,
              out-of-order replies, permission mid-prompt, every stopReason,
              malformed frames, dying child, silent stdout close)
docs/adr/     six ADRs per brief §8
skill/        SKILL.md + .claude/settings.json hook fragment
```

## Key design points (as specified in the brief)

- Outbox items exactly per §4.3 schema; at-least-once + `ack --through <seq>`;
  persisted in `.boss/<sessionId>/events.jsonl` + owner cursor files; unknown
  stopReason ⇒ `ERROR`; unknown session/update kind ⇒ warning.
- Delivery: (1) `pending[]` in every `--json` envelope, (2) PostToolUse
  additionalContext, (3) Stop hook `decision:block` with `stop_hook_active`
  guard (exit 0 immediately when true) and "call `boss wait`" instruction when
  sessions are in flight but idle, (4) `boss wait` blocking.
- Authority fixed at daemon start from `BOSS_AUTHORITY`/`.boss/config.json`
  (default `escalate`); no client flag can change it; human-turn counter fed by
  the UserPromptSubmit hook; `reply`/`permit`/gated `send` reject with exit 3
  `E_NEEDS_HUMAN` unless the counter advanced past the item's recorded value;
  fail closed when no counter state; every gated decision audited.
- Envelope `{schema:1, ok, result, pending, error}`; exit codes 0/1/2/3;
  an `ERROR` item in `pending` never affects this call's exit code.
- Model/agent selection at spawn only; registry maps `--model` to the
  per-agent mechanism (arg template vs env var — see protocol-notes §4);
  `--arg` passthrough; binaries resolved from PATH, never downloaded.
- `--worktree` optional git worktree as session cwd; never nested/shared.

## Stages (≈ commits)

1. Scaffold: package.json (scope TBD), tsconfig strict, vitest, eslint,
   CI matrix (ubuntu-latest + windows-latest).
2. Protocol core vs fake agent (TDD): reader task, dispatch, stop-reason map,
   permission plumbing, error taxonomy.
3. One session, one turn, in-process (no daemon yet).
4. Daemon + IPC: named pipe/UDS server, autostart w/ detach (verify survival on
   both platforms), idle exit, two-clients-one-daemon.
5. Outbox + ack cursors, persistence across restarts.
6. Non-blocking send/reply + piggyback `pending`.
7. Hook subcommands + minimal `boss-hook` bin + latency CI check.
8. Authority modes + human-turn gate + audit records.
9. Full CLI surface (status/tail/cancel/agents list/poll/wait).
10. Permissions end-to-end (`permit --allow/--deny`).
11. Worktrees.
12. Skill: `skill/SKILL.md` + hooks fragment + two worked transcripts.
13. Packaging: bin shims, `npm pack` tarball smoke test into clean temp
    project (both OSes), publish workflow with configurable registry;
    README + ADRs finalized.

## Testing

Per brief §7, all bullets covered; cross-platform CI on windows-latest and
ubuntu-latest including `\r\n` framing, pipe paths, process termination;
one real-agent E2E behind `BOSS_E2E_AGENT` env, skipped by default.

## Open questions

1. npm scope for `@<scope>/boss`?
2. The brief's `claude --acp` / `codex acc` invocations don't exist; registry
   will default to the official adapters `claude-agent-acp` and `codex-acp`
   (see protocol-notes §4). OK?
