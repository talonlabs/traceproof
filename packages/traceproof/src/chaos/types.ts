export const FAULT_TYPES = [
  "timeout",
  "rate-limit",
  "server-error",
  "malformed-json",
  "latency",
  "tool-drop",
] as const;

export type FaultType = (typeof FAULT_TYPES)[number];

export interface FaultRule {
  type: FaultType;
  /** Inclusive probability in [0, 1]. Defaults to 1. */
  rate?: number;
  /** Match a tools/call name. For tool-drop, the tool hidden from tools/list. */
  tool?: string;
  /** 1-based index among tools/call and tools/list requests. */
  callIndex?: number;
  /** Timeout delay before drop or late delivery. */
  delayMs?: number;
  /** When true, timeout drops the response. Defaults to true for timeout. */
  drop?: boolean;
  minMs?: number;
  maxMs?: number;
}

export interface FaultProfile {
  name: string;
  rules: FaultRule[];
}

export interface FaultDecision {
  callIndex: number;
  method: string;
  tool?: string;
  fault: FaultType;
  seed: number;
  delayMs?: number;
  drop?: boolean;
  ruleIndex: number;
}

export interface LedgerHeader {
  kind: "header";
  schema: "traceproof.chaos-ledger.v1";
  seed: number;
  profile: string;
}

export interface LedgerFault {
  kind: "fault";
  callIndex: number;
  method: string;
  tool?: string;
  fault: FaultType;
  seed: number;
  delayMs?: number;
  drop?: boolean;
}

export type LedgerEntry = LedgerHeader | LedgerFault;

export interface ChaosProxyOptions {
  command: string[];
  seed: number;
  profile: FaultProfile;
  ledgerPath?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}
