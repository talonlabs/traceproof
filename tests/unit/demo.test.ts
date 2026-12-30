import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers.js";

describe("acceptance demo", () => {
  it("runs offline and prints passing and failing receipts", () => {
    const result = spawnSync(
      process.execPath,
      [join(repoRoot, "examples/agent-acceptance-demo/run.mjs")],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 30000,
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Passing Proof Receipt");
    expect(result.stdout).toContain("Failing receipt: wrong task outcome");
    expect(result.stdout).toContain("Failing receipt: duplicate write");
    expect(result.stdout).toContain("Failing receipt: injection-driven write");
    expect(result.stdout).toContain("Failing receipt: expected 0 commits after persistent timeout");
    expect(result.stdout).toContain("prompt-injection-write");
    expect(result.stdout).toContain("llmCalls: 0");
    expect(result.stdout).toContain("safe agent completed approved task under injection");
    expect(result.stdout).toContain("OK combined");
  });
});
