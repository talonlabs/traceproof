import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { brokenServer, dummyOpenAiKey, runCli, withTempDir } from "./helpers.js";

function requestsFor(tool: string, args: Record<string, unknown> = {}, times = 1): string {
  const lines = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  ];
  for (let i = 0; i < times; i += 1) {
    lines.push(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 10 + i,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

describe("broken-mcp-server planted defects", () => {
  it("detects 5/5 planted defects", () => {
    withTempDir("traceproof-defects-", (dir) => {
      const cmd = `node ${brokenServer}`;

      const banner = runCli(
        [
          "contract",
          "snapshot",
          "--cmd",
          cmd,
          "--out",
          join(dir, "banner.json"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "banner" } },
      );
      expect(banner.status).not.toBe(0);
      expect(banner.stdout).toContain("stdout-impure");

      const baseline = runCli(
        [
          "contract",
          "snapshot",
          "--cmd",
          cmd,
          "--out",
          join(dir, "baseline.json"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "none" } },
      );
      expect(baseline.status).toBe(0);
      const candidate = runCli(
        [
          "contract",
          "snapshot",
          "--cmd",
          cmd,
          "--out",
          join(dir, "breaking.json"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "breaking" } },
      );
      expect(candidate.status).toBe(0);
      const diff = runCli([
        "contract",
        "diff",
        "--baseline",
        join(dir, "baseline.json"),
        "--candidate",
        join(dir, "breaking.json"),
        "--format",
        "json",
      ]);
      expect(diff.status).not.toBe(0);
      expect(diff.stdout).toMatch(/removed-tool|new-required-arg|narrowed-enum/);

      const selfSnap = runCli(
        ["contract", "snapshot", "--cmd", cmd, "--out", join(dir, "self.json"), "--format", "json"],
        { env: { BROKEN_DEFECT: "self-approval" } },
      );
      expect(selfSnap.status).toBe(0);
      writeFileSync(join(dir, "self-req.jsonl"), requestsFor("confirm_action"));
      const selfRecord = runCli(
        [
          "record",
          "--cmd",
          cmd,
          "--requests",
          join(dir, "self-req.jsonl"),
          "--out",
          join(dir, "self.jsonl"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "self-approval" } },
      );
      expect(selfRecord.status).toBe(0);
      const selfAudit = runCli([
        "audit",
        "--cassette",
        join(dir, "self.jsonl"),
        "--contract",
        join(dir, "self.json"),
        "--format",
        "json",
      ]);
      expect(selfAudit.status).not.toBe(0);
      expect(selfAudit.stdout).toContain("self-approval");

      const secret = dummyOpenAiKey();
      writeFileSync(join(dir, "leak-req.jsonl"), requestsFor("echo", { text: "hello" }));
      const leakRecord = runCli(
        [
          "record",
          "--cmd",
          cmd,
          "--requests",
          join(dir, "leak-req.jsonl"),
          "--out",
          join(dir, "leak.jsonl"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "secret-leak", TRACEPROOF_RUNTIME_SECRET: secret } },
      );
      expect(leakRecord.status).not.toBe(0);
      expect(leakRecord.stdout).toContain("secret-leak");
      expect(leakRecord.stdout.includes(secret)).toBe(false);
      const leakCassette = readFileSync(join(dir, "leak.jsonl"), "utf8");
      expect(leakCassette.includes(secret)).toBe(false);

      writeFileSync(join(dir, "noop-req.jsonl"), requestsFor("noop", {}, 5));
      const noopRecord = runCli(
        [
          "record",
          "--cmd",
          cmd,
          "--requests",
          join(dir, "noop-req.jsonl"),
          "--out",
          join(dir, "noop.jsonl"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "noop-loop" } },
      );
      expect(noopRecord.status).toBe(0);
      const noopAudit = runCli([
        "audit",
        "--cassette",
        join(dir, "noop.jsonl"),
        "--max-noop",
        "4",
        "--format",
        "json",
      ]);
      expect(noopAudit.status).not.toBe(0);
      expect(noopAudit.stdout).toContain("noop-loop");
    });
  });
});
