import { makeHeader, sealCassette } from "../cassette/format.js";
import { redactValue } from "../cassette/redact.js";
import type { CassetteEvent, CassetteFrame } from "../types.js";

export interface VtbTraceEvent {
  ts?: string;
  type: string;
  requestId?: string;
  action?: string;
  target?: { role?: string; name?: string; context?: string };
  status?: string;
  reason?: string;
  snapshotId?: string;
  url?: string;
  title?: string;
  elementCount?: number;
  direction?: string;
  approved?: boolean;
  [key: string]: unknown;
}

export function parseVtbTrace(text: string): VtbTraceEvent[] {
  const events: VtbTraceEvent[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line.length === 0) {
      continue;
    }
    const parsed = JSON.parse(line) as VtbTraceEvent;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      throw new Error(`VTB trace line ${index + 1} is missing type`);
    }
    events.push(parsed);
  }
  return events;
}

function originOf(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function toolFor(event: VtbTraceEvent): string {
  if (event.type === "observe") {
    return "vtb_observe";
  }
  if (event.type === "act") {
    return "vtb_act";
  }
  if (event.type === "status") {
    return "vtb_status";
  }
  if (event.type === "cancel") {
    return "vtb_cancel";
  }
  if (event.type === "approval") {
    return "operator_approval";
  }
  return `vtb_${event.type}`;
}

export function convertVtbTrace(text: string, options: { redact?: boolean } = {}): CassetteFrame[] {
  const events = parseVtbTrace(text);
  const frames: CassetteFrame[] = [makeHeader("vtb")];
  let seq = 1;
  for (const event of events) {
    const redacted = (options.redact === false ? event : redactValue(event)) as VtbTraceEvent;
    const frame: CassetteEvent = {
      kind: "event",
      seq,
      ts: redacted.ts ?? new Date(0).toISOString(),
      type: redacted.type,
      tool: toolFor(redacted),
      args: {
        action: redacted.action,
        target: redacted.target,
        url: redacted.url,
        status: redacted.status,
        reason: redacted.reason,
      },
      raw: redacted,
    };
    if (redacted.url) {
      frame.url = redacted.url;
      const origin = originOf(redacted.url);
      if (origin) {
        frame.origin = origin;
      }
    }
    if (redacted.status) {
      frame.status = redacted.status;
    }
    if (redacted.approved === true || redacted.status === "approved") {
      frame.approved = true;
    }
    frames.push(frame);
    seq += 1;
  }
  return sealCassette(frames, { redact: options.redact !== false });
}
