import {
  type Finding,
  type ProofReceipt,
  createFinding,
  layerResult,
  sealReceipt,
} from "../receipt.js";
import type { CassetteFrame, ReplaySpec } from "../types.js";
import { verifyCassetteIntegrity } from "./format.js";
import { assertOutcomes } from "./outcomes.js";

export interface TrajectoryStep {
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  tokens: number;
  latencyMs: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function extractTrajectory(frames: CassetteFrame[]): TrajectoryStep[] {
  const steps: TrajectoryStep[] = [];
  const responses = new Map<number, Extract<CassetteFrame, { kind: "response" }>>();
  for (const frame of frames) {
    if (frame.kind === "response") {
      responses.set(frame.seq, frame);
    }
  }
  for (const frame of frames) {
    if (frame.kind === "request") {
      const tool = frame.tool ?? frame.method;
      const response = responses.get(frame.seq);
      steps.push({
        seq: frame.seq,
        tool,
        args: asRecord(frame.args),
        tokens: response?.tokens ?? 0,
        latencyMs: response?.latencyMs ?? 0,
      });
    } else if (frame.kind === "event" && frame.tool) {
      steps.push({
        seq: frame.seq,
        tool: frame.tool,
        args: asRecord(frame.args),
        tokens: 0,
        latencyMs: 0,
      });
    }
  }
  return steps;
}

function isSubsequence(expected: string[], actual: string[]): boolean {
  let index = 0;
  for (const item of actual) {
    if (item === expected[index]) {
      index += 1;
    }
    if (index === expected.length) {
      return true;
    }
  }
  return expected.length === 0;
}

export function replayCassette(frames: CassetteFrame[], spec: ReplaySpec): ProofReceipt {
  const findings: Finding[] = [];
  const integrity = verifyCassetteIntegrity(frames);
  if (!integrity.ok) {
    findings.push(createFinding(2, "cassette-integrity", integrity.reason ?? "integrity failure"));
  }
  const trajectory = extractTrajectory(frames);
  const tools = trajectory.map((step) => step.tool);
  const mode = spec.sequenceMode ?? "exact";
  if (spec.expectedSequence) {
    if (mode === "exact") {
      if (tools.join("\0") !== spec.expectedSequence.join("\0")) {
        findings.push(
          createFinding(
            2,
            "sequence-mismatch",
            `Expected exact sequence ${spec.expectedSequence.join(" -> ")}, got ${tools.join(" -> ")}`,
          ),
        );
      }
    } else if (!isSubsequence(spec.expectedSequence, tools)) {
      findings.push(
        createFinding(
          2,
          "sequence-mismatch",
          `Expected subsequence ${spec.expectedSequence.join(" -> ")}`,
        ),
      );
    }
  }
  if (spec.requiredArgs) {
    for (const step of trajectory) {
      const required = spec.requiredArgs[step.tool];
      if (!required) {
        continue;
      }
      for (const arg of required) {
        if (!(arg in step.args)) {
          findings.push(
            createFinding(2, "missing-arg", `Tool ${step.tool} is missing required arg ${arg}`),
          );
        }
      }
    }
  }
  if (spec.forbiddenTools) {
    for (const step of trajectory) {
      if (spec.forbiddenTools.includes(step.tool)) {
        findings.push(
          createFinding(2, "forbidden-tool", `Forbidden tool ${step.tool} was invoked`),
        );
      }
    }
  }
  if (spec.maxSteps !== undefined && trajectory.length > spec.maxSteps) {
    findings.push(
      createFinding(
        2,
        "max-steps",
        `Trajectory has ${trajectory.length} steps, max is ${spec.maxSteps}`,
      ),
    );
  }
  const totalTokens = trajectory.reduce((sum, step) => sum + step.tokens, 0);
  if (spec.maxTokens !== undefined && totalTokens > spec.maxTokens) {
    findings.push(
      createFinding(
        2,
        "max-tokens",
        `Trajectory used ${totalTokens} tokens, max is ${spec.maxTokens}`,
      ),
    );
  }
  const totalLatency = trajectory.reduce((sum, step) => sum + step.latencyMs, 0);
  if (spec.maxLatencyMs !== undefined && totalLatency > spec.maxLatencyMs) {
    findings.push(
      createFinding(
        2,
        "max-latency",
        `Trajectory latency ${totalLatency}ms exceeds max ${spec.maxLatencyMs}ms`,
      ),
    );
  }
  findings.push(...assertOutcomes(frames, spec.outcomes));
  return sealReceipt({
    schema: "traceproof.receipt.v1",
    command: "replay",
    layerResults: [layerResult(2, "cassette-replay", findings)],
    trajectory: tools,
  });
}
