import { describe, expect, it } from "vitest";
import { sealCassette } from "../../packages/traceproof/src/cassette/format.js";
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
