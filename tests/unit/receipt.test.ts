import { describe, expect, it } from "vitest";
import {
  createFinding,
  layerResult,
  receiptExitCode,
  sealReceipt,
  verifyReceipt,
} from "../../packages/traceproof/src/receipt.js";

describe("proof receipt", () => {
  it("seals a passing receipt with llmCalls 0 and exit 0", () => {
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "audit",
      layerResults: [layerResult(3, "invariants", [])],
    });
    expect(receipt.verdict).toBe("pass");
    expect(receipt.llmCalls).toBe(0);
    expect(verifyReceipt(receipt)).toBe(true);
    expect(receiptExitCode(receipt)).toBe(0);
  });

  it("fails closed when findings exist or the hash is tampered", () => {
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "audit",
      layerResults: [layerResult(3, "invariants", [createFinding(3, "x", "boom")])],
    });
    expect(receipt.verdict).toBe("fail");
    expect(receiptExitCode(receipt)).toBe(1);
    const tampered = { ...receipt, verdict: "pass" as const };
    expect(verifyReceipt(tampered)).toBe(false);
    expect(receiptExitCode(tampered)).toBe(1);
  });
});
