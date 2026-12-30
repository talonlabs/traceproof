import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { convertVtbTrace } from "../../packages/traceproof/src/adapters/vtb.js";
import {
  sealCassette,
  serializeCassette,
  verifyCassetteIntegrity,
} from "../../packages/traceproof/src/cassette/format.js";
import { redactValue } from "../../packages/traceproof/src/cassette/redact.js";
import { diffContracts } from "../../packages/traceproof/src/contract/diff.js";
import { captureContractSnapshot } from "../../packages/traceproof/src/contract/snapshot.js";
import { auditCassette } from "../../packages/traceproof/src/invariants/index.js";
import type { ContractSnapshot } from "../../packages/traceproof/src/types.js";
import {
  brokenServer,
  dummyOpenAiKey,
  repoRoot,
  runCli,
  withTempDir,
  withTempDirAsync,
} from "./helpers.js";

const exporter = join(repoRoot, "scripts", "export-public.mjs");

function snapshot(
  partial: Partial<ContractSnapshot> & Pick<ContractSnapshot, "tools">,
): ContractSnapshot {
  return {
    schema: "traceproof.contract.v1",
    command: "demo",
    protocolVersion: "2024-11-05",
    stdoutPure: true,
    schemaBytes: 10,
    schemaTokens: 3,
    capturedAt: "2026-12-29T00:00:00.000Z",
    ...partial,
  };
}

function initRepo(root: string): void {
  spawnSync("git", ["init"], { cwd: root, encoding: "utf8" });
  spawnSync("git", ["config", "user.email", "export-test@example.com"], { cwd: root });
  spawnSync("git", ["config", "user.name", "Export Test"], { cwd: root });
}

function commitAll(root: string): void {
  spawnSync("git", ["add", "-A"], { cwd: root });
  const commit = spawnSync("git", ["commit", "-m", "fixture"], { cwd: root, encoding: "utf8" });
  expect(commit.status).toBe(0);
}

