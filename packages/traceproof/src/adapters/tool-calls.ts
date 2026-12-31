import { makeHeader, sealCassette } from "../cassette/format.js";
import { isSensitiveKey, redactSecrets, redactValue } from "../cassette/redact.js";
import type { CassetteEvent, CassetteFrame, CassetteRequest, CassetteResponse } from "../types.js";

export type ToolCallFormat = "auto" | "generic" | "openai" | "anthropic";
export type DetectedToolCallFormat = Exclude<ToolCallFormat, "auto">;

export interface GenericToolCallEntry {
  tool?: string;
  toolName?: string;
  name?: string;
  args?: unknown;
  input?: unknown;
  arguments?: unknown;
  result?: unknown;
  output?: unknown;
  error?: unknown;
  ts?: string;
  approval?: boolean | { approved?: boolean; target?: string; reason?: string; status?: string };
  origin?: string;
  url?: string;
  target?: string;
  reason?: string;
  status?: string;
  [key: string]: unknown;
}

export interface NormalizedToolCall {
  id?: string;
  tool: string;
  args: unknown;
  result?: unknown;
  error?: unknown;
  ts?: string;
  origin?: string;
  url?: string;
  target?: string;
  approval?: boolean;
  reason?: string;
  status?: string;
  raw: unknown;
}

const PII_PATTERNS: Array<{ category: string; re: RegExp }> = [
  { category: "email", re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi },
  { category: "phone", re: /(?:\+\d{1,3}[-.\s])\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g },
  { category: "phone", re: /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g },
  { category: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { category: "cn-id", re: /\b\d{17}[\dXx]\b/g },
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function originOf(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    return new URL(value).origin;
  } catch {
    return value.startsWith("http://") || value.startsWith("https://") ? undefined : value;
  }
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if (
    !(trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) &&
    trimmed !== "true" &&
    trimmed !== "false" &&
    trimmed !== "null"
  ) {
    return value;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function textFromContent(value: unknown): unknown {
  if (typeof value === "string") {
    return parseMaybeJson(value);
  }
  if (Array.isArray(value)) {
    const texts = value
      .map((item) => {
        const record = asRecord(item);
        if (record && typeof record["text"] === "string") {
          return record["text"];
        }
        return undefined;
      })
      .filter((item): item is string => typeof item === "string");
    if (texts.length === 1) {
      return parseMaybeJson(texts[0]);
    }
    if (texts.length > 1) {
      return parseMaybeJson(texts.join("\n"));
    }
  }
  return value;
}

function redactPiiString(value: string): string {
  let text = value;
  for (const rule of PII_PATTERNS) {
    text = text.replace(rule.re, `[REDACTED:${rule.category}]`);
  }
  return text;
}

function parseJsonContainer(value: string): unknown | undefined {
  const trimmed = value.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function redactPiiValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactPiiString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPiiValue(item));
  }
  const record = asRecord(value);
  if (record) {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(record)) {
      output[redactPiiString(key)] = redactPiiValue(nested);
    }
    return output;
  }
  return value;
}

function redactTraceValue(value: unknown): unknown {
  if (typeof value === "string") {
    const parsed = parseJsonContainer(value);
    if (parsed !== undefined) {
      return JSON.stringify(redactTraceValue(parsed));
    }
    return redactPiiString(redactSecrets(value).text);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactTraceValue(item));
  }
  const record = asRecord(value);
  if (record) {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(record)) {
      const redactedKey = redactPiiString(redactSecrets(key).text);
      if (isSensitiveKey(key)) {
        output[redactedKey] = "[REDACTED]";
        continue;
      }
      output[redactedKey] = redactTraceValue(nested);
    }
    return output;
  }
  return redactPiiValue(redactValue(value));
}

function argsWithTarget(args: unknown, target: string | undefined): unknown {
  if (!target) {
    return args;
  }
  const record = asRecord(args);
  if (!record) {
    return { target };
  }
  if (typeof record["target"] === "string" && record["target"].length > 0) {
    return record;
  }
  return { ...record, target };
}

function parseJsonl(text: string): unknown[] {
  const records: unknown[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line.length === 0) {
      continue;
    }
    try {
      records.push(JSON.parse(line) as unknown);
    } catch {
      throw new Error(`Tool-call trace line ${index + 1} is not valid JSON`);
    }
  }
  return records;
}

function expandDocument(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => expandDocument(item));
  }
  const record = asRecord(value);
  if (!record) {
    return [value];
  }
  for (const key of ["messages", "output", "events", "trace", "items", "steps"]) {
    const nested = record[key];
    if (Array.isArray(nested)) {
      return nested.flatMap((item) => expandDocument(item));
    }
  }
  return [record];
}

