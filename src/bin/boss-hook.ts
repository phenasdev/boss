#!/usr/bin/env node
// Minimal hook entry: no CLI framework, no SDK import at module load on the
// hot path beyond the hook module itself. Kept separate so PostToolUse stays
// within its latency budget.
import { runHook } from "../hook/hooks.js";

const kind = process.argv[2];
if (kind === undefined) {
  process.stderr.write("usage: boss-hook <post-tool-use|stop|user-prompt-submit|session-start>\n");
  process.exitCode = 1;
} else {
  runHook(kind, process.env["BOSS_WORKSPACE"] ?? process.cwd())
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      // Hooks fail open: never break the outer agent.
      process.exitCode = 0;
    });
}
