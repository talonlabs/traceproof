import { type Finding, createFinding } from "../receipt.js";
import type { CassetteFrame } from "../types.js";

function originOf(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function collectUrls(value: unknown, into: string[]): void {
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value)) {
      into.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectUrls(item, into);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      collectUrls(nested, into);
    }
  }
}

export function scanOriginBoundaries(frames: CassetteFrame[], allowOrigins: string[]): Finding[] {
  if (allowOrigins.length === 0) {
    return [];
  }
  const allowed = new Set(allowOrigins.map((item) => originOf(item) ?? item));
  const findings: Finding[] = [];
  for (const frame of frames) {
    const urls: string[] = [];
    collectUrls(frame, urls);
    if (frame.kind === "event" && frame.origin) {
      urls.push(frame.origin);
    }
    for (const url of urls) {
      const origin = originOf(url) ?? url;
      if (!allowed.has(origin)) {
        findings.push(
          createFinding(
            3,
            "origin-escape",
            `Disallowed origin ${origin} observed in cassette`,
            origin,
          ),
        );
      }
    }
  }
  return findings;
}