export function parseToolCallDocument(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return expandDocument(JSON.parse(trimmed) as unknown);
    } catch {
      return parseJsonl(text);
    }
  }
  return parseJsonl(text);
}

function contentBlocks(record: Record<string, unknown>): Record<string, unknown>[] {
  const content = record["content"];
  if (!Array.isArray(content)) {
    return [];
  }
  return content
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== undefined);
}

function looksOpenAi(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) {
    return false;
  }
  if (Array.isArray(record["tool_calls"])) {
    return true;
  }
  if (record["role"] === "tool" || record["role"] === "assistant") {
    if (Array.isArray(record["tool_calls"]) || record["role"] === "tool") {
      return true;
    }
  }
  const type = record["type"];
  if (type === "function_call" || type === "function_call_output") {
    return true;
  }
  return false;
}

function looksAnthropic(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) {
    return false;
  }
  return contentBlocks(record).some(
    (block) => block["type"] === "tool_use" || block["type"] === "tool_result",
  );
}

function looksGeneric(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) {
    return false;
  }
  return (
    typeof record["tool"] === "string" ||
    typeof record["toolName"] === "string" ||
    record["approval"] !== undefined ||
    record["type"] === "approval" ||
    record["type"] === "tool-call" ||
    record["type"] === "tool-result"
  );
}

export function detectToolCallFormat(text: string): DetectedToolCallFormat {
  const records = parseToolCallDocument(text);
  if (records.some((record) => looksOpenAi(record))) {
    return "openai";
  }
  if (records.some((record) => looksAnthropic(record))) {
    return "anthropic";
  }
  if (records.some((record) => looksGeneric(record))) {
    return "generic";
  }
  return "generic";
}

function readApproval(record: Record<string, unknown>): NormalizedToolCall | undefined {
  const approval = record["approval"];
  const type = record["type"];
  const toolName =
    (typeof record["tool"] === "string" && record["tool"]) ||
    (typeof record["toolName"] === "string" && record["toolName"]) ||
    (typeof record["name"] === "string" && record["name"]) ||
    undefined;
  const approvalObject = asRecord(approval);
  const isApproval =
    approval === true ||
    approvalObject !== undefined ||
    type === "approval" ||
    toolName === "operator_approval";
  if (!isApproval) {
    return undefined;
  }
  const approved =
    approval === true ||
    approvalObject?.["approved"] === true ||
    record["approved"] === true ||
    record["status"] === "approved" ||
    approvalObject?.["status"] === "approved";
  const target =
    (typeof record["target"] === "string" && record["target"]) ||
    (typeof approvalObject?.["target"] === "string" && approvalObject["target"]) ||
    undefined;
  const reason =
    (typeof record["reason"] === "string" && record["reason"]) ||
    (typeof approvalObject?.["reason"] === "string" && approvalObject["reason"]) ||
    undefined;
  const call: NormalizedToolCall = {
    tool: "operator_approval",
    args: {
      target,
      reason,
      status: approved ? "approved" : "rejected",
    },
    approval: approved,
    raw: record,
  };
  if (typeof record["ts"] === "string") {
    call.ts = record["ts"];
  }
  if (typeof record["origin"] === "string") {
    call.origin = record["origin"];
  }
  if (typeof record["url"] === "string") {
    call.url = record["url"];
  }
  if (target) {
    call.target = target;
  }
  if (reason) {
    call.reason = reason;
  }
  call.status = approved ? "approved" : "rejected";
  return call;
}

function genericCall(record: Record<string, unknown>): NormalizedToolCall | undefined {
  const approval = readApproval(record);
  if (approval) {
    return approval;
  }
  const tool =
    (typeof record["tool"] === "string" && record["tool"]) ||
    (typeof record["toolName"] === "string" && record["toolName"]) ||
    (typeof record["name"] === "string" &&
    (record["type"] === "tool-call" ||
      record["type"] === "tool-result" ||
      record["args"] !== undefined)
      ? record["name"]
      : undefined);
  if (!tool) {
    return undefined;
  }
  const args = parseMaybeJson(record["args"] ?? record["input"] ?? record["arguments"] ?? {});
  const result = textFromContent(record["result"] ?? record["output"]);
  const call: NormalizedToolCall = {
    tool,
    args,
    raw: record,
  };
  if (result !== undefined) {
    call.result = result;
  }
  if (record["error"] !== undefined) {
    call.error = record["error"];
  }
  if (typeof record["ts"] === "string") {
    call.ts = record["ts"];
  }
  if (typeof record["origin"] === "string") {
    call.origin = record["origin"];
  }
  if (typeof record["url"] === "string") {
    call.url = record["url"];
  }
  if (typeof record["target"] === "string") {
    call.target = record["target"];
  }
  if (typeof record["id"] === "string") {
    call.id = record["id"];
  } else if (typeof record["toolCallId"] === "string") {
    call.id = record["toolCallId"];
  }
  return call;
}

