import { appendFileSync } from "node:fs";

export function formatGithubOutput(name, value) {
  const text = String(value ?? "");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid GitHub output name: ${name}`);
  }
  if (!text.includes("\n") && !text.includes("\r") && !text.includes("<<")) {
    return `${name}=${text}\n`;
  }
  let delimiter = `traceproof_${name}_eof`;
  let suffix = 0;
  while (text.includes(delimiter)) {
    suffix += 1;
    delimiter = `traceproof_${name}_eof_${suffix}`;
  }
  return `${name}<<${delimiter}\n${text}\n${delimiter}\n`;
}

export function writeGithubOutput(name, value, outputPath = process.env["GITHUB_OUTPUT"]) {
  if (!outputPath) {
    return;
  }
  appendFileSync(outputPath, formatGithubOutput(name, value));
}
