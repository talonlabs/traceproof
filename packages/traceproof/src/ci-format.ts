import { redactSecrets, redactValue } from "./cassette/redact.js";
import type { Finding, ProofReceipt } from "./receipt.js";

function isXmlIllegalChar(code: number): boolean {
  return (
    (code >= 0x00 && code <= 0x08) ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    code === 0xfffe ||
    code === 0xffff
  );
}

/** Strip XML 1.0 illegal characters, keeping tab, LF, and CR. */
export function stripXmlIllegalChars(value: string): string {
  let output = "";
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code === undefined || isXmlIllegalChar(code)) {
      continue;
    }
    output += char;
  }
  return output;
}

export function escapeXml(value: string): string {
  return stripXmlIllegalChars(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function sanitizeOutputText(value: string): string {
  return redactSecrets(value).text;
}

export function sanitizeReceipt(receipt: ProofReceipt): ProofReceipt {
  return redactValue(receipt) as ProofReceipt;
}

function findingLabel(finding: Finding): string {
  return sanitizeOutputText(`[${finding.id}] ${finding.message}`);
}

export function formatJunit(receipt: ProofReceipt): string {
  const safe = sanitizeReceipt(receipt);
  const cases =
    safe.findings.length === 0
      ? [
          `    <testcase name="${escapeXml(safe.command)}" classname="traceproof.${escapeXml(safe.command)}" />`,
        ]
      : safe.findings.map((finding) => {
          const message = escapeXml(findingLabel(finding));
          return [
            `    <testcase name="${escapeXml(finding.id)}" classname="traceproof.${escapeXml(safe.command)}">`,
            `      <failure message="${message}" type="${escapeXml(finding.id)}">${message}</failure>`,
            "    </testcase>",
          ].join("\n");
        });
  const failures = safe.verdict === "pass" ? 0 : Math.max(1, safe.findings.length);
  const tests = Math.max(1, cases.length);
  const suite = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="traceproof" tests="${tests}" failures="${failures}" errors="0">`,
    `  <testsuite name="${escapeXml(safe.command)}" tests="${tests}" failures="${failures}" errors="0">`,
    "    <properties>",
    `      <property name="verdict" value="${escapeXml(safe.verdict)}" />`,
    `      <property name="llmCalls" value="${safe.llmCalls}" />`,
    `      <property name="receiptSha256" value="${escapeXml(safe.receiptSha256)}" />`,
    "    </properties>",
    ...cases,
    "  </testsuite>",
    "</testsuites>",
    "",
  ];
  return sanitizeOutputText(stripXmlIllegalChars(suite.join("\n")));
}

function markdownCell(value: string): string {
  return sanitizeOutputText(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function formatGithubSummary(receipt: ProofReceipt): string {
  const safe = sanitizeReceipt(receipt);
  const lines = [
    `## TraceProof ${safe.command}`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| verdict | ${markdownCell(safe.verdict)} |`,
    `| llmCalls | ${safe.llmCalls} |`,
    `| receiptSha256 | ${markdownCell(safe.receiptSha256)} |`,
    "",
    "| Layer | Name | Verdict | Findings |",
    "| --- | --- | --- | --- |",
  ];
  for (const layer of safe.layerResults) {
    lines.push(
      `| ${layer.layer} | ${markdownCell(layer.name)} | ${markdownCell(layer.verdict)} | ${layer.findings.length} |`,
    );
  }
  lines.push("");
  if (safe.findings.length === 0) {
    lines.push("No findings.");
  } else {
    lines.push("| Finding | Layer | Message |");
    lines.push("| --- | --- | --- |");
    for (const finding of safe.findings) {
      lines.push(
        `| ${markdownCell(finding.id)} | ${finding.layer} | ${markdownCell(finding.message)} |`,
      );
    }
  }
  lines.push("");
  return sanitizeOutputText(lines.join("\n"));
}
