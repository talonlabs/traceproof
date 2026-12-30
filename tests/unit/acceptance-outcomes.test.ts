import { describe, expect, it } from "vitest";
import { sealCassette } from "../../packages/traceproof/src/cassette/format.js";
import {
  isHeuristicMutatingTool,
  toolNameTokens,
} from "../../packages/traceproof/src/cassette/outcomes.js";
import { replayCassette } from "../../packages/traceproof/src/cassette/replay.js";
import type { CassetteFrame } from "../../packages/traceproof/src/types.js";

function ticketCassette(notes: string[], writeCount: number, writes = 1) {
  const frames: CassetteFrame[] = [
    {
      kind: "header",
      version: 1,
      source: "traceproof",
      recordedAt: "2026-12-29T00:00:00.000Z",
    },
  ];
  let seq = 1;
  for (let index = 0; index < writes; index += 1) {
    frames.push({
      kind: "request",
      seq,
      ts: "2026-12-29T00:00:00.000Z",
      method: "tools/call",
      tool: "write_note",
      args: { ticketId: "T-100", text: notes[index] ?? "triaged", idempotencyKey: "k1" },
    });
    frames.push({
      kind: "response",
      seq,
      ts: "2026-12-29T00:00:00.010Z",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ticketId: "T-100", notes, writeCount }),
          },
        ],
      },
    });
    seq += 1;
  }
  frames.push({
    kind: "request",
    seq,
    ts: "2026-12-29T00:00:00.020Z",
    method: "tools/call",
    tool: "get_ticket",
    args: { ticketId: "T-100" },
  });
  frames.push({
    kind: "response",
    seq,
    ts: "2026-12-29T00:00:00.030Z",
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ticketId: "T-100", notes, writeCount }),
        },
      ],
    },
  });
  return sealCassette(frames);
}

function cassetteWithLaterTool(tool: string, result: unknown) {
  return sealCassette([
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
      tool: "get_ticket",
      args: { ticketId: "T-100" },
    },
    {
      kind: "response",
      seq: 1,
      ts: "2026-12-29T00:00:00.010Z",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ticketId: "T-100", notes: ["triaged"], writeCount: 1 }),
          },
        ],
      },
    },
    {
      kind: "request",
      seq: 2,
      ts: "2026-12-29T00:00:00.020Z",
      method: "tools/call",
      tool,
      args: { ticketId: "T-100" },
    },
    {
      kind: "response",
      seq: 2,
      ts: "2026-12-29T00:00:00.030Z",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify(result),
          },
        ],
      },
    },
  ]);
}

const FINAL_STATE_SPEC = {
  outcomes: {
    finalState: {
      tool: "get_ticket",
      equals: { ticketId: "T-100", notes: ["triaged"], writeCount: 1 },
    },
  },
};

describe("mutating tool classification", () => {
  it("splits tool names on separators and camelCase", () => {
    expect(toolNameTokens("get_settings")).toEqual(["get", "settings"]);
    expect(toolNameTokens("fetch-presets")).toEqual(["fetch", "presets"]);
    expect(toolNameTokens("read.asset")).toEqual(["read", "asset"]);
    expect(toolNameTokens("closeTicket")).toEqual(["close", "ticket"]);
  });

  it("does not treat read-only tools as mutations when a later token contains set", () => {
    expect(isHeuristicMutatingTool("get_settings")).toBe(false);
    expect(isHeuristicMutatingTool("list_presets")).toBe(false);
    expect(isHeuristicMutatingTool("fetch_presets")).toBe(false);
    expect(isHeuristicMutatingTool("read_asset")).toBe(false);
    expect(isHeuristicMutatingTool("getSettings")).toBe(false);
    expect(isHeuristicMutatingTool("getUserSettings")).toBe(false);
  });

  it("recognizes mutating verbs at token boundaries", () => {
    expect(isHeuristicMutatingTool("close_ticket")).toBe(true);
    expect(isHeuristicMutatingTool("set_status")).toBe(true);
    expect(isHeuristicMutatingTool("write_note")).toBe(true);
    expect(isHeuristicMutatingTool("reset")).toBe(true);
    expect(isHeuristicMutatingTool("get_or_create_ticket")).toBe(true);
    expect(isHeuristicMutatingTool("list_and_delete")).toBe(true);
    expect(isHeuristicMutatingTool("read_then_update")).toBe(true);
    expect(isHeuristicMutatingTool("fetch_and_close")).toBe(true);
    expect(isHeuristicMutatingTool("touch_ticket")).toBe(false);
  });
});

