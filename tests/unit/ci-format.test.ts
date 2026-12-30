import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sealCassette, serializeCassette } from "../../packages/traceproof/src/cassette/format.js";
import { formatGithubSummary, formatJunit } from "../../packages/traceproof/src/ci-format.js";
import {
  type ProofReceipt,
  createFinding,
  formatReceipt,
  layerResult,
  sealReceipt,
  verifyReceipt,
} from "../../packages/traceproof/src/receipt.js";
import { dummyGithubPat, runCli, withTempDir } from "./helpers.js";

function failingReceipt(secret: string) {
  return sealReceipt({
    schema: "traceproof.receipt.v1",
    command: "audit",
    layerResults: [
      layerResult(3, "invariants", [
        createFinding(3, "secret-leak", `token ${secret} <script>&"'`),
      ]),
    ],
  });
}

describe("ci formats", () => {
  it("emits escaped JUnit XML without raw secrets", () => {
    const secret = dummyGithubPat();
    const xml = formatJunit(failingReceipt(secret));
    expect(xml.startsWith("<?xml")).toBe(true);
    expect(xml).toContain("<testsuites");
    expect(xml).toContain("<failure");
    expect(xml).toContain("&lt;script&gt;");
    expect(xml.includes(secret)).toBe(false);
    expect(xml).toMatch(/REDACTED/);
    expect(xml.includes("<script>")).toBe(false);
  });

  it("strips XML 1.0 illegal control characters from JUnit output", () => {
    const illegal = ["\u0000", "\u0001", "\u0008", "\u000B", "\u000C", "\u000E", "\u001F"].join("");
    const allowed = "keep\t tab\n newline\r cr";
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "audit",
      layerResults: [
        layerResult(3, "invariants", [
          createFinding(3, "secret-leak", `tool echo${illegal} ${allowed}`),
        ]),
      ],
    });
    const xml = formatJunit(receipt);
    expect(
      [...xml].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return (
          (code >= 0x00 && code <= 0x08) ||
          code === 0x0b ||
          code === 0x0c ||
          (code >= 0x0e && code <= 0x1f)
        );
      }),
    ).toBe(false);
    expect(xml).toContain("keep\t tab");
    expect(xml).toContain("newline");
    expect(xml).toContain("cr");
    expect(xml).toContain("<testsuites");
    expect(xml).toContain("</testsuites>");
  });

  it("strips U+FFFE, U+FFFF, and C0 controls so JUnit output is valid XML", () => {
    const illegal = [
      "\u0000",
      "\u0001",
      "\u0008",
      "\u000B",
      "\u000C",
      "\u001F",
      "\uFFFE",
      "\uFFFF",
    ].join("");
    const receipt = sealReceipt({
      schema: "traceproof.receipt.v1",
      command: "audit",
      layerResults: [
        layerResult(3, "invariants", [
          createFinding(3, "secret-leak", `tool echo${illegal} still-valid`),
        ]),
      ],
    });
    const xml = formatJunit(receipt);
    expect(xml.includes("\uFFFE")).toBe(false);
    expect(xml.includes("\uFFFF")).toBe(false);
    expect(
      [...xml].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return (
          (code >= 0x00 && code <= 0x08) ||
          code === 0x0b ||
          code === 0x0c ||
          (code >= 0x0e && code <= 0x1f) ||
          code === 0xfffe ||
          code === 0xffff
        );
      }),
    ).toBe(false);
    expect(xml).toContain("still-valid");
    const parsed = spawnSync(
      "python3",
      ["-c", "import sys, xml.etree.ElementTree as ET; ET.fromstring(sys.stdin.read())"],
      { input: xml, encoding: "utf8" },
    );
    expect(parsed.status).toBe(0);
    expect(parsed.stderr).toBe("");
  });

  it("redacts secrets in json and text receipt formatters", () => {
    const secret = dummyGithubPat();
    const receipt = failingReceipt(secret);
    const json = formatReceipt(receipt, "json");
    const text = formatReceipt(receipt, "text");
    expect(json.includes(secret)).toBe(false);
    expect(text.includes(secret)).toBe(false);
    expect(json).toMatch(/REDACTED/);
    expect(text).toMatch(/REDACTED/);
    expect(JSON.parse(json).verdict).toBe("fail");
    expect(verifyReceipt(JSON.parse(json) as ProofReceipt)).toBe(true);
  });

  it("emits a GitHub step summary table without raw secrets", () => {
    const secret = dummyGithubPat();
    const markdown = formatGithubSummary(failingReceipt(secret));
    expect(markdown).toContain("| verdict | fail |");
    expect(markdown).toContain("| Finding | Layer | Message |");
    expect(markdown.includes(secret)).toBe(false);
    expect(markdown).toMatch(/REDACTED/);
  });

  it("supports --format junit and github-summary on audit and contract diff", () => {
    withTempDir("traceproof-ci-format-", (dir) => {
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
              kind: "request",
              seq: 1,
              ts: "2026-12-29T00:00:00.000Z",
              method: "tools/call",
              tool: "echo",
              args: { text: "hi" },
            },
          ]),
        ),
      );
      const junit = runCli(["audit", "--cassette", cassette, "--format", "junit"]);
      expect(junit.status).toBe(0);
      expect(junit.stdout).toContain("<testsuites");
      expect(junit.stdout).toContain('failures="0"');

      const summary = runCli(["audit", "--cassette", cassette, "--format", "github-summary"]);
      expect(summary.status).toBe(0);
      expect(summary.stdout).toContain("| verdict | pass |");

      const baseline = join(dir, "baseline.json");
      const candidate = join(dir, "candidate.json");
      const snapshot = {
        schema: "traceproof.contract.v1",
        command: "demo",
        protocolVersion: "2024-11-05",
        stdoutPure: true,
        tools: [{ name: "echo", inputSchema: { type: "object" } }],
        schemaBytes: 10,
        schemaTokens: 3,
        capturedAt: "2026-12-29T00:00:00.000Z",
      };
      writeFileSync(baseline, JSON.stringify(snapshot));
      writeFileSync(candidate, JSON.stringify(snapshot));
      const diff = runCli([
        "contract",
        "diff",
        "--baseline",
        baseline,
        "--candidate",
        candidate,
        "--format",
        "junit",
      ]);
      expect(diff.status).toBe(0);
      expect(diff.stdout).toContain('name="contract diff"');

      const secret = dummyGithubPat();
      writeFileSync(
        baseline,
        JSON.stringify({
          ...snapshot,
          tools: [{ name: secret, inputSchema: { type: "object" } }],
        }),
      );
      writeFileSync(candidate, JSON.stringify({ ...snapshot, tools: [] }));
      const json = runCli([
        "contract",
        "diff",
        "--baseline",
        baseline,
        "--candidate",
        candidate,
        "--format",
        "json",
      ]);
      const text = runCli([
        "contract",
        "diff",
        "--baseline",
        baseline,
        "--candidate",
        candidate,
        "--format",
        "text",
      ]);
      expect(json.status).not.toBe(0);
      expect(text.status).not.toBe(0);
      expect(json.stdout.includes(secret)).toBe(false);
      expect(text.stdout.includes(secret)).toBe(false);
      expect(json.stdout).toMatch(/REDACTED/);
      expect(text.stdout).toMatch(/REDACTED/);
    });
  });
});
