import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sealCassette } from "../../packages/traceproof/src/cassette/format.js";
import {
  attachTraceProofToTestInfo,
  createTraceProofReporter,
} from "../../packages/traceproof/src/playwright.js";
import { createFinding, layerResult, sealReceipt } from "../../packages/traceproof/src/receipt.js";
import {
  assertTraceProof,
  formatTraceProofDiff,
  runTraceProofAudit,
  summarizeTraceProof,
} from "../../packages/traceproof/src/vitest.js";
import { dummyGithubPat, repoRoot } from "./helpers.js";

describe("test runner adapters", () => {
  it("audits a cassette and asserts a passing receipt", () => {
    const frames = sealCassette([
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
    ]);
    const receipt = runTraceProofAudit(frames);
    expect(() => assertTraceProof(receipt)).not.toThrow();
  });

  it("redacts secrets in Vitest diff, summary, and assertion errors", () => {
    const secret = dummyGithubPat();
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "audit",
      layerResults: [
        layerResult(3, "invariants", [createFinding(3, "secret-leak", `token ${secret}`)]),
      ],
    });
    const diff = formatTraceProofDiff(receipt);
    const summary = summarizeTraceProof(receipt);
    expect(diff.includes(secret)).toBe(false);
    expect(summary.includes(secret)).toBe(false);
    expect(diff).toMatch(/REDACTED/);
    expect(summary).toMatch(/REDACTED/);
    expect(() => assertTraceProof(receipt)).toThrow(/REDACTED/);
    try {
      assertTraceProof(receipt);
    } catch (error) {
      expect(String(error).includes(secret)).toBe(false);
    }
  });

  it("throws a crisp diff when the receipt fails", () => {
    const receipt = runTraceProofAudit(
      join(repoRoot, "examples/sample-vtb-trace/self-approval.jsonl"),
      { fromVtbTrace: true },
    );
    expect(receipt.verdict).toBe("fail");
    expect(() => assertTraceProof(receipt)).toThrow(/TraceProof audit fail/);
  });

  it("attaches JSON and Markdown summaries without a Playwright runtime", async () => {
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "audit",
      layerResults: [{ layer: 3, name: "invariants", verdict: "pass", findings: [] }],
    });
    const attachments: Array<{ name: string; body: string }> = [];
    await attachTraceProofToTestInfo(
      {
        attach(name, options) {
          attachments.push({ name, body: String(options.body) });
        },
      },
      receipt,
    );
    expect(attachments.map((item) => item.name)).toEqual([
      "traceproof-receipt.json",
      "traceproof-summary.md",
    ]);
    expect(attachments[1]?.body).toContain("| verdict | pass |");

    const dir = mkdtempSync(join(tmpdir(), "traceproof-reporter-"));
    try {
      const reporter = createTraceProofReporter({ outputDir: dir });
      reporter.addReceipt(receipt);
      await reporter.onEnd();
      expect(readFileSync(join(dir, "traceproof-summary.md"), "utf8")).toContain(
        "TraceProof audit",
      );
      expect(readFileSync(join(dir, "traceproof-junit.xml"), "utf8")).toContain("<testsuites");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
