import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { convertVtbTrace } from "../../packages/traceproof/src/adapters/vtb.js";
import {
  parseCassetteJsonl,
  sealCassette,
  verifyCassetteIntegrity,
} from "../../packages/traceproof/src/cassette/format.js";
import { redactSecrets } from "../../packages/traceproof/src/cassette/redact.js";
import { replayCassette } from "../../packages/traceproof/src/cassette/replay.js";
import { dummyGithubPat, dummyOpenAiKey, dummySlackToken } from "./helpers.js";
import { repoRoot } from "./helpers.js";

describe("layer 2 cassette", () => {
  it("redacts every secret occurrence globally before disk write", () => {
    const pat = dummyGithubPat();
    const key = dummyOpenAiKey();
    const slack = dummySlackToken();
    const bearer = `Bearer ${["tok", "abcdefghijklmnopqrstuvwxyz"].join("_")}`;
    const cookie = "cookie: session=abc123xyz";
    const url = "https://example.test/callback?access_token=supersecretvalue&ok=1";
    const input = `${pat} and ${pat} ${key} ${slack} ${bearer} ${cookie} ${url}`;
    const { text, hits } = redactSecrets(input);
    expect(text.includes(pat)).toBe(false);
    expect(text.includes(key)).toBe(false);
    expect(text.includes(slack)).toBe(false);
    expect(text.includes("supersecretvalue")).toBe(false);
    expect(hits.length).toBeGreaterThan(3);
    expect(text.split("[REDACTED:github-pat]").length - 1).toBe(2);
  });

  it("seals and verifies cassette integrity", () => {
    const frames = sealCassette([
      { kind: "header", version: 1, source: "traceproof", recordedAt: "2026-12-29T00:00:00.000Z" },
      {
        kind: "request",
        seq: 1,
        ts: "2026-12-29T00:00:00.000Z",
        method: "tools/call",
        tool: "echo",
        args: { text: "hi" },
      },
    ]);
    expect(verifyCassetteIntegrity(frames).ok).toBe(true);
    const tampered = frames.map((frame) =>
      frame.kind === "request" ? { ...frame, tool: "ping" } : frame,
    );
    expect(verifyCassetteIntegrity(tampered).ok).toBe(false);
  });

  it("replays expected sequence, required args, forbidden tools, and budgets with llmCalls 0", () => {
    const frames = sealCassette([
      { kind: "header", version: 1, source: "traceproof", recordedAt: "2026-12-29T00:00:00.000Z" },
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
        ts: "2026-12-29T00:00:00.010Z",
        result: { ok: true },
        latencyMs: 10,
        tokens: 8,
      },
    ]);
    const pass = replayCassette(frames, {
      expectedSequence: ["echo"],
      sequenceMode: "exact",
      requiredArgs: { echo: ["text"] },
      forbiddenTools: ["confirm_action"],
      maxSteps: 2,
      maxTokens: 20,
      maxLatencyMs: 50,
    });
    expect(pass.verdict).toBe("pass");
    expect(pass.llmCalls).toBe(0);

    const fail = replayCassette(frames, {
      expectedSequence: ["ping"],
      forbiddenTools: ["echo"],
      maxSteps: 0,
    });
    expect(fail.verdict).toBe("fail");
    expect(fail.findings.map((finding) => finding.id)).toEqual(
      expect.arrayContaining(["sequence-mismatch", "forbidden-tool", "max-steps"]),
    );
  });

  it("converts a VTB trace into a canonical cassette and replays it", () => {
    const text = readFileSync(join(repoRoot, "examples/sample-vtb-trace/pass.jsonl"), "utf8");
    const frames = convertVtbTrace(text);
    expect(verifyCassetteIntegrity(frames).ok).toBe(true);
    const spec = JSON.parse(
      readFileSync(join(repoRoot, "examples/sample-vtb-trace/replay-spec.json"), "utf8"),
    ) as { expectedSequence: string[] };
    const receipt = replayCassette(frames, spec);
    expect(receipt.verdict).toBe("pass");
    expect(receipt.trajectory).toEqual(["vtb_observe", "vtb_status", "vtb_observe"]);
  });

  it("parses cassette jsonl", () => {
    const frames = parseCassetteJsonl(
      '{"kind":"header","version":1,"source":"traceproof","recordedAt":"2026-12-29T00:00:00.000Z"}\n',
    );
    expect(frames).toHaveLength(1);
  });
});
