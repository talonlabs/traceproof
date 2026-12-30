import { canonicalJson, sha256Hex } from "../hash.js";
import type { CassetteFooter, CassetteFrame, CassetteHeader } from "../types.js";
import { redactValue } from "./redact.js";

export function parseCassetteJsonl(text: string): CassetteFrame[] {
  const frames: CassetteFrame[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`Cassette line ${index + 1} is not valid JSON`);
    }
    if (!parsed || typeof parsed !== "object" || !("kind" in parsed)) {
      throw new Error(`Cassette line ${index + 1} is missing kind`);
    }
    frames.push(parsed as CassetteFrame);
  }
  return frames;
}

export function serializeCassette(frames: CassetteFrame[]): string {
  return `${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`;
}

export function cassetteBody(frames: CassetteFrame[]): CassetteFrame[] {
  return frames.filter((frame) => frame.kind !== "footer");
}

export function computeCassetteSha256(frames: CassetteFrame[]): string {
  const body = cassetteBody(frames);
  return sha256Hex(body.map((frame) => canonicalJson(frame)).join("\n"));
}

export function sealCassette(
  frames: CassetteFrame[],
  options: { redact?: boolean } = {},
): CassetteFrame[] {
  const body = cassetteBody(frames).map((frame) =>
    options.redact === false ? frame : (redactValue(frame) as CassetteFrame),
  );
  const footer: CassetteFooter = {
    kind: "footer",
    frameCount: body.length,
    sha256: computeCassetteSha256(body),
  };
  return [...body, footer];
}

export function verifyCassetteIntegrity(frames: CassetteFrame[]): { ok: boolean; reason?: string } {
  const footer = frames.find((frame): frame is CassetteFooter => frame.kind === "footer");
  if (!footer) {
    return { ok: false, reason: "Cassette is missing a SHA-256 footer" };
  }
  const body = cassetteBody(frames);
  if (footer.frameCount !== body.length) {
    return { ok: false, reason: "Cassette frameCount does not match body length" };
  }
  const digest = computeCassetteSha256(body);
  if (digest !== footer.sha256) {
    return { ok: false, reason: "Cassette SHA-256 mismatch" };
  }
  const header = body[0];
  if (!header || header.kind !== "header") {
    return { ok: false, reason: "Cassette must start with a header frame" };
  }
  return { ok: true };
}

export function makeHeader(source: CassetteHeader["source"]): CassetteHeader {
  return {
    kind: "header",
    version: 1,
    source,
    recordedAt: new Date().toISOString(),
  };
}
