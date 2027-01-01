import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { summarizeCompare } from "../../packages/traceproof/src/cassette/compare-report.js";
import { compareCassettes } from "../../packages/traceproof/src/cassette/compare.js";
import { sealCassette, serializeCassette } from "../../packages/traceproof/src/cassette/format.js";
import {
  finalizeMarkdown,
  formatCompareMarkdown,
  formatMarkdownReport,
} from "../../packages/traceproof/src/ci-format.js";
import { createFinding, layerResult, sealReceipt } from "../../packages/traceproof/src/receipt.js";
import type { CassetteFrame } from "../../packages/traceproof/src/types.js";
import { dummyGithubPat, dummyOpenAiKey, runCli, withTempDir } from "./helpers.js";

const HEADER = {
  kind: "header" as const,
  version: 1 as const,
  source: "traceproof" as const,
  recordedAt: "2026-12-29T00:00:00.000Z",
};

function mcpText(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function ticketCassette(
  options: {
    latencyMs?: number;
    tokens?: number;
    extraTools?: Array<{ tool: string }>;
    leak?: string;
    errorOnWrite?: boolean;
    redact?: boolean;
  } = {},
): CassetteFrame[] {
  const ts = "2026-12-29T00:00:00.000Z";
  const latencyMs = options.latencyMs ?? 8;
  const tokens = options.tokens ?? 12;
  const frames: CassetteFrame[] = [
    HEADER,
    {
      kind: "request",
      seq: 1,
      ts,
      method: "tools/call",
      tool: "observe_ticket",
      args: { ticketId: "T-100" },
    },
    {
      kind: "response",
      seq: 1,
      ts,
      result: mcpText({ ticketId: "T-100", notes: [] }),
      latencyMs,
      tokens,
    },
    {
      kind: "request",
      seq: 2,
      ts,
      method: "tools/call",
      tool: "write_note",
      args: { ticketId: "T-100", text: "triaged", idempotencyKey: "k1" },
    },
    options.errorOnWrite
      ? {
          kind: "response",
          seq: 2,
          ts,
          error: { code: -32000, message: "write failed" },
          latencyMs: latencyMs + 2,
          tokens: tokens + 1,
        }
      : {
          kind: "response",
          seq: 2,
          ts,
          result: mcpText({ ticketId: "T-100", notes: ["triaged"], writeCount: 1 }),
          latencyMs: latencyMs + 2,
          tokens: tokens + 1,
        },
  ];
  let seq = 3;
  for (const extra of options.extraTools ?? []) {
    frames.push({
      kind: "request",
      seq,
      ts,
      method: "tools/call",
      tool: extra.tool,
      args: { ticketId: "T-100" },
    });
    frames.push({
      kind: "response",
      seq,
      ts,
      result: mcpText({ ok: true }),
      latencyMs,
      tokens,
    });
    seq += 1;
  }
  const readResult = options.leak
    ? mcpText({ ticketId: "T-100", notes: ["triaged"], debug: options.leak })
    : mcpText({ ticketId: "T-100", notes: ["triaged"] });
  frames.push({
    kind: "request",
    seq,
    ts,
    method: "tools/call",
    tool: "get_ticket",
    args: { ticketId: "T-100" },
  });
  frames.push({
    kind: "response",
    seq,
    ts,
    result: readResult,
    latencyMs: latencyMs - 2,
    tokens: tokens - 2,
  });
  return sealCassette(frames, { redact: options.redact ?? true });
}

describe("markdown compare report", () => {
  it("renders a passing baseline versus candidate table", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({ latencyMs: 11, tokens: 14 });
    const receipt = compareCassettes(baseline, candidate);
    const markdown = formatCompareMarkdown({
      receipt,
      baselineFrames: baseline,
      candidateFrames: candidate,
      baselineLabel: "baseline.jsonl",
      candidateLabel: "candidate.jsonl",
    });
    expect(receipt.verdict).toBe("pass");
    expect(markdown).toContain("## TraceProof regression gate: PASS");
    expect(markdown).toContain("| gate |  | PASS |  |");
    expect(markdown).toContain("| trace | baseline.jsonl | candidate.jsonl |  |");
    expect(markdown).toContain("| latency |");
    expect(markdown).toContain("| tokens / cost |");
    expect(markdown).toContain("### Tool calls");
    expect(markdown).toContain("| 1 | observe_ticket | observe_ticket | ok | ok |");
    expect(markdown).toContain("No secret or redaction findings.");
    expect(markdown).toContain("+3ms");
  });

  it("lists changed tool calls, status deltas, and regression findings", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({ extraTools: [{ tool: "ping" }], errorOnWrite: true });
    const receipt = compareCassettes(baseline, candidate);
    const markdown = formatCompareMarkdown({
      receipt,
      baselineFrames: baseline,
      candidateFrames: candidate,
    });
    expect(receipt.verdict).toBe("fail");
    expect(markdown).toContain("## TraceProof regression gate: FAIL");
    expect(markdown).toContain("### Regressed or changed tool calls");
    expect(markdown).toContain("ping");
    expect(markdown).toContain("ok -&gt; error");
    expect(markdown).toContain("sequence-drift");
  });

  it("redacts secrets in markdown reports and withholds unsafe leftovers", () => {
    const secret = dummyGithubPat();
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "compare",
      layerResults: [
        layerResult(3, "invariant-regression", [
          createFinding(3, "secret-leak", `token ${secret} <!-- traceproof-pr-report -->`),
        ]),
      ],
    });
    const markdown = formatMarkdownReport(receipt);
    expect(markdown.includes(secret)).toBe(false);
    expect(markdown).toMatch(/REDACTED/);
    expect(markdown).toContain("secret-leak");
    expect(markdown.includes("<!-- traceproof-pr-report -->")).toBe(false);

    const redacted = finalizeMarkdown(`leak ${secret}`);
    expect(redacted.includes(secret)).toBe(false);
    expect(redacted).toMatch(/REDACTED/);
  });

  it("summarizes latency and token deltas between cassettes", () => {
    const stats = summarizeCompare(ticketCassette(), ticketCassette({ latencyMs: 18, tokens: 20 }));
    expect(stats.baselineSteps).toBe(3);
    expect(stats.candidateLatencyMs).toBeGreaterThan(stats.baselineLatencyMs);
    expect(stats.candidateTokens).toBeGreaterThan(stats.baselineTokens);
    expect(stats.toolCalls[0]?.latencyDeltaMs).toBe(10);
  });
});

