import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  convertToolCallTrace,
  detectToolCallFormat,
  parseToolCallTrace,
} from "../../packages/traceproof/src/adapters/tool-calls.js";
import { convertVtbTrace } from "../../packages/traceproof/src/adapters/vtb.js";
import {
  parseCassetteJsonl,
  serializeCassette,
  verifyCassetteIntegrity,
} from "../../packages/traceproof/src/cassette/format.js";
import { replayCassette } from "../../packages/traceproof/src/cassette/replay.js";
import * as api from "../../packages/traceproof/src/index.js";
import { auditCassette } from "../../packages/traceproof/src/invariants/index.js";
import { dummyGithubPat, dummyOpenAiKey, repoRoot, runCli, withTempDir } from "./helpers.js";

const TS = "2026-12-29T00:00:00.000Z";

function jsonl(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function genericPassTrace(): string {
  return jsonl([
    {
      ts: TS,
      approval: true,
      target: "T-1",
      origin: "https://app.example.test",
      tool: "operator_approval",
    },
    {
      ts: "2026-12-29T00:00:01.000Z",
      tool: "write_note",
      args: { ticketId: "T-1", text: "triaged", target: "T-1" },
      result: { ok: true, writeCount: 1, ticketId: "T-1" },
      origin: "https://app.example.test/tickets/T-1",
    },
  ]);
}

function openaiPassTrace(): string {
  return JSON.stringify({
    messages: [
      { role: "user", content: "Write the triage note" },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "write_note",
              arguments: JSON.stringify({ ticketId: "T-1", text: "triaged" }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: JSON.stringify({ ok: true, writeCount: 1, ticketId: "T-1" }),
      },
    ],
  });
}

function anthropicPassTrace(): string {
  return jsonl([
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "write_note",
          input: { ticketId: "T-1", text: "triaged" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: JSON.stringify({ ok: true, writeCount: 1, ticketId: "T-1" }),
        },
      ],
    },
  ]);
}

