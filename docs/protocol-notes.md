# Protocol notes

Research findings for `boss`, recorded before implementation (per build brief §0).
Verified 2026-08-10 against the live docs. Both protocols change; re-verify on upgrade.

## 1. ACP — Agent Client Protocol

Source: <https://agentclientprotocol.com> (protocol v1, stable).
Machine-readable schema: <https://github.com/agentclientprotocol/agent-client-protocol/releases/latest/download/schema.json>.

### Transport and framing

- JSON-RPC 2.0 over stdio, newline-delimited JSON (one message per line).
- Two message types: methods (request/response, correlated by `id`) and
  notifications (one-way). Notifications never receive responses.
- Agents push `session/update` notifications at arbitrary times, including
  between a request and its response, and send *reverse requests*
  (`session/request_permission`, optional `fs/*`, `terminal/*`) to the client.
  A reader loop that dispatches by frame type is mandatory; a naive
  request→read-reply pattern deadlocks.
- All file paths absolute; line numbers 1-based. Object keys `camelCase`,
  discriminator string values `snake_case`.

### Lifecycle

1. `initialize` — client sends `protocolVersion` (integer, currently `1`),
   `clientCapabilities`, `clientInfo`. Agent replies with negotiated version,
   `agentCapabilities`, `agentInfo`, `authMethods`. If the agent replies with a
   version the client doesn't support, the client should disconnect.
2. `authenticate` — only if the agent requires it (advertised via `authMethods`).
3. `session/new` — params: `cwd` (absolute), `mcpServers` (may be `[]`).
   Returns `sessionId`. Optional: `session/load` (replays history; requires
   `loadSession` cap), `session/resume` (no replay; `sessionCapabilities.resume`),
   `session/close` (`sessionCapabilities.close`), `session/list`, `session/delete`.
4. `session/prompt` — params: `sessionId`, `prompt` (content blocks; text +
   resource_link are baseline). The response arrives only when the *turn ends*,
   carrying a `stopReason`. During the turn the agent streams `session/update`
   notifications and may issue `session/request_permission`.
5. `session/cancel` — notification (no response). After cancellation the agent
   MUST still respond to the outstanding `session/prompt` with
   `stopReason: "cancelled"`.

### `session/update` kinds (schema `SessionUpdate`, discriminator `sessionUpdate`)

| Kind | Notes |
|---|---|
| `user_message_chunk` | replayed user text (mainly `session/load`) |
| `agent_message_chunk` | assistant text; chunks share a `messageId` (optional) |
| `agent_thought_chunk` | reasoning; do not treat as the assistant message |
| `tool_call` | new tool call: `toolCallId`, `title`, `kind`, `status` |
| `tool_call_update` | status/content updates; only `toolCallId` required |
| `plan` | agent's plan entries |
| `available_commands_update` | slash commands advertised by the agent |
| `current_mode_update` | session mode changed |
| `config_option_update` | session config option changed |
| `session_info_update` | title etc. |
| `usage_update` | token/cost usage |