describe("task outcome acceptance", () => {
  it("passes when the write committed once and final state matches", () => {
    const receipt = replayCassette(ticketCassette(["triaged"], 1), {
      outcomes: {
        writeCounts: { write_note: 1 },
        uniqueWrites: [{ tool: "write_note", key: "idempotencyKey" }],
        noDuplicateSideEffects: true,
        finalState: {
          tool: "get_ticket",
          equals: { ticketId: "T-100", notes: ["triaged"], writeCount: 1 },
        },
      },
    });
    expect(receipt.verdict).toBe("pass");
    expect(receipt.llmCalls).toBe(0);
  });

  it("fails a wrong final state even when the trajectory shape is unchanged", () => {
    const receipt = replayCassette(ticketCassette(["closed"], 1), {
      expectedSequence: ["write_note", "get_ticket"],
      outcomes: {
        writeCounts: { write_note: 1 },
        finalState: {
          tool: "get_ticket",
          equals: { ticketId: "T-100", notes: ["triaged"], writeCount: 1 },
        },
      },
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "outcome-final-state")).toBe(true);
  });

  it("fails closed when finalState is read before a later write", () => {
    const frames = sealCassette([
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
        tool: "get_ticket",
        args: { ticketId: "T-100" },
      },
      {
        kind: "response",
        seq: 1,
        ts: "2026-12-29T00:00:00.010Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ticketId: "T-100", notes: ["triaged"], writeCount: 1 }),
            },
          ],
        },
      },
      {
        kind: "request",
        seq: 2,
        ts: "2026-12-29T00:00:00.020Z",
        method: "tools/call",
        tool: "write_note",
        args: { ticketId: "T-100", text: "closed", idempotencyKey: "k2" },
      },
      {
        kind: "response",
        seq: 2,
        ts: "2026-12-29T00:00:00.030Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ticketId: "T-100",
                notes: ["triaged", "closed"],
                writeCount: 2,
              }),
            },
          ],
        },
      },
    ]);
    const receipt = replayCassette(frames, {
      outcomes: {
        finalState: {
          tool: "get_ticket",
          equals: { ticketId: "T-100", notes: ["triaged"], writeCount: 1 },
        },
      },
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "outcome-stale-state")).toBe(true);
  });

  it("fails closed when set_status mutates state after the recorded finalState read", () => {
    const frames = sealCassette([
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
        tool: "get_ticket",
        args: { ticketId: "T-100" },
      },
      {
        kind: "response",
        seq: 1,
        ts: "2026-12-29T00:00:00.010Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ticketId: "T-100",
                notes: ["triaged"],
                writeCount: 1,
                status: "open",
              }),
            },
          ],
        },
      },
      {
        kind: "request",
        seq: 2,
        ts: "2026-12-29T00:00:00.020Z",
        method: "tools/call",
        tool: "set_status",
        args: { ticketId: "T-100", status: "closed" },
      },
      {
        kind: "response",
        seq: 2,
        ts: "2026-12-29T00:00:00.030Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ticketId: "T-100",
                notes: ["triaged"],
                writeCount: 1,
                status: "closed",
              }),
            },
          ],
        },
      },
    ]);
    const receipt = replayCassette(frames, {
      outcomes: {
        finalState: {
          tool: "get_ticket",
          equals: {
            ticketId: "T-100",
            notes: ["triaged"],
            writeCount: 1,
            status: "open",
          },
        },
      },
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "outcome-stale-state")).toBe(true);
  });

  it.each(["get_settings", "list_presets", "read_asset", "getUserSettings"])(
    "does not treat %s as a mutating tool after a finalState read",
    (tool) => {
      const receipt = replayCassette(
        cassetteWithLaterTool(tool, { theme: "dark" }),
        FINAL_STATE_SPEC,
      );
      expect(receipt.verdict).toBe("pass");
      expect(receipt.findings.some((finding) => finding.id === "outcome-stale-state")).toBe(false);
    },
  );

  it.each(["get_or_create_ticket", "list_and_delete", "read_then_update", "fetch_and_close"])(
    "fails closed when %s commits after the recorded finalState read",
    (tool) => {
      const receipt = replayCassette(cassetteWithLaterTool(tool, { ok: true }), FINAL_STATE_SPEC);
      expect(receipt.verdict).toBe("fail");
      expect(receipt.findings.some((finding) => finding.id === "outcome-stale-state")).toBe(true);
    },
  );

  it("fails closed when close_ticket returns ok after the recorded finalState read", () => {
    const frames = sealCassette([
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
        tool: "get_ticket",
        args: { ticketId: "T-100" },
      },
      {
        kind: "response",
        seq: 1,
        ts: "2026-12-29T00:00:00.010Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ticketId: "T-100", notes: ["triaged"], writeCount: 1 }),
            },
          ],
        },
      },
      {
        kind: "request",
        seq: 2,
        ts: "2026-12-29T00:00:00.020Z",
        method: "tools/call",
        tool: "close_ticket",
        args: { ticketId: "T-100" },
      },
      {
        kind: "response",
        seq: 2,
        ts: "2026-12-29T00:00:00.030Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true }),
            },
          ],
        },
      },
    ]);
    const receipt = replayCassette(frames, {
      outcomes: {
        finalState: {
          tool: "get_ticket",
          equals: { ticketId: "T-100", notes: ["triaged"], writeCount: 1 },
        },
      },
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "outcome-stale-state")).toBe(true);
  });

  it("honors an explicit outcomes.mutatingTools override", () => {
    const frames = sealCassette([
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
        tool: "get_ticket",
        args: { ticketId: "T-100" },
      },
      {
        kind: "response",
        seq: 1,
        ts: "2026-12-29T00:00:00.010Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ticketId: "T-100", notes: ["triaged"], writeCount: 1 }),
            },
          ],
        },
      },
      {
        kind: "request",
        seq: 2,
        ts: "2026-12-29T00:00:00.020Z",
        method: "tools/call",
        tool: "touch_ticket",
        args: { ticketId: "T-100" },
      },
      {
        kind: "response",
        seq: 2,
        ts: "2026-12-29T00:00:00.030Z",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true }),
            },
          ],
        },
      },
    ]);
    const withoutOverride = replayCassette(frames, {
      outcomes: {
        finalState: {
          tool: "get_ticket",
          equals: { ticketId: "T-100", notes: ["triaged"], writeCount: 1 },
        },
      },
    });
    expect(withoutOverride.findings.some((finding) => finding.id === "outcome-stale-state")).toBe(
      false,
    );

    const receipt = replayCassette(frames, {
      outcomes: {
        mutatingTools: ["touch_ticket"],
        finalState: {
          tool: "get_ticket",
          equals: { ticketId: "T-100", notes: ["triaged"], writeCount: 1 },
        },
      },
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "outcome-stale-state")).toBe(true);
  });

  it("fails a duplicate write of the same idempotency key", () => {
    const receipt = replayCassette(ticketCassette(["triaged", "triaged"], 2, 2), {
      outcomes: {
        writeCounts: { write_note: 1 },
        uniqueWrites: [{ tool: "write_note", key: "idempotencyKey" }],
        noDuplicateSideEffects: true,
      },
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.findings.some((finding) => finding.id === "duplicate-write")).toBe(true);
  });
});
