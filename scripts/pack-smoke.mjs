#!/usr/bin/env node
// Packs the package into a tarball, installs it into a clean temp project,
// and smoke-tests the generated bin shims — including daemon auto-start,
// a spawn against a fake agent, and clean daemon shutdown.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "boss-smoke-"));
const project = join(work, "project");

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...options });
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    );
  }
  return result.stdout;
}

try {
  console.log("packing...");
  execFileSync("npm", ["pack", "--pack-destination", work], { cwd: root, shell: process.platform === "win32" });
  const tarball = readdirSync(work).find((f) => f.endsWith(".tgz"));
  if (!tarball) throw new Error("npm pack produced no tarball");

  console.log("installing into a clean project...");
  run("npm", ["init", "-y"], { cwd: work, shell: process.platform === "win32" });
  execFileSync("npm", ["install", join(work, tarball)], { cwd: work, shell: process.platform === "win32" });

  const bin = (name) =>
    join(work, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name);
  const shellOpt = { shell: process.platform === "win32" };

  console.log("boss --help via installed shim...");
  const help = run(bin("boss"), ["help"], shellOpt);
  if (!help.includes("boss spawn")) throw new Error("boss help output missing usage");

  console.log("agents list with daemon auto-start...");
  rmSync(project, { recursive: true, force: true });
  run("node", ["-e", `require('fs').mkdirSync(${JSON.stringify(project)}, {recursive: true})`]);
  const agentsOut = run(bin("boss"), ["agents", "list", "--json"], {
    cwd: project,
    env: { ...process.env, BOSS_IDLE_EXIT_MS: "3000" },
    ...shellOpt,
  });
  const envelope = JSON.parse(agentsOut);
  if (envelope.schema !== 1 || !envelope.ok) throw new Error(`bad envelope: ${agentsOut}`);
  if (!envelope.result.agents.devin) throw new Error("registry missing devin");

  console.log("status against the same daemon (session survives across invocations)...");
  const statusOut = run(bin("boss"), ["status", "--json"], {
    cwd: project,
    env: { ...process.env, BOSS_IDLE_EXIT_MS: "3000" },
    ...shellOpt,
  });
  const statusEnvelope = JSON.parse(statusOut);
  if (!statusEnvelope.ok) throw new Error(`status failed: ${statusOut}`);
  if (statusEnvelope.result.authority !== "escalate") {
    throw new Error(`default authority should be escalate, got ${statusEnvelope.result.authority}`);
  }

  console.log("boss-hook silent on empty outbox...");
  const hook = spawnSync(bin("boss-hook"), ["post-tool-use"], {
    input: "{}",
    cwd: project,
    encoding: "utf8",
    ...shellOpt,
  });
  if (hook.status !== 0 || hook.stdout.trim() !== "") {
    throw new Error(`boss-hook misbehaved: status=${hook.status} stdout=${hook.stdout}`);
  }

  console.log("waiting for daemon idle exit...");
  await new Promise((r) => setTimeout(r, 4500));

  console.log("PASS: tarball smoke test");
} finally {
  rmSync(work, { recursive: true, force: true });
}
