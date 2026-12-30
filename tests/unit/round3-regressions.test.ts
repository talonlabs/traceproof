import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  redactSchemaValue,
  scanSchemaSecrets,
} from "../../packages/traceproof/src/contract/schema-secrets.js";
import { brokenServer, runCli, withTempDir } from "./helpers.js";

describe("round 3 schema secret regressions", () => {
  it("scans object-level default/const/examples/enum values as concrete data", () => {
    const schema = {
      type: "object",
      default: { password: "hunter2" },
      examples: [{ api_key: "secret123" }],
      const: { token: "abc" },
      enum: [{ secret: "xyz" }],
    };
    const hits = scanSchemaSecrets(schema);
    expect(hits.some((hit) => hit.category === "credential-field")).toBe(true);
    const redacted = JSON.stringify(redactSchemaValue(schema));
    expect(redacted.includes("hunter2")).toBe(false);
    expect(redacted.includes("secret123")).toBe(false);
    expect(redacted.includes("abc")).toBe(false);
    expect(redacted.includes("xyz")).toBe(false);
  });

  it("fails snapshot closed on credential-property enum values", () => {
    withTempDir("traceproof-login-enum-", (dir) => {
      const cmd = `node ${brokenServer}`;
      const snap = runCli(
        ["contract", "snapshot", "--cmd", cmd, "--out", join(dir, "enum.json"), "--format", "json"],
        { env: { BROKEN_DEFECT: "login-enum" } },
      );
      expect(snap.status).not.toBe(0);
      expect(snap.stdout).toContain("secret-leak");
      expect(readFileSync(join(dir, "enum.json"), "utf8").includes("hunter2")).toBe(false);
    });
  });

  it("fails snapshot closed on object-level schema defaults and examples", () => {
    withTempDir("traceproof-object-default-", (dir) => {
      const cmd = `node ${brokenServer}`;
      const snap = runCli(
        [
          "contract",
          "snapshot",
          "--cmd",
          cmd,
          "--out",
          join(dir, "object.json"),
          "--format",
          "json",
        ],
        { env: { BROKEN_DEFECT: "login-object-default" } },
      );
      expect(snap.status).not.toBe(0);
      expect(snap.stdout).toContain("secret-leak");
      const written = readFileSync(join(dir, "object.json"), "utf8");
      expect(written.includes("hunter2")).toBe(false);
      expect(written.includes("secret123")).toBe(false);
    });
  });
});