describe("verification regressions", () => {
  it("redacts structured credential fields and secret object keys before sealing", () => {
    const password = ["plain", "credential", "value"].join("-");
    const apiKey = dummyOpenAiKey();
    const leakedKey = dummyOpenAiKey();
    const raw = {
      apiKey,
      "x-api-key": password,
      token: password,
      access_token: password,
      refresh_token: password,
      secret: password,
      client_secret: password,
      password,
      passwd: password,
      private_key: password,
      nested: { api_key: password },
      [leakedKey]: "visible",
    };
    const redacted = redactValue(raw) as Record<string, unknown>;
    const serialized = JSON.stringify(redacted);
    expect(serialized.includes(password)).toBe(false);
    expect(serialized.includes(apiKey)).toBe(false);
    expect(serialized.includes(leakedKey)).toBe(false);
    expect(redacted["password"]).toBe("[REDACTED]");
    expect(redacted["apiKey"]).toBe("[REDACTED]");

    const frames = sealCassette([
      { kind: "header", version: 1, source: "traceproof", recordedAt: "2026-12-29T00:00:00.000Z" },
      {
        kind: "request",
        seq: 1,
        ts: "2026-12-29T00:00:00.000Z",
        method: "tools/call",
        tool: "login",
        args: { password, apiKey },
      },
    ]);
    expect(verifyCassetteIntegrity(frames).ok).toBe(true);
    expect(serializeCassette(frames).includes(password)).toBe(false);
    expect(serializeCassette(frames).includes(apiKey)).toBe(false);
  });

  it("audits unredacted structured credential fields as secret leaks", () => {
    const password = ["plain", "credential", "value"].join("-");
    const frames = [
      {
        kind: "header" as const,
        version: 1 as const,
        source: "traceproof" as const,
        recordedAt: "2026-12-29T00:00:00.000Z",
      },
      {
        kind: "request" as const,
        seq: 1,
        ts: "2026-12-29T00:00:00.000Z",
        method: "tools/call",
        tool: "login",
        args: { password },
      },
      {
        kind: "footer" as const,
        frameCount: 2,
        sha256: "00",
      },
    ];
    const receipt = auditCassette(frames);
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "secret-leak")).toBe(true);
  });

  it("fails snapshot closed and never writes tool metadata secrets", async () => {
    await withTempDirAsync("traceproof-snap-secret-", async () => {
      const secret = dummyOpenAiKey();
      const previousDefect = process.env["BROKEN_DEFECT"];
      const previousSecret = process.env["TRACEPROOF_RUNTIME_SECRET"];
      process.env["BROKEN_DEFECT"] = "secret-metadata";
      process.env["TRACEPROOF_RUNTIME_SECRET"] = secret;
      try {
        const { snapshot: captured, receipt } = await captureContractSnapshot(
          `node ${brokenServer}`,
        );
        expect(receipt.verdict).toBe("fail");
        expect(receipt.findings.some((finding) => finding.id === "secret-leak")).toBe(true);
        expect(JSON.stringify(captured).includes(secret)).toBe(false);
        expect(JSON.stringify(receipt).includes(secret)).toBe(false);
      } finally {
        process.env["BROKEN_DEFECT"] = previousDefect ?? "none";
        if (previousSecret === undefined) {
          process.env["TRACEPROOF_RUNTIME_SECRET"] = "";
        } else {
          process.env["TRACEPROOF_RUNTIME_SECRET"] = previousSecret;
        }
      }
    });
  });

  it("fails contract diff on incompatible scalar types and union narrowing", () => {
    const baseline = snapshot({
      tools: [
        {
          name: "echo",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string" },
              count: { type: "number" },
              flag: { type: ["string", "number", "boolean"] },
              maybe: { type: ["string", "null"] },
              wide: { type: "integer" },
            },
          },
        },
      ],
    });
    const candidate = snapshot({
      tools: [
        {
          name: "echo",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "integer" },
              count: { type: "integer" },
              flag: { type: ["string", "number"] },
              maybe: { type: "string" },
              wide: { type: "number" },
            },
          },
        },
      ],
    });
    const findings = diffContracts(baseline, candidate);
    const messages = findings.map((finding) => finding.message).join("\n");
    expect(findings.some((finding) => finding.id === "narrowed-type")).toBe(true);
    expect(messages).toMatch(/string -> integer/);
    expect(messages).toMatch(/number -> integer/);
    expect(messages).toMatch(/boolean/);
    expect(messages).toMatch(/null/);
    expect(messages.includes("integer -> number")).toBe(false);
  });

  it("rejects unknown CLI flags fail-closed", () => {
    withTempDir("traceproof-unknown-flag-", (dir) => {
      const cassette = join(dir, "pass.jsonl");
      writeFileSync(
        cassette,
        serializeCassette(
          sealCassette([
            {
              kind: "header",
              version: 1,
              source: "traceproof",
              recordedAt: "2026-12-29T00:00:00.000Z",
            },
            {
              kind: "event",
              seq: 1,
              ts: "2026-12-29T00:00:00.000Z",
              type: "observe",
              tool: "vtb_observe",
            },
          ]),
        ),
      );
      const result = runCli([
        "audit",
        "--cassette",
        cassette,
        "--alow-origin",
        "https://app.example.test",
        "--format",
        "json",
      ]);
      expect(result.status).not.toBe(0);
      expect(`${result.stderr}${result.stdout}`).toMatch(/unknown flag|unrecognized/i);
    });
  });

  it("fails closed when auditing an empty cassette or VTB trace", () => {
    withTempDir("traceproof-empty-audit-", (dir) => {
      const emptyCassette = join(dir, "empty.jsonl");
      writeFileSync(
        emptyCassette,
        serializeCassette(
          sealCassette([
            {
              kind: "header",
              version: 1,
              source: "traceproof",
              recordedAt: "2026-12-29T00:00:00.000Z",
            },
          ]),
        ),
      );
      const cassetteAudit = runCli(["audit", "--cassette", emptyCassette, "--format", "json"]);
      expect(cassetteAudit.status).not.toBe(0);
      expect(JSON.parse(cassetteAudit.stdout).verdict).toBe("fail");

      const emptyVtb = join(dir, "empty-vtb.jsonl");
      writeFileSync(emptyVtb, "");
      const vtbAudit = runCli([
        "audit",
        "--cassette",
        emptyVtb,
        "--from-vtb-trace",
        "--format",
        "json",
      ]);
      expect(vtbAudit.status).not.toBe(0);
      expect(convertVtbTrace("").filter((frame) => frame.kind === "event")).toHaveLength(0);
    });
  });

  it("export-public rejects OpenAI-style secrets, symlinked parents, and untracked symlink targets", () => {
    withTempDir("traceproof-export-openai-", (root) => {
      initRepo(root);
      writeFileSync(join(root, "README.md"), `token ${dummyOpenAiKey()}\n`);
      commitAll(root);
      withTempDir("traceproof-export-dest-", (dest) => {
        const result = spawnSync(process.execPath, [exporter, dest, "--root", root], {
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/fail-closed/);
        expect(result.stderr.includes(dummyOpenAiKey())).toBe(false);
      });
    });

    withTempDir("traceproof-export-parent-", (root) => {
      initRepo(root);
      mkdirSync(join(root, "real"));
      mkdirSync(join(root, "nested"));
      writeFileSync(join(root, "real", "file.txt"), "ok\n");
      writeFileSync(join(root, "nested", "file.txt"), "ok\n");
      writeFileSync(join(root, "README.md"), "ok\n");
      commitAll(root);
      spawnSync("rm", ["-rf", join(root, "nested")]);
      symlinkSync(join(root, "real"), join(root, "nested"));
      withTempDir("traceproof-export-dest-", (dest) => {
        const result = spawnSync(process.execPath, [exporter, dest, "--root", root], {
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/symlink/i);
      });
    });

    withTempDir("traceproof-export-untracked-", (root) => {
      initRepo(root);
      writeFileSync(join(root, "README.md"), "ok\n");
      writeFileSync(join(root, "hidden.txt"), "untracked\n");
      symlinkSync(join(root, "hidden.txt"), join(root, "link.txt"));
      spawnSync("git", ["add", "README.md", "link.txt"], { cwd: root });
      const commit = spawnSync("git", ["commit", "-m", "fixture"], { cwd: root, encoding: "utf8" });
      expect(commit.status).toBe(0);
      withTempDir("traceproof-export-dest-", (dest) => {
        const result = spawnSync(process.execPath, [exporter, dest, "--root", root], {
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/untracked|symlink/i);
      });
    });
  });
});
