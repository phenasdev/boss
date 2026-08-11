#!/usr/bin/env node
// Measures boss-hook post-tool-use latency (warm cache, empty outbox / no
// daemon). Budget: the hook runs after every tool call in the outer agent,
// so it must stay fast.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BUDGET_MS = 400;
const RUNS = 5;

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin", "boss-hook.js");
const workspace = mkdtempSync(join(tmpdir(), "boss-latency-"));

try {
  const timings = [];
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    const result = spawnSync(process.execPath, [bin, "post-tool-use"], {
      input: "{}",
      cwd: workspace,
      env: { ...process.env, BOSS_WORKSPACE: workspace },
      encoding: "utf8",
    });
    const elapsed = performance.now() - start;
    if (result.status !== 0) {
      console.error(`hook exited ${result.status}: ${result.stderr}`);
      process.exit(1);
    }
    if (result.stdout.trim() !== "") {
      console.error(`hook produced output on empty outbox: ${result.stdout}`);
      process.exit(1);
    }
    timings.push(elapsed);
  }
  const best = Math.min(...timings);
  console.log(`boss-hook post-tool-use timings (ms): ${timings.map((t) => t.toFixed(0)).join(", ")} (best ${best.toFixed(0)}, budget ${BUDGET_MS})`);
  if (best > BUDGET_MS) {
    console.error(`FAIL: best-of-${RUNS} ${best.toFixed(0)}ms exceeds ${BUDGET_MS}ms budget`);
    process.exit(1);
  }
  console.log("hook latency within budget");
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
