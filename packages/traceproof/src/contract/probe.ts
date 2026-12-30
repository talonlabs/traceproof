import { type ProofReceipt, createFinding, layerResult, sealReceipt } from "../receipt.js";
import type { McpTool } from "../types.js";
import { checkStdoutPurity } from "./purity.js";
import { generateSchemaCases } from "./schema-cases.js";
import { spawnMcp } from "./stdio.js";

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

function isStructuredRpcError(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const record = message as Record<string, unknown>;
  if (record["jsonrpc"] !== "2.0") {
    return false;
  }
  const error = record["error"];
  if (!error || typeof error !== "object") {
    return false;
  }
  const body = error as Record<string, unknown>;
  return typeof body["code"] === "number" && typeof body["message"] === "string";
}

function isSuccessResult(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const record = message as Record<string, unknown>;
  return record["jsonrpc"] === "2.0" && "result" in record && !("error" in record);
}

export async function probeContract(command: string): Promise<ProofReceipt> {
  const findings = [];
  const session = spawnMcp(command);
  try {
    session.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "traceproof", version: "0.2.0" },
      },
    });
    await session.waitFor(1);
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    session.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listed = await session.waitFor(2);
    const tools = extractTools(listed);
    if (tools.length === 0) {
      findings.push(createFinding(1, "tools-missing", "tools/list returned no tools"));
    }
    let nextId = 10;
    for (const tool of tools) {
      for (const schemaCase of generateSchemaCases(tool)) {
        if (session.child.exitCode !== null) {
          findings.push(
            createFinding(
              1,
              "schema-server-crash",
              `MCP server exited before ${schemaCase.kind} case ${schemaCase.name} on ${tool.name}`,
              tool.name,
            ),
          );
          break;
        }
        const id = nextId;
        nextId += 1;
        session.send({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: tool.name, arguments: schemaCase.args },
        });
        let response: unknown;
        try {
          response = await session.waitFor(id, 4000);
        } catch (error) {
          findings.push(
            createFinding(
              1,
              "schema-server-crash",
              `MCP server crashed or hung on ${schemaCase.kind} ${tool.name}/${schemaCase.name}: ${
                error instanceof Error ? error.message : String(error)
              }`,
              tool.name,
            ),
          );
          continue;
        }
        if (schemaCase.kind === "invalid") {
          if (!isStructuredRpcError(response)) {
            findings.push(
              createFinding(
                1,
                isSuccessResult(response)
                  ? "schema-invalid-accepted"
                  : "schema-invalid-unstructured",
                `Invalid args for ${tool.name}/${schemaCase.name} did not return a structured JSON-RPC error`,
                tool.name,
              ),
            );
          }
          continue;
        }
        if (schemaCase.kind === "valid" && !isSuccessResult(response)) {
          findings.push(
            createFinding(
              1,
              "schema-valid-rejected",
              `Valid args for ${tool.name} were rejected`,
              tool.name,
            ),
          );
        }
        if (
          schemaCase.kind === "boundary" &&
          !isSuccessResult(response) &&
          !isStructuredRpcError(response)
        ) {
          findings.push(
            createFinding(
              1,
              "schema-boundary-unstructured",
              `Boundary args for ${tool.name} neither succeeded nor returned a structured JSON-RPC error`,
              tool.name,
            ),
          );
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  } catch (error) {
    findings.push(
      createFinding(1, "handshake-failed", error instanceof Error ? error.message : String(error)),
    );
  } finally {
    await session.close();
  }

  const purity = checkStdoutPurity(session.stdout);
  findings.push(...purity.findings);
  if (session.child.exitCode !== null && session.child.exitCode !== 0) {
    findings.push(
      createFinding(
        1,
        "schema-server-crash",
        `MCP server exited with code ${session.child.exitCode} during schema probe`,
      ),
    );
  }
  return sealReceipt({
    schema: "traceproof.receipt.v1",
    command: "contract probe",
    layerResults: [layerResult(1, "schema-probe", findings)],
  });
}
