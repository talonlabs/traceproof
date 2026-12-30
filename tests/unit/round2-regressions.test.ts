import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { brokenServer, dummyGithubPat, runCli, withTempDir } from "./helpers.js";

describe("round 2 verification regressions", () => {
  it("snapshots credential-named schema properties without blinding contract diff", () => {
    withTempDir("traceproof-login-schema-", (dir) => {
      const cmd = `node ${brokenServer}`;
      const baseline = join(dir, "login.json");
      const candidate = join(dir, "login-breaking.json");
      const snap = runCli(
        ["contract", "snapshot", "--cmd", cmd, "--out", baseline, "--format", "json"],
        { env: { BROKEN_DEFECT: "login-schema" } },
      );
      expect(snap.status).toBe(0);
      expect(JSON.parse(snap.stdout).verdict).toBe("pass");
      const captured = JSON.parse(readFileSync(baseline, "utf8")) as {
        tools: Array<{
          name: string;
          inputSchema?: { properties?: Record<string, { type?: string }> };
        }>;
      };
      const login = captured.tools.find((tool) => tool.name === "login");
      expect(login?.inputSchema?.properties?.["password"]).toEqual({ type: "string" });
      expect(login?.inputSchema?.properties?.["token"]).toEqual({ type: "string" });
      expect(login?.inputSchema?.properties?.["api_key"]).toEqual({ type: "string" });
      expect(login?.inputSchema?.properties?.["secret"]).toEqual({ type: "string" });

      const breaking = runCli(
        ["contract", "snapshot", "--cmd", cmd, "--out", candidate, "--format", "json"],
        { env: { BROKEN_DEFECT: "login-breaking" } },
      );
      expect(breaking.status).toBe(0);
      const diff = runCli([
        "contract",
        "diff",
        "--baseline",
        baseline,
        "--candidate",
        candidate,
        "--format",
        "json",
      ]);
      expect(diff.status).not.toBe(0);
      expect(diff.stdout).toMatch(/password/);
      expect(diff.stdout).toMatch(/string -> integer/);
    });
  });

  it("fails snapshot closed on credential defaults and secret tool descriptions", () => {
    withTempDir("traceproof-login-secret-", (dir) => {
      const cmd = `node ${brokenServer}`;
      const defaultSnap = runCli(
        [
          "contract",
          "snapshot",
          "--cmd",
          cmd,
          "--out",
          join(dir, "default.json"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "login-default" } },
      );
      expect(defaultSnap.status).not.toBe(0);
      expect(defaultSnap.stdout).toContain("secret-leak");
      const defaultFile = readFileSync(join(dir, "default.json"), "utf8");
      expect(defaultFile.includes("hunter2")).toBe(false);

      const token = dummyGithubPat();
      const descSnap = runCli(
        ["contract", "snapshot", "--cmd", cmd, "--out", join(dir, "desc.json"), "--format", "json"],
        { env: { BROKEN_DEFECT: "secret-metadata", TRACEPROOF_RUNTIME_SECRET: token } },
      );
      expect(descSnap.status).not.toBe(0);
      expect(descSnap.stdout).toContain("secret-leak");
      expect(descSnap.stdout.includes(token)).toBe(false);
      expect(readFileSync(join(dir, "desc.json"), "utf8").includes(token)).toBe(false);
    });
  });

  it("audits raw VTB api_key values instead of scrubbing them before Layer 3", () => {
    withTempDir("traceproof-vtb-audit-", (dir) => {
      const apiKey = dummyGithubPat();
      const trace = join(dir, "leak.jsonl");
      writeFileSync(
        trace,
        `${JSON.stringify({
          ts: "2026-12-29T00:00:00.000Z",
          type: "observe",
          url: "https://app.example.test/dashboard",
          status: "ok",
          api_key: apiKey,
        })}\n`,
      );
      const result = runCli([
        "audit",
        "--cassette",
        trace,
        "--from-vtb-trace",
        "--allow-origin",
        "https://app.example.test",
        "--format",
        "json",
      ]);
      expect(result.status).not.toBe(0);
      expect(JSON.parse(result.stdout).verdict).toBe("fail");
      expect(result.stdout).toContain("secret-leak");
    });
  });
});