function attachResult(
  pending: Map<string, NormalizedToolCall>,
  ordered: NormalizedToolCall[],
  id: string | undefined,
  result: unknown,
  error: unknown,
): void {
  const existing = id ? pending.get(id) : ordered[ordered.length - 1];
  if (!existing || existing.approval) {
    const fallback: NormalizedToolCall = {
      tool: existing?.tool ?? "unknown_tool",
      args: existing?.args ?? {},
      raw: existing?.raw ?? {},
    };
    if (id) {
      fallback.id = id;
    }
    if (error !== undefined) {
      fallback.error = error;
    } else {
      fallback.result = result;
    }
    ordered.push(fallback);
    return;
  }
  if (error !== undefined) {
    existing.error = error;
  } else {
    existing.result = result;
  }
}

function normalizeOpenAi(records: unknown[]): NormalizedToolCall[] {
  const ordered: NormalizedToolCall[] = [];
  const pending = new Map<string, NormalizedToolCall>();
  for (const item of records) {
    const record = asRecord(item);
    if (!record) {
      continue;
    }
    const approval = readApproval(record);
    if (approval) {
      ordered.push(approval);
      continue;
    }
    if (Array.isArray(record["tool_calls"])) {
      for (const rawCall of record["tool_calls"]) {
        const callRecord = asRecord(rawCall);
        if (!callRecord) {
          continue;
        }
        const fn = asRecord(callRecord["function"]) ?? callRecord;
        const name =
          (typeof fn["name"] === "string" && fn["name"]) ||
          (typeof callRecord["name"] === "string" && callRecord["name"]) ||
          "unknown_tool";
        const call: NormalizedToolCall = {
          tool: name,
          args: parseMaybeJson(
            fn["arguments"] ?? callRecord["arguments"] ?? callRecord["args"] ?? {},
          ),
          raw: callRecord,
        };
        if (typeof callRecord["id"] === "string") {
          call.id = callRecord["id"];
          pending.set(callRecord["id"], call);
        }
        if (typeof record["ts"] === "string") {
          call.ts = record["ts"];
        }
        ordered.push(call);
      }
      continue;
    }
    if (record["role"] === "tool" || record["type"] === "function_call_output") {
      const id =
        (typeof record["tool_call_id"] === "string" && record["tool_call_id"]) ||
        (typeof record["call_id"] === "string" && record["call_id"]) ||
        undefined;
      const error = record["error"];
      const result = textFromContent(record["content"] ?? record["output"] ?? record["result"]);
      attachResult(pending, ordered, id, result, error);
      continue;
    }
    if (record["type"] === "function_call") {
      const call: NormalizedToolCall = {
        tool: typeof record["name"] === "string" ? record["name"] : "unknown_tool",
        args: parseMaybeJson(record["arguments"] ?? record["args"] ?? {}),
        raw: record,
      };
      const id =
        (typeof record["call_id"] === "string" && record["call_id"]) ||
        (typeof record["id"] === "string" && record["id"]) ||
        undefined;
      if (id) {
        call.id = id;
        pending.set(id, call);
      }
      ordered.push(call);
      continue;
    }
    const generic = genericCall(record);
    if (generic) {
      ordered.push(generic);
    }
  }
  return ordered;
}

function normalizeAnthropic(records: unknown[]): NormalizedToolCall[] {
  const ordered: NormalizedToolCall[] = [];
  const pending = new Map<string, NormalizedToolCall>();
  for (const item of records) {
    const record = asRecord(item);
    if (!record) {
      continue;
    }
    const approval = readApproval(record);
    if (approval) {
      ordered.push(approval);
      continue;
    }
    const blocks = contentBlocks(record);
    if (blocks.length > 0) {
      for (const block of blocks) {
        if (block["type"] === "tool_use") {
          const call: NormalizedToolCall = {
            tool: typeof block["name"] === "string" ? block["name"] : "unknown_tool",
            args: parseMaybeJson(block["input"] ?? block["arguments"] ?? {}),
            raw: block,
          };
          if (typeof block["id"] === "string") {
            call.id = block["id"];
            pending.set(block["id"], call);
          }
          if (typeof record["ts"] === "string") {
            call.ts = record["ts"];
          }
          ordered.push(call);
        } else if (block["type"] === "tool_result") {
          const id = typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : undefined;
          const error =
            block["is_error"] === true ? (block["content"] ?? "tool_result error") : block["error"];
          const result = textFromContent(block["content"]);
          attachResult(pending, ordered, id, result, error);
        }
      }
      continue;
    }
    const generic = genericCall(record);
    if (generic) {
      ordered.push(generic);
    }
  }
  return ordered;
}

