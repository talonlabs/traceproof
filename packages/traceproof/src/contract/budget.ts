export const DEFAULT_MAX_SCHEMA_BYTES = 24576;

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function estimateTokens(value: string): number {
  return Math.ceil(utf8Bytes(value) / 4);
}

export function schemaBudget(tools: unknown): { bytes: number; tokens: number } {
  const serialized = JSON.stringify(tools);
  return {
    bytes: utf8Bytes(serialized),
    tokens: estimateTokens(serialized),
  };
}
