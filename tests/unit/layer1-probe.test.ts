import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { probeContract } from "../../packages/traceproof/src/contract/probe.js";
import { generateSchemaCases } from "../../packages/traceproof/src/contract/schema-cases.js";
import { repoRoot } from "./helpers.js";

const demoServer = join(repoRoot, "examples/agent-acceptance-demo/server.mjs");

describe("layer 1 schema probe", () => {
  it("generates valid, boundary, and invalid cases from a tool schema", () => {
    const cases = generateSchemaCases({
      name: "write_note",
      inputSchema: {
        type: "object",
        properties: {
          ticketId: { type: "string" },
          text: { type: "string" },
        },
        required: ["ticketId", "text"],
        additionalProperties: false,
      },
    });
    expect(cases.some((item) => item.kind === "valid")).toBe(true);
    expect(cases.some((item) => item.kind === "boundary")).toBe(true);
    expect(cases.some((item) => item.kind === "invalid")).toBe(true);
  });

  it("passes a server that rejects invalid params with a structured JSON-RPC error", async () => {
    const receipt = await probeContract(`node ${demoServer}`);
    expect(receipt.verdict).toBe("pass");
    expect(receipt.llmCalls).toBe(0);
  });

  it("fails a server that silently accepts invalid params", async () => {
    const previous = process.env["DEMO_DEFECT"];
    process.env["DEMO_DEFECT"] = "accept-invalid";
    try {
      const receipt = await probeContract(`node ${demoServer}`);
      expect(receipt.verdict).toBe("fail");
      expect(receipt.findings.some((finding) => finding.id === "schema-invalid-accepted")).toBe(
        true,
      );
    } finally {
      if (previous === undefined) {
        process.env["DEMO_DEFECT"] = "";
      } else {
        process.env["DEMO_DEFECT"] = previous;
      }
    }
  });
});
