#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args, cwd = repoRoot) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

const temp = mkdtempSync(join(tmpdir(), "traceproof-pack-"));
try {
  run("pnpm", ["--filter", "@talonlabs/traceproof", "pack", "--pack-destination", temp]);
  const tarball = readdirSync(temp).find((name) => name.endsWith(".tgz"));
  if (!tarball) {
    throw new Error("pnpm pack did not produce a tarball");
  }
  writeFileSync(
    join(temp, "package.json"),
    JSON.stringify({ name: "traceproof-pack-smoke", private: true, type: "module" }, null, 2),
  );
  run("npm", ["install", join(temp, tarball)], temp);
  const cli = join(temp, "node_modules", ".bin", "traceproof");
  const help = spawnSync(cli, ["--help"], { cwd: temp, encoding: "utf8" });
  if (help.status !== 0 || !help.stdout.includes("traceproof 0.3.0")) {
    throw new Error(`packed CLI help was unexpected: ${help.stdout}\n${help.stderr}`);
  }
  const smoke = `
    import { sealReceipt } from "@talonlabs/traceproof";
    import { assertTraceProof, runTraceProofAudit } from "@talonlabs/traceproof/vitest";
    import {
      attachTraceProofToTestInfo,
      createTraceProofReporter,
    } from "@talonlabs/traceproof/playwright";
    if (typeof sealReceipt !== "function") throw new Error("missing root export");
    if (typeof assertTraceProof !== "function" || typeof runTraceProofAudit !== "function") {
      throw new Error("missing vitest subpath export");
    }
    if (
      typeof attachTraceProofToTestInfo !== "function" ||
      typeof createTraceProofReporter !== "function"
    ) {
      throw new Error("missing playwright subpath export");
    }
  `;
  writeFileSync(join(temp, "smoke-exports.mjs"), smoke);
  run(process.execPath, [join(temp, "smoke-exports.mjs")], temp);
  console.log("check:pack ok — tarball install smoke-tested traceproof CLI and subpath exports");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
