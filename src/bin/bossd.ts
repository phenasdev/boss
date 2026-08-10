#!/usr/bin/env node
import { runDaemonForeground } from "./daemonMain.js";

const workspaceRoot = process.argv[2] ?? process.cwd();
runDaemonForeground(workspaceRoot).catch((err: unknown) => {
  process.stderr.write(`bossd: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
});
