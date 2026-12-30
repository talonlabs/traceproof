export function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function unwrapToolResult(result: unknown): unknown {
  const record = asRecord(result);
  const content = record["content"];
  if (Array.isArray(content) && content.length > 0) {
    const first = content[0];
    const item = asRecord(first);
    if (typeof item["text"] === "string") {
      const text = item["text"];
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    }
  }
  if ("structuredContent" in record) {
    return record["structuredContent"];
  }
  return result;
}

export function readPath(value: unknown, path: string | undefined): unknown {
  if (!path) {
    return value;
  }
  let current: unknown = value;
  for (const part of path.split(".").filter((item) => item.length > 0)) {
    if (Array.isArray(current) && /^\d+$/.test(part)) {
      current = current[Number(part)];
      continue;
    }
    const record = asRecord(current);
    if (!(part in record)) {
      return undefined;
    }
    current = record[part];
  }
  return current;
}

export function responseSucceeded(
  response: { result?: unknown; error?: unknown } | undefined,
): boolean {
  if (!response) {
    return false;
  }
  if (response.error !== undefined) {
    return false;
  }
  return response.result !== undefined;
}
