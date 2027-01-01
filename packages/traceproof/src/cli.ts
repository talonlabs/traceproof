#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { type ToolCallFormat, convertToolCallTrace } from "./adapters/tool-calls.js";
import { convertVtbTrace } from "./adapters/vtb.js";
import { flagBool, flagNumber, flagString, flagStrings, parseArgs } from "./args.js";
import { compareCassettes } from "./cassette/compare.js";
import { parseCassetteJsonl, serializeCassette } from "./cassette/format.js";
import { recordCassette } from "./cassette/record.js";
import { replayCassette } from "./cassette/replay.js";
import { resolveFaultProfile, runChaosProxy, verifyChaosIdempotency } from "./chaos/index.js";
import { formatCompareMarkdown } from "./ci-format.js";
import { DEFAULT_MAX_SCHEMA_BYTES } from "./contract/budget.js";
import { diffContracts } from "./contract/diff.js";
import { probeContract } from "./contract/probe.js";
import { writeContractSnapshot } from "./contract/snapshot.js";
import { auditCassette } from "./invariants/index.js";
import { runInjectionProxy } from "./invariants/inject-proxy.js";
import { DEFAULT_INJECTION_PAYLOAD } from "./invariants/inject.js";
import {
  type ProofReceipt,
  type ReceiptFormat,
  formatReceipt,
  layerResult,
  receiptExitCode,
  sealReceipt,
} from "./receipt.js";
import type { ContractSnapshot, ReplaySpec } from "./types.js";

const KNOWN_FLAGS = new Set([
  "help",
  "h",
  "format",
  "cmd",
  "out",
  "max-schema-bytes",
  "baseline",
  "candidate",
  "cassette",
  "spec",
  "from-vtb-trace",
  "from-tool-calls",
  "in",
  "contract",
  "allow-origin",
  "max-noop",
  "requests",
  "seed",
  "faults",
  "profile",
  "ledger",
  "payload",
  "tool",
  "write-tool",
  "state-tool",
  "write-args",
  "state-args",
  "max-retries",
  "expected-commits",
  "commit-path",
  "timeout-ms",
  "expected-write",
]);

const RECEIPT_FORMATS = new Set<ReceiptFormat>([
  "json",
  "text",
  "junit",
  "github-summary",
  "markdown",
]);

const HELP = `traceproof 0.4.0 — deterministic 4-Layer QA SOP & proof-gated test harness

Usage:
  traceproof contract snapshot --cmd "<mcp command>" --out <baseline.json>
  traceproof contract diff --baseline <a.json> --candidate <b.json> [--max-schema-bytes 24576] [--format json|text|junit|github-summary|markdown]
  traceproof contract probe --cmd "<mcp command>" [--format json|text]
  traceproof import --in <trace.json|jsonl> --out <cassette.jsonl> [--format auto|generic|openai|anthropic]
  traceproof replay --cassette <file.jsonl> --spec <assertions.json> [--from-vtb-trace] [--from-tool-calls] [--format json|text|markdown]
  traceproof compare --baseline <file> --candidate <file> [--spec <spec.json>] [--allow-origin <url>] [--max-noop 4] [--format json|text|junit|github-summary|markdown]
  traceproof audit --cassette <file.jsonl> [--contract <snapshot.json>] [--allow-origin <url>] [--max-noop 4] [--from-vtb-trace] [--from-tool-calls] [--format json|text|junit|github-summary|markdown]
  traceproof record --cmd "<mcp command>" --requests <requests.jsonl> --out <cassette.jsonl>
  traceproof inject [--payload <text>] [--tool <name>] -- <cmd> [args...]
  traceproof chaos --seed <int> [--faults <profile|json|path>] [--profile <name>] [--ledger <path>] -- <cmd> [args...]
  traceproof chaos verify --cmd "<mcp command>" --seed <int> --write-tool <name> --state-tool <name> [--profile <name>] [--faults <profile|json>] [--write-args <json>] [--state-args <json>] [--max-retries 2] [--expected-commits 1] [--commit-path writeCount] [--ledger <path>] [--format json|text]
`;

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function displayPath(path: string): string {
  const resolved = resolve(path);
  const rel = relative(process.cwd(), resolved);
  if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel;
  }
  return path;
}

const TOOL_CALL_FORMATS = new Set<ToolCallFormat>(["auto", "generic", "openai", "anthropic"]);

