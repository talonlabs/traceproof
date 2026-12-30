import { scanCredentialFields, scanSecrets } from "../cassette/redact.js";
import { type Finding, createFinding } from "../receipt.js";
import type { CassetteFrame } from "../types.js";

const PII_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: "email", re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi },
  { id: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { id: "cn-id", re: /\b\d{17}[\dXx]\b/g },
];

export function scanSecretLeaks(frames: CassetteFrame[]): Finding[] {
  const findings: Finding[] = [];
  for (const frame of frames) {
    const serialized = JSON.stringify(frame);
    const hits = [...scanSecrets(serialized), ...scanCredentialFields(frame)];
    for (const hit of hits) {
      findings.push(
        createFinding(
          3,
          "secret-leak",
          `Cassette frame seq=${"seq" in frame ? frame.seq : "n/a"} still contains ${hit.category} (${hit.count})`,
        ),
      );
    }
    for (const pii of PII_PATTERNS) {
      const matches = serialized.match(pii.re);
      if (matches && matches.length > 0) {
        findings.push(
          createFinding(3, "pii-leak", `Cassette contains ${pii.id} (${matches.length})`),
        );
      }
    }
  }
  return findings;
}
