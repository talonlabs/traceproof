import { redactValue } from "./cassette/redact.js";
import {
  formatGithubSummary,
  formatJunit,
  formatMarkdownReport,
  sanitizeReceipt,
} from "./ci-format.js";
import { canonicalJson, sha256Hex } from "./hash.js";

export type Verdict = "pass" | "fail";

export interface Finding {
  id: string;
  layer: 1 | 2 | 3 | 4;
  severity: "error" | "warning";
  message: string;
  path?: string;
}

export interface LayerResult {
  layer: 1 | 2 | 3 | 4;
  name: string;
  verdict: Verdict;
  findings: Finding[];
}

export interface ProofReceipt {
  schema: "traceproof.receipt.v1";
  verdict: Verdict;
  llmCalls: 0;
  command: string;
  layerResults: LayerResult[];
  findings: Finding[];
  trajectory?: string[];
  receiptSha256: string;
}

export function createFinding(
  layer: Finding["layer"],
  id: string,
  message: string,
  path?: string,
): Finding {
  const finding: Finding = {
    id,
    layer,
    severity: "error",
    message,
  };
  if (path !== undefined) {
    finding.path = path;
  }
  return finding;
}

export function layerResult(
  layer: LayerResult["layer"],
  name: string,
  findings: Finding[],
): LayerResult {
  return {
    layer,
    name,
    verdict: findings.length === 0 ? "pass" : "fail",
    findings,
  };
}

export function sealReceipt(
  input: Omit<ProofReceipt, "receiptSha256" | "verdict" | "findings" | "llmCalls"> & {
    findings?: Finding[];
    trajectory?: string[];
  },
): ProofReceipt {
  const findings = input.findings ?? input.layerResults.flatMap((layer) => layer.findings);
  const verdict: Verdict =
    findings.length === 0 && input.layerResults.every((layer) => layer.verdict === "pass")
      ? "pass"
      : "fail";
  const unsigned: Omit<ProofReceipt, "receiptSha256"> = {
    schema: "traceproof.receipt.v1",
    verdict,
    llmCalls: 0,
    command: input.command,
    layerResults: input.layerResults,
    findings,
  };
  if (input.trajectory !== undefined) {
    unsigned.trajectory = input.trajectory;
  }
  // Redact findings and other receipt details before hashing so emitted JSON
  // receipts still verify after secret-like strings are replaced.
  const safeUnsigned = redactValue(unsigned) as Omit<ProofReceipt, "receiptSha256">;
  return {
    ...safeUnsigned,
    receiptSha256: sha256Hex(canonicalJson(safeUnsigned)),
  };
}

export function verifyReceipt(receipt: ProofReceipt): boolean {
  const { receiptSha256, ...unsigned } = receipt;
  return sha256Hex(canonicalJson(unsigned)) === receiptSha256;
}

export function receiptExitCode(receipt: ProofReceipt): number {
  return receipt.verdict === "pass" && verifyReceipt(receipt) ? 0 : 1;
}

export type ReceiptFormat = "json" | "text" | "junit" | "github-summary" | "markdown";

export function formatReceipt(receipt: ProofReceipt, format: ReceiptFormat): string {
  const safe = sanitizeReceipt(receipt);
  if (format === "json") {
    return `${JSON.stringify(safe, null, 2)}\n`;
  }
  if (format === "junit") {
    return formatJunit(safe);
  }
  if (format === "github-summary") {
    return formatGithubSummary(safe);
  }
  if (format === "markdown") {
    return formatMarkdownReport(safe);
  }
  const lines = [
    `TraceProof receipt ${safe.verdict.toUpperCase()}`,
    `command: ${safe.command}`,
    `llmCalls: ${safe.llmCalls}`,
    `sha256: ${safe.receiptSha256}`,
  ];
  for (const layer of safe.layerResults) {
    lines.push(`layer ${layer.layer} ${layer.name}: ${layer.verdict}`);
  }
  for (const finding of safe.findings) {
    lines.push(`- [${finding.id}] ${finding.message}`);
  }
  return `${lines.join("\n")}\n`;
}