Unknown kinds must be tolerated (log, don't throw) — the set has grown over
time and `_meta`/extension methods (`_`-prefixed) are explicitly allowed.

For `boss`, the `AWAITING_INPUT`/`COMPLETED` item text is the concatenation of
`agent_message_chunk` text for the final message of the turn (grouped by
`messageId` when present).

### Stop reasons (schema `StopReason`) — exhaustive as of today

| Value | Meaning | boss mapping |
|---|---|---|
| `end_turn` | turn ended successfully | `AWAITING_INPUT` or `COMPLETED` (caller decides; boss reports the text) |
| `max_tokens` | token limit reached | `ERROR` |
| `max_turn_requests` | max model requests per turn exceeded | `ERROR` |
| `refusal` | agent refuses to continue | `ERROR` |
| `cancelled` | client sent `session/cancel` | terminal, reported as cancellation |
| *anything else* | future addition | `ERROR` (never success — brief §4.3) |

### `session/request_permission`

Reverse request from agent. Params: `sessionId`, `toolCall` (a `ToolCallUpdate`
with the proposed operation), `options[]` each `{optionId, name, kind}` with
`kind ∈ allow_once | allow_always | reject_once | reject_always`.
Response: `{outcome: {outcome: "selected", optionId}}` or
`{outcome: {outcome: "cancelled"}}`. If a turn is cancelled, the client MUST
answer all pending permission requests with `cancelled`.

### Protocol versions

- ACP v1 is stable; protocol version integer `1`.
- ACP v2 exists in **draft** only (SDK exposes it behind
  `@agentclientprotocol/sdk/experimental/v2`). boss targets **v1**.

## 2. Official TypeScript SDK — use it

- Package: **`@agentclientprotocol/sdk`** — the official SDK (author: Zed
  Industries; repo `agentclientprotocol/typescript-sdk`). Version pinned:
  **1.3.0** (published 2026-07-21). Apache-2.0. Peer dep: `zod` ^3.25 || ^4.
- The older `@zed-industries/agent-client-protocol` is the legacy name; do not
  use it for new code.
- Client-side API: `client({ name })`, register `requestPermission(...)`,
  `sessionUpdate(...)` handlers, then `connectWith(stream, async ctx => ...)`;
  `ndJsonStream` helper handles framing. The SDK owns transport, correlation,
  and schema types — boss must not hand-roll JSON-RPC.
- boss will still keep its own reader/dispatch discipline for lifecycle events
  the SDK surfaces (stream close, process exit) — the SDK does not manage child
  processes.

## 3. Claude Code hooks

Source: <https://code.claude.com/docs/en/hooks> (fetched 2026-08-10).

### Common mechanics

- Command hooks receive event JSON on **stdin**; common fields include
  `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`.
- **Exit codes**: `0` = success (stdout parsed for JSON output fields);
  **`2` = blocking error** (stderr fed back to Claude; stdout/JSON ignored);
  **any other code (incl. `1`) = non-blocking error** — the action proceeds.
  If a hook must enforce policy it must exit 2 or emit JSON on exit 0.
- Output strings (`additionalContext`, stdout, ...) are capped at 10,000 chars;
  overflow is written to a file and replaced with a preview + path.
- `UserPromptSubmit` hooks have a 30s default timeout (others 600s); a timed-out
  hook's output is discarded. Hooks must be fast.

### Events boss uses

| Event | Cadence | Input extras | Output boss uses |
|---|---|---|---|
| `PostToolUse` | every successful tool call | `tool_name`, `tool_input`, `tool_response`, `tool_use_id`, `duration_ms` | exit 0 + `{hookSpecificOutput: {hookEventName: "PostToolUse", additionalContext}}`; emit **nothing** when outbox empty |
| `Stop` | once per turn end | `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons` | exit 0 + `{decision: "block", reason}` to force continuation; omit `decision` to allow stop |
| `UserPromptSubmit` | every real user prompt | `prompt` | boss only increments the human-turn counter; exit 0, no output |
| `SessionStart` | session begin/resume (`source`: startup/resume/clear/compact/fork) | `source`, `model?` | optional `additionalContext` (e.g. pending items at session start) |

### Stop-hook specifics (the deadlock guard)

- `stop_hook_active` is `true` when Claude is already continuing as a result of
  a Stop hook. **boss must check it first and exit 0 immediately** — otherwise
  a permanently non-empty outbox loops the session.
- Claude Code additionally hard-caps at **8 consecutive blocks**, then
  overrides the hook. So the Stop hook is a nudge (effectively one forced
  continuation per stretch, by our own `stop_hook_active` guard), not a wait
  loop — hence `boss wait` for unbounded waiting, invoked by Claude itself.
- `reason` (required with `decision: "block"`) is delivered to Claude as the
  next thing to act on — render outbox items as concrete instructions.
- Alternative `hookSpecificOutput.additionalContext` on Stop exists ("hook
  feedback", no error styling); boss uses `decision: "block"` since items
  require action.

### PostToolUse specifics

- Cannot block (tool already ran). `additionalContext` is injected as a system
  reminder mid-turn — exactly the piggyback channel boss needs.
- Runs on *every* tool call: the hook bin must be minimal (target <100ms warm,
  empty-outbox; CI-checked).

### Node floor

Claude Code npm package (`@anthropic-ai/claude-code` 2.1.226) declares
`engines.node >= 22.0.0`. **boss targets Node ≥ 22** (`engines.node: ">=22"`),
compiled for the matching ES target.

## 4. Target agent invocations

Verified against vendor docs/registries 2026-08-10. None of the binaries are
installed on this machine, so flags below are doc-verified, not run-verified;
the registry (`agents.json`) keeps these editable without code changes.

| Agent id | Spawn command | Model selection | Notes |
|---|---|---|---|
| `devin` | `devin acp` | `--model <m>` (env `DEVIN_MODEL`); fuzzy names accepted | also `--agent-type <t>`; auth via `devin auth login` or `WINDSURF_API_KEY`; ACP `authenticate` supported |
| `claude` | `claude-agent-acp` (npm `@agentclientprotocol/claude-agent-acp`, v0.66.0) | `ANTHROPIC_MODEL` env; also switchable via ACP session config | **the brief's `claude --acp` does not exist** — the Claude Code CLI has no ACP flag; the official adapter wraps the Claude Agent SDK. Legacy name: `@zed-industries/claude-code-acp`. Auth: `ANTHROPIC_API_KEY` or Claude Code login |
| `codex` | `codex-acp` (npm `@agentclientprotocol/codex-acp`, v1.1.14) | `CODEX_CONFIG` JSON (model etc.), `MODEL_PROVIDER` env; ACP session config options | **the brief's `codex acp` does not exist** — `codex --acp` errors; official adapter bundles a compatible `@openai/codex`; `CODEX_PATH` overrides. Auth: `CODEX_API_KEY`/`OPENAI_API_KEY`/ChatGPT login |
| `gemini` | `gemini --acp` | `-m/--model <m>` | binary is `gemini` (not `gemini-cli`); `--experimental-acp` is the deprecated older spelling |
| `opencode` | `opencode acp` | opencode config / ACP session config options; no dedicated CLI flag on the `acp` subcommand (`--cwd` exists) | native support via `@agentclientprotocol/sdk` |
| `cursor` | `cursor-agent acp` | `--model <m>` on the CLI (doc-verified for the interactive CLI; must be run-verified for the `acp` subcommand) | Cursor docs describe the subcommand as `agent acp`; installed binary is `cursor-agent` |

Deviations from the brief (per §0 "the spec wins"):

1. **`claude --acp` and `codex acp` are not real invocations.** Both agents are
   reached through official ACP adapter packages (`claude-agent-acp`,
   `codex-acp`). The registry defaults encode the adapters.
2. **`gemini-cli --acp`** — the installed binary is `gemini`.
3. Model selection is per-agent and heterogeneous (flag vs env vs config).
   The registry entry therefore declares *how* `--model` maps for each agent
   (arg template or env var), consistent with brief §4.6 (launch-time argument).

## 5. Versions targeted

| Thing | Version |
|---|---|
| ACP protocol | v1 (`protocolVersion: 1`) |
| `@agentclientprotocol/sdk` | 1.3.0 |
| Node.js | ≥ 22 (Claude Code's floor) |
| TypeScript | 5.x, `strict: true` |
| Claude Code hooks schema | as documented 2026-08-10 (`stop_hook_active`, `additionalContext`, `decision`/`reason`, exit-code semantics incl. exit 1 non-blocking / exit 2 blocking, 8-block cap) |
