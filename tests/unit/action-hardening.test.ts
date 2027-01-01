import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMMENT_MARKER,
  findStickyComment,
  planStickyComment,
  truncateComment,
  upsertStickyComment,
} from "../../action/comment.mjs";
import { formatGithubOutput } from "../../action/output.mjs";
import { resolvePnpmInvocation, runPnpm } from "../../action/pm.mjs";
import { compareCassettes } from "../../packages/traceproof/src/cassette/compare.js";
import { sealCassette, serializeCassette } from "../../packages/traceproof/src/cassette/format.js";
import { isSensitiveKey, redactSecrets } from "../../packages/traceproof/src/cassette/redact.js";
import {
  formatCompareMarkdown,
  sanitizeMarkdownText,
} from "../../packages/traceproof/src/ci-format.js";
import { formatMarkdownReport } from "../../packages/traceproof/src/ci-format.js";
import { createFinding, layerResult, sealReceipt } from "../../packages/traceproof/src/receipt.js";
import type { CassetteFrame } from "../../packages/traceproof/src/types.js";
import { repoRoot, withTempDir, withTempDirAsync } from "./helpers.js";

const HEADER = {
  kind: "header" as const,
  version: 1 as const,
  source: "traceproof" as const,
  recordedAt: "2026-12-29T00:00:00.000Z",
};

