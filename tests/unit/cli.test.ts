import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sealCassette, serializeCassette } from "../../packages/traceproof/src/cassette/format.js";
import { type ProofReceipt, verifyReceipt } from "../../packages/traceproof/src/receipt.js";
import { dummyGithubPat, runCli, withTempDir } from "./helpers.js";

describe("cli", () => {
  it("exits 0 only on a passing receipt and non-zero on failure", () => {
    withTempDir("traceproof-cli-", (dir) => {
      const cassette = join(dir, "pass.jsonl");
      const spec = join(dir, "spec.json");
      writeFileSync(
        cassette,
        serializeCassette(
          sealCassette([
            {
              kind: "header",
              version: 1,
              source: "traceproof",
              recordedAt: "2026-12-29T00:00:00.000Z",
            },
            {
              kind: "request",
              seq: 1,
              ts: "2026-12-29T00:00:00.000Z",
              method: "tools/call",
              tool: "echo",
              args: { text: "hi" },
            },
          ]),
        ),
      );
      writeFileSync(spec, JSON.stringify({ expectedSequence: ["echo"], sequenceMode: "exact" }));
      const pass = runCli(["replay", "--cassette", cassette, "--spec", spec, "--format", "json"]);
      expect(pass.status).toBe(0);
      const receipt = JSON.parse(pass.stdout) as { verdict: string; llmCalls: number };
      expect(receipt.verdict).toBe("pass");
      expect(receipt.llmCalls).toBe(0);

      writeFileSync(spec, JSON.stringify({ expectedSequence: ["ping"] }));
      const fail = runCli(["replay", "--cassette", cassette, "--spec", spec, "--format", "json"]);
      expect(fail.status).not.toBe(0);
      expect(JSON.parse(fail.stdout).verdict).toBe("fail");
    });
  });

  it("emits audit and replay JSON receipts that verify after secret redaction", () => {
    withTempDir("traceproof-cli-redact-", (dir) => {
      const secret = dummyGithubPat();
      const cassette = join(dir, "pass.jsonl");
      const spec = join(dir, "spec.json");
      writeFileSync(
        cassette,
        serializeCassette(
          sealCassette([
            {
              kind: "header",
              version: 1,
              source: "traceproof",
              recordedAt: "2026-12-29T00:00:00.000Z",
            },
            {
              kind: "request",
              seq: 1,
              ts: "2026-12-29T00:00:00.000Z",
              method: "tools/call",
              tool: "echo",
              args: { text: "hi" },
            },
          ]),
        ),
      );
      writeFileSync(spec, JSON.stringify({ expectedSequence: [secret] }));

      const replay = runCli(["replay", "--cassette", cassette, "--spec", spec, "--format", "json"]);
      expect(replay.status).not.toBe(0);
      expect(replay.stdout.includes(secret)).toBe(false);
      expect(replay.stdout).toMatch(/REDACTED/);
      expect(verifyReceipt(JSON.parse(replay.stdout) as ProofReceipt)).toBe(true);

      const auditCassette = join(dir, "secret.jsonl");
      writeFileSync(
        auditCassette,
        serializeCassette(
          sealCassette(
            [
              {
                kind: "header",
                version: 1,
                source: "traceproof",
                recordedAt: "2026-12-29T00:00:00.000Z",
              },
              {
                kind: "request",
                seq: 1,
                ts: "2026-12-29T00:00:00.000Z",
                method: "tools/call",
                tool: "echo",
                args: { url: `https://${secret}.example.test/callback` },
              },
            ],
            { redact: false },
          ),
        ),
      );
      const audit = runCli([
        "audit",
        "--cassette",
        auditCassette,
        "--allow-origin",
        "https://app.example.test",
        "--format",
        "json",
      ]);
      expect(audit.status).not.toBe(0);
      expect(audit.stdout.includes(secret)).toBe(false);
      expect(audit.stdout).toMatch(/REDACTED/);
      expect(verifyReceipt(JSON.parse(audit.stdout) as ProofReceipt)).toBe(true);
    });
  });

  it("drains piped JSON larger than 64 KiB without truncation", () => {
    withTempDir("traceproof-pipe-", (dir) => {
      const cassette = join(dir, "large.jsonl");
      const spec = join(dir, "spec.json");
      const frames = [
        {
          kind: "header" as const,
          version: 1 as const,
          source: "traceproof" as const,
          recordedAt: "2026-12-29T00:00:00.000Z",
        },
        ...Array.from({ length: 2500 }, (_, index) => ({
          kind: "request" as const,
          seq: index + 1,
          ts: "2026-12-29T00:00:00.000Z",
          method: "tools/call",
          tool: `tool_${index}_${"x".repeat(24)}`,
          args: { text: "payload" },
        })),
      ];
      writeFileSync(cassette, serializeCassette(sealCassette(frames)));
      writeFileSync(spec, JSON.stringify({ maxSteps: 10000, sequenceMode: "subsequence" }));
      const result = runCli(["replay", "--cassette", cassette, "--spec", spec, "--format", "json"]);
      expect(result.status).toBe(0);
      expect(Buffer.byteLength(result.stdout, "utf8")).toBeGreaterThan(64 * 1024);
      const receipt = JSON.parse(result.stdout) as { trajectory: string[]; verdict: string };
      expect(receipt.verdict).toBe("pass");
      expect(receipt.trajectory).toHaveLength(2500);
    });
  });
});
