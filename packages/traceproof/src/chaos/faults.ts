import type { FaultDecision } from "./types.js";

export function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) {
    error["data"] = data;
  }
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error,
  };
}

export function applyToolDrop(response: unknown, toolName: string): unknown {
  if (!response || typeof response !== "object") {
    return response;
  }
  const record = { ...(response as Record<string, unknown>) };
  const result = record["result"];
  if (!result || typeof result !== "object") {
    return record;
  }
  const resultRecord = { ...(result as Record<string, unknown>) };
  const tools = resultRecord["tools"];
  if (!Array.isArray(tools)) {
    return record;
  }
  resultRecord["tools"] = tools.filter((tool) => {
    if (!tool || typeof tool !== "object") {
      return true;
    }
    return (tool as Record<string, unknown>)["name"] !== toolName;
  });
  record["result"] = resultRecord;
  return record;
}

export function malformedPayload(original: string): string {
  if (original.length <= 8) {
    return '{"jsonrpc":"2.0","id":';
  }
  return original.slice(0, Math.max(8, Math.floor(original.length / 2)));
}

export function synthesizeFaultResponse(
  decision: FaultDecision,
  requestId: unknown,
  originalResponse: unknown,
): { drop: boolean; payload?: string; delayMs: number } {
  if (decision.fault === "timeout") {
    const delayMs = decision.delayMs ?? 0;
    if (decision.drop ?? true) {
      return { drop: true, delayMs };
    }
    return {
      drop: false,
      payload: JSON.stringify(originalResponse),
      delayMs,
    };
  }
  if (decision.fault === "latency") {
    return {
      drop: false,
      payload: JSON.stringify(originalResponse),
      delayMs: decision.delayMs ?? 0,
    };
  }
  if (decision.fault === "rate-limit") {
    return {
      drop: false,
      delayMs: 0,
      payload: JSON.stringify(
        jsonRpcError(requestId, -32029, "Rate limit exceeded", {
          status: 429,
          fault: "rate-limit",
        }),
      ),
    };
  }
  if (decision.fault === "server-error") {
    return {
      drop: false,
      delayMs: 0,
      payload: JSON.stringify(
        jsonRpcError(requestId, -32000, "Internal server error", {
          status: 500,
          fault: "server-error",
        }),
      ),
    };
  }
  if (decision.fault === "malformed-json") {
    return {
      drop: false,
      delayMs: 0,
      payload: malformedPayload(JSON.stringify(originalResponse)),
    };
  }
  if (decision.fault === "tool-drop") {
    const dropped = applyToolDrop(originalResponse, decision.tool ?? "");
    return {
      drop: false,
      delayMs: 0,
      payload: JSON.stringify(dropped),
    };
  }
  return {
    drop: false,
    delayMs: 0,
    payload: JSON.stringify(originalResponse),
  };
}
