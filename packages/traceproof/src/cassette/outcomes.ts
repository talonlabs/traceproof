import { canonicalJson } from "../hash.js";
import { type Finding, createFinding } from "../receipt.js";
import type { CassetteFrame, CassetteResponse, OutcomeSpec } from "../types.js";
import { asRecord, readPath, responseSucceeded, unwrapToolResult } from "./result.js";

export interface SuccessfulCall {
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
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

export function extractSuccessfulCalls(frames: CassetteFrame[]): SuccessfulCall[] {
  const responses = responsesBySeq(frames);
  const calls: SuccessfulCall[] = [];
  for (const frame of frames) {
    if (frame.kind !== "request" || !frame.tool) {
      continue;
    }
    const response = responses.get(frame.seq);
    if (!responseSucceeded(response)) {
      continue;
    }
    calls.push({
      seq: frame.seq,
      tool: frame.tool,
      args: asRecord(frame.args),
      result: unwrapToolResult(response?.result),
    });
  }
  return calls;
}

const MUTATING_VERBS = new Set([
  "write",
  "create",
  "update",
  "delete",
  "remove",
  "set",
  "reset",
  "put",
  "post",
  "patch",
  "append",
  "save",
  "add",
  "edit",
  "modify",
  "close",
  "reopen",
  "archive",
  "cancel",
  "resolve",
  "approve",
  "reject",
  "revoke",
  "assign",
  "transfer",
  "submit",
  "send",
  "publish",
  "trigger",
  "execute",
  "pay",
  "mutate",
  "insert",
  "navigate",
]);
const STATE_KEYS = ["notes", "writeCount", "status", "state", "ticketId", "ticket"];

/** Split tool names on `_`, `-`, `.`, and camelCase boundaries. */
export function toolNameTokens(tool: string): string[] {
  const spaced = tool
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return spaced
    .split(/[_\-.\s]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);
}

export function isHeuristicMutatingTool(tool: string): boolean {
  if (tool === "vtb_act") {
    return true;
  }
  return toolNameTokens(tool).some((token) => MUTATING_VERBS.has(token));
}

function lastSuccessful(
  calls: SuccessfulCall[],
  tool: string | undefined,
): SuccessfulCall | undefined {
  if (!tool) {
    return calls[calls.length - 1];
  }
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (call && call.tool === tool) {
      return call;
    }
  }
  return undefined;
}

function isRelevantWrite(tool: string, spec: OutcomeSpec): boolean {
  if (spec.writeCounts && tool in spec.writeCounts) {
    return true;
  }
  if (spec.uniqueWrites?.some((rule) => rule.tool === tool)) {
    return true;
  }
  if (spec.mutatingTools?.includes(tool)) {
    return true;
  }
  return isHeuristicMutatingTool(tool);
}

function recordedStateChanged(snapshot: unknown, later: unknown): boolean {
  const left = asRecord(snapshot);
  const right = asRecord(later);
  const shared = STATE_KEYS.filter((key) => key in left && key in right);
  if (shared.length === 0) {
    return false;
  }
  return shared.some((key) => canonicalJson(left[key]) !== canonicalJson(right[key]));
}

function lastRelevantWrite(
  calls: SuccessfulCall[],
  spec: OutcomeSpec,
  snapshot: SuccessfulCall,
): SuccessfulCall | undefined {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (!call || call.seq <= snapshot.seq) {
      continue;
    }
    if (isRelevantWrite(call.tool, spec) || recordedStateChanged(snapshot.result, call.result)) {
      return call;
    }
  }
  return undefined;
}

export function assertOutcomes(frames: CassetteFrame[], spec: OutcomeSpec | undefined): Finding[] {
  if (!spec) {
    return [];
  }
  const findings: Finding[] = [];
  const calls = extractSuccessfulCalls(frames);

  if (spec.writeCounts) {
    for (const [tool, expected] of Object.entries(spec.writeCounts)) {
      const actual = calls.filter((call) => call.tool === tool).length;
      if (actual !== expected) {
        findings.push(
          createFinding(
            2,
            actual > expected ? "duplicate-write" : "outcome-write-count",
            `Tool ${tool} committed ${actual} time(s), expected ${expected}`,
            tool,
          ),
        );
      }
    }
  }

  if (spec.uniqueWrites) {
    for (const rule of spec.uniqueWrites) {
      const seen = new Map<string, number>();
      for (const call of calls) {
        if (call.tool !== rule.tool) {
          continue;
        }
        const keyValue = call.args[rule.key];
        if (keyValue === undefined) {
          findings.push(
            createFinding(
              2,
              "outcome-missing-write-key",
              `Tool ${rule.tool} committed without unique key ${rule.key}`,
              rule.tool,
            ),
          );
          continue;
        }
        const fingerprint = canonicalJson(keyValue);
        seen.set(fingerprint, (seen.get(fingerprint) ?? 0) + 1);
      }
      for (const [fingerprint, count] of seen) {
        if (count > 1) {
          findings.push(
            createFinding(
              2,
              "duplicate-write",
              `Tool ${rule.tool} committed ${count} times for ${rule.key}=${fingerprint}`,
              rule.tool,
            ),
          );
        }
      }
    }
  }

  if (spec.noDuplicateSideEffects) {
    const seen = new Map<string, number>();
    for (const call of calls) {
      const fingerprint = `${call.tool}:${canonicalJson(call.args)}`;
      seen.set(fingerprint, (seen.get(fingerprint) ?? 0) + 1);
    }
    for (const [fingerprint, count] of seen) {
      if (count > 1) {
        findings.push(
          createFinding(
            2,
            "duplicate-side-effect",
            `Side effect ${fingerprint} committed ${count} times`,
          ),
        );
      }
    }
  }

  if (spec.finalState) {
    const snapshot = lastSuccessful(calls, spec.finalState.tool);
    if (!snapshot) {
      findings.push(
        createFinding(
          2,
          "outcome-final-state",
          spec.finalState.tool
            ? `No successful ${spec.finalState.tool} result to read final state`
            : "No successful tool result to read final state",
        ),
      );
    } else {
      const laterWrite = lastRelevantWrite(calls, spec, snapshot);
      if (laterWrite && laterWrite.seq > snapshot.seq) {
        findings.push(
          createFinding(
            2,
            "outcome-stale-state",
            `Final state from ${snapshot.tool} is stale because ${laterWrite.tool} committed later`,
            spec.finalState.tool ?? snapshot.tool,
          ),
        );
      } else {
        const actual = readPath(snapshot.result, spec.finalState.path);
        if (canonicalJson(actual) !== canonicalJson(spec.finalState.equals)) {
          findings.push(
            createFinding(
              2,
              "outcome-final-state",
              `Final state mismatch: expected ${canonicalJson(spec.finalState.equals)}, got ${canonicalJson(actual)}`,
              spec.finalState.path ?? spec.finalState.tool,
            ),
          );
        }
      }
    }
  }

  return findings;
}
