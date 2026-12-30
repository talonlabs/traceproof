import { parseJsonRpcLine } from "../jsonrpc.js";
import { type Finding, createFinding } from "../receipt.js";

export interface PurityReport {
  pure: boolean;
  messages: unknown[];
  findings: Finding[];
}

export function checkStdoutPurity(stdout: string): PurityReport {
  const findings: Finding[] = [];
  const messages: unknown[] = [];
  const lines = stdout.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.length === 0) {
      continue;
    }
    if (line.startsWith("Content-Length:")) {
      continue;
    }
    const parsed = parseJsonRpcLine(line);
    if (!parsed.ok) {
      findings.push(
        createFinding(
          1,
          "stdout-impure",
          `MCP stdout is not 100% JSON-RPC 2.0 at line ${index + 1}: ${parsed.error}`,
          `stdout:${index + 1}`,
        ),
      );
      continue;
    }
    messages.push(parsed.value);
  }
  return { pure: findings.length === 0, messages, findings };
}
