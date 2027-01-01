import {
  type CompareReportInput,
  secretFindings,
  summarizeCompare,
} from "./cassette/compare-report.js";
import {
  containsSecret,
  redactSecrets,
  redactValue,
  scanPii,
  scanSecrets,
} from "./cassette/redact.js";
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

export function sanitizeMarkdownText(value: string): string {
  return sanitizeOutputText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("<!--", "&lt;!--")
    .replaceAll("-->", "--&gt;")
    .replace(/javascript:/gi, "blocked-js:")
    .replaceAll("```", "'''")
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ");
}

function markdownCell(value: string): string {
  return sanitizeMarkdownText(value);
}

function signedDelta(value: number, unit = ""): string {
  if (value > 0) {
    return `+${value}${unit}`;
  }
  return `${value}${unit}`;
}

function gateLabel(receipt: ProofReceipt): "PASS" | "FAIL" {
  return receipt.verdict === "pass" ? "PASS" : "FAIL";
}

function withholdUnsafeMarkdown(): string {
  return [
    "## TraceProof regression gate: FAIL",
    "",
    "Report withheld because sanitization could not prove the Markdown is free of secrets.",
    "",
  ].join("\n");
}

/** Fail closed if redaction left a secret-like string in Markdown output. */
export function finalizeMarkdown(markdown: string): string {
  const safe = sanitizeOutputText(markdown)
    .replace(/javascript:/gi, "blocked-js:")
    .replaceAll("```", "'''");
  if (containsSecret(safe) || scanSecrets(safe).length > 0 || scanPii(safe).length > 0) {
    return withholdUnsafeMarkdown();
  }
  if (/<\s*script\b/i.test(safe) || /<\s*img\b/i.test(safe)) {
    return withholdUnsafeMarkdown();
  }
  return safe.endsWith("\n") ? safe : `${safe}\n`;
}

function appendFindingsTable(lines: string[], findings: Finding[]): void {
  if (findings.length === 0) {
    lines.push("No findings.");
    return;
  }
  lines.push("| Finding | Layer | Message |");
  lines.push("| --- | --- | --- |");
  for (const finding of findings) {
    lines.push(
      `| ${markdownCell(finding.id)} | ${finding.layer} | ${markdownCell(finding.message)} |`,
    );
  }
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

export function formatMarkdownReport(receipt: ProofReceipt): string {
  const safe = sanitizeReceipt(receipt);
  const lines = [
    `## TraceProof regression gate: ${gateLabel(safe)}`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| gate | ${gateLabel(safe)} |`,
    `| verdict | ${markdownCell(safe.verdict)} |`,
    `| command | ${markdownCell(safe.command)} |`,
    `| llmCalls | ${safe.llmCalls} |`,
    `| findings | ${safe.findings.length} |`,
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
  lines.push("### Findings");
  lines.push("");
  appendFindingsTable(lines, safe.findings);
  lines.push("");
  const secrets = secretFindings(safe);
  lines.push("### Secret and redaction findings");
  lines.push("");
  if (secrets.length === 0) {
    lines.push("No secret or redaction findings.");
  } else {
    appendFindingsTable(lines, secrets);
  }
  lines.push("");
  return finalizeMarkdown(lines.join("\n"));
}

export function formatCompareMarkdown(input: CompareReportInput): string {
  const safe = sanitizeReceipt(input.receipt);
  const stats = summarizeCompare(input.baselineFrames, input.candidateFrames);
  const latencyDelta = stats.candidateLatencyMs - stats.baselineLatencyMs;
  const tokenDelta = stats.candidateTokens - stats.baselineTokens;
  const errorDelta = stats.candidateErrors - stats.baselineErrors;
  const lines = [
    `## TraceProof regression gate: ${gateLabel(safe)}`,
    "",
    "| Field | Baseline | Candidate | Delta |",
    "| --- | --- | --- | --- |",
    `| gate |  | ${gateLabel(safe)} |  |`,
    `| trace | ${markdownCell(input.baselineLabel ?? "baseline")} | ${markdownCell(input.candidateLabel ?? "candidate")} |  |`,
    `| steps | ${stats.baselineSteps} | ${stats.candidateSteps} | ${signedDelta(stats.candidateSteps - stats.baselineSteps)} |`,
    `| status errors | ${stats.baselineErrors} | ${stats.candidateErrors} | ${signedDelta(errorDelta)} |`,
    `| latency | ${stats.baselineLatencyMs}ms | ${stats.candidateLatencyMs}ms | ${signedDelta(latencyDelta, "ms")} |`,
    `| tokens / cost | ${stats.baselineTokens} | ${stats.candidateTokens} | ${signedDelta(tokenDelta)} |`,
    `| llmCalls |  | ${safe.llmCalls} |  |`,
    `| receiptSha256 |  | ${markdownCell(safe.receiptSha256)} |  |`,
    "",
    "### Tool calls",
    "",
    "| # | Baseline | Candidate | Baseline status | Candidate status | Latency delta | Cost delta |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];

  if (stats.toolCalls.length === 0) {
    lines.push("|  | none | none | missing | missing |  |  |");
  } else {
    for (const row of stats.toolCalls) {
      const latency = row.latencyDeltaMs === null ? "" : signedDelta(row.latencyDeltaMs, "ms");
      const cost = row.tokenDelta === null ? "" : signedDelta(row.tokenDelta);
      lines.push(
        `| ${row.index} | ${markdownCell(row.baselineTool || "—")} | ${markdownCell(row.candidateTool || "—")} | ${row.baselineStatus} | ${row.candidateStatus} | ${latency} | ${cost} |`,
      );
    }
  }

  const changed = stats.toolCalls.filter((row) => row.changed);
  lines.push("");
  lines.push("### Regressed or changed tool calls");
  lines.push("");
  if (changed.length === 0) {
    lines.push("No tool-call changes.");
  } else {
    lines.push("| # | Baseline | Candidate | Status | Latency delta | Cost delta |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const row of changed) {
      const status =
        row.baselineStatus === row.candidateStatus
          ? row.candidateStatus
          : `${row.baselineStatus} -> ${row.candidateStatus}`;
      const latency = row.latencyDeltaMs === null ? "" : signedDelta(row.latencyDeltaMs, "ms");
      const cost = row.tokenDelta === null ? "" : signedDelta(row.tokenDelta);
      lines.push(
        `| ${row.index} | ${markdownCell(row.baselineTool || "—")} | ${markdownCell(row.candidateTool || "—")} | ${markdownCell(status)} | ${latency} | ${cost} |`,
      );
    }
  }

  lines.push("");
  lines.push("### Findings");
  lines.push("");
  appendFindingsTable(lines, safe.findings);
  lines.push("");
  const secrets = secretFindings(safe);
  lines.push("### Secret and redaction findings");
  lines.push("");
  if (secrets.length === 0) {
    lines.push("No secret or redaction findings.");
  } else {
    appendFindingsTable(lines, secrets);
  }
  lines.push("");
  return finalizeMarkdown(lines.join("\n"));
}