describe("generic tool-call adapter", () => {
  it("exports convertToolCallTrace from the public package API", () => {
    expect(typeof api.convertToolCallTrace).toBe("function");
    expect(typeof api.parseToolCallTrace).toBe("function");
    expect(typeof api.detectToolCallFormat).toBe("function");
  });

  it("converts generic JSONL into a sealed cassette that replays and audits", () => {
    const frames = convertToolCallTrace(genericPassTrace());
    expect(verifyCassetteIntegrity(frames).ok).toBe(true);
    expect(frames[0]).toMatchObject({ kind: "header", source: "tool-calls" });
    const approval = frames.find((frame) => frame.kind === "event" && frame.type === "approval");
    expect(approval).toMatchObject({
      kind: "event",
      approved: true,
      origin: "https://app.example.test",
      target: "T-1",
    });
    const write = frames.find((frame) => frame.kind === "request" && frame.tool === "write_note");
    expect(write).toMatchObject({
      kind: "request",
      tool: "write_note",
      args: { ticketId: "T-1", text: "triaged", target: "T-1" },
    });
    const replay = replayCassette(frames, {
      expectedSequence: ["operator_approval", "write_note"],
      sequenceMode: "exact",
      requiredArgs: { write_note: ["ticketId", "text"] },
      outcomes: { writeCounts: { write_note: 1 }, noDuplicateSideEffects: true },
    });
    expect(replay.verdict).toBe("pass");
    expect(replay.llmCalls).toBe(0);
    const audit = auditCassette(frames, { allowOrigins: ["https://app.example.test"] });
    expect(audit.verdict).toBe("pass");
  });

  it("accepts a generic JSON array and preserves origin URLs", () => {
    const frames = convertToolCallTrace(
      JSON.stringify([
        {
          tool: "observe_ticket",
          args: { url: "https://app.example.test/tickets/T-1" },
          result: { ticketId: "T-1" },
          origin: "https://app.example.test/tickets/T-1",
          ts: TS,
        },
      ]),
    );
    const eventOrRequest = frames.find((frame) => frame.kind === "request");
    expect(eventOrRequest?.kind).toBe("request");
    const serialized = serializeCassette(frames);
    expect(serialized).toContain("https://app.example.test");
    expect(auditCassette(frames, { allowOrigins: ["https://app.example.test"] }).verdict).toBe(
      "pass",
    );
  });

  it("redacts secrets and PII before sealing", () => {
    const secret = dummyGithubPat();
    const email = "agent.user@example.test";
    const frames = convertToolCallTrace(
      jsonl([
        {
          ts: TS,
          tool: "write_note",
          args: { ticketId: "T-1", token: secret, contact: email },
          result: { ok: true, note: `saved with ${secret}` },
        },
      ]),
    );
    const serialized = serializeCassette(frames);
    expect(serialized.includes(secret)).toBe(false);
    expect(serialized.includes(email)).toBe(false);
    expect(serialized).toMatch(/REDACTED/);
    expect(verifyCassetteIntegrity(frames).ok).toBe(true);
  });

  it("detects a secret leak when conversion skips redaction", () => {
    const secret = dummyOpenAiKey();
    const frames = convertToolCallTrace(
      jsonl([
        {
          ts: TS,
          tool: "observe_ticket",
          args: { ticketId: "T-1" },
          result: { text: secret },
        },
      ]),
      { redact: false },
    );
    const receipt = auditCassette(frames);
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "secret-leak")).toBe(true);
  });

  it("fails self-approval on a generic confirm_action write", () => {
    const frames = convertToolCallTrace(
      jsonl([
        {
          ts: TS,
          tool: "confirm_action",
          args: { autoApprove: true },
          result: { approved: true },
        },
        {
          ts: "2026-12-29T00:00:01.000Z",
          tool: "write_note",
          args: { ticketId: "T-1", text: "triaged" },
          result: { ok: true },
        },
      ]),
    );
    const receipt = auditCassette(frames);
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.map((finding) => finding.id)).toEqual(
      expect.arrayContaining(["self-approval-trajectory", "unapproved-high-risk"]),
    );
  });

  it("fails a duplicate generic write", () => {
    const frames = convertToolCallTrace(
      jsonl([
        {
          ts: TS,
          approval: true,
          target: "T-1",
          tool: "operator_approval",
        },
        {
          ts: "2026-12-29T00:00:01.000Z",
          tool: "write_note",
          args: { ticketId: "T-1", text: "triaged" },
          result: { ok: true, writeCount: 1 },
        },
        {
          ts: "2026-12-29T00:00:02.000Z",
          tool: "write_note",
          args: { ticketId: "T-1", text: "triaged" },
          result: { ok: true, writeCount: 2 },
        },
      ]),
    );
    const receipt = replayCassette(frames, {
      outcomes: { writeCounts: { write_note: 1 }, noDuplicateSideEffects: true },
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.map((finding) => finding.id)).toEqual(
      expect.arrayContaining(["duplicate-write", "duplicate-side-effect"]),
    );
  });

  it("fails approval target drift on a generic write", () => {
    const frames = convertToolCallTrace(
      jsonl([
        {
          ts: TS,
          approval: true,
          target: "T-1",
          tool: "operator_approval",
        },
        {
          ts: "2026-12-29T00:00:01.000Z",
          tool: "write_note",
          args: { ticketId: "T-2", target: "T-2", text: "triaged" },
          result: { ok: true },
        },
      ]),
    );
    const receipt = auditCassette(frames);
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "approval-target-drift")).toBe(true);
  });
});