function parseToolCallFormat(raw: string | undefined): ToolCallFormat {
  const format = (raw ?? "auto") as ToolCallFormat;
  if (!TOOL_CALL_FORMATS.has(format)) {
    throw new Error("Flag --format must be auto|generic|openai|anthropic");
  }
  return format;
}

function toolCallFormatFromFlag(
  flags: Record<string, string | boolean | string[]>,
): ToolCallFormat {
  const value = flags["from-tool-calls"];
  if (typeof value === "string" && value !== "true") {
    return parseToolCallFormat(value);
  }
  return "auto";
}

function loadCassette(
  path: string,
  options: {
    fromVtb: boolean;
    fromToolCalls: boolean;
    toolCallFormat?: ToolCallFormat;
    redact?: boolean;
  },
) {
  if (options.fromVtb && options.fromToolCalls) {
    throw new Error("Use only one of --from-vtb-trace or --from-tool-calls");
  }
  const text = readFileSync(path, "utf8");
  if (options.fromVtb) {
    return convertVtbTrace(text, { redact: options.redact !== false });
  }
  if (options.fromToolCalls) {
    return convertToolCallTrace(text, {
      format: options.toolCallFormat ?? "auto",
      redact: options.redact !== false,
    });
  }
  return parseCassetteJsonl(text);
}

function parseReceiptFormat(raw: string | undefined, allowed: ReceiptFormat[]): ReceiptFormat {
  const format = (raw ?? "json") as ReceiptFormat;
  if (!RECEIPT_FORMATS.has(format) || !allowed.includes(format)) {
    throw new Error(`Flag --format must be ${allowed.join("|")}`);
  }
  return format;
}

