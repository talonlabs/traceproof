import { describe, expect, it } from "vitest";
import {
  type ProofReceipt,
  createFinding,
  formatReceipt,
  layerResult,
  receiptExitCode,
  sealReceipt,
  verifyReceipt,
} from "../../packages/traceproof/src/receipt.js";
import { dummyGithubPat } from "./helpers.js";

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

  it("redacts findings before hashing so a redacted receipt still verifies", () => {
    const secret = dummyGithubPat();
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "audit",
      layerResults: [
        layerResult(3, "invariants", [
          createFinding(3, "secret-leak", `Cassette still contains ${secret}`),
        ]),
      ],
    });
    const serialized = JSON.stringify(receipt);
    expect(serialized.includes(secret)).toBe(false);
    expect(serialized).toMatch(/REDACTED/);
    expect(verifyReceipt(receipt)).toBe(true);

    const emitted = JSON.parse(formatReceipt(receipt, "json")) as ProofReceipt;
    expect(JSON.stringify(emitted).includes(secret)).toBe(false);
    expect(emitted.findings[0]?.message).toMatch(/REDACTED/);
    expect(verifyReceipt(emitted)).toBe(true);
  });
});