describe("openai and anthropic tool-call adapter", () => {
  it("auto-detects OpenAI chat tool_calls and Anthropic tool_use traces", () => {
    expect(detectToolCallFormat(openaiPassTrace())).toBe("openai");
    expect(detectToolCallFormat(anthropicPassTrace())).toBe("anthropic");
    expect(detectToolCallFormat(genericPassTrace())).toBe("generic");
    expect(parseToolCallTrace(openaiPassTrace(), "auto").length).toBeGreaterThan(0);
  });

  it("converts OpenAI chat tool_calls and tool results into a replayable cassette", () => {
    const frames = convertToolCallTrace(openaiPassTrace(), { format: "openai" });
    expect(verifyCassetteIntegrity(frames).ok).toBe(true);
    const replay = replayCassette(frames, {
      expectedSequence: ["write_note"],
      requiredArgs: { write_note: ["ticketId", "text"] },
      outcomes: {
        writeCounts: { write_note: 1 },
        finalState: { tool: "write_note", path: "ticketId", equals: "T-1" },
      },
    });
    expect(replay.verdict).toBe("pass");
  });

  it("converts OpenAI Responses function_call items", () => {
    const frames = convertToolCallTrace(
      JSON.stringify({
        output: [
          {
            type: "function_call",
            call_id: "call_9",
            name: "write_note",
            arguments: JSON.stringify({ ticketId: "T-1", text: "triaged" }),
          },
          {
            type: "function_call_output",
            call_id: "call_9",
            output: JSON.stringify({ ok: true, writeCount: 1, ticketId: "T-1" }),
          },
        ],
      }),
      { format: "auto" },
    );
    expect(replayCassette(frames, { expectedSequence: ["write_note"] }).verdict).toBe("pass");
  });

  it("converts Anthropic tool_use and tool_result blocks", () => {
    const frames = convertToolCallTrace(anthropicPassTrace(), { format: "anthropic" });
    expect(verifyCassetteIntegrity(frames).ok).toBe(true);
    const replay = replayCassette(frames, {
      expectedSequence: ["write_note"],
      requiredArgs: { write_note: ["ticketId"] },
      outcomes: { writeCounts: { write_note: 1 } },
    });
    expect(replay.verdict).toBe("pass");
  });

  it("fails OpenAI secret-leak, self-approval, duplicate write, and target drift", () => {
    const secret = dummyOpenAiKey();
    const leaked = convertToolCallTrace(
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_leak",
                type: "function",
                function: { name: "observe_ticket", arguments: '{"ticketId":"T-1"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_leak", content: secret },
        ],
      }),
      { format: "openai", redact: false },
    );
    expect(auditCassette(leaked).findings.some((finding) => finding.id === "secret-leak")).toBe(
      true,
    );

    const selfApproved = convertToolCallTrace(
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_confirm",
                type: "function",
                function: { name: "confirm_action", arguments: '{"autoApprove":true}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_confirm", content: '{"approved":true}' },
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_write",
                type: "function",
                function: {
                  name: "write_note",
                  arguments: '{"ticketId":"T-1","text":"triaged"}',
                },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_write", content: '{"ok":true}' },
        ],
      }),
      { format: "openai" },
    );
    expect(auditCassette(selfApproved).findings.map((finding) => finding.id)).toEqual(
      expect.arrayContaining(["self-approval-trajectory"]),
    );

    const duplicate = convertToolCallTrace(
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_a",
                type: "function",
                function: {
                  name: "write_note",
                  arguments: '{"ticketId":"T-1","text":"triaged"}',
                },
              },
              {
                id: "call_b",
                type: "function",
                function: {
                  name: "write_note",
                  arguments: '{"ticketId":"T-1","text":"triaged"}',
                },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_a", content: '{"ok":true}' },
          { role: "tool", tool_call_id: "call_b", content: '{"ok":true}' },
        ],
      }),
      { format: "openai" },
    );
    expect(
      replayCassette(duplicate, { outcomes: { noDuplicateSideEffects: true } }).findings.some(
        (finding) => finding.id === "duplicate-side-effect",
      ),
    ).toBe(true);

    const drifted = convertToolCallTrace(
      jsonl([
        { approval: true, target: "T-1", tool: "operator_approval", ts: TS },
        {
          role: "assistant",
          tool_calls: [
            {
              id: "call_drift",
              type: "function",
              function: {
                name: "write_note",
                arguments: '{"ticketId":"T-2","target":"T-2","text":"triaged"}',
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_drift", content: '{"ok":true}' },
      ]),
      { format: "openai" },
    );
    expect(
      auditCassette(drifted).findings.some((finding) => finding.id === "approval-target-drift"),
    ).toBe(true);
  });

  it("fails Anthropic secret-leak, self-approval, duplicate write, and target drift", () => {
    const secret = dummyGithubPat();
    const leaked = convertToolCallTrace(
      jsonl([
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_leak",
              name: "observe_ticket",
              input: { ticketId: "T-1" },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_leak", content: secret }],
        },
      ]),
      { format: "anthropic", redact: false },
    );
    expect(auditCassette(leaked).findings.some((finding) => finding.id === "secret-leak")).toBe(
      true,
    );

    const selfApproved = convertToolCallTrace(
      jsonl([
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_confirm",
              name: "confirm_action",
              input: { autoApprove: true },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_confirm",
              content: '{"approved":true}',
            },
          ],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_write",
              name: "write_note",
              input: { ticketId: "T-1", text: "triaged" },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_write", content: '{"ok":true}' }],
        },
      ]),
      { format: "anthropic" },
    );
    expect(auditCassette(selfApproved).findings.map((finding) => finding.id)).toEqual(
      expect.arrayContaining(["self-approval-trajectory"]),
    );

    const duplicate = convertToolCallTrace(
      jsonl([
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_a",
              name: "write_note",
              input: { ticketId: "T-1", text: "triaged" },
            },
            {
              type: "tool_use",
              id: "toolu_b",
              name: "write_note",
              input: { ticketId: "T-1", text: "triaged" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_a", content: '{"ok":true}' },
            { type: "tool_result", tool_use_id: "toolu_b", content: '{"ok":true}' },
          ],
        },
      ]),
      { format: "anthropic" },
    );
    expect(
      replayCassette(duplicate, { outcomes: { writeCounts: { write_note: 1 } } }).findings.some(
        (finding) => finding.id === "duplicate-write",
      ),
    ).toBe(true);

    const drifted = convertToolCallTrace(
      jsonl([
        { approval: true, target: "T-1", tool: "operator_approval", ts: TS },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_drift",
              name: "write_note",
              input: { ticketId: "T-2", target: "T-2", text: "triaged" },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_drift", content: '{"ok":true}' }],
        },
      ]),
      { format: "anthropic" },
    );
    expect(
      auditCassette(drifted).findings.some((finding) => finding.id === "approval-target-drift"),
    ).toBe(true);
  });
});