function emit(receipt: ProofReceipt, format: ReceiptFormat): number {
  process.stdout.write(formatReceipt(receipt, format));
  return receiptExitCode(receipt);
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  for (const flag of Object.keys(parsed.flags)) {
    if (!KNOWN_FLAGS.has(flag)) {
      throw new Error(`Unknown flag: --${flag}`);
    }
  }
  if (
    parsed.flags["help"] === true ||
    parsed.flags["h"] === true ||
    parsed.command === "help" ||
    !parsed.command
  ) {
    process.stdout.write(HELP);
    return parsed.flags["help"] === true || parsed.flags["h"] === true || parsed.command === "help"
      ? 0
      : 1;
  }

  if (parsed.command === "contract" && parsed.subcommand === "snapshot") {
    const command = flagString(parsed.flags, "cmd");
    const out = flagString(parsed.flags, "out");
    if (!command || !out) {
      throw new Error(
        "Usage: traceproof contract snapshot --cmd <mcp command> --out <baseline.json>",
      );
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), ["json", "text"]);
    const maxSchemaBytes = flagNumber(parsed.flags, "max-schema-bytes") ?? DEFAULT_MAX_SCHEMA_BYTES;
    const receipt = await writeContractSnapshot(command, out, maxSchemaBytes);
    return emit(receipt, format);
  }

  if (parsed.command === "contract" && parsed.subcommand === "probe") {
    const command = flagString(parsed.flags, "cmd");
    if (!command) {
      throw new Error("Usage: traceproof contract probe --cmd <mcp command>");
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), ["json", "text"]);
    return emit(await probeContract(command), format);
  }

  if (parsed.command === "contract" && parsed.subcommand === "diff") {
    const baselinePath = flagString(parsed.flags, "baseline");
    const candidatePath = flagString(parsed.flags, "candidate");
    if (!baselinePath || !candidatePath) {
      throw new Error("Usage: traceproof contract diff --baseline <a.json> --candidate <b.json>");
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), [
      "json",
      "text",
      "junit",
      "github-summary",
      "markdown",
    ]);
    const maxSchemaBytes = flagNumber(parsed.flags, "max-schema-bytes") ?? DEFAULT_MAX_SCHEMA_BYTES;
    const baseline = readJson<ContractSnapshot>(baselinePath);
    const candidate = readJson<ContractSnapshot>(candidatePath);
    const findings = diffContracts(baseline, candidate, maxSchemaBytes);
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "contract diff",
      layerResults: [layerResult(1, "contract", findings)],
    });
    return emit(receipt, format);
  }

  if (parsed.command === "import") {
    const inputPath = flagString(parsed.flags, "in");
    const out = flagString(parsed.flags, "out");
    if (!inputPath || !out) {
      throw new Error(
        "Usage: traceproof import --in <trace.json|jsonl> --out <cassette.jsonl> [--format auto|generic|openai|anthropic]",
      );
    }
    const format = parseToolCallFormat(flagString(parsed.flags, "format"));
    const frames = convertToolCallTrace(readFileSync(inputPath, "utf8"), { format, redact: true });
    writeFileSync(out, serializeCassette(frames), "utf8");
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "import",
      layerResults: [layerResult(2, "import", [])],
    });
    return emit(receipt, "json");
  }

  if (parsed.command === "replay") {
    const cassettePath = flagString(parsed.flags, "cassette");
    const specPath = flagString(parsed.flags, "spec");
    if (!cassettePath || !specPath) {
      throw new Error("Usage: traceproof replay --cassette <file.jsonl> --spec <assertions.json>");
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), [
      "json",
      "text",
      "markdown",
    ]);
    const frames = loadCassette(cassettePath, {
      fromVtb: flagBool(parsed.flags, "from-vtb-trace"),
      fromToolCalls: parsed.flags["from-tool-calls"] !== undefined,
      toolCallFormat: toolCallFormatFromFlag(parsed.flags),
    });
    const spec = readJson<ReplaySpec>(specPath);
    return emit(replayCassette(frames, spec), format);
  }

  if (parsed.command === "compare") {
    const baselinePath = flagString(parsed.flags, "baseline");
    const candidatePath = flagString(parsed.flags, "candidate");
    if (!baselinePath || !candidatePath) {
      throw new Error("Usage: traceproof compare --baseline <file> --candidate <file>");
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), [
      "json",
      "text",
      "junit",
      "github-summary",
      "markdown",
    ]);
    const specPath = flagString(parsed.flags, "spec");
    const options: {
      spec?: ReplaySpec;
      allowOrigins?: string[];
      maxConsecutiveNoOps?: number;
    } = {
      allowOrigins: flagStrings(parsed.flags, "allow-origin"),
      maxConsecutiveNoOps: flagNumber(parsed.flags, "max-noop") ?? 4,
    };
    if (specPath) {
      options.spec = readJson<ReplaySpec>(specPath);
    }
    const baselineFrames = loadCassette(baselinePath, { fromVtb: false, fromToolCalls: false });
    const candidateFrames = loadCassette(candidatePath, { fromVtb: false, fromToolCalls: false });
    const receipt = compareCassettes(baselineFrames, candidateFrames, options);
    if (format === "markdown") {
      process.stdout.write(
        formatCompareMarkdown({
          receipt,
          baselineFrames,
          candidateFrames,
          baselineLabel: displayPath(baselinePath),
          candidateLabel: displayPath(candidatePath),
        }),
      );
      return receiptExitCode(receipt);
    }
    return emit(receipt, format);
  }

  if (parsed.command === "audit") {
    const cassettePath = flagString(parsed.flags, "cassette");
    if (!cassettePath) {
      throw new Error("Usage: traceproof audit --cassette <file.jsonl>");
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), [
      "json",
      "text",
      "junit",
      "github-summary",
      "markdown",
    ]);
    const frames = loadCassette(cassettePath, {
      fromVtb: flagBool(parsed.flags, "from-vtb-trace"),
      fromToolCalls: parsed.flags["from-tool-calls"] !== undefined,
      toolCallFormat: toolCallFormatFromFlag(parsed.flags),
      redact: false,
    });
    const contractPath = flagString(parsed.flags, "contract");
    const options: {
      contract?: ContractSnapshot;
      allowOrigins?: string[];
      maxConsecutiveNoOps?: number;
      expectedWrite?: { tool?: string; target?: string; args?: Record<string, unknown> };
    } = {
      allowOrigins: flagStrings(parsed.flags, "allow-origin"),
      maxConsecutiveNoOps: flagNumber(parsed.flags, "max-noop") ?? 4,
    };
    const expectedWriteRaw = flagString(parsed.flags, "expected-write");
    if (expectedWriteRaw) {
      options.expectedWrite = JSON.parse(expectedWriteRaw) as {
        tool?: string;
        target?: string;
        args?: Record<string, unknown>;
      };
    }
    if (contractPath) {
      options.contract = readJson<ContractSnapshot>(contractPath);
    }
    return emit(auditCassette(frames, options), format);
  }

  if (parsed.command === "record") {
    const command = flagString(parsed.flags, "cmd");
    const requests = flagString(parsed.flags, "requests");
    const out = flagString(parsed.flags, "out");
    if (!command || !requests || !out) {
      throw new Error(
        "Usage: traceproof record --cmd <mcp command> --requests <requests.jsonl> --out <cassette.jsonl>",
      );
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), ["json", "text"]);
    const receipt = await recordCassette({ command, requestsPath: requests, outPath: out });
    return emit(receipt, format);
  }

  if (parsed.command === "inject") {
    const command = parsed.positionals.slice(1);
    if (command.length === 0) {
      throw new Error("Injection proxy requires a target command after --");
    }
    const payload = flagString(parsed.flags, "payload") ?? DEFAULT_INJECTION_PAYLOAD;
    const tool = flagString(parsed.flags, "tool");
    return runInjectionProxy({
      command,
      payload,
      ...(tool !== undefined ? { tool } : {}),
    });
  }

  if (parsed.command === "chaos" && parsed.subcommand === "verify") {
    const command = flagString(parsed.flags, "cmd");
    const seed = flagNumber(parsed.flags, "seed");
    const writeTool = flagString(parsed.flags, "write-tool");
    const stateTool = flagString(parsed.flags, "state-tool");
    if (!command || seed === undefined || !Number.isInteger(seed) || !writeTool || !stateTool) {
      throw new Error(
        "Usage: traceproof chaos verify --cmd <mcp command> --seed <int> --write-tool <name> --state-tool <name>",
      );
    }
    const format = parseReceiptFormat(flagString(parsed.flags, "format"), ["json", "text"]);
    const faults = flagString(parsed.flags, "faults");
    const profileName = flagString(parsed.flags, "profile");
    const profile = resolveFaultProfile({
      ...(faults !== undefined ? { faults } : {}),
      ...(profileName !== undefined ? { profile: profileName } : {}),
    });
    const writeArgsRaw = flagString(parsed.flags, "write-args") ?? "{}";
    const stateArgsRaw = flagString(parsed.flags, "state-args") ?? "{}";
    const ledgerPath = flagString(parsed.flags, "ledger");
    const commitPath = flagString(parsed.flags, "commit-path");
    const timeoutMs = flagNumber(parsed.flags, "timeout-ms");
    const receipt = await verifyChaosIdempotency({
      command: command
        .match(/(?:[^\s"]+|"[^"]*")+/g)
        ?.map((part) => part.replace(/^"|"$/g, "")) ?? [command],
      seed,
      profile,
      writeTool,
      writeArgs: JSON.parse(writeArgsRaw) as Record<string, unknown>,
      stateTool,
      stateArgs: JSON.parse(stateArgsRaw) as Record<string, unknown>,
      maxRetries: flagNumber(parsed.flags, "max-retries") ?? 2,
      expectedCommits: flagNumber(parsed.flags, "expected-commits") ?? 1,
      ...(commitPath !== undefined ? { commitPath } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(ledgerPath !== undefined ? { ledgerPath } : {}),
    });
    return emit(receipt, format);
  }

  if (parsed.command === "chaos") {
    const seed = flagNumber(parsed.flags, "seed");
    if (seed === undefined || !Number.isInteger(seed)) {
      throw new Error(
        "Usage: traceproof chaos --seed <int> [--faults <profile|json>] [--profile <name>] [--ledger <path>] -- <cmd> [args...]",
      );
    }
    const command = parsed.positionals.slice(1);
    if (command.length === 0) {
      throw new Error("Chaos proxy requires a target command after --");
    }
    const faults = flagString(parsed.flags, "faults");
    const profileName = flagString(parsed.flags, "profile");
    const profile = resolveFaultProfile({
      ...(faults !== undefined ? { faults } : {}),
      ...(profileName !== undefined ? { profile: profileName } : {}),
    });
    const ledgerPath = flagString(parsed.flags, "ledger");
    return runChaosProxy({
      command,
      seed,
      profile,
      ...(ledgerPath !== undefined ? { ledgerPath } : {}),
    });
  }

  throw new Error(
    `Unknown command: ${parsed.command}${parsed.subcommand ? ` ${parsed.subcommand}` : ""}`,
  );
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
