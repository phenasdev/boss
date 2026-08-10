#!/usr/bin/env node
import { main } from "../cli.js";

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(`boss: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
