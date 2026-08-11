# ADR 0003: Human-turn authority gate

## Status
Accepted

## Context
An outer model must not be able to answer an inner agent's question or grant
permission on the human's behalf. Prompt-level instructions are not a
guarantee; the constraint must be structural.

## Decision
Authority is fixed when the daemon starts (`BOSS_AUTHORITY` or
`.boss/config.json`; default `escalate`) and cannot be changed by clients.
In `escalate` mode every gated item (question, permission request) records the
human-turn counter at creation (`unlockedAtHumanTurn`). `reply`, `permit`, and
`send` to a session with an unanswered gated item fail with `E_NEEDS_HUMAN`
(exit 3) unless a *later* human turn has occurred. The counter is incremented
only by the `UserPromptSubmit` hook — i.e. an actual human message. Missing
state fails closed. Every gated decision is audited with item, session,
counter, and relayed text.

## Consequences
- In the default mode the outer model is mechanically unable to self-approve:
  the same turn that surfaced the question cannot answer it.
- The gate is deliberately weak evidence: it proves a human spoke after the
  question arrived, not that the human addressed the question. This is
  documented rather than papered over.
- `unattended` mode exists for runners a human starts explicitly with that
  intent; the mode choice itself is the human decision.
