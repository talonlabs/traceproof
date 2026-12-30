import { type RandomFn, createSeededRng, randomInt } from "./prng.js";
import type { FaultDecision, FaultProfile, FaultRule } from "./types.js";

export interface EligibleCall {
  callIndex: number;
  method: string;
  tool?: string;
}

function ruleTargets(rule: FaultRule, call: EligibleCall): boolean {
  if (rule.type === "tool-drop") {
    if (call.method !== "tools/list") {
      return false;
    }
  } else if (rule.tool !== undefined) {
    if (call.method !== "tools/call" || call.tool !== rule.tool) {
      return false;
    }
  }
  if (rule.callIndex !== undefined && rule.callIndex !== call.callIndex) {
    return false;
  }
  return call.method === "tools/call" || call.method === "tools/list";
}

function latencyBounds(rule: FaultRule): { minMs: number; maxMs: number } {
  const minMs = rule.minMs ?? rule.delayMs ?? 10;
  const maxMs = rule.maxMs ?? rule.delayMs ?? minMs;
  return { minMs, maxMs: Math.max(minMs, maxMs) };
}

export class ChaosEngine {
  readonly seed: number;
  readonly profile: FaultProfile;
  private readonly rng: RandomFn;
  private callIndex = 0;

  constructor(seed: number, profile: FaultProfile) {
    this.seed = seed;
    this.profile = profile;
    this.rng = createSeededRng(seed);
  }

  nextCallIndex(): number {
    this.callIndex += 1;
    return this.callIndex;
  }

  decide(call: EligibleCall): FaultDecision | undefined {
    for (const [ruleIndex, rule] of this.profile.rules.entries()) {
      if (!ruleTargets(rule, call)) {
        continue;
      }
      const rate = rule.rate ?? 1;
      const sample = this.rng();
      if (sample >= rate) {
        continue;
      }
      const decision: FaultDecision = {
        callIndex: call.callIndex,
        method: call.method,
        fault: rule.type,
        seed: this.seed,
        ruleIndex,
      };
      if (call.tool !== undefined) {
        decision.tool = call.tool;
      } else if (rule.tool !== undefined) {
        decision.tool = rule.tool;
      }
      if (rule.type === "latency") {
        const bounds = latencyBounds(rule);
        decision.delayMs = randomInt(this.rng, bounds.minMs, bounds.maxMs);
      }
      if (rule.type === "timeout") {
        decision.drop = rule.drop ?? true;
        decision.delayMs = rule.delayMs ?? 0;
      }
      return decision;
    }
    return undefined;
  }
}

export function isEligibleMethod(method: string): boolean {
  return method === "tools/call" || method === "tools/list";
}

export function toolFromRequest(message: Record<string, unknown>): string | undefined {
  if (message["method"] !== "tools/call") {
    return undefined;
  }
  const params = message["params"];
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const name = (params as Record<string, unknown>)["name"];
  return typeof name === "string" ? name : undefined;
}
