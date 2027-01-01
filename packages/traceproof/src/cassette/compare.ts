import { canonicalJson } from "../hash.js";
import { type AuditOptions, auditCassette } from "../invariants/index.js";
import {
  type Finding,
  type ProofReceipt,
  createFinding,
  layerResult,
  sealReceipt,
} from "../receipt.js";
import type { CassetteFrame, OutcomeSpec, ReplaySpec } from "../types.js";
import { verifyCassetteIntegrity } from "./format.js";
import { assertOutcomes, extractSuccessfulCalls, isHeuristicMutatingTool } from "./outcomes.js";
import { extractTrajectory } from "./replay.js";
import { readPath } from "./result.js";

export interface CompareOptions {
  spec?: ReplaySpec;
  allowOrigins?: string[];
  maxConsecutiveNoOps?: number;
}

function isMutatingTool(tool: string, spec: OutcomeSpec | undefined): boolean {
  if (spec?.writeCounts && tool in spec.writeCounts) {
    return true;
  }
  if (spec?.uniqueWrites?.some((rule) => rule.tool === tool)) {
    return true;
  }
  if (spec?.mutatingTools?.includes(tool)) {
    return true;
  }
  return isHeuristicMutatingTool(tool);
}

function writeCounts(frames: CassetteFrame[], spec: OutcomeSpec | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const call of extractSuccessfulCalls(frames)) {
    if (!isMutatingTool(call.tool, spec)) {
      continue;
    }
    counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);
  }
  return counts;
}

function sideEffectCounts(frames: CassetteFrame[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const call of extractSuccessfulCalls(frames)) {
    const fingerprint = `${call.tool}:${canonicalJson(call.args)}`;
    counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
  }
  return counts;
}

function lastSuccessfulResult(
  frames: CassetteFrame[],
  tool: string | undefined,
): { tool: string; result: unknown } | undefined {
  const calls = extractSuccessfulCalls(frames);
  if (tool) {
    for (let index = calls.length - 1; index >= 0; index -= 1) {
      const call = calls[index];
      if (call && call.tool === tool) {
        return { tool: call.tool, result: call.result };
      }
    }
    return undefined;
  }
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (call && !isHeuristicMutatingTool(call.tool)) {
      return { tool: call.tool, result: call.result };
    }
  }
  return undefined;
}

function finalStateValue(
  frames: CassetteFrame[],
  spec: ReplaySpec | undefined,
): { label: string; value: unknown } | undefined {
  const finalState = spec?.outcomes?.finalState;
  const snapshot = lastSuccessfulResult(frames, finalState?.tool);
  if (!snapshot) {
    return undefined;
  }
  return {
    label: finalState?.path ?? snapshot.tool,
    value: readPath(snapshot.result, finalState?.path),
  };
}

function sequenceDiff(baselineTools: string[], candidateTools: string[]): string[] {
  const added: string[] = [];
  const removed: string[] = [];
  const baselineCounts = new Map<string, number>();
  const candidateCounts = new Map<string, number>();
  for (const tool of baselineTools) {
    baselineCounts.set(tool, (baselineCounts.get(tool) ?? 0) + 1);
  }
  for (const tool of candidateTools) {
    candidateCounts.set(tool, (candidateCounts.get(tool) ?? 0) + 1);
  }
  const names = [...new Set([...baselineCounts.keys(), ...candidateCounts.keys()])].sort();
  for (const name of names) {
    const before = baselineCounts.get(name) ?? 0;
    const after = candidateCounts.get(name) ?? 0;
    if (after > before) {
      added.push(`${name}(+${after - before})`);
    } else if (before > after) {
      removed.push(`${name}(-${before - after})`);
    }
  }
  const parts: string[] = [];
  if (added.length > 0) {
    parts.push(`added ${added.join(", ")}`);
  }
  if (removed.length > 0) {
    parts.push(`removed ${removed.join(", ")}`);
  }
  if (
    added.length === 0 &&
    removed.length === 0 &&
    baselineTools.join("\0") !== candidateTools.join("\0")
  ) {
    parts.push("reordered tools");
  }
  return parts;
}

