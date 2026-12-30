export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcSuccess
  | JsonRpcError
  | Record<string, unknown>;

export function isJsonRpcMessage(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record["jsonrpc"] !== "2.0") {
    return false;
  }
  const hasMethod = typeof record["method"] === "string";
  const hasResult = "result" in record;
  const hasError = "error" in record;
  return hasMethod || hasResult || hasError;
}

export function parseJsonRpcLine(
  line: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    const value = JSON.parse(line) as unknown;
    if (!isJsonRpcMessage(value)) {
      return { ok: false, error: "stdout line is JSON but not JSON-RPC 2.0" };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, error: "stdout line is not valid JSON" };
  }
}
