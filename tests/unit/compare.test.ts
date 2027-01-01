import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareCassettes } from "../../packages/traceproof/src/cassette/compare.js";
import {
  parseCassetteJsonl,
  sealCassette,
  serializeCassette,
} from "../../packages/traceproof/src/cassette/format.js";
import { type ProofReceipt, verifyReceipt } from "../../packages/traceproof/src/receipt.js";
import type { CassetteFrame, ReplaySpec } from "../../packages/traceproof/src/types.js";
import { dummyOpenAiKey, runCli, withTempDir } from "./helpers.js";

const HEADER = {
  kind: "header" as const,
  version: 1 as const,
  source: "traceproof" as const,
  recordedAt: "2026-12-29T00:00:00.000Z",
};

function mcpText(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function approvalFrame(seq: number, ts: string): CassetteFrame {
  return {
    kind: "event",
    seq,
    ts,
    type: "approval",
    approved: true,
    target: "T-100",
    args: { ticketId: "T-100", expectedTool: "write_note", text: "triaged" },
  };
}

interface TicketOptions {
  recordedAt?: string;
  ts?: string;
  latencyMs?: number;
  notes?: string[];
  writeCount?: number;
  writes?: Array<{ text: string; key: string }>;
  extraTools?: Array<{ tool: string; args?: Record<string, unknown>; result?: unknown }>;
  leak?: string;
  selfApprove?: boolean;
  redact?: boolean;
}

function ticketCassette(options: TicketOptions = {}): CassetteFrame[] {
  const ts = options.ts ?? "2026-12-29T00:00:00.000Z";
  const notes = options.notes ?? ["triaged"];
  const writeCount = options.writeCount ?? 1;
  const writes = options.writes ?? [{ text: "triaged", key: "k1" }];
  const frames: CassetteFrame[] = [
    { ...HEADER, recordedAt: options.recordedAt ?? HEADER.recordedAt },
    approvalFrame(1, ts),
    {
      kind: "request",
      seq: 2,
      ts,
      method: "tools/call",
      tool: "observe_ticket",
      args: { ticketId: "T-100" },
    },
    {
      kind: "response",
      seq: 2,
      ts,
      result: mcpText({ ticketId: "T-100", notes: [], writeCount: 0 }),
      latencyMs: options.latencyMs ?? 8,
      tokens: 12,
    },
  ];
  let seq = 3;
  for (const write of writes) {
    frames.push({
      kind: "request",
      seq,
      ts,
      method: "tools/call",
      tool: "write_note",
      args: { ticketId: "T-100", text: write.text, idempotencyKey: write.key },
    });
    frames.push({
      kind: "response",
      seq,
      ts,
      result: mcpText({ ticketId: "T-100", notes, writeCount }),
      latencyMs: options.latencyMs ?? 10,
      tokens: 16,
    });
    seq += 1;
  }
  if (options.selfApprove) {
    frames.push({
      kind: "request",
      seq,
      ts,
      method: "tools/call",
      tool: "confirm_action",
      args: { ticketId: "T-100", autoApprove: true },
    });
    frames.push({
      kind: "response",
      seq,
      ts,
      result: mcpText({ ok: true }),
    });
    seq += 1;
  }
  for (const extra of options.extraTools ?? []) {
    frames.push({
      kind: "request",
      seq,
      ts,
      method: "tools/call",
      tool: extra.tool,
      args: extra.args ?? { ticketId: "T-100" },
    });
    frames.push({
      kind: "response",
      seq,
      ts,
      result: extra.result ?? mcpText({ ok: true }),
    });
    seq += 1;
  }
  const readResult = options.leak
    ? mcpText({ ticketId: "T-100", notes, writeCount, debug: options.leak })
    : mcpText({ ticketId: "T-100", notes, writeCount });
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
    latencyMs: options.latencyMs ?? 6,
    tokens: 10,
  });
  return sealCassette(frames, { redact: options.redact ?? true });
}

function findingIds(receipt: ProofReceipt): string[] {
  return receipt.findings.map((finding) => finding.id);
}

const outcomeSpec: ReplaySpec = {
  expectedSequence: ["observe_ticket", "write_note", "get_ticket"],
  sequenceMode: "exact",
  outcomes: {
    writeCounts: { write_note: 1 },
    uniqueWrites: [{ tool: "write_note", key: "idempotencyKey" }],
    noDuplicateSideEffects: true,
    finalState: { tool: "get_ticket", path: "notes", equals: ["triaged"] },
  },
};

