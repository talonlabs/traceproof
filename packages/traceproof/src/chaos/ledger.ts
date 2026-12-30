import { writeFileSync } from "node:fs";
import { redactSecrets, redactValue } from "../cassette/redact.js";
import type { FaultDecision, LedgerEntry, LedgerFault, LedgerHeader } from "./types.js";

export function createLedgerHeader(seed: number, profile: string): LedgerHeader {
  return {
    kind: "header",
    schema: "traceproof.chaos-ledger.v1",
    seed,
    profile,
  };
}

export function ledgerFaultFromDecision(decision: FaultDecision): LedgerFault {
  const entry: LedgerFault = {
    kind: "fault",
    callIndex: decision.callIndex,
    method: decision.method,
    fault: decision.fault,
    seed: decision.seed,
  };
  if (decision.tool !== undefined) {
    entry.tool = decision.tool;
  }
  if (decision.delayMs !== undefined) {
    entry.delayMs = decision.delayMs;
  }
  if (decision.drop !== undefined) {
    entry.drop = decision.drop;
  }
  return entry;
}

export function serializeLedger(entries: LedgerEntry[]): string {
  const redacted = entries.map((entry) => redactValue(entry));
  const lines = redacted.map((entry) => JSON.stringify(entry));
  const text = `${lines.join("\n")}\n`;
  return redactSecrets(text).text;
}

export function writeLedger(path: string, entries: LedgerEntry[]): void {
  writeFileSync(path, serializeLedger(entries), "utf8");
}