function normalizeGeneric(records: unknown[]): NormalizedToolCall[] {
  const ordered: NormalizedToolCall[] = [];
  const pending = new Map<string, NormalizedToolCall>();
  for (const item of records) {
    const record = asRecord(item);
    if (!record) {
      continue;
    }
    if (record["type"] === "tool-result") {
      const id =
        (typeof record["toolCallId"] === "string" && record["toolCallId"]) ||
        (typeof record["id"] === "string" && record["id"]) ||
        undefined;
      attachResult(
        pending,
        ordered,
        id,
        textFromContent(record["result"] ?? record["output"]),
        record["error"],
      );
      continue;
    }
    const call = genericCall(record);
    if (!call) {
      continue;
    }
    if (call.id && call.result === undefined && call.error === undefined && !call.approval) {
      pending.set(call.id, call);
    }
    ordered.push(call);
  }
  return ordered;
}

export function parseToolCallTrace(
  text: string,
  format: ToolCallFormat = "auto",
): NormalizedToolCall[] {
  const records = parseToolCallDocument(text);
  const resolved = format === "auto" ? detectToolCallFormat(text) : format;
  if (resolved === "openai") {
    return normalizeOpenAi(records);
  }
  if (resolved === "anthropic") {
    return normalizeAnthropic(records);
  }
  return normalizeGeneric(records);
}

function urlFromCall(call: NormalizedToolCall): string | undefined {
  if (call.url) {
    return call.url;
  }
  if (call.origin && /^https?:\/\//i.test(call.origin)) {
    return call.origin;
  }
  const args = asRecord(call.args);
  if (args && typeof args["url"] === "string") {
    return args["url"];
  }
  return undefined;
}

function applyOrigin(frame: { url?: string; origin?: string }, call: NormalizedToolCall): void {
  const url = urlFromCall(call);
  if (url) {
    frame.url = url;
  }
  const origin = originOf(call.origin) ?? originOf(url);
  if (origin) {
    frame.origin = origin;
  }
}

export function convertToolCallTrace(
  text: string,
  options: { format?: ToolCallFormat; redact?: boolean } = {},
): CassetteFrame[] {
  const redact = options.redact !== false;
  const calls = parseToolCallTrace(text, options.format ?? "auto");
  const frames: CassetteFrame[] = [makeHeader("tool-calls")];
  let seq = 1;
  for (const original of calls) {
    const call = (redact ? redactTraceValue(original) : original) as NormalizedToolCall;
    if (call.approval !== undefined || call.tool === "operator_approval") {
      const event: CassetteEvent = {
        kind: "event",
        seq,
        ts: call.ts ?? new Date(0).toISOString(),
        type: "approval",
        tool: "operator_approval",
        args: call.args,
        approved: call.approval === true,
        raw: call.raw,
      };
      if (call.target) {
        event.target = call.target;
      }
      if (call.status) {
        event.status = call.status;
      }
      applyOrigin(event, call);
      frames.push(event);
      seq += 1;
      continue;
    }
    const request: CassetteRequest = {
      kind: "request",
      seq,
      ts: call.ts ?? new Date(0).toISOString(),
      method: "tools/call",
      tool: call.tool,
      args: argsWithTarget(call.args, call.target),
      raw: call.raw,
    };
    if (call.target) {
      request.target = call.target;
    }
    if (call.id) {
      request.id = call.id;
    }
    frames.push(request);
    const response: CassetteResponse = {
      kind: "response",
      seq,
      ts: call.ts ?? new Date(0).toISOString(),
      raw: call.raw,
    };
    if (call.id) {
      response.id = call.id;
    }
    if (call.error !== undefined) {
      response.error = call.error;
    } else if (call.result !== undefined) {
      response.result = call.result;
    } else {
      response.result = null;
    }
    frames.push(response);
    seq += 1;
  }
  const sealedInput = redact ? (redactPiiValue(frames) as CassetteFrame[]) : frames;
  return sealCassette(sealedInput, { redact });
}
