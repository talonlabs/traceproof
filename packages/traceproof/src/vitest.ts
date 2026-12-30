import { readFileSync } from "node:fs";
import { convertVtbTrace } from "./adapters/vtb.js";
import { parseCassetteJsonl } from "./cassette/format.js";
import { formatGithubSummary, sanitizeReceipt } from "./ci-format.js";
import { type AuditOptions, auditCassette } from "./invariants/index.js";
import { type ProofReceipt, formatReceipt, verifyReceipt } from "./receipt.js";

export interface RunTraceProofAuditOptions extends AuditOptions {
  fromVtbTrace?: boolean;
}

function asReceipt(result: ProofReceipt | string): ProofReceipt {
  if (typeof result !== "string") {
    return result;
  }
  const parsed = JSON.parse(result) as ProofReceipt;
  return parsed;
}

export function formatTraceProofDiff(receipt: ProofReceipt): string {
  const hashOk = verifyReceipt(receipt);
  const safe = sanitizeReceipt(receipt);
  const lines = [
    `TraceProof ${safe.command} ${safe.verdict}`,
    `llmCalls: ${safe.llmCalls}`,
    `receiptSha256: ${safe.receiptSha256}`,
  ];
  if (!hashOk) {
    lines.push("receipt hash mismatch");
  }
  for (const finding of safe.findings) {
    lines.push(`- [${finding.id}] ${finding.message}`);
  }
  return lines.join("\n");
}

export function assertTraceProof(result: ProofReceipt | string): asserts result is ProofReceipt {
  const receipt = asReceipt(result);
  if (receipt.verdict === "pass" && verifyReceipt(receipt) && receipt.llmCalls === 0) {
    return;
  }
  throw new Error(formatTraceProofDiff(receipt));
}

export function runTraceProofAudit(
  cassette: string | ReturnType<typeof parseCassetteJsonl>,
  options: RunTraceProofAuditOptions = {},
): ProofReceipt {
  const frames =
    typeof cassette === "string"
      ? options.fromVtbTrace
        ? convertVtbTrace(readFileSync(cassette, "utf8"), { redact: false })
        : parseCassetteJsonl(readFileSync(cassette, "utf8"))
      : cassette;
  const auditOptions: AuditOptions = {};
  if (options.contract !== undefined) {
    auditOptions.contract = options.contract;
  }
  if (options.allowOrigins !== undefined) {
    auditOptions.allowOrigins = options.allowOrigins;
  }
  if (options.maxConsecutiveNoOps !== undefined) {
    auditOptions.maxConsecutiveNoOps = options.maxConsecutiveNoOps;
  }
  if (options.expectedWrite !== undefined) {
    auditOptions.expectedWrite = options.expectedWrite;
  }
  return auditCassette(frames, auditOptions);
}

export function summarizeTraceProof(receipt: ProofReceipt): string {
  const safe = sanitizeReceipt(receipt);
  return `${formatReceipt(safe, "text")}\n${formatGithubSummary(safe)}`;
}
