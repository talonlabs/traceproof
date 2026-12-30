import { existsSync, readFileSync } from "node:fs";
import { FAULT_TYPES, type FaultProfile, type FaultRule, type FaultType } from "./types.js";

export const BUILTIN_PROFILES: Record<string, FaultProfile> = {
  none: { name: "none", rules: [] },
  timeout: {
    name: "timeout",
    rules: [{ type: "timeout", rate: 1, drop: true, delayMs: 0 }],
  },
  "rate-limit": {
    name: "rate-limit",
    rules: [{ type: "rate-limit", rate: 1 }],
  },
  "server-error": {
    name: "server-error",
    rules: [{ type: "server-error", rate: 1 }],
  },
  "malformed-json": {
    name: "malformed-json",
    rules: [{ type: "malformed-json", rate: 1 }],
  },
  latency: {
    name: "latency",
    rules: [{ type: "latency", rate: 1, minMs: 15, maxMs: 40 }],
  },
  "tool-drop": {
    name: "tool-drop",
    rules: [{ type: "tool-drop", rate: 1, tool: "ping" }],
  },
  flaky: {
    name: "flaky",
    rules: [
      { type: "timeout", rate: 0.1, drop: true, delayMs: 25 },
      { type: "rate-limit", rate: 0.1 },
      { type: "server-error", rate: 0.1 },
      { type: "malformed-json", rate: 0.05 },
      { type: "latency", rate: 0.25, minMs: 10, maxMs: 40 },
    ],
  },
};

function isFaultType(value: unknown): value is FaultType {
  return typeof value === "string" && (FAULT_TYPES as readonly string[]).includes(value);
}

function asFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function parseRule(value: unknown, index: number): FaultRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Fault rule ${index} must be an object`);
  }
  const record = value as Record<string, unknown>;
  if (!isFaultType(record["type"])) {
    throw new Error(`Fault rule ${index} has unknown type`);
  }
  const rule: FaultRule = { type: record["type"] };
  if (record["rate"] !== undefined) {
    const rate = asFiniteNumber(record["rate"], `Fault rule ${index} rate`);
    if (rate < 0 || rate > 1) {
      throw new Error(`Fault rule ${index} rate must be between 0 and 1`);
    }
    rule.rate = rate;
  }
  if (record["tool"] !== undefined) {
    if (typeof record["tool"] !== "string" || record["tool"].length === 0) {
      throw new Error(`Fault rule ${index} tool must be a non-empty string`);
    }
    rule.tool = record["tool"];
  }
  if (record["callIndex"] !== undefined) {
    const callIndex = asFiniteNumber(record["callIndex"], `Fault rule ${index} callIndex`);
    if (!Number.isInteger(callIndex) || callIndex < 1) {
      throw new Error(`Fault rule ${index} callIndex must be an integer >= 1`);
    }
    rule.callIndex = callIndex;
  }
  if (record["delayMs"] !== undefined) {
    const delayMs = asFiniteNumber(record["delayMs"], `Fault rule ${index} delayMs`);
    if (delayMs < 0) {
      throw new Error(`Fault rule ${index} delayMs must be >= 0`);
    }
    rule.delayMs = delayMs;
  }
  if (record["drop"] !== undefined) {
    if (typeof record["drop"] !== "boolean") {
      throw new Error(`Fault rule ${index} drop must be a boolean`);
    }
    rule.drop = record["drop"];
  }
  if (record["minMs"] !== undefined) {
    rule.minMs = asFiniteNumber(record["minMs"], `Fault rule ${index} minMs`);
  }
  if (record["maxMs"] !== undefined) {
    rule.maxMs = asFiniteNumber(record["maxMs"], `Fault rule ${index} maxMs`);
  }
  if (rule.type === "tool-drop" && !rule.tool) {
    throw new Error(`Fault rule ${index} tool-drop requires tool`);
  }
  return rule;
}

export function parseFaultProfile(value: unknown, fallbackName = "custom"): FaultProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Fault profile must be an object");
  }
  const record = value as Record<string, unknown>;
  const name =
    typeof record["name"] === "string" && record["name"].length > 0 ? record["name"] : fallbackName;
  const rulesValue = record["rules"];
  if (!Array.isArray(rulesValue)) {
    throw new Error("Fault profile rules must be an array");
  }
  return {
    name,
    rules: rulesValue.map((rule, index) => parseRule(rule, index)),
  };
}

export function loadFaultProfile(spec: string): FaultProfile {
  const trimmed = spec.trim();
  if (trimmed.length === 0) {
    throw new Error("Fault profile is empty");
  }
  const builtin = BUILTIN_PROFILES[trimmed];
  if (builtin) {
    return builtin;
  }
  if (trimmed.startsWith("{")) {
    return parseFaultProfile(JSON.parse(trimmed) as unknown);
  }
  if (existsSync(trimmed)) {
    return parseFaultProfile(JSON.parse(readFileSync(trimmed, "utf8")) as unknown, trimmed);
  }
  throw new Error(`Unknown fault profile: ${trimmed}`);
}

export function resolveFaultProfile(options: { faults?: string; profile?: string }): FaultProfile {
  if (options.faults && options.profile) {
    throw new Error("Use either --faults or --profile, not both");
  }
  if (options.faults) {
    return loadFaultProfile(options.faults);
  }
  if (options.profile) {
    return loadFaultProfile(options.profile);
  }
  return BUILTIN_PROFILES["none"] ?? { name: "none", rules: [] };
}