function mcpText(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function cassetteWith(
  tool: string,
  result: unknown,
  options: { redact?: boolean } = {},
): CassetteFrame[] {
  return sealCassette(
    [
      HEADER,
      {
        kind: "request",
        seq: 1,
        ts: "2026-12-29T00:00:00.000Z",
        method: "tools/call",
        tool,
        args: { text: "hi" },
      },
      {
        kind: "response",
        seq: 1,
        ts: "2026-12-29T00:00:00.000Z",
        result: mcpText(result),
        latencyMs: 4,
        tokens: 3,
      },
    ],
    { redact: options.redact ?? false },
  );
}

function pathWithoutPnpm(): string {
  return ["/exec-daemon", "/usr/bin", "/bin"].join(":");
}

function findExecutable(name: string): string {
  const seen = new Set<string>();
  const directories = [dirname(process.execPath), ...(process.env["PATH"] ?? "").split(delimiter)];
  for (const directory of directories) {
    if (!directory || seen.has(directory)) {
      continue;
    }
    seen.add(directory);
    const candidate = join(directory, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "";
}

function commandPath(binary: string, env: NodeJS.ProcessEnv): string {
  const result = spawnSync("bash", ["-c", `command -v ${binary} || true`], {
    encoding: "utf8",
    env,
  });
  return result.stdout.trim();
}

describe("P0/P2 redaction and markdown hardening", () => {
  it("treats underscore and hyphen compound credential keys as sensitive", () => {
    expect(isSensitiveKey("db_password")).toBe(true);
    expect(isSensitiveKey("tool_password")).toBe(true);
    expect(isSensitiveKey("x-password")).toBe(true);
    expect(isSensitiveKey("passwordPolicy")).toBe(false);

    for (const sample of [
      "db_password=supersecret",
      "tool_password=supersecret",
      "x-password=supersecret",
      '{"db_password":"supersecret"}',
    ]) {
      const { text } = redactSecrets(sample);
      expect(sample.includes("supersecret")).toBe(true);
      expect(text.includes("supersecret")).toBe(false);
      expect(text).toMatch(/REDACTED/);
    }
  });

  it("redacts emails and PII in markdown reports, summaries, and compare output", () => {
    const email = "user@example.com";
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "compare",
      layerResults: [
        layerResult(3, "invariant-regression", [
          createFinding(3, "pii-leak", `Cassette contains email for ${email}`),
        ]),
      ],
    });
    const markdown = formatMarkdownReport(receipt);
    expect(markdown.includes(email)).toBe(false);
    expect(markdown).toMatch(/REDACTED:email|pii-leak/);

    const baseline = cassetteWith(`notify_${email}`, { contact: email });
    const candidate = cassetteWith(`notify_${email}`, { contact: email });
    const compareMarkdown = formatCompareMarkdown({
      receipt: compareCassettes(baseline, candidate),
      baselineFrames: baseline,
      candidateFrames: candidate,
      baselineLabel: `traces/${email}-baseline.jsonl`,
      candidateLabel: `traces/${email}-candidate.jsonl`,
    });
    expect(compareMarkdown.includes(email)).toBe(false);
  });

  it("redacts secret_key and camelCase credentials in Action reports", () => {
    withTempDir("traceproof-action-camel-", (dir) => {
      const baseline = cassetteWith("echo", { text: "hi" });
      const candidate = cassetteWith("echo", {
        text: "hi",
        secret_key: "topsecret",
        dbPassword: "camelpw123",
      });
      writeFileSync(join(dir, "baseline.jsonl"), serializeCassette(baseline));
      writeFileSync(join(dir, "candidate.jsonl"), serializeCassette(candidate));
      const summary = join(dir, "summary.md");
      writeFileSync(summary, "");
      const result = spawnSync(process.execPath, [join(repoRoot, "action/run.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          INPUT_BASELINE: "baseline.jsonl",
          INPUT_CANDIDATE: "candidate.jsonl",
          INPUT_REPORT_PATH: "report.md",
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      const report = readFileSync(join(dir, "report.md"), "utf8");
      const stepSummary = readFileSync(summary, "utf8");
      expect(result.status).not.toBe(0);
      for (const output of [result.stdout, report, stepSummary]) {
        expect(output.includes("topsecret")).toBe(false);
        expect(output.includes("camelpw123")).toBe(false);
        expect(output.includes("Report withheld because sanitization")).toBe(false);
      }
    });
  });

  it("does not treat already-redacted placeholders as live Action leaks", () => {
    withTempDir("traceproof-action-placeholder-", (dir) => {
      const frames = cassetteWith("echo", {
        text: "hi",
        note: "MY_API_TOKEN=[REDACTED:credential-assignment]",
      });
      writeFileSync(join(dir, "baseline.jsonl"), serializeCassette(frames));
      writeFileSync(join(dir, "candidate.jsonl"), serializeCassette(frames));
      const result = spawnSync(process.execPath, [join(repoRoot, "action/run.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          INPUT_BASELINE: "baseline.jsonl",
          INPUT_CANDIDATE: "candidate.jsonl",
          INPUT_REPORT_PATH: "report.md",
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("PASS");
      expect(result.stdout.includes("Report withheld because sanitization")).toBe(false);
    });
  });

  it("passes identical redacted credential table cells and still fails closed beside a placeholder", () => {
    withTempDir("traceproof-action-table-redact-", (dir) => {
      const redactedTools = [
        "MY_API_TOKEN=secret123",
        "secret_key=topsecret",
        "dbPassword=camelpw123",
      ];
      const sealed = sealCassette(
        [
          HEADER,
          ...redactedTools.flatMap((tool, index) => [
            {
              kind: "request" as const,
              seq: index + 1,
              ts: "2026-12-29T00:00:00.000Z",
              method: "tools/call",
              tool,
              args: { text: "hi" },
            },
            {
              kind: "response" as const,
              seq: index + 1,
              ts: "2026-12-29T00:00:00.000Z",
              result: mcpText({ ok: true }),
              latencyMs: 4,
              tokens: 3,
            },
          ]),
        ],
        { redact: true },
      );
      writeFileSync(join(dir, "baseline.jsonl"), serializeCassette(sealed));
      writeFileSync(join(dir, "candidate.jsonl"), serializeCassette(sealed));
      const summary = join(dir, "summary.md");
      writeFileSync(summary, "");
      const pass = spawnSync(process.execPath, [join(repoRoot, "action/run.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          INPUT_BASELINE: "baseline.jsonl",
          INPUT_CANDIDATE: "candidate.jsonl",
          INPUT_REPORT_PATH: "report.md",
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      const report = readFileSync(join(dir, "report.md"), "utf8");
      expect(pass.status, pass.stderr).toBe(0);
      expect(pass.stdout).toContain("PASS");
      expect(pass.stdout).toContain("| # | Baseline | Candidate |");
      expect(pass.stdout).toContain("[REDACTED:credential-assignment]");
      expect(pass.stdout.includes("secret123")).toBe(false);
      expect(pass.stdout.includes("topsecret")).toBe(false);
      expect(pass.stdout.includes("camelpw123")).toBe(false);
      expect(pass.stdout.includes("Report withheld because sanitization")).toBe(false);
      expect(report).toContain("[REDACTED:credential-assignment]");
      expect(readFileSync(summary, "utf8")).toContain("[REDACTED:credential-assignment]");

      const mixed = sealCassette(
        [
          HEADER,
          {
            kind: "request",
            seq: 1,
            ts: "2026-12-29T00:00:00.000Z",
            method: "tools/call",
            tool: "secret_key=[REDACTED:credential-assignment] dbPassword=camelpw123",
            args: { text: "hi" },
          },
          {
            kind: "response",
            seq: 1,
            ts: "2026-12-29T00:00:00.000Z",
            result: mcpText({ ok: true }),
            latencyMs: 4,
            tokens: 3,
          },
        ],
        { redact: false },
      );
      writeFileSync(join(dir, "candidate.jsonl"), serializeCassette(mixed));
      const fail = spawnSync(process.execPath, [join(repoRoot, "action/run.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          INPUT_BASELINE: "baseline.jsonl",
          INPUT_CANDIDATE: "candidate.jsonl",
          INPUT_REPORT_PATH: "report.md",
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
        },
      });
      expect(fail.status).not.toBe(0);
      expect(fail.stdout.includes("camelpw123")).toBe(false);
    });
  });

  it("compares a 70k-character tool name without hanging", () => {
    withTempDir("traceproof-long-tool-", (dir) => {
      const tool = "x".repeat(70_000);
      const frames = cassetteWith(tool, { text: "hi" });
      writeFileSync(join(dir, "baseline.jsonl"), serializeCassette(frames));
      writeFileSync(join(dir, "candidate.jsonl"), serializeCassette(frames));
      const started = Date.now();
      const result = spawnSync(
        process.execPath,
        [
          join(repoRoot, "packages/traceproof/dist/cli.js"),
          "compare",
          "--baseline",
          "baseline.jsonl",
          "--candidate",
          "candidate.jsonl",
          "--format",
          "markdown",
        ],
        { cwd: dir, encoding: "utf8", timeout: 8000 },
      );
      expect(Date.now() - started).toBeLessThan(8000);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("PASS");
    });
  });

  it("escapes HTML, blocks javascript links, and neutralizes markdown fences", () => {
    const sanitized = sanitizeMarkdownText(
      "<script>alert(1)</script> <img src=x> </details> [x](javascript:alert(1)) ```fence```",
    );
    expect(sanitized.includes("<script>")).toBe(false);
    expect(sanitized.includes("<img")).toBe(false);
    expect(sanitized.includes("</details>")).toBe(false);
    expect(sanitized.toLowerCase().includes("javascript:")).toBe(false);
    expect(sanitized.includes("```")).toBe(false);
    expect(sanitized).toContain("&lt;script&gt;");
  });
});

describe("P1 package manager resolution", () => {
  it("resolves pnpm through corepack or npx when pnpm is absent from PATH", () => {
    withTempDir("traceproof-setup-node-bin-", (binDir) => {
      for (const name of ["node", "corepack", "npx"] as const) {
        const source = findExecutable(name);
        expect(source, `${name} must be installed to simulate setup-node`).not.toBe("");
        symlinkSync(source, join(binDir, name));
      }
      expect(existsSync(join(binDir, "pnpm"))).toBe(false);

      const env = { ...process.env, PATH: [binDir, "/usr/bin", "/bin"].join(":") };
      expect(commandPath("pnpm", env)).toBe("");
      expect(commandPath("node", env)).not.toBe("");
      expect(commandPath("corepack", env)).not.toBe("");
      expect(commandPath("npx", env)).not.toBe("");

      const invocation = resolvePnpmInvocation(env);
      expect(["corepack", "npx", "pnpm"]).toContain(invocation.command);
      const version = runPnpm(["--version"], { env });
      expect(
        version.status,
        `pnpm --version failed\nstdout:\n${version.stdout}\nstderr:\n${version.stderr}`,
      ).toBe(0);
      expect(version.stdout.trim().length).toBeGreaterThan(0);
    });
  });

  it("runs the Action with dist present and pnpm absent from PATH", () => {
    withTempDir("traceproof-action-nopnpm-", (dir) => {
      const baseline = join(dir, "baseline.jsonl");
      const candidate = join(dir, "candidate.jsonl");
      const frames = cassetteWith("echo", { text: "hi" });
      writeFileSync(baseline, serializeCassette(frames));
      writeFileSync(candidate, serializeCassette(frames));
      const result = spawnSync(process.execPath, [join(repoRoot, "action/run.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${pathWithoutPnpm()}:/exec-daemon`,
          INPUT_BASELINE: "baseline.jsonl",
          INPUT_CANDIDATE: "candidate.jsonl",
          INPUT_REPORT_PATH: "report.md",
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("PASS");
    });
  });
});

describe("P2 Action output, comments, paths, and fork permissions", () => {
  it("writes GitHub outputs with heredoc delimiters when values contain newlines", () => {
    const formatted = formatGithubOutput("report_path", "line1\ninjected=true");
    expect(formatted.startsWith("report_path<<")).toBe(true);
    expect(formatted).toContain("line1\ninjected=true");
    expect(formatted.includes("report_path=line1")).toBe(false);
  });

  it("truncates sticky comments under GitHub's 65536 character limit", () => {
    const huge = `## TraceProof regression gate: FAIL\n${"x".repeat(70_000)}`;
    const truncated = truncateComment(huge);
    expect(truncated.length).toBeLessThanOrEqual(65536);
    expect(truncated).toContain(COMMENT_MARKER);
    expect(truncated).toContain("truncated this report");
  });

  it("does not overwrite a user comment that merely quotes the sticky marker", () => {
    const comments = [
      {
        id: 7,
        body: `please look at ${COMMENT_MARKER}`,
        user: { login: "alice", type: "User" },
      },
    ];
    expect(findStickyComment(comments)).toBeUndefined();
    expect(planStickyComment(comments, "report").action).toBe("create");
  });

  it("keeps compare markdown trace labels relative", () => {
    withTempDir("traceproof-relative-", (dir) => {
      const baseline = join(dir, "baseline.jsonl");
      const candidate = join(dir, "candidate.jsonl");
      const frames = cassetteWith("echo", { text: "hi" });
      writeFileSync(baseline, serializeCassette(frames));
      writeFileSync(candidate, serializeCassette(frames));
      const compare = spawnSync(
        process.execPath,
        [
          join(repoRoot, "packages/traceproof/dist/cli.js"),
          "compare",
          "--baseline",
          "baseline.jsonl",
          "--candidate",
          "candidate.jsonl",
          "--format",
          "markdown",
        ],
        { cwd: dir, encoding: "utf8" },
      );
      expect(compare.status).toBe(0);
      expect(compare.stdout).toContain("| trace | baseline.jsonl | candidate.jsonl |");
    });

    withTempDir("traceproof-action-relative-", (dir) => {
      const frames = cassetteWith("echo", { text: "hi" });
      writeFileSync(join(dir, "baseline.jsonl"), serializeCassette(frames));
      writeFileSync(join(dir, "candidate.jsonl"), serializeCassette(frames));
      const result = spawnSync(process.execPath, [join(repoRoot, "action/run.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          INPUT_BASELINE: "baseline.jsonl",
          INPUT_CANDIDATE: "candidate.jsonl",
          INPUT_REPORT_PATH: "report.md",
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const report = readFileSync(join(dir, "report.md"), "utf8");
      expect(report).toContain("| trace | baseline.jsonl | candidate.jsonl |");
      expect(report.includes(dir)).toBe(false);
    });
  });

  it("warns instead of crashing when a fork pull request comment returns HTTP 403", async () => {
    await withTempDirAsync("traceproof-action-403-", async (dir) => {
      const server = createServer((_request, response) => {
        response.writeHead(403, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ message: "Resource not accessible by integration" }));
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("expected TCP address");
        }
        const frames = cassetteWith("echo", { text: "hi" });
        writeFileSync(join(dir, "baseline.jsonl"), serializeCassette(frames));
        writeFileSync(join(dir, "candidate.jsonl"), serializeCassette(frames));
        writeFileSync(join(dir, "event.json"), JSON.stringify({ pull_request: { number: 9 } }));
        const result = await new Promise<{
          status: number | null;
          stdout: string;
          stderr: string;
        }>((resolve, reject) => {
          const child = spawn(process.execPath, [join(repoRoot, "action/run.mjs")], {
            cwd: dir,
            env: {
              ...process.env,
              INPUT_BASELINE: "baseline.jsonl",
              INPUT_CANDIDATE: "candidate.jsonl",
              INPUT_REPORT_PATH: "report.md",
              INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
              INPUT_COMMENT_ON_PR: "true",
              INPUT_GITHUB_TOKEN: "test-token",
              GITHUB_EVENT_NAME: "pull_request",
              GITHUB_EVENT_PATH: join(dir, "event.json"),
              GITHUB_REPOSITORY: "talonlabs/traceproof",
              GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
            },
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk) => {
            stdout += String(chunk);
          });
          child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
          });
          child.on("error", reject);
          child.on("close", (status) => {
            resolve({ status, stdout, stderr });
          });
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toMatch(/HTTP 403/);
        expect(result.stdout).toContain("PASS");

        const skipped = await upsertStickyComment({
          apiUrl: `http://127.0.0.1:${address.port}`,
          owner: "talonlabs",
          repo: "traceproof",
          issueNumber: 9,
          token: "test-token",
          markdown: "report",
        });
        expect(skipped.skipped).toBe(true);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    });
  });
});
