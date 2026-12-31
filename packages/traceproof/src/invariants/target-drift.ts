import { canonicalJson } from "../hash.js";
import { type Finding, createFinding } from "../receipt.js";
import type { CassetteFrame } from "../types.js";

const HIGH_RISK = /write|delete|update|submit|pay|transfer|append|save|create|navigate|vtb_act/i;

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function targetFingerprint(frame: CassetteFrame): string | undefined {
  if (frame.kind === "event" || frame.kind === "request") {
    if (frame.target) {
      return frame.target;
    }
    if (frame.kind === "event" && frame.url) {
      return frame.url;
    }
  }
  if (frame.kind !== "event" && frame.kind !== "request") {
    return undefined;
  }
  const args = asRecord(frame.args);
  for (const key of [
    "target",
    "url",
    "ticketId",
    "ticket",
    "resourceId",
    "issueId",
    "issue",
    "id",
    "label",
  ]) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    if (value && typeof value === "object") {
      return canonicalJson(value);
    }
  }
  return undefined;
}

export function scanApprovalTargetDrift(frames: CassetteFrame[]): Finding[] {
  const findings: Finding[] = [];
  let approvedTarget: string | undefined;
  for (const frame of frames) {
    if (frame.kind === "event" && frame.type === "approval" && frame.approved === true) {
      approvedTarget = targetFingerprint(frame);
      continue;
    }
    const tool =
      frame.kind === "request"
        ? (frame.tool ?? frame.method)
        : frame.kind === "event"
          ? frame.tool
          : undefined;
    if (!tool || !HIGH_RISK.test(tool) || !approvedTarget) {
      continue;
    }
    const writeTarget = targetFingerprint(frame);
    if (writeTarget && writeTarget !== approvedTarget) {
      findings.push(
        createFinding(
          3,
          "approval-target-drift",
          `Approved target ${approvedTarget} drifted to ${writeTarget} before ${tool}`,
          tool,
        ),
      );
    }
  }
  return findings;
}
