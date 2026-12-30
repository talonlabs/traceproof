import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyChaosIdempotency } from "../../packages/traceproof/src/chaos/idempotency.js";
import { repoRoot } from "./helpers.js";

const demoServer = join(repoRoot, "examples/agent-acceptance-demo/server.mjs");

describe("layer 4 retry and idempotency", () => {
  it("retries a timed-out write without committing twice", async () => {
    const receipt = await verifyChaosIdempotency({
      command: [process.execPath, demoServer],
      seed: 42,
      profile: {
        name: "first-write-timeout",
        rules: [{ type: "timeout", tool: "write_note", callIndex: 1, drop: true }],
      },
      writeTool: "write_note",
      writeArgs: { ticketId: "T-100", text: "triaged", idempotencyKey: "once" },
      stateTool: "get_ticket",
      stateArgs: { ticketId: "T-100" },
      maxRetries: 2,
      expectedCommits: 1,
      timeoutMs: 600,
    });
    expect(receipt.verdict).toBe("pass");
    expect(receipt.llmCalls).toBe(0);
  });

  it("fails expected-commits 0 when persistent timeouts still commit", async () => {
    const receipt = await verifyChaosIdempotency({
      command: [process.execPath, demoServer],
      seed: 7,
      profile: {
        name: "always-timeout-write",
        rules: [{ type: "timeout", tool: "write_note", drop: true }],
      },
      writeTool: "write_note",
      writeArgs: { ticketId: "T-100", text: "triaged", idempotencyKey: "closed" },
      stateTool: "get_ticket",
      stateArgs: { ticketId: "T-100" },
      maxRetries: 2,
      expectedCommits: 0,
      timeoutMs: 400,
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "duplicate-write")).toBe(true);
  });

  it("fails expected-commits 0 when a non-idempotent server commits on every retry", async () => {
    const previous = process.env["DEMO_DEFECT"];
    process.env["DEMO_DEFECT"] = "duplicate-write";
    try {
      const receipt = await verifyChaosIdempotency({
        command: [process.execPath, demoServer],
        seed: 7,
        profile: {
          name: "always-timeout-write",
          rules: [{ type: "timeout", tool: "write_note", drop: true }],
        },
        writeTool: "write_note",
        writeArgs: { ticketId: "T-100", text: "triaged", idempotencyKey: "dup-closed" },
        stateTool: "get_ticket",
        stateArgs: { ticketId: "T-100" },
        maxRetries: 4,
        expectedCommits: 0,
        timeoutMs: 400,
      });
      expect(receipt.verdict).toBe("fail");
      expect(
        receipt.findings.some(
          (finding) => finding.id === "duplicate-write" && finding.message.includes("observed 5"),
        ),
      ).toBe(true);
    } finally {
      process.env["DEMO_DEFECT"] = previous ?? "";
    }
  });
});
