# ADR 0001: Use the official ACP TypeScript SDK

## Status
Accepted

## Context
ACP is JSON-RPC 2.0 over newline-delimited JSON on stdio. We could hand-roll
the transport, framing, request correlation, and schema types, or depend on the
official `@agentclientprotocol/sdk`.

## Decision
Depend on `@agentclientprotocol/sdk` (pinned 1.3.0) for transport
(`ndJsonStream`), the client connection (request correlation, notification
dispatch, reverse requests), and all protocol types. We use the stable v1
entry point; v2 is experimental.

## Consequences
- Notifications interleaved with responses and out-of-order responses are
  handled by the SDK's connection; we only register handlers.
- Schema drift is the SDK's problem, not ours; unknown `session/update` kinds
  still surface as warnings in our layer, and unknown stop reasons are errors.
- We wrap the SDK in `AgentSession` to add what it does not cover: child
  process lifecycle, stderr capture, stdout-EOF detection (a turn must fail,
  not hang, when the agent goes away), and turn bookkeeping.
