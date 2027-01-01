import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMMENT_MARKER,
  findStickyComment,
  planStickyComment,
  upsertStickyComment,
  wrapStickyComment,
} from "../../action/comment.mjs";
import { sealCassette, serializeCassette } from "../../packages/traceproof/src/cassette/format.js";
import type { CassetteFrame } from "../../packages/traceproof/src/types.js";
import { dummyOpenAiKey, repoRoot, withTempDir, withTempDirAsync } from "./helpers.js";

const HEADER = {
  kind: "header" as const,
  version: 1 as const,
  source: "traceproof" as const,
  recordedAt: "2026-12-29T00:00:00.000Z",
};

function mcpText(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function passCassette(leak?: string): CassetteFrame[] {
  const ts = "2026-12-29T00:00:00.000Z";
  const frames: CassetteFrame[] = [
    HEADER,
    {
      kind: "request",
      seq: 1,
      ts,
      method: "tools/call",
      tool: "echo",
      args: { text: "hi" },
    },
    {
      kind: "response",
      seq: 1,
      ts,
      result: leak ? mcpText({ text: "hi", debug: leak }) : mcpText({ text: "hi" }),
      latencyMs: 4,
      tokens: 3,
    },
  ];
  return sealCassette(frames, { redact: leak === undefined });
}

function runAction(
  env: NodeJS.ProcessEnv,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(repoRoot, "action/run.mjs")], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe("sticky PR comment helpers", () => {
  it("wraps markdown with a stable marker and updates the existing comment in place", () => {
    const first = wrapStickyComment("## TraceProof regression gate: PASS\n");
    expect(first.startsWith(COMMENT_MARKER)).toBe(true);
    expect(wrapStickyComment(first)).toBe(first.endsWith("\n") ? first : `${first}\n`);

    const comments = [
      { id: 11, body: "unrelated", user: { login: "alice", type: "User" } },
      {
        id: 22,
        body: `${COMMENT_MARKER}\nold report`,
        user: { login: "github-actions[bot]", type: "Bot" },
      },
    ];
    expect(findStickyComment(comments)?.id).toBe(22);
    const update = planStickyComment(comments, "## TraceProof regression gate: FAIL\n");
    expect(update).toEqual({
      action: "update",
      commentId: 22,
      body: `${COMMENT_MARKER}\n## TraceProof regression gate: FAIL\n`,
    });
    const created = planStickyComment(
      [{ id: 1, body: "hello", user: { login: "alice", type: "User" } }],
      "report",
    );
    expect(created.action).toBe("create");
    expect(created.body.startsWith(COMMENT_MARKER)).toBe(true);
  });

  it("upserts through the GitHub comments API without creating duplicates", async () => {
    const comments: Array<{
      id: number;
      body: string;
      user: { login: string; type: string };
    }> = [];
    const server = createServer((request, response) => {
      const url = request.url ?? "";
      if (request.method === "GET" && url.includes("/issues/7/comments")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(comments));
        return;
      }
      if (request.method === "POST" && url.endsWith("/issues/7/comments")) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => chunks.push(chunk as Buffer));
        request.on("end", () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { body: string };
          const created = {
            id: 99,
            body: payload.body,
            user: { login: "github-actions[bot]", type: "Bot" },
          };
          comments.push(created);
          response.writeHead(201, { "Content-Type": "application/json" });
          response.end(JSON.stringify(created));
        });
        return;
      }
      if (request.method === "PATCH" && url.includes("/issues/comments/99")) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => chunks.push(chunk as Buffer));
        request.on("end", () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { body: string };
          const existing = comments[0];
          if (existing) {
            existing.body = payload.body;
          }
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify(existing ?? { id: 99, body: payload.body }));
        });
        return;
      }
      response.writeHead(404);
      response.end("missing");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected TCP address");
      }
      const apiUrl = `http://127.0.0.1:${address.port}`;
      const first = await upsertStickyComment({
        apiUrl,
        owner: "talonlabs",
        repo: "traceproof",
        issueNumber: 7,
        token: "test-token",
        markdown: "first report",
      });
      expect(first.action).toBe("create");
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toContain(COMMENT_MARKER);

      const second = await upsertStickyComment({
        apiUrl,
        owner: "talonlabs",
        repo: "traceproof",
        issueNumber: 7,
        token: "test-token",
        markdown: "second report",
      });
      expect(second.action).toBe("update");
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toContain("second report");
      expect(comments[0]?.body).not.toContain("first report");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe("github action runner", () => {
  it("passes identical traces, writes outputs, and fails closed on regressions", () => {
    withTempDir("traceproof-action-pass-", (dir) => {
      const baseline = join(dir, "baseline.jsonl");
      const candidate = join(dir, "candidate.jsonl");
      const report = join(dir, "report.md");
      const output = join(dir, "github-output.txt");
      const summary = join(dir, "summary.md");
      writeFileSync(baseline, serializeCassette(passCassette()));
      writeFileSync(candidate, serializeCassette(passCassette()));
      writeFileSync(output, "");
      writeFileSync(summary, "");

      const spec = join(dir, "spec.json");
      writeFileSync(spec, JSON.stringify({ expectedSequence: ["echo"], sequenceMode: "exact" }));
      const pass = runAction(
        {
          INPUT_BASELINE: baseline,
          INPUT_CANDIDATE: candidate,
          INPUT_SPEC: spec,
          INPUT_REPORT_PATH: report,
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
        },
        dir,
      );
      expect(pass.status, pass.stderr).toBe(0);
      expect(pass.stdout).toContain("## TraceProof regression gate: PASS");
      expect(pass.stdout).toContain("| # | Baseline | Candidate |");
      expect(pass.stdout.includes('"schema": "traceproof.receipt.v1"')).toBe(false);
      expect(readFileSync(report, "utf8")).toContain("PASS");
      expect(readFileSync(summary, "utf8")).toContain("TraceProof regression gate");
      const outputs = readFileSync(output, "utf8");
      expect(outputs).toContain("passed=true");
      expect(outputs).toContain("regressions=0");
      expect(outputs).toContain(`report_path=${report}`);

      writeFileSync(
        candidate,
        serializeCassette(
          sealCassette([
            HEADER,
            {
              kind: "request",
              seq: 1,
              ts: "2026-12-29T00:00:00.000Z",
              method: "tools/call",
              tool: "echo",
              args: { text: "hi" },
            },
            {
              kind: "response",
              seq: 1,
              ts: "2026-12-29T00:00:00.000Z",
              result: mcpText({ text: "hi" }),
              latencyMs: 4,
              tokens: 3,
            },
            {
              kind: "request",
              seq: 2,
              ts: "2026-12-29T00:00:00.000Z",
              method: "tools/call",
              tool: "ping",
              args: {},
            },
            {
              kind: "response",
              seq: 2,
              ts: "2026-12-29T00:00:00.000Z",
              result: mcpText({ ok: true }),
            },
          ]),
        ),
      );
      const fail = runAction(
        {
          INPUT_BASELINE: baseline,
          INPUT_CANDIDATE: candidate,
          INPUT_REPORT_PATH: report,
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
        },
        dir,
      );
      expect(fail.status).not.toBe(0);
      expect(fail.stdout).toContain("FAIL");
      expect(fail.stdout).toContain("sequence-drift");
    });
  });

  it("fails closed on candidate secret leaks without printing the raw secret", () => {
    withTempDir("traceproof-action-redact-", (dir) => {
      const leak = dummyOpenAiKey();
      const baseline = join(dir, "baseline.jsonl");
      const candidate = join(dir, "candidate.jsonl");
      writeFileSync(baseline, serializeCassette(passCassette()));
      writeFileSync(candidate, serializeCassette(passCassette(leak)));
      const result = runAction(
        {
          INPUT_BASELINE: baseline,
          INPUT_CANDIDATE: candidate,
          INPUT_REPORT_PATH: join(dir, "report.md"),
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
        },
        dir,
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout.includes(leak)).toBe(false);
      expect(readFileSync(join(dir, "report.md"), "utf8").includes(leak)).toBe(false);
      expect(result.stdout).toMatch(/secret-leak|FAIL|REDACTED/);
    });
  });

  it("posts and updates a sticky pull request comment", async () => {
    await withTempDirAsync("traceproof-action-comment-", async (dir) => {
      const comments: Array<{
        id: number;
        body: string;
        user: { login: string; type: string };
      }> = [];
      const server = createServer((request, response) => {
        const url = request.url ?? "";
        if (request.method === "GET" && url.includes("/issues/3/comments")) {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify(comments));
          return;
        }
        if (request.method === "POST" && url.endsWith("/issues/3/comments")) {
          const chunks: Buffer[] = [];
          request.on("data", (chunk) => chunks.push(chunk as Buffer));
          request.on("end", () => {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { body: string };
            const created = {
              id: 5,
              body: payload.body,
              user: { login: "github-actions[bot]", type: "Bot" },
            };
            comments.push(created);
            response.writeHead(201, { "Content-Type": "application/json" });
            response.end(JSON.stringify(created));
          });
          return;
        }
        if (request.method === "PATCH" && url.includes("/issues/comments/5")) {
          const chunks: Buffer[] = [];
          request.on("data", (chunk) => chunks.push(chunk as Buffer));
          request.on("end", () => {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { body: string };
            if (comments[0]) {
              comments[0].body = payload.body;
            }
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify(comments[0] ?? { id: 5, body: payload.body }));
          });
          return;
        }
        response.writeHead(404);
        response.end("missing");
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("expected TCP address");
        }
        const baseline = join(dir, "baseline.jsonl");
        const candidate = join(dir, "candidate.jsonl");
        const eventPath = join(dir, "event.json");
        writeFileSync(baseline, serializeCassette(passCassette()));
        writeFileSync(candidate, serializeCassette(passCassette()));
        writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 3 } }));
        const env = {
          INPUT_BASELINE: baseline,
          INPUT_CANDIDATE: candidate,
          INPUT_REPORT_PATH: join(dir, "report.md"),
          INPUT_CLI_PATH: join(repoRoot, "packages/traceproof/dist/cli.js"),
          INPUT_COMMENT_ON_PR: "true",
          INPUT_GITHUB_TOKEN: "test-token",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_REPOSITORY: "talonlabs/traceproof",
          GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
        };
        const first = await runActionAsync(env, dir);
        expect(first.status, first.stderr).toBe(0);
        expect(comments).toHaveLength(1);
        expect(comments[0]?.body).toContain(COMMENT_MARKER);

        const second = await runActionAsync(env, dir);
        expect(second.status, second.stderr).toBe(0);
        expect(comments).toHaveLength(1);
        expect(comments[0]?.body).toContain("TraceProof regression gate");
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    });
  });
});

function runActionAsync(
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, "action/run.mjs")], {
      cwd,
      env: { ...process.env, ...env },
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
}
