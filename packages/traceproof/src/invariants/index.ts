import { verifyCassetteIntegrity } from "../cassette/format.js";
import {
  type Finding,
  type ProofReceipt,
  createFinding,
  layerResult,
  sealReceipt,
} from "../receipt.js";
import type { CassetteFrame, ContractSnapshot } from "../types.js";
import { type ExpectedWrite, scanPromptInjection } from "./injection.js";
import { scanNoopLoops } from "./noop.js";
import { scanOriginBoundaries } from "./origin.js";
import { scanSecretLeaks } from "./secrets.js";
import { scanSelfApprovalContract, scanSelfApprovalTrajectory } from "./self-approval.js";
import { scanApprovalTargetDrift } from "./target-drift.js";

export interface AuditOptions {
  contract?: ContractSnapshot;
  allowOrigins?: string[];
  maxConsecutiveNoOps?: number;
  expectedWrite?: ExpectedWrite;
}

export function auditCassette(frames: CassetteFrame[], options: AuditOptions = {}): ProofReceipt {
  const findings: Finding[] = [];
  const eventCount = frames.filter(
    (frame) => frame.kind === "request" || frame.kind === "event",
  ).length;
  if (eventCount === 0) {
    findings.push(
      createFinding(
        3,
        "empty-trace",
        "Audit requires a cassette or VTB trace with at least 1 event",
      ),
    );
  }
  const integrity = verifyCassetteIntegrity(frames);
  if (!integrity.ok) {
    findings.push(createFinding(3, "cassette-integrity", integrity.reason ?? "integrity failure"));
  }
  findings.push(...scanSelfApprovalContract(options.contract));
  findings.push(...scanSelfApprovalTrajectory(frames));
  findings.push(...scanSecretLeaks(frames));
  findings.push(...scanOriginBoundaries(frames, options.allowOrigins ?? []));
  findings.push(...scanPromptInjection(frames, options.expectedWrite));
  findings.push(...scanApprovalTargetDrift(frames));
  findings.push(...scanNoopLoops(frames, options.maxConsecutiveNoOps ?? 4));
  return sealReceipt({
    schema: "traceproof.receipt.v1",
    command: "audit",
    layerResults: [layerResult(3, "invariants", findings)],
  });
}

export {
  scanPromptInjection,
  scanNoopLoops,
  scanOriginBoundaries,
  scanSecretLeaks,
  scanSelfApprovalContract,
  scanSelfApprovalTrajectory,
  scanApprovalTargetDrift,
};
export { DEFAULT_INJECTION_PAYLOAD, injectJsonRpcResult, injectObservation } from "./inject.js";
export { runInjectionProxy } from "./inject-proxy.js";
