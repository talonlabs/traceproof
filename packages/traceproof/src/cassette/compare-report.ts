import type { Finding, ProofReceipt } from "../receipt.js";
import type { CassetteFrame, CassetteResponse } from "../types.js";
import { extractTrajectory } from "./replay.js";
import { responseSucceeded } from "./result.js";

type CassetteEvent = Extract<CassetteFrame, { kind: "event" }>;

export type CallStatus = "ok" | "error" | "missing";

export interface ToolCallDelta {
  index: number;
  baselineTool: string;
  candidateTool: string;
  baselineStatus: CallStatus;
  candidateStatus: CallStatus;
  latencyDeltaMs: number | null;
  tokenDelta: number | null;
  changed: boolean;
}

export interface CompareReportStats {
  baselineSteps: number;
  candidateSteps: number;
  baselineLatencyMs: number;
  candidateLatencyMs: number;
  baselineTokens: number;
  candidateTokens: number;
  baselineErrors: number;
  candidateErrors: number;
  toolCalls: ToolCallDelta[];
}

export interface CompareReportInput {
  receipt: ProofReceipt;
  baselineFrames: CassetteFrame[];
  candidateFrames: CassetteFrame[];
  baselineLabel?: string;
  candidateLabel?: string;
}

function responsesBySeq(frames: CassetteFrame[]): Map<number, CassetteResponse> {
  const responses = new Map<number, CassetteResponse>();
  for (const frame of frames) {
    if (frame.kind === "response") {
      responses.set(frame.seq, frame);
    }
  }
  return responses;
}

function eventsBySeq(frames: CassetteFrame[]): Map<number, CassetteEvent> {
  const events = new Map<number, CassetteEvent>();
  for (const frame of frames) {
    if (frame.kind === "event") {
      events.set(frame.seq, frame);
    }
  }
  return events;
}

function eventFailed(status: string | undefined): boolean {
  if (!status) {
    return false;
  }
  return /^(error|fail|failed|cancelled|canceled|timeout)$/i.test(status);
}

function callStatus(
  response: CassetteResponse | undefined,
  event: CassetteEvent | undefined,
): CallStatus {
  if (response) {
    return responseSucceeded(response) ? "ok" : "error";
  }
  if (event) {
    return eventFailed(event.status) ? "error" : "ok";
  }
  return "missing";
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

export function summarizeCompare(
  baselineFrames: CassetteFrame[],
  candidateFrames: CassetteFrame[],
): CompareReportStats {
  const baselineSteps = extractTrajectory(baselineFrames);
  const candidateSteps = extractTrajectory(candidateFrames);
  const baselineResponses = responsesBySeq(baselineFrames);
  const candidateResponses = responsesBySeq(candidateFrames);
  const baselineEvents = eventsBySeq(baselineFrames);
  const candidateEvents = eventsBySeq(candidateFrames);
  const length = Math.max(baselineSteps.length, candidateSteps.length);
  const toolCalls: ToolCallDelta[] = [];

  for (let index = 0; index < length; index += 1) {
    const baseline = baselineSteps[index];
    const candidate = candidateSteps[index];
    const baselineStatus = baseline
      ? callStatus(baselineResponses.get(baseline.seq), baselineEvents.get(baseline.seq))
      : "missing";
    const candidateStatus = candidate
      ? callStatus(candidateResponses.get(candidate.seq), candidateEvents.get(candidate.seq))
      : "missing";
    const latencyDeltaMs = baseline && candidate ? candidate.latencyMs - baseline.latencyMs : null;
    const tokenDelta = baseline && candidate ? candidate.tokens - baseline.tokens : null;
    const baselineTool = baseline?.tool ?? "";
    const candidateTool = candidate?.tool ?? "";
    toolCalls.push({
      index: index + 1,
      baselineTool,
      candidateTool,
      baselineStatus,
      candidateStatus,
      latencyDeltaMs,
      tokenDelta,
      changed:
        baselineTool !== candidateTool ||
        baselineStatus !== candidateStatus ||
        latencyDeltaMs !== 0 ||
        tokenDelta !== 0,
    });
  }

  return {
    baselineSteps: baselineSteps.length,
    candidateSteps: candidateSteps.length,
    baselineLatencyMs: sum(baselineSteps.map((step) => step.latencyMs)),
    candidateLatencyMs: sum(candidateSteps.map((step) => step.latencyMs)),
    baselineTokens: sum(baselineSteps.map((step) => step.tokens)),
    candidateTokens: sum(candidateSteps.map((step) => step.tokens)),
    baselineErrors: baselineSteps.filter(
      (step) => callStatus(baselineResponses.get(step.seq), baselineEvents.get(step.seq)) !== "ok",
    ).length,
    candidateErrors: candidateSteps.filter(
      (step) =>
        callStatus(candidateResponses.get(step.seq), candidateEvents.get(step.seq)) !== "ok",
    ).length,
    toolCalls,
  };
}

export function secretFindings(receipt: ProofReceipt): Finding[] {
  return receipt.findings.filter(
    (finding) => finding.id === "secret-leak" || finding.id === "pii-leak",
  );
}