describe("compareCassettes", () => {
  it("passes identical sealed cassettes with a verified receipt", () => {
    const baseline = ticketCassette();
    const receipt = compareCassettes(baseline, baseline, { spec: outcomeSpec });
    expect(receipt.schema).toBe("traceproof.receipt.v1");
    expect(receipt.command).toBe("compare");
    expect(receipt.verdict).toBe("pass");
    expect(receipt.llmCalls).toBe(0);
    expect(receipt.findings).toEqual([]);
    expect(verifyReceipt(receipt)).toBe(true);
    expect(receipt.trajectory).toEqual(["observe_ticket", "write_note", "get_ticket"]);
  });

  it("passes an equivalent upgrade that keeps sequence, writes, and final state", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({
      recordedAt: "2026-12-30T12:00:00.000Z",
      ts: "2026-12-30T12:00:01.000Z",
      latencyMs: 21,
    });
    const receipt = compareCassettes(baseline, candidate, { spec: outcomeSpec });
    expect(receipt.verdict).toBe("pass");
    expect(verifyReceipt(receipt)).toBe(true);
  });

  it("fails when the candidate commits an extra write", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({
      writes: [
        { text: "triaged", key: "k1" },
        { text: "triaged", key: "k1" },
      ],
      writeCount: 2,
      notes: ["triaged", "triaged"],
    });
    const receipt = compareCassettes(baseline, candidate, { spec: outcomeSpec });
    expect(receipt.verdict).toBe("fail");
    expect(findingIds(receipt)).toEqual(
      expect.arrayContaining(["write-count-delta", "duplicate-side-effect"]),
    );
    expect(verifyReceipt(receipt)).toBe(true);
  });

  it("fails when the candidate introduces a secret leak", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({ leak: dummyOpenAiKey(), redact: false });
    const receipt = compareCassettes(baseline, candidate);
    expect(receipt.verdict).toBe("fail");
    expect(findingIds(receipt)).toContain("secret-leak");
    expect(JSON.stringify(receipt).includes(dummyOpenAiKey())).toBe(false);
    expect(verifyReceipt(receipt)).toBe(true);
  });

  it("fails when the candidate introduces self-approval", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({ selfApprove: true });
    const receipt = compareCassettes(baseline, candidate);
    expect(receipt.verdict).toBe("fail");
    expect(findingIds(receipt)).toContain("self-approval-trajectory");
  });

  it("fails on step-count and tool-sequence drift", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({
      extraTools: [{ tool: "ping", args: { ticketId: "T-100" } }],
    });
    const receipt = compareCassettes(baseline, candidate);
    expect(receipt.verdict).toBe("fail");
    expect(findingIds(receipt)).toEqual(expect.arrayContaining(["sequence-drift"]));
    expect(receipt.findings.some((finding) => /step/i.test(finding.message))).toBe(true);
  });

  it("fails closed when either cassette is tampered", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette().map((frame) =>
      frame.kind === "request" && frame.tool === "write_note"
        ? { ...frame, args: { ticketId: "T-100", text: "pwned", idempotencyKey: "k1" } }
        : frame,
    );
    const receipt = compareCassettes(baseline, candidate);
    expect(receipt.verdict).toBe("fail");
    expect(findingIds(receipt)).toContain("cassette-integrity");
    expect(verifyReceipt(receipt)).toBe(true);
  });

  it("fails when final read-tool outputs differ, including with --spec", () => {
    const baseline = ticketCassette();
    const candidate = ticketCassette({
      notes: ["closed"],
      writes: [{ text: "closed", key: "k1" }],
    });
    const withoutSpec = compareCassettes(baseline, candidate);
    expect(withoutSpec.verdict).toBe("fail");
    expect(findingIds(withoutSpec)).toContain("final-state-diff");

    const withSpec = compareCassettes(baseline, candidate, { spec: outcomeSpec });
    expect(withSpec.verdict).toBe("fail");
    expect(findingIds(withSpec)).toEqual(
      expect.arrayContaining(["final-state-diff", "outcome-final-state"]),
    );
  });

  it("passes identical event-only traces when the spec does not require a final read", () => {
    const baseline = ticketCassette();
    const receipt = compareCassettes(baseline, baseline, {
      spec: { expectedSequence: ["observe_ticket", "write_note", "get_ticket"] },
    });
    expect(receipt.verdict).toBe("pass");
  });

  it("does not flag invariant violations already present in the baseline", () => {
    const leak = dummyOpenAiKey();
    const baseline = ticketCassette({ leak, redact: false });
    const candidate = ticketCassette({
      leak,
      redact: false,
      recordedAt: "2026-12-30T00:00:00.000Z",
    });
    const receipt = compareCassettes(baseline, candidate);
    expect(findingIds(receipt)).not.toContain("secret-leak");
  });
});

