import { readFileSync, writeFileSync } from "node:fs";
import { checkStdoutPurity } from "../contract/purity.js";
import { spawnMcp } from "../contract/stdio.js";
import { type ProofReceipt, createFinding, layerResult, sealReceipt } from "../receipt.js";
import type { CassetteFrame, CassetteRequest, CassetteResponse } from "../types.js";
import { makeHeader, sealCassette, serializeCassette } from "./format.js";
import { redactValue, scanSecrets } from "./redact.js";

function toolFromRequest(message: Record<string, unknown>): { tool?: string; args?: unknown } {
  if (message["method"] !== "tools/call") {
    if (typeof message["method"] === "string") {
      return { tool: message["method"] };
    }
    return {};
  }
  const params = message["params"];
  if (!params || typeof params !== "object") {
    return {};
  }
  const record = params as Record<string, unknown>;
  const extracted: { tool?: string; args?: unknown } = {};
  if (typeof record["name"] === "string") {
    extracted.tool = record["name"];
  }
  if ("arguments" in record) {
    extracted.args = record["arguments"];
  }
  return extracted;
}

export async function recordCassette(options: {
  command: string;
  requestsPath: string;
  outPath: string;
}): Promise<ProofReceipt> {
  const findings = [];
  const raw = readFileSync(options.requestsPath, "utf8");
  const requests = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

  const session = spawnMcp(options.command);
  const frames: CassetteFrame[] = [makeHeader("traceproof")];
  let seq = 1;
  try {
    for (const request of requests) {
      const started = Date.now();
      session.send(request);
      const redactedRequest = redactValue(request) as Record<string, unknown>;
      const extracted = toolFromRequest(redactedRequest);
      const frame: CassetteRequest = {
        kind: "request",
        seq,
        ts: new Date().toISOString(),
        method: String(redactedRequest["method"] ?? ""),
        raw: redactedRequest,
      };
      if ("id" in redactedRequest) {
        frame.id = redactedRequest["id"] as string | number | null;
      }
      if (extracted.tool) {
        frame.tool = extracted.tool;
      }
      if (extracted.args !== undefined) {
        frame.args = extracted.args;
      }
      frames.push(frame);

      if (request["id"] !== undefined && request["id"] !== null) {
        const response = (await session.waitFor(request["id"] as string | number)) as Record<
          string,
          unknown
        >;
        const redactedResponse = redactValue(response) as Record<string, unknown>;
        const latencyMs = Date.now() - started;
        const serialized = JSON.stringify(redactedResponse);
        const responseFrame: CassetteResponse = {
          kind: "response",
          seq,
          ts: new Date().toISOString(),
          id: request["id"] as string | number | null,
          latencyMs,
          tokens: Math.ceil(Buffer.byteLength(serialized, "utf8") / 4),
          raw: redactedResponse,
        };
        if ("result" in redactedResponse) {
          responseFrame.result = redactedResponse["result"];
        }
        if ("error" in redactedResponse) {
          responseFrame.error = redactedResponse["error"];
        }
        frames.push(responseFrame);
      }
      seq += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  } catch (error) {
    findings.push(
      createFinding(2, "record-failed", error instanceof Error ? error.message : String(error)),
    );
  } finally {
    await session.close();
  }

  const purity = checkStdoutPurity(session.stdout);
  findings.push(...purity.findings.map((finding) => ({ ...finding, layer: 2 as const })));
  const liveHits = scanSecrets(session.stdout);
  if (liveHits.length > 0) {
    findings.push(
      createFinding(
        2,
        "secret-leak",
        `Live MCP stdout contained secrets that were redacted before disk write (${liveHits
          .map((hit) => hit.category)
          .join(", ")})`,
      ),
    );
  }

  const sealed = sealCassette(frames);
  const serialized = serializeCassette(sealed);
  const redactedFile = redactValue(serialized);
  writeFileSync(
    options.outPath,
    typeof redactedFile === "string" ? redactedFile : serialized,
    "utf8",
  );

  return sealReceipt({
    schema: "traceproof.receipt.v1",
    command: "record",
    layerResults: [layerResult(2, "record", findings)],
  });
}
