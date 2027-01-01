#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { upsertStickyComment, wrapStickyComment } from "./comment.mjs";
import { writeGithubOutput } from "./output.mjs";
import { commandOnPath, runPnpm } from "./pm.mjs";

const actionRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function input(name, fallback = "") {
  const key = `INPUT_${name.replaceAll("-", "_").toUpperCase()}`;
  const value = process.env[key];
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  return value.trim();
}

function inputBool(name, fallback = false) {
  const raw = input(name, fallback ? "true" : "false").toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function ensureCli() {
  const explicit = input("cli-path") || process.env["TRACEPROOF_CLI"] || "";
  if (explicit) {
    return resolve(explicit);
  }
  const localCli = join(actionRoot, "packages/traceproof/dist/cli.js");
  if (existsSync(localCli) && process.env["TRACEPROOF_FORCE_BUILD"] !== "1") {
    return localCli;
  }
  const packageJson = join(actionRoot, "packages/traceproof/package.json");
  if (existsSync(packageJson)) {
    const install = runPnpm(["install", "--frozen-lockfile"], { cwd: actionRoot });
    if (install.status !== 0) {
      throw new Error(
        `Failed to install TraceProof action dependencies:\n${install.stderr || install.stdout}`,
      );
    }
    const build = runPnpm(["build"], { cwd: actionRoot });
    if (build.status !== 0) {
      throw new Error(
        `Failed to build TraceProof from the action source:\n${build.stderr || build.stdout}`,
      );
    }
    if (!existsSync(localCli)) {
      throw new Error("TraceProof build did not produce packages/traceproof/dist/cli.js");
    }
    return localCli;
  }
  const onPath = commandOnPath("traceproof");
  if (onPath) {
    return onPath;
  }
  throw new Error(
    "Unable to locate the traceproof CLI. Set cli-path or run from the TraceProof action source.",
  );
}

function cliInvoke(cliPath, args, cwd) {
  if (cliPath.endsWith(".js")) {
    return run(process.execPath, [cliPath, ...args], { cwd });
  }
  return run(cliPath, args, { cwd });
}

function withFormat(args, format) {
  const next = [...args];
  const index = next.lastIndexOf("--format");
  if (index >= 0 && index + 1 < next.length) {
    next[index + 1] = format;
    return next;
  }
  next.push("--format", format);
  return next;
}

function parseReceipt(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

function writeOutput(name, value) {
  writeGithubOutput(name, value);
}

function writeSummary(markdown) {
  const summaryPath = process.env["GITHUB_STEP_SUMMARY"];
  if (!summaryPath) {
    return;
  }
  appendFileSync(summaryPath, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
}

const KNOWN_REDACTION_CATEGORIES = [
  "bearer",
  "github-pat",
  "github-fine-pat",
  "slack-token",
  "openai-key",
  "aws-key",
  "api-key",
  "auth-header",
  "cookie",
  "url-query",
  "credential-assignment",
  "credential-field",
  "secret-key",
  "email",
  "ssn",
  "cn-id",
];

function knownPlaceholderSource() {
  return `\\[REDACTED(?::(?:${KNOWN_REDACTION_CATEGORIES.join("|")}))?\\]`;
}

function stripRedactedPlaceholders(text) {
  const placeholder = knownPlaceholderSource();
  const assigned = new RegExp(`[A-Za-z_][A-Za-z0-9_-]*\\s*[:=]\\s*(['"]?)${placeholder}\\1`, "g");
  return text.replace(assigned, "").replace(new RegExp(placeholder, "g"), "");
}

function hasLinearEmail(text) {
  if (!text.includes("@")) {
    return false;
  }
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const at = text.indexOf("@", searchFrom);
    if (at < 0) {
      return false;
    }
    let start = at;
    while (start > 0 && /[A-Z0-9._%+-]/i.test(text.charAt(start - 1))) {
      start -= 1;
    }
    if (start === at) {
      searchFrom = at + 1;
      continue;
    }
    let cursor = at + 1;
    let lastDot = -1;
    while (cursor < text.length && /[A-Z0-9.-]/i.test(text.charAt(cursor))) {
      if (text.charAt(cursor) === ".") {
        lastDot = cursor;
      }
      cursor += 1;
    }
    const tld = lastDot >= 0 ? text.slice(lastDot + 1, cursor) : "";
    if (lastDot > at + 1 && tld.length >= 2 && /^[A-Za-z]+$/.test(tld)) {
      return true;
    }
    searchFrom = at + 1;
  }
  return false;
}

function redactScan(text) {
  const live = stripRedactedPlaceholders(text);
  const patterns = [
    /ghp_[A-Za-z0-9]{20,}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /xox[baprs]-[A-Za-z0-9-]{10,}/,
    /sk-[A-Za-z0-9_\-]{20,}/,
    /AKIA[0-9A-Z]{16}/,
    /Bearer\s+[A-Za-z0-9._\-+=/]+/i,
    /\b\d{3}-\d{2}-\d{4}\b/,
    /(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9]+[_-])+(?:password|passwd|pwd|secret|token|key|api[_-]?key)\s*[:=]\s*[^\s|]+/i,
    /(?:^|[^A-Za-z0-9])[A-Za-z0-9]+(?:Password|Secret|Token|ApiKey|AccessKey|PrivateKey)\s*[:=]\s*[^\s|]+/,
  ];
  return hasLinearEmail(live) || patterns.some((pattern) => pattern.test(live));
}

function sanitizeReportPaths(markdown, cwd, pairs) {
  let output = markdown;
  for (const [actual, label] of pairs) {
    if (!actual || !label) {
      continue;
    }
    output = output.replaceAll(actual, label);
    const resolved = resolve(cwd, label);
    output = output.replaceAll(resolved, label);
  }
  return output;
}

function convertIfNeeded(sourcePath, cwd, fromVtb, fromToolCalls, label) {
  if (!fromVtb && !fromToolCalls) {
    return sourcePath;
  }
  if (fromVtb && fromToolCalls) {
    throw new Error("Use only one of from-vtb-trace or from-tool-calls");
  }
  const outPath = join(cwd, ".traceproof", `${label}.jsonl`);
  mkdirSync(dirname(outPath), { recursive: true });
  const distIndex = join(actionRoot, "packages/traceproof/dist/index.js");
  if (!existsSync(distIndex)) {
    throw new Error("TraceProof library build is missing; cannot convert traces");
  }
  const helper = `
    import { readFileSync, writeFileSync } from "node:fs";
    import { convertToolCallTrace, convertVtbTrace, serializeCassette } from ${JSON.stringify(distIndex)};
    const text = readFileSync(${JSON.stringify(sourcePath)}, "utf8");
    const frames = ${
      fromVtb
        ? "convertVtbTrace(text, { redact: true })"
        : "convertToolCallTrace(text, { format: 'auto', redact: true })"
    };
    writeFileSync(${JSON.stringify(outPath)}, serializeCassette(frames), "utf8");
  `;
  const result = run(process.execPath, ["--input-type=module", "-e", helper], { cwd });
  if (result.status !== 0) {
    throw new Error(
      `Failed to convert ${sourcePath} into a TraceProof cassette:\n${result.stderr}`,
    );
  }
  return outPath;
}

function readPullRequestNumber() {
  const eventPath = process.env["GITHUB_EVENT_PATH"];
  if (!eventPath || !existsSync(eventPath)) {
    return undefined;
  }
  const event = JSON.parse(readFileSync(eventPath, "utf8"));
  const number = event?.pull_request?.number ?? event?.number;
  return typeof number === "number" ? number : undefined;
}

async function main() {
  const cwd = resolve(input("working-directory", process.cwd()));
  const baselineInput = input("baseline");
  const candidateInput = input("candidate") || input("cassette");
  const spec = input("spec");
  const allowOrigin = input("allow-origin");
  const maxNoop = input("max-noop", "4");
  const reportPath = resolve(cwd, input("report-path", "traceproof-report.md"));
  const commentOnPr = inputBool("comment-on-pr", false);
  const fromVtb = inputBool("from-vtb-trace", false);
  const fromToolCalls = inputBool("from-tool-calls", false);
  const failOnRegression = inputBool("fail-on-regression", true);

  if (!candidateInput) {
    throw new Error("candidate (or cassette) is required");
  }
  if (!baselineInput && !spec) {
    throw new Error(
      "Provide baseline and candidate for compare, or candidate plus spec for replay",
    );
  }

  const cliPath = ensureCli();
  mkdirSync(dirname(reportPath), { recursive: true });

  const candidate = convertIfNeeded(
    resolve(cwd, candidateInput),
    cwd,
    fromVtb,
    fromToolCalls,
    "candidate",
  );
  const baseline = baselineInput
    ? convertIfNeeded(resolve(cwd, baselineInput), cwd, fromVtb, fromToolCalls, "baseline")
    : "";

  const reports = [];
  const receipts = [];
  let failed = false;

  if (spec) {
    const replayArgs = [
      "replay",
      "--cassette",
      candidate,
      "--spec",
      resolve(cwd, spec),
      "--format",
      "json",
    ];
    const replay = cliInvoke(cliPath, replayArgs, cwd);
    const receipt = parseReceipt(replay.stdout);
    if (!receipt) {
      throw new Error(
        `traceproof replay did not emit a JSON receipt:\n${replay.stderr || replay.stdout}`,
      );
    }
    receipts.push(receipt);
    if (replay.status !== 0 || receipt.verdict !== "pass") {
      failed = true;
    }
    const markdown = cliInvoke(
      cliPath,
      ["replay", "--cassette", candidate, "--spec", resolve(cwd, spec), "--format", "markdown"],
      cwd,
    );
    reports.push(markdown.stdout);
  }

  if (baseline) {
    const compareArgs = [
      "compare",
      "--baseline",
      baseline,
      "--candidate",
      candidate,
      "--max-noop",
      maxNoop,
      "--format",
      "json",
    ];
    if (spec) {
      compareArgs.push("--spec", resolve(cwd, spec));
    }
    if (allowOrigin) {
      for (const origin of allowOrigin
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)) {
        compareArgs.push("--allow-origin", origin);
      }
    }
    const compare = cliInvoke(cliPath, compareArgs, cwd);
    const receipt = parseReceipt(compare.stdout);
    if (!receipt) {
      throw new Error(
        `traceproof compare did not emit a JSON receipt:\n${compare.stderr || compare.stdout}`,
      );
    }
    receipts.push(receipt);
    if (compare.status !== 0 || receipt.verdict !== "pass") {
      failed = true;
    }
    const markdown = cliInvoke(cliPath, withFormat(compareArgs, "markdown"), cwd);
    reports.push(markdown.stdout);
    if (markdown.status !== 0) {
      failed = true;
    }
  }

  const auditArgs = ["audit", "--cassette", candidate, "--max-noop", maxNoop, "--format", "json"];
  if (allowOrigin) {
    for (const origin of allowOrigin
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)) {
      auditArgs.push("--allow-origin", origin);
    }
  }
  const audit = cliInvoke(cliPath, auditArgs, cwd);
  const auditReceipt = parseReceipt(audit.stdout);
  if (!auditReceipt) {
    throw new Error(
      `traceproof audit did not emit a JSON receipt:\n${audit.stderr || audit.stdout}`,
    );
  }
  receipts.push(auditReceipt);
  const redactionFailed = (auditReceipt.findings ?? []).some(
    (finding) => finding.id === "secret-leak" || finding.id === "pii-leak",
  );
  if (redactionFailed) {
    failed = true;
    const auditMarkdown = cliInvoke(cliPath, withFormat(auditArgs, "markdown"), cwd);
    reports.push(auditMarkdown.stdout);
  }

  const regressions = receipts.reduce(
    (count, receipt) => count + (receipt.findings?.length ?? 0),
    0,
  );
  let markdown = reports.filter((item) => item.trim().length > 0).join("\n");
  markdown = sanitizeReportPaths(markdown, cwd, [
    [baseline, baselineInput],
    [candidate, candidateInput],
    [resolve(cwd, baselineInput || candidateInput), baselineInput || candidateInput],
    [resolve(cwd, candidateInput), candidateInput],
  ]);
  if (!markdown) {
    markdown = "## TraceProof regression gate: FAIL\n\nNo report was produced.\n";
    failed = true;
  }
  if (redactScan(markdown) || markdown.includes("Report withheld because sanitization")) {
    failed = true;
    markdown = [
      "## TraceProof regression gate: FAIL",
      "",
      "Report withheld because sanitization could not prove the Markdown is free of secrets.",
      "",
    ].join("\n");
  }
  if (failed && !markdown.includes("FAIL")) {
    markdown = `## TraceProof regression gate: FAIL\n\n${markdown}`;
  }

  writeFileSync(reportPath, markdown.endsWith("\n") ? markdown : `${markdown}\n`, "utf8");
  writeSummary(markdown);
  writeOutput("passed", failed ? "false" : "true");
  writeOutput("regressions", String(regressions));
  writeOutput("report_path", reportPath);

  if (commentOnPr) {
    const eventName = process.env["GITHUB_EVENT_NAME"] ?? "";
    const issueNumber = readPullRequestNumber();
    if (eventName === "pull_request" && issueNumber !== undefined) {
      const token = input("github-token") || process.env["GITHUB_TOKEN"] || "";
      if (!token) {
        throw new Error("comment-on-pr requires github-token or GITHUB_TOKEN");
      }
      const repository = process.env["GITHUB_REPOSITORY"] ?? "";
      const [owner, repo] = repository.split("/");
      if (!owner || !repo) {
        throw new Error("GITHUB_REPOSITORY must be set to owner/repo when comment-on-pr is true");
      }
      const comment = await upsertStickyComment({
        apiUrl: process.env["GITHUB_API_URL"] || "https://api.github.com",
        owner,
        repo,
        issueNumber,
        token,
        markdown: wrapStickyComment(markdown),
      });
      if (comment.skipped) {
        process.stderr.write(
          "TraceProof could not write a pull request comment (HTTP 403). This is expected for fork pull requests without write permission; the gate result is unchanged.\n",
        );
      }
    }
  }

  process.stdout.write(markdown.endsWith("\n") ? markdown : `${markdown}\n`);
  if (failed && failOnRegression) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