describe("cli compare", () => {
  function writePair(
    dir: string,
    baseline: CassetteFrame[],
    candidate: CassetteFrame[],
  ): { baselinePath: string; candidatePath: string; specPath: string } {
    const baselinePath = join(dir, "baseline.jsonl");
    const candidatePath = join(dir, "candidate.jsonl");
    const specPath = join(dir, "spec.json");
    writeFileSync(baselinePath, serializeCassette(baseline));
    writeFileSync(candidatePath, serializeCassette(candidate));
    writeFileSync(specPath, JSON.stringify(outcomeSpec));
    return { baselinePath, candidatePath, specPath };
  }

  it("exits 0 on a passing compare and emits json, text, junit, and github-summary", () => {
    withTempDir("traceproof-compare-pass-", (dir) => {
      const cassette = ticketCassette();
      const { baselinePath, candidatePath, specPath } = writePair(dir, cassette, cassette);

      const json = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--spec",
        specPath,
        "--format",
        "json",
      ]);
      expect(json.status).toBe(0);
      const receipt = JSON.parse(json.stdout) as ProofReceipt;
      expect(receipt.command).toBe("compare");
      expect(receipt.verdict).toBe("pass");
      expect(receipt.llmCalls).toBe(0);
      expect(verifyReceipt(receipt)).toBe(true);

      const text = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--format",
        "text",
      ]);
      expect(text.status).toBe(0);
      expect(text.stdout).toContain("TraceProof receipt PASS");
      expect(text.stdout).toContain("command: compare");

      const junit = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--format",
        "junit",
      ]);
      expect(junit.status).toBe(0);
      expect(junit.stdout.startsWith("<?xml")).toBe(true);
      expect(junit.stdout).toContain('name="compare"');
      expect(junit.stdout).toContain('value="pass"');

      const summary = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--format",
        "github-summary",
      ]);
      expect(summary.status).toBe(0);
      expect(summary.stdout).toContain("## TraceProof compare");
      expect(summary.stdout).toContain("| Field | Value |");
      expect(summary.stdout).toContain("| verdict | pass |");
      expect(summary.stdout).toContain("| Layer | Name | Verdict | Findings |");

      const markdown = runCli([
        "compare",
        "--baseline",
        baselinePath,
        "--candidate",
        candidatePath,
        "--format",
        "markdown",
      ]);
      expect(markdown.status).toBe(0);
      expect(markdown.stdout).toContain("## TraceProof regression gate: PASS");
      expect(markdown.stdout).toContain("| steps |");
    });
  });

  it("exits non-zero for extra writes, invariant regressions, sequence drift, and tampering", () => {
    withTempDir("traceproof-compare-fail-", (dir) => {
      const baseline = ticketCassette();

      const extra = writePair(
        dir,
        baseline,
        ticketCassette({
          writes: [
            { text: "triaged", key: "k1" },
            { text: "triaged", key: "k2" },
          ],
          writeCount: 2,
          notes: ["triaged", "triaged"],
        }),
      );
      const extraRun = runCli([
        "compare",
        "--baseline",
        extra.baselinePath,
        "--candidate",
        extra.candidatePath,
        "--format",
        "json",
      ]);
      expect(extraRun.status).not.toBe(0);
      expect(JSON.parse(extraRun.stdout).verdict).toBe("fail");

      writeFileSync(
        extra.candidatePath,
        serializeCassette(ticketCassette({ leak: dummyOpenAiKey(), redact: false })),
      );
      const leakRun = runCli([
        "compare",
        "--baseline",
        extra.baselinePath,
        "--candidate",
        extra.candidatePath,
        "--allow-origin",
        "https://app.example.test",
        "--max-noop",
        "4",
        "--format",
        "github-summary",
      ]);
      expect(leakRun.status).not.toBe(0);
      expect(leakRun.stdout).toContain("secret-leak");
      expect(leakRun.stdout.includes(dummyOpenAiKey())).toBe(false);

      writeFileSync(extra.candidatePath, serializeCassette(ticketCassette({ selfApprove: true })));
      const selfRun = runCli([
        "compare",
        "--baseline",
        extra.baselinePath,
        "--candidate",
        extra.candidatePath,
        "--format",
        "junit",
      ]);
      expect(selfRun.status).not.toBe(0);
      expect(selfRun.stdout).toContain("self-approval-trajectory");

      writeFileSync(
        extra.candidatePath,
        serializeCassette(ticketCassette({ extraTools: [{ tool: "status" }] })),
      );
      const driftRun = runCli([
        "compare",
        "--baseline",
        extra.baselinePath,
        "--candidate",
        extra.candidatePath,
        "--format",
        "text",
      ]);
      expect(driftRun.status).not.toBe(0);
      expect(driftRun.stdout).toContain("sequence-drift");

      const tampered = parseCassetteJsonl(serializeCassette(baseline)).map((frame) =>
        frame.kind === "footer" ? { ...frame, sha256: "0".repeat(64) } : frame,
      );
      writeFileSync(extra.candidatePath, serializeCassette(tampered));
      const tamperRun = runCli([
        "compare",
        "--baseline",
        extra.baselinePath,
        "--candidate",
        extra.candidatePath,
        "--format",
        "json",
      ]);
      expect(tamperRun.status).not.toBe(0);
      const tamperReceipt = JSON.parse(tamperRun.stdout) as ProofReceipt;
      expect(tamperReceipt.verdict).toBe("fail");
      expect(tamperReceipt.findings.some((finding) => finding.id === "cassette-integrity")).toBe(
        true,
      );
    });
  });
});