function findingKey(finding: Finding): string {
  const message = finding.message.replace(/seq=\d+/g, "seq=*");
  return `${finding.id}\0${finding.path ?? ""}\0${message}`;
}

function newInvariantFindings(baseline: Finding[], candidate: Finding[]): Finding[] {
  const remaining = new Map<string, number>();
  for (const finding of baseline) {
    const key = findingKey(finding);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const introduced: Finding[] = [];
  for (const finding of candidate) {
    const key = findingKey(finding);
    const leftover = remaining.get(key) ?? 0;
    if (leftover > 0) {
      remaining.set(key, leftover - 1);
      continue;
    }
    introduced.push(finding);
  }
  return introduced;
}

function toAuditOptions(options: CompareOptions): AuditOptions {
  const audit: AuditOptions = {};
  if (options.allowOrigins !== undefined) {
    audit.allowOrigins = options.allowOrigins;
  }
  if (options.maxConsecutiveNoOps !== undefined) {
    audit.maxConsecutiveNoOps = options.maxConsecutiveNoOps;
  }
  return audit;
}

function assertCandidateSpec(frames: CassetteFrame[], spec: ReplaySpec): Finding[] {
  const findings: Finding[] = [];
  const tools = extractTrajectory(frames).map((step) => step.tool);
  if (spec.expectedSequence && (spec.sequenceMode ?? "exact") === "exact") {
    if (tools.join("\0") !== spec.expectedSequence.join("\0")) {
      findings.push(
        createFinding(
          2,
          "sequence-mismatch",
          `Expected exact sequence ${spec.expectedSequence.join(" -> ")}, got ${tools.join(" -> ")}`,
        ),
      );
    }
  }
  if (spec.maxSteps !== undefined && tools.length > spec.maxSteps) {
    findings.push(
      createFinding(
        2,
        "max-steps",
        `Trajectory has ${tools.length} steps, max is ${spec.maxSteps}`,
      ),
    );
  }
  if (spec.outcomes) {
    findings.push(...assertOutcomes(frames, spec.outcomes));
  }
  return findings;
}

export function compareCassettes(
  baselineFrames: CassetteFrame[],
  candidateFrames: CassetteFrame[],
  options: CompareOptions = {},
): ProofReceipt {
  const compareFindings: Finding[] = [];
  const baselineIntegrity = verifyCassetteIntegrity(baselineFrames);
  if (!baselineIntegrity.ok) {
    compareFindings.push(
      createFinding(
        2,
        "cassette-integrity",
        `Baseline cassette failed integrity: ${baselineIntegrity.reason ?? "integrity failure"}`,
      ),
    );
  }
  const candidateIntegrity = verifyCassetteIntegrity(candidateFrames);
  if (!candidateIntegrity.ok) {
    compareFindings.push(
      createFinding(
        2,
        "cassette-integrity",
        `Candidate cassette failed integrity: ${candidateIntegrity.reason ?? "integrity failure"}`,
      ),
    );
  }

  const spec = options.spec;
  const outcomeSpec = spec?.outcomes;
  const baselineTools = extractTrajectory(baselineFrames).map((step) => step.tool);
  const candidateTools = extractTrajectory(candidateFrames).map((step) => step.tool);
  if (
    baselineTools.length !== candidateTools.length ||
    baselineTools.join("\0") !== candidateTools.join("\0")
  ) {
    const delta = candidateTools.length - baselineTools.length;
    const detail = sequenceDiff(baselineTools, candidateTools);
    compareFindings.push(
      createFinding(
        2,
        "sequence-drift",
        `Tool sequence drifted (baseline ${baselineTools.length} steps, candidate ${candidateTools.length} steps, delta ${delta}${detail.length > 0 ? `; ${detail.join("; ")}` : ""}): ${baselineTools.join(" -> ")} vs ${candidateTools.join(" -> ")}`,
      ),
    );
  }

  const baselineWrites = writeCounts(baselineFrames, outcomeSpec);
  const candidateWrites = writeCounts(candidateFrames, outcomeSpec);
  const writeTools = [...new Set([...baselineWrites.keys(), ...candidateWrites.keys()])].sort();
  for (const tool of writeTools) {
    const before = baselineWrites.get(tool) ?? 0;
    const after = candidateWrites.get(tool) ?? 0;
    if (before !== after) {
      compareFindings.push(
        createFinding(
          2,
          "write-count-delta",
          `Mutating tool ${tool} committed ${after} time(s) in candidate, baseline ${before} (delta ${after - before})`,
          tool,
        ),
      );
    }
  }

  const baselineEffects = sideEffectCounts(baselineFrames);
  const candidateEffects = sideEffectCounts(candidateFrames);
  for (const fingerprint of [...candidateEffects.keys()].sort()) {
    const after = candidateEffects.get(fingerprint) ?? 0;
    const before = baselineEffects.get(fingerprint) ?? 0;
    if (after > 1 && after > before) {
      compareFindings.push(
        createFinding(
          2,
          "duplicate-side-effect",
          `Side effect ${fingerprint} committed ${after} times in candidate, baseline ${before}`,
        ),
      );
    }
  }

  const baselineState = finalStateValue(baselineFrames, spec);
  const candidateState = finalStateValue(candidateFrames, spec);
  const outputsDiffer =
    baselineState !== undefined &&
    candidateState !== undefined &&
    canonicalJson(baselineState.value) !== canonicalJson(candidateState.value);
  const missingRead = (baselineState === undefined) !== (candidateState === undefined);
  const requireFinalState = spec?.outcomes?.finalState !== undefined;
  if (requireFinalState || outputsDiffer || missingRead) {
    if (!candidateState) {
      compareFindings.push(
        createFinding(
          2,
          "final-state-diff",
          "Candidate cassette has no successful final read-tool result",
        ),
      );
    } else if (!baselineState) {
      compareFindings.push(
        createFinding(
          2,
          "final-state-diff",
          "Baseline cassette has no successful final read-tool result",
        ),
      );
    } else if (canonicalJson(baselineState.value) !== canonicalJson(candidateState.value)) {
      compareFindings.push(
        createFinding(
          2,
          "final-state-diff",
          `Final state ${candidateState.label} drifted: baseline ${canonicalJson(baselineState.value)}, candidate ${canonicalJson(candidateState.value)}`,
          candidateState.label,
        ),
      );
    }
  }

  if (spec) {
    compareFindings.push(...assertCandidateSpec(candidateFrames, spec));
    const candidateTrajectory = extractTrajectory(candidateFrames);
    const totalTokens = candidateTrajectory.reduce((sum, step) => sum + step.tokens, 0);
    if (spec.maxTokens !== undefined && totalTokens > spec.maxTokens) {
      compareFindings.push(
        createFinding(
          2,
          "max-tokens",
          `Candidate trajectory used ${totalTokens} tokens, max is ${spec.maxTokens}`,
        ),
      );
    }
    const totalLatency = candidateTrajectory.reduce((sum, step) => sum + step.latencyMs, 0);
    if (spec.maxLatencyMs !== undefined && totalLatency > spec.maxLatencyMs) {
      compareFindings.push(
        createFinding(
          2,
          "max-latency",
          `Candidate trajectory latency ${totalLatency}ms exceeds max ${spec.maxLatencyMs}ms`,
        ),
      );
    }
  }

  const baselineAudit = auditCassette(baselineFrames, toAuditOptions(options));
  const candidateAudit = auditCassette(candidateFrames, toAuditOptions(options));
  const invariantFindings = newInvariantFindings(baselineAudit.findings, candidateAudit.findings);

  return sealReceipt({
    schema: "traceproof.receipt.v1",
    command: "compare",
    layerResults: [
      layerResult(2, "cassette-compare", compareFindings),
      layerResult(3, "invariant-regression", invariantFindings),
    ],
    trajectory: candidateTools,
  });
}
