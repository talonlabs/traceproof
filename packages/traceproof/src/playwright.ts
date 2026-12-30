import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatGithubSummary, formatJunit, sanitizeReceipt } from "./ci-format.js";
import type { ProofReceipt } from "./receipt.js";

export interface TraceProofAttachmentSink {
  attach(
    name: string,
    options: { body: string | Buffer; contentType?: string },
  ): Promise<void> | void;
}

export interface TraceProofReporterOptions {
  outputDir?: string;
}

export interface TraceProofReporter {
  receipts: ProofReceipt[];
  addReceipt(receipt: ProofReceipt): void;
  onEnd(): Promise<void>;
}

export async function attachTraceProofToTestInfo(
  testInfo: TraceProofAttachmentSink,
  receipt: ProofReceipt,
): Promise<void> {
  const safe = sanitizeReceipt(receipt);
  await testInfo.attach("traceproof-receipt.json", {
    body: `${JSON.stringify(safe, null, 2)}\n`,
    contentType: "application/json",
  });
  await testInfo.attach("traceproof-summary.md", {
    body: formatGithubSummary(safe),
    contentType: "text/markdown",
  });
}

export function createTraceProofReporter(
  options: TraceProofReporterOptions = {},
): TraceProofReporter {
  const receipts: ProofReceipt[] = [];
  return {
    receipts,
    addReceipt(receipt: ProofReceipt) {
      receipts.push(sanitizeReceipt(receipt));
    },
    async onEnd() {
      if (!options.outputDir) {
        return;
      }
      mkdirSync(options.outputDir, { recursive: true });
      const combined = receipts[receipts.length - 1];
      writeFileSync(
        join(options.outputDir, "traceproof-receipts.json"),
        `${JSON.stringify(receipts, null, 2)}\n`,
        "utf8",
      );
      if (combined) {
        writeFileSync(
          join(options.outputDir, "traceproof-summary.md"),
          formatGithubSummary(combined),
          "utf8",
        );
        writeFileSync(
          join(options.outputDir, "traceproof-junit.xml"),
          formatJunit(combined),
          "utf8",
        );
      }
    },
  };
}
