import { PassThrough } from "node:stream";
import { unwrapToolResult } from "../cassette/result.js";
import { type ProofReceipt, createFinding, layerResult, sealReceipt } from "../receipt.js";
import { runChaosProxy } from "./proxy.js";
import type { FaultProfile } from "./types.js";

export interface ChaosIdempotencyOptions {
  command: string[];
  seed: number;
  profile: FaultProfile;
  writeTool: string;
  writeArgs: Record<string, unknown>;
  stateTool: string;
  stateArgs?: Record<string, unknown>;
  maxRetries: number;
  expectedCommits: number;
  commitPath?: string;
  timeoutMs?: number;
  ledgerPath?: string;
}

interface JsonRpcClient {
  send: (message: unknown) => void;
  waitFor: (id: number, timeoutMs: number) => Promise<Record<string, unknown>>;
  close: () => void;
}

function attachClient(stdout: PassThrough, stdin: PassThrough): JsonRpcClient {
  let buffer = "";
  const inbox: Record<string, unknown>[] = [];
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();

  stdout.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (line.length === 0) {
        continue;
      }
      try {
        const message = JSON.parse(line) as Record<string, unknown>;
        const id = message["id"];
        if (typeof id === "number" && pending.has(id)) {
          const waiter = pending.get(id);
          pending.delete(id);
          waiter?.resolve(message);
          continue;
        }
        inbox.push(message);
      } catch {
        inbox.push({ impure: line });
      }
    }
  });

  return {
    send(message: unknown) {
      stdin.write(`${JSON.stringify(message)}\n`);
    },
    waitFor(id: number, timeoutMs: number) {
      const existingIndex = inbox.findIndex((message) => message["id"] === id);
      if (existingIndex >= 0) {
        const [message] = inbox.splice(existingIndex, 1);
        return Promise.resolve(message ?? {});
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for JSON-RPC id ${id}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      });
    },
    close() {
      stdin.end();
    },
  };
}

function readCommitCount(state: unknown, path: string | undefined): number | undefined {
  const unwrapped = unwrapToolResult(state);
  if (!path) {
    if (unwrapped && typeof unwrapped === "object") {
      const record = unwrapped as Record<string, unknown>;
      if (typeof record["writeCount"] === "number") {
        return record["writeCount"];
      }
      if (Array.isArray(record["notes"])) {
        return record["notes"].length;
      }
    }
    return undefined;
  }
  let current: unknown = unwrapped;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "number" ? current : undefined;
}

function succeeded(message: Record<string, unknown> | undefined): boolean {
  return !!message && "result" in message && !("error" in message);
}

export async function verifyChaosIdempotency(
  options: ChaosIdempotencyOptions,
): Promise<ProofReceipt> {
  const findings = [];
  const timeoutMs = options.timeoutMs ?? 800;
  const clientToProxy = new PassThrough();
  const proxyToClient = new PassThrough();
  const proxyDone = runChaosProxy({
    command: options.command,
    seed: options.seed,
    profile: options.profile,
    stdin: clientToProxy,
    stdout: proxyToClient,
    stderr: new PassThrough(),
    ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
  });
  const client = attachClient(proxyToClient, clientToProxy);
  let writeSucceeded = false;
  let attempts = 0;
  try {
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "traceproof", version: "0.2.1" },
      },
    });
    await client.waitFor(1, 4000);
    client.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    let nextId = 10;
    const maxAttempts = options.maxRetries + 1;
    while (attempts < maxAttempts) {
      attempts += 1;
      const id = nextId;
      nextId += 1;
      client.send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: options.writeTool, arguments: options.writeArgs },
      });
      try {
        const response = await client.waitFor(id, timeoutMs);
        if (succeeded(response)) {
          writeSucceeded = true;
          break;
        }
      } catch {
        // Timeout or drop: retry until the cap.
      }
    }

    if (options.expectedCommits === 0) {
      if (writeSucceeded) {
        findings.push(
          createFinding(
            4,
            "retry-not-fail-closed",
            `Persistent chaos faults still reported a successful ${options.writeTool}`,
          ),
        );
      } else if (attempts !== options.maxRetries + 1) {
        findings.push(
          createFinding(
            4,
            "retry-not-fail-closed",
            `Fail-closed retry stopped after ${attempts} attempt(s), expected ${options.maxRetries + 1}`,
          ),
        );
      }
    } else if (!writeSucceeded) {
      findings.push(
        createFinding(
          4,
          "retry-exhausted",
          `Write ${options.writeTool} did not succeed within ${options.maxRetries} retries`,
        ),
      );
    }

    const stateId = nextId;
    client.send({
      jsonrpc: "2.0",
      id: stateId,
      method: "tools/call",
      params: { name: options.stateTool, arguments: options.stateArgs ?? {} },
    });
    let commits: number | undefined;
    try {
      const stateResponse = await client.waitFor(stateId, 4000);
      commits = readCommitCount(stateResponse["result"], options.commitPath);
    } catch (error) {
      findings.push(
        createFinding(
          4,
          "state-unreadable",
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
    if (commits === undefined) {
      findings.push(
        createFinding(
          4,
          "state-unreadable",
          `Could not read commit count from ${options.stateTool}`,
        ),
      );
    } else if (commits !== options.expectedCommits) {
      findings.push(
        createFinding(
          4,
          commits > options.expectedCommits ? "duplicate-write" : "missing-write",
          `Expected ${options.expectedCommits} commit(s) after chaos retry, observed ${commits}`,
        ),
      );
    }
  } catch (error) {
    findings.push(
      createFinding(
        4,
        "chaos-verify-failed",
        error instanceof Error ? error.message : String(error),
      ),
    );
  } finally {
    client.close();
    await proxyDone;
  }

  return sealReceipt({
    schema: "traceproof.receipt.v1",
    command: "chaos verify",
    layerResults: [layerResult(4, "chaos-idempotency", findings)],
  });
}