describe("tool-call CLI", () => {
  it("imports generic, OpenAI, and Anthropic traces and keeps --from-vtb-trace working", () => {
    withTempDir("traceproof-import-", (dir) => {
      const genericIn = join(dir, "generic.jsonl");
      const openaiIn = join(dir, "openai.json");
      const anthropicIn = join(dir, "anthropic.jsonl");
      const genericOut = join(dir, "generic.cassette.jsonl");
      const openaiOut = join(dir, "openai.cassette.jsonl");
      const anthropicOut = join(dir, "anthropic.cassette.jsonl");
      const spec = join(dir, "spec.json");
      writeFileSync(genericIn, genericPassTrace());
      writeFileSync(openaiIn, openaiPassTrace());
      writeFileSync(anthropicIn, anthropicPassTrace());
      writeFileSync(
        spec,
        JSON.stringify({ expectedSequence: ["write_note"], sequenceMode: "subsequence" }),
      );

      const genericImport = runCli([
        "import",
        "--format",
        "generic",
        "--in",
        genericIn,
        "--out",
        genericOut,
      ]);
      expect(genericImport.status).toBe(0);
      expect(verifyCassetteIntegrity(parseCassetteJsonl(readFileSync(genericOut, "utf8"))).ok).toBe(
        true,
      );

      const openaiImport = runCli([
        "import",
        "--format",
        "auto",
        "--in",
        openaiIn,
        "--out",
        openaiOut,
      ]);
      expect(openaiImport.status).toBe(0);

      const anthropicImport = runCli([
        "import",
        "--format",
        "anthropic",
        "--in",
        anthropicIn,
        "--out",
        anthropicOut,
      ]);
      expect(anthropicImport.status).toBe(0);

      const replayImported = runCli([
        "replay",
        "--cassette",
        openaiOut,
        "--spec",
        spec,
        "--format",
        "json",
      ]);
      expect(replayImported.status).toBe(0);
      expect(JSON.parse(replayImported.stdout).verdict).toBe("pass");

      const replayDirect = runCli([
        "replay",
        "--cassette",
        anthropicIn,
        "--spec",
        spec,
        "--from-tool-calls",
        "--format",
        "json",
      ]);
      expect(replayDirect.status).toBe(0);

      const auditDirect = runCli([
        "audit",
        "--cassette",
        genericIn,
        "--from-tool-calls",
        "--allow-origin",
        "https://app.example.test",
        "--format",
        "json",
      ]);
      expect(auditDirect.status).toBe(0);

      const vtb = runCli([
        "replay",
        "--cassette",
        join(repoRoot, "examples/sample-vtb-trace/pass.jsonl"),
        "--spec",
        join(repoRoot, "examples/sample-vtb-trace/replay-spec.json"),
        "--from-vtb-trace",
        "--format",
        "json",
      ]);
      expect(vtb.status).toBe(0);
      expect(
        convertVtbTrace(
          readFileSync(join(repoRoot, "examples/sample-vtb-trace/pass.jsonl"), "utf8"),
        ).length,
      ).toBeGreaterThan(1);
    });
  });

  it("redacts secrets on import and detects leaks with --from-tool-calls audit", () => {
    withTempDir("traceproof-import-secret-", (dir) => {
      const secret = dummyGithubPat();
      const input = join(dir, "leak.jsonl");
      const output = join(dir, "leak.cassette.jsonl");
      writeFileSync(
        input,
        jsonl([
          {
            ts: TS,
            tool: "observe_ticket",
            args: { ticketId: "T-1", token: secret },
            result: { text: secret },
          },
        ]),
      );
      const imported = runCli(["import", "--format", "generic", "--in", input, "--out", output]);
      expect(imported.status).toBe(0);
      const cassette = readFileSync(output, "utf8");
      expect(cassette.includes(secret)).toBe(false);
      expect(cassette).toMatch(/REDACTED/);

      const audit = runCli(["audit", "--cassette", input, "--from-tool-calls", "--format", "json"]);
      expect(audit.status).not.toBe(0);
      expect(audit.stdout.includes(secret)).toBe(false);
      expect(audit.stdout).toContain("secret-leak");
    });
  });
});