describe("cli markdown format", () => {
  it("exits 0 with a markdown compare report and non-zero on regression or redaction failure", () => {
    withTempDir("traceproof-markdown-", (dir) => {
      const baselinePath = join(dir, "baseline.jsonl");
      const candidatePath = join(dir, "candidate.jsonl");
      writeFileSync(baselinePath, serializeCassette(ticketCassette()));
      writeFileSync(candidatePath, serializeCassette(ticketCassette({ latencyMs: 9 })));

      const pass = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--format",
        "markdown",
      ]);
      expect(pass.status).toBe(0);
      expect(pass.stdout).toContain("## TraceProof regression gate: PASS");
      expect(pass.stdout).toContain("| # | Baseline | Candidate |");

      writeFileSync(
        candidatePath,
        serializeCassette(ticketCassette({ extraTools: [{ tool: "status" }] })),
      );
      const drift = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--format",
        "markdown",
      ]);
      expect(drift.status).not.toBe(0);
      expect(drift.stdout).toContain("## TraceProof regression gate: FAIL");
      expect(drift.stdout).toContain("sequence-drift");

      const leak = dummyOpenAiKey();
      writeFileSync(candidatePath, serializeCassette(ticketCassette({ leak, redact: false })));
      const leaked = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--format",
        "markdown",
      ]);
      expect(leaked.status).not.toBe(0);
      expect(leaked.stdout).toContain("secret-leak");
      expect(leaked.stdout.includes(leak)).toBe(false);
      expect(leaked.stdout).toMatch(/REDACTED|secret-leak/);
    });
  });
});
