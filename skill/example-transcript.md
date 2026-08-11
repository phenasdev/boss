# Example transcript: delegating with the human-turn gate

```
human> Refactor the auth module. Use Devin with gpt5.6-terra.

outer agent>
  $ boss spawn --agent devin --model gpt5.6-terra --json
  {"schema":1,"ok":true,"result":{"sessionId":"devin-1a2b"},"pending":[],"error":null}

  $ boss send devin-1a2b "Refactor the auth module to use JWTs." --json
  {"schema":1,"ok":true,"result":{"accepted":true},"pending":[],"error":null}

  (outer agent continues its own work; later a PostToolUse hook injects:)
  [#7] AWAITING_INPUT session=devin-1a2b agent=devin 2026-08-10T02:41:00Z
    Should I also rotate the existing refresh tokens? This will log out
    all current users.

outer agent>
  $ boss reply devin-1a2b "Yes, rotate them."
  error [E_NEEDS_HUMAN]: a human turn is required before replying to devin-1a2b
  (exit code 3 — the gate blocks the model from answering on its own)

outer agent → human>
  Devin asks: "Should I also rotate the existing refresh tokens? This will
  log out all current users." How should I answer?

human> Yes, rotate them, ship it.

  (UserPromptSubmit hook increments the human-turn counter)

outer agent>
  $ boss reply devin-1a2b "Yes, rotate the refresh tokens." --json
  {"schema":1,"ok":true,"result":{"accepted":true},"pending":[],"error":null}

  $ boss wait --timeout 300 --json
  {"schema":1,"ok":true,"result":{"items":[{"seq":9,"kind":"AWAITING_INPUT",
   "text":"Done. Auth module now issues JWTs; refresh tokens rotated. 14 tests added.",...}]},...}

  $ boss ack --through 9 --json
```
