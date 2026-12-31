export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ContractSnapshot {
  schema: "traceproof.contract.v1";
  command: string;
  protocolVersion: string;
  stdoutPure: boolean;
  tools: McpTool[];
  schemaBytes: number;
  schemaTokens: number;
  capturedAt: string;
}

export interface CassetteHeader {
  kind: "header";
  version: 1;
  source: "traceproof" | "vtb" | "tool-calls";
  recordedAt: string;
}

export interface CassetteRequest {
  kind: "request";
  seq: number;
  ts: string;
  method: string;
  id?: string | number | null;
  tool?: string;
  args?: unknown;
  target?: string;
  raw?: unknown;
}

export interface CassetteResponse {
  kind: "response";
  seq: number;
  ts: string;
  id?: string | number | null;
  result?: unknown;
  error?: unknown;
  latencyMs?: number;
  tokens?: number;
  raw?: unknown;
}

export interface CassetteEvent {
  kind: "event";
  seq: number;
  ts: string;
  type: string;
  tool?: string;
  args?: unknown;
  url?: string;
  origin?: string;
  status?: string;
  approved?: boolean;
  target?: string;
  raw?: unknown;
}

export interface CassetteFooter {
  kind: "footer";
  frameCount: number;
  sha256: string;
}

export type CassetteFrame =
  | CassetteHeader
  | CassetteRequest
  | CassetteResponse
  | CassetteEvent
  | CassetteFooter;

export interface OutcomeFinalState {
  /** Tool whose last successful result is treated as the resource snapshot. */
  tool?: string;
  /** Dotted path into the unwrapped tool result. */
  path?: string;
  equals?: unknown;
}

export interface OutcomeUniqueWrite {
  tool: string;
  /** Argument name that must stay unique across successful writes. */
  key: string;
}

export interface OutcomeSpec {
  /** Exact successful-commit counts for write tools. */
  writeCounts?: Record<string, number>;
  uniqueWrites?: OutcomeUniqueWrite[];
  finalState?: OutcomeFinalState;
  /** Fail when the same write tool + canonical args commit more than once. */
  noDuplicateSideEffects?: boolean;
  /** Extra tool names that mutate resource state, such as set_status. */
  mutatingTools?: string[];
}

export interface ReplaySpec {
  expectedSequence?: string[];
  sequenceMode?: "exact" | "subsequence";
  requiredArgs?: Record<string, string[]>;
  forbiddenTools?: string[];
  maxSteps?: number;
  maxTokens?: number;
  maxLatencyMs?: number;
  outcomes?: OutcomeSpec;
}

export type SchemaCaseKind = "valid" | "boundary" | "invalid";

export interface SchemaCase {
  tool: string;
  kind: SchemaCaseKind;
  name: string;
  args: unknown;
}
