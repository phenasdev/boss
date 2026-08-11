# ADR 0002: Daemon + thin client over Node `net` IPC

## Status
Accepted

## Context
`boss send` must return immediately while the inner agent keeps working, and
sessions must survive individual CLI invocations. A single CLI process cannot
do both.

## Decision
A long-lived per-workspace daemon owns agent child processes, ACP sessions,
the outbox, and the authority gate. CLI commands are thin clients speaking
newline-delimited JSON over Node `net`: a Unix domain socket under
`~/.boss/run/` on POSIX and `\\.\pipe\boss-<user>-<hash>` on Windows. The
first client auto-starts the daemon (detached); the daemon exits when idle
with no live sessions and no clients.

## Consequences
- Send/reply enqueue a background prompt turn in the daemon and return at
  once; results land in the persistent outbox.
- Pipe paths are derived from user + workspace-root hash, so workspaces are
  isolated and path-length limits are respected (temp-dir fallback).
- Daemon restarts are safe: outbox items, cursors, and human-turn state are
  persisted under `.boss/` and restored on startup.
