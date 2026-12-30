import { writeFileSync } from "node:fs";
import { type ProofReceipt, createFinding, layerResult, sealReceipt } from "../receipt.js";
import type { ContractSnapshot, McpTool } from "../types.js";
import { DEFAULT_MAX_SCHEMA_BYTES, schemaBudget } from "./budget.js";
import { redactSchemaValue, scanSchemaSecrets } from "./schema-secrets.js";
import { handshakeAndListTools } from "./stdio.js";

function extractTools(payload: unknown): McpTool[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const result = (payload as { result?: { tools?: unknown } }).result;
  const tools = result?.tools;
  if (!Array.isArray(tools)) {
    return [];
  }
  return tools
    .filter((tool): tool is Record<string, unknown> => !!tool && typeof tool === "object")
    .map((tool) => {
      const mapped: McpTool = { name: String(tool["name"] ?? "") };
      if (typeof tool["description"] === "string") {
        mapped.description = tool["description"];
      }
      if ("inputSchema" in tool) {
        mapped.inputSchema = tool["inputSchema"];
      }
      return mapped;
    })
    .filter((tool) => tool.name.length > 0);
}

export async function captureContractSnapshot(
  command: string,
  maxSchemaBytes = DEFAULT_MAX_SCHEMA_BYTES,
): Promise<{ snapshot: ContractSnapshot; receipt: ProofReceipt }> {
  const findings = [];
  let handshake: Awaited<ReturnType<typeof handshakeAndListTools>>;
  try {
    handshake = await handshakeAndListTools(command);
  } catch (error) {
    findings.push(
      createFinding(1, "handshake-failed", error instanceof Error ? error.message : String(error)),
    );
    const snapshot: ContractSnapshot = {
      schema: "traceproof.contract.v1",
      command,
      protocolVersion: "unknown",
      stdoutPure: false,
      tools: [],
      schemaBytes: 0,
      schemaTokens: 0,
      capturedAt: new Date().toISOString(),
    };
    return {
      snapshot,
      receipt: sealReceipt({
        schema: "traceproof.receipt.v1",
        command: "contract snapshot",
        layerResults: [layerResult(1, "contract", findings)],
      }),
    };
  }

  findings.push(...handshake.purity.findings);
  const tools = extractTools(handshake.tools);
  if (tools.length === 0) {
    findings.push(createFinding(1, "tools-missing", "tools/list returned no tools"));
  }
  const budget = schemaBudget(tools);
  if (budget.bytes > maxSchemaBytes) {
    findings.push(
      createFinding(
        1,
        "schema-budget",
        `tools/list schema is ${budget.bytes} bytes, exceeding budget ${maxSchemaBytes}`,
      ),
    );
  }
  const initResult = handshake.initialize as { result?: { protocolVersion?: string } };
  const rawSnapshot: ContractSnapshot = {
    schema: "traceproof.contract.v1",
    command,
    protocolVersion: initResult.result?.protocolVersion ?? "2024-11-05",
    stdoutPure: handshake.purity.pure,
    tools,
    schemaBytes: budget.bytes,
    schemaTokens: budget.tokens,
    capturedAt: new Date().toISOString(),
  };
  const secretHits = scanSchemaSecrets(rawSnapshot.tools);
  if (secretHits.length > 0) {
    findings.push(
      createFinding(
        1,
        "secret-leak",
        `tools/list metadata contained secrets that were redacted before persistence (${secretHits
          .map((hit) => hit.category)
          .join(", ")})`,
      ),
    );
  }
  const snapshot = redactSchemaValue(rawSnapshot) as ContractSnapshot;
  return {
    snapshot,
    receipt: sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "contract snapshot",
      layerResults: [layerResult(1, "contract", findings)],
    }),
  };
}

export async function writeContractSnapshot(
  command: string,
  outPath: string,
  maxSchemaBytes = DEFAULT_MAX_SCHEMA_BYTES,
): Promise<ProofReceipt> {
  const { snapshot, receipt } = await captureContractSnapshot(command, maxSchemaBytes);
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  return receipt;
}
