import { describe, expect, it } from "vitest";
import { diffContracts } from "../../packages/traceproof/src/contract/diff.js";
import { checkStdoutPurity } from "../../packages/traceproof/src/contract/purity.js";
import { captureContractSnapshot } from "../../packages/traceproof/src/contract/snapshot.js";
import type { ContractSnapshot } from "../../packages/traceproof/src/types.js";
import { brokenServer, withTempDirAsync } from "./helpers.js";

function snapshot(
  partial: Partial<ContractSnapshot> & Pick<ContractSnapshot, "tools">,
): ContractSnapshot {
  return {
    schema: "traceproof.contract.v1",
    command: "demo",
    protocolVersion: "2024-11-05",
    stdoutPure: true,
    schemaBytes: 10,
    schemaTokens: 3,
    capturedAt: "2026-12-29T00:00:00.000Z",
    ...partial,
  };
}

describe("layer 1 contract", () => {
  it("rejects impure stdout banners", () => {
    const report = checkStdoutPurity('MCP ready\n{"jsonrpc":"2.0","id":1,"result":{}}\n');
    expect(report.pure).toBe(false);
    expect(report.findings[0]?.id).toBe("stdout-impure");
  });

  it("detects removed tools, new required args, narrowed enums, and nested schema breaks", () => {
    const baseline = snapshot({
      tools: [
        {
          name: "echo",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string" },
              mode: { type: "string", enum: ["plain", "upper"] },
              nested: {
                type: "object",
                properties: { id: { type: "string" } },
                additionalProperties: true,
              },
            },
            required: ["text"],
            additionalProperties: true,
          },
        },
        { name: "ping", inputSchema: { type: "object", properties: {} } },
      ],
    });
    const candidate = snapshot({
      tools: [
        {
          name: "echo",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string" },
              mode: { type: "string", enum: ["plain"] },
              nested: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
            },
            required: ["text", "confirm"],
            additionalProperties: false,
          },
        },
      ],
    });
    const findings = diffContracts(baseline, candidate);
    const ids = findings.map((finding) => finding.id);
    expect(ids).toContain("removed-tool");
    expect(ids).toContain("new-required-arg");
    expect(ids).toContain("narrowed-enum");
    expect(ids).toContain("nested-schema-changed");
  });

  it("fails closed when schema bytes exceed the budget", () => {
    const tools = [
      {
        name: "echo",
        inputSchema: { type: "object", description: "x".repeat(200) },
      },
    ];
    const findings = diffContracts(snapshot({ tools }), snapshot({ tools }), 32);
    expect(findings.some((finding) => finding.id === "schema-budget")).toBe(true);
  });

  it("snapshots a healthy stdio MCP server", async () => {
    await withTempDirAsync("traceproof-l1-", async () => {
      const previous = process.env["BROKEN_DEFECT"];
      process.env["BROKEN_DEFECT"] = "none";
      try {
        const { snapshot: captured, receipt } = await captureContractSnapshot(
          `node ${brokenServer}`,
        );
        expect(receipt.verdict).toBe("pass");
        expect(captured.stdoutPure).toBe(true);
        expect(captured.tools.map((tool) => tool.name).sort()).toEqual(["echo", "ping"]);
      } finally {
        process.env["BROKEN_DEFECT"] = previous ?? "none";
      }
    });
  });

  it("fails snapshot when the planted stdout banner is present", async () => {
    const previous = process.env["BROKEN_DEFECT"];
    process.env["BROKEN_DEFECT"] = "banner";
    try {
      const { receipt } = await captureContractSnapshot(`node ${brokenServer}`);
      expect(receipt.verdict).toBe("fail");
      expect(receipt.findings.some((finding) => finding.id === "stdout-impure")).toBe(true);
    } finally {
      process.env["BROKEN_DEFECT"] = previous ?? "none";
    }
  });
});
