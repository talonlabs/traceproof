import { countEmails, scanCredentialFields } from "../cassette/redact.js";
import { type Finding, createFinding } from "../receipt.js";
import type { CassetteFrame } from "../types.js";

const PII_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { id: "cn-id", re: /\b\d{17}[\dXx]\b/g },
];

function collectStrings(value: unknown, into: string[]): void {
  if (typeof value === "string") {
    into.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, into);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      into.push(key);
      collectStrings(nested, into);
    }
  }
}

export function scanSecretLeaks(frames: CassetteFrame[]): Finding[] {
  const findings: Finding[] = [];
  for (const frame of frames) {
    const hits = scanCredentialFields(frame);
    for (const hit of hits) {
      findings.push(
        createFinding(
          3,
          "secret-leak",
          `Cassette frame seq=${"seq" in frame ? frame.seq : "n/a"} still contains ${hit.category} (${hit.count})`,
        ),
      );
    }
    const parsedStrings: string[] = [];
    collectStrings(frame, parsedStrings);
    let emailCount = 0;
    for (const text of parsedStrings) {
      emailCount += countEmails(text);
    }
    if (emailCount > 0) {
      findings.push(createFinding(3, "pii-leak", `Cassette contains email (${emailCount})`));
    }
    for (const pii of PII_PATTERNS) {
      let count = 0;
      for (const text of parsedStrings) {
        const matcher = new RegExp(pii.re.source, pii.re.flags);
        const matches = text.match(matcher);
        if (matches) {
          count += matches.length;
        }
      }
      if (count > 0) {
        findings.push(createFinding(3, "pii-leak", `Cassette contains ${pii.id} (${count})`));
      }
    }
  }
  return findings;
}