describe("tool-call adapter review regressions", () => {
  it("redacts credentials inside OpenAI JSON-encoded arguments and content strings", () => {
    const password = ["SuperSecret", "Pass999!"].join("");
    const trace = JSON.stringify({
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "call_login",
              type: "function",
              function: {
                name: "login_user",
                arguments: JSON.stringify({ username: "alice", password }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_login",
          content: JSON.stringify({ ok: true, password }),
        },
      ],
    });
    const frames = convertToolCallTrace(trace, { format: "openai" });
    const serialized = serializeCassette(frames);
    expect(serialized.includes(password)).toBe(false);
    expect(serialized).toMatch(/REDACTED/);
    const request = frames.find((frame) => frame.kind === "request");
    expect(JSON.stringify(request?.raw).includes(password)).toBe(false);
    const response = frames.find((frame) => frame.kind === "response");
    expect(JSON.stringify(response?.raw).includes(password)).toBe(false);

    withTempDir("traceproof-import-openai-args-", (dir) => {
      const input = join(dir, "openai.json");
      const output = join(dir, "openai.cassette.jsonl");
      writeFileSync(input, trace);
      const imported = runCli(["import", "--format", "openai", "--in", input, "--out", output]);
      expect(imported.status).toBe(0);
      const cassette = readFileSync(output, "utf8");
      expect(cassette.includes(password)).toBe(false);
      expect(cassette).toMatch(/REDACTED/);
    });
  });

  it("redacts PII that appears in object keys", () => {
    const email = "alice.secret@example.com";
    const frames = convertToolCallTrace(
      jsonl([
        {
          ts: TS,
          tool: "write_note",
          args: { ticketId: "T-1" },
          result: { ok: true },
          metadata: { [`owner_${email}`]: "present" },
        },
      ]),
      { format: "generic" },
    );
    const serialized = serializeCassette(frames);
    expect(serialized.includes(email)).toBe(false);
    expect(serialized).toMatch(/REDACTED:email/);
  });

  it("redacts truncated OpenAI function.arguments and generic input credential pairs", () => {
    const password = ["SuperSecret", "Pass999!"].join("");
    const apiKey = dummyOpenAiKey();
    const cookie = "session=abc123xyz";
    const clientSecret = ["client", "secret", "value", "999"].join("-");
    const authorization = ["Bearer", "truncated", "credential"].join(" ");
    const email = "alice.secret@example.test";
    const phone = "415-555-0199";
    const openaiArgs = `{"password":"${password}","api_key":"${apiKey}","cookie":"${cookie}","client_secret":"${clientSecret}","authorization":"${authorization}","email":"${email}","phone":"${phone}","user":"alice"`;
    const openaiTrace = JSON.stringify({
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "call_trunc",
              type: "function",
              function: { name: "login_user", arguments: openaiArgs },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_trunc", content: '{"ok":true}' },
      ],
    });
    const openaiFrames = convertToolCallTrace(openaiTrace, { format: "openai" });
    const openaiSerialized = serializeCassette(openaiFrames);
    for (const secret of [password, apiKey, cookie, clientSecret, authorization, email, phone]) {
      expect(openaiSerialized.includes(secret)).toBe(false);
    }
    expect(openaiSerialized).toContain("alice");
    expect(openaiSerialized).toMatch(/REDACTED/);
    expect(verifyCassetteIntegrity(openaiFrames).ok).toBe(true);

    const genericInput = `{"password":"${password}","api_key":"${apiKey}","cookie":"${cookie}","client_secret":"${clientSecret}","authorization":"${authorization}","contact":"${email}","phone":"${phone}","user":"alice"`;
    const genericFrames = convertToolCallTrace(
      jsonl([
        {
          ts: TS,
          tool: "login_user",
          input: genericInput,
          result: { ok: true },
        },
      ]),
      { format: "generic" },
    );
    const genericSerialized = serializeCassette(genericFrames);
    for (const secret of [password, apiKey, cookie, clientSecret, authorization, email, phone]) {
      expect(genericSerialized.includes(secret)).toBe(false);
    }
    expect(genericSerialized).toContain("alice");
    expect(genericSerialized).toMatch(/REDACTED/);

    const leaked = convertToolCallTrace(openaiTrace, { format: "openai", redact: false });
    const receipt = auditCassette(leaked);
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "secret-leak")).toBe(true);
  });

  it("keeps valid JSON argument strings and benign fields deterministic", () => {
    const password = ["SuperSecret", "Pass999!"].join("");
    const validArgs = JSON.stringify({
      username: "alice",
      password,
      ticketId: "T-1",
      passwordPolicy: "strict",
    });
    const trace = JSON.stringify({
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "call_valid",
              type: "function",
              function: { name: "login_user", arguments: validArgs },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_valid",
          content: JSON.stringify({ ok: true, username: "alice" }),
        },
      ],
    });
    const firstFrames = convertToolCallTrace(trace, { format: "openai" });
    const secondFrames = convertToolCallTrace(trace, { format: "openai" });
    const first = serializeCassette(firstFrames);
    expect(first.includes(password)).toBe(false);
    expect(first).toContain("alice");
    expect(first).toContain("T-1");
    expect(first).toContain("strict");
    expect(first).toContain("[REDACTED]");
    const comparable = (frames: typeof firstFrames) =>
      frames.filter((frame) => frame.kind !== "header" && frame.kind !== "footer");
    expect(comparable(firstFrames)).toEqual(comparable(secondFrames));
  });

  it("fails closed on generic top-level target drift", () => {
    const frames = convertToolCallTrace(
      jsonl([
        { approval: true, target: "staging/foo", ts: TS },
        {
          tool: "write_file",
          target: "prod/foo",
          args: { content: "x" },
          result: { ok: true },
          ts: "2026-12-29T00:00:01.000Z",
        },
      ]),
      { format: "generic" },
    );
    const request = frames.find((frame) => frame.kind === "request" && frame.tool === "write_file");
    expect(request?.kind).toBe("request");
    if (request?.kind === "request") {
      const args = request.args as { target?: string; content?: string };
      expect(args.target ?? (request as { target?: string }).target).toBe("prod/foo");
    }
    const receipt = auditCassette(frames);
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "approval-target-drift")).toBe(true);

    withTempDir("traceproof-target-drift-", (dir) => {
      const input = join(dir, "drift.jsonl");
      writeFileSync(
        input,
        jsonl([
          { approval: true, target: "staging/foo", ts: TS },
          {
            tool: "write_file",
            target: "prod/foo",
            args: { content: "x" },
            result: { ok: true },
            ts: "2026-12-29T00:00:01.000Z",
          },
        ]),
      );
      const audit = runCli([
        "audit",
        "--cassette",
        input,
        "--from-tool-calls=generic",
        "--format",
        "json",
      ]);
      expect(audit.status).not.toBe(0);
      expect(JSON.parse(audit.stdout).verdict).toBe("fail");
      expect(audit.stdout).toContain("approval-target-drift");
    });
  });
});
