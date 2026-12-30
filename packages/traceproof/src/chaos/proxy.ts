import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { ChaosEngine, isEligibleMethod, toolFromRequest } from "./engine.js";
import { synthesizeFaultResponse } from "./faults.js";
import { type FramingMode, StdioFramer, encodePayload } from "./framing.js";
import { createLedgerHeader, ledgerFaultFromDecision, writeLedger } from "./ledger.js";
import type { ChaosProxyOptions, FaultDecision, LedgerEntry } from "./types.js";

interface PendingCall {
  callIndex: number;
  method: string;
  tool?: string;
  decision?: FaultDecision;
  requestId: unknown;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function writeChunk(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function parseObject(payload: Buffer): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(payload.toString("utf8")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function killChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.exitCode !== null) {
    return;
  }
  try {
    child.kill(signal);
  } catch {
    // Child already exited.
  }
}

function streamEnded(stream: NodeJS.ReadableStream): boolean {
  return (
    "readableEnded" in stream && Boolean((stream as { readableEnded?: boolean }).readableEnded)
  );
}

function outputMode(clientMode: FramingMode, serverMode: FramingMode): FramingMode {
  if (clientMode === "content-length" || serverMode === "content-length") {
    return "content-length";
  }
  return "ndjson";
}

export async function runChaosProxy(options: ChaosProxyOptions): Promise<number> {
  if (options.command.length === 0) {
    throw new Error("Chaos proxy requires a target command");
  }
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const file = options.command[0];
  if (!file) {
    throw new Error("Chaos proxy requires a target command");
  }

  const child = spawn(file, options.command.slice(1), {
    stdio: ["pipe", "pipe", "pipe"],
    env: options.env ?? process.env,
  });

  const engine = new ChaosEngine(options.seed, options.profile);
  const ledger: LedgerEntry[] = [createLedgerHeader(options.seed, options.profile.name)];
  const pending = new Map<string, PendingCall>();
  const clientFramer = new StdioFramer();
  const serverFramer = new StdioFramer();
  let clientMode: FramingMode = "ndjson";
  let shuttingDown = false;
  let finishing = false;
  let writeChain = Promise.resolve();
  let exitCode = 0;

  const enqueueWrite = (task: () => Promise<void>): void => {
    writeChain = writeChain.then(task, task);
  };

  const persistLedger = (): void => {
    if (options.ledgerPath) {
      writeLedger(options.ledgerPath, ledger);
    }
  };

  const shutdown = async (signal?: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      child.stdin.end();
    } catch {
      // stdin already closed.
    }
    if (signal) {
      killChild(child, signal);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killChild(child, "SIGKILL");
        resolve();
      }, 1000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      if (child.exitCode !== null) {
        clearTimeout(timer);
        resolve();
      }
    });
    persistLedger();
  };

  let resolveFinished: ((code: number) => void) | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    void shutdown(signal).then(() => {
      if ("destroy" in stdin && typeof stdin.destroy === "function") {
        stdin.destroy();
      }
      resolveFinished?.(exitCode);
    });
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  child.stderr.on("data", (chunk: Buffer) => {
    stderr.write(chunk);
  });

  const forwardClientMessage = async (payload: Buffer, mode: FramingMode): Promise<void> => {
    clientMode = mode;
    const message = parseObject(payload);
    if (message && typeof message["method"] === "string" && isEligibleMethod(message["method"])) {
      const callIndex = engine.nextCallIndex();
      const tool = toolFromRequest(message);
      const decision = engine.decide({
        callIndex,
        method: message["method"],
        ...(tool !== undefined ? { tool } : {}),
      });
      if (decision) {
        ledger.push(ledgerFaultFromDecision(decision));
      }
      if (message["id"] !== undefined && message["id"] !== null) {
        const pendingCall: PendingCall = {
          callIndex,
          method: message["method"],
          requestId: message["id"],
        };
        if (tool !== undefined) {
          pendingCall.tool = tool;
        }
        if (decision) {
          pendingCall.decision = decision;
        }
        pending.set(String(message["id"]), pendingCall);
      }
    }
    await writeChunk(child.stdin, encodePayload(payload, mode));
  };

  const forwardServerMessage = async (payload: Buffer, mode: FramingMode): Promise<void> => {
    const text = payload.toString("utf8");
    const message = parseObject(payload);
    const id = message?.["id"];
    const pendingCall = id !== undefined && id !== null ? pending.get(String(id)) : undefined;
    if (pendingCall) {
      pending.delete(String(pendingCall.requestId));
    }
    const decision = pendingCall?.decision;
    const modeOut = outputMode(clientMode, mode);
    if (!decision) {
      await writeChunk(stdout, encodePayload(payload, modeOut));
      return;
    }
    let original: unknown = message ?? text;
    try {
      original = JSON.parse(text) as unknown;
    } catch {
      original = text;
    }
    const synthesized = synthesizeFaultResponse(decision, pendingCall?.requestId, original);
    if (synthesized.delayMs > 0) {
      await sleep(synthesized.delayMs);
    }
    if (synthesized.drop) {
      return;
    }
    await writeChunk(stdout, encodePayload(synthesized.payload ?? text, modeOut));
  };

  stdin.on("data", (chunk: Buffer | string) => {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    try {
      for (const message of clientFramer.push(buffer)) {
        enqueueWrite(() => forwardClientMessage(message.payload, message.mode));
      }
    } catch (error) {
      stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      exitCode = 1;
      void shutdown("SIGTERM");
    }
  });

  child.stdout.on("data", (chunk: Buffer) => {
    try {
      for (const message of serverFramer.push(chunk)) {
        enqueueWrite(() => forwardServerMessage(message.payload, message.mode));
      }
    } catch (error) {
      stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      exitCode = 1;
      void shutdown("SIGTERM");
    }
  });

  const finished = new Promise<number>((resolve) => {
    resolveFinished = resolve;
    const finish = async (code: number) => {
      if (finishing) {
        return;
      }
      finishing = true;
      await writeChain;
      await shutdown();
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      resolve(code);
    };
    stdin.on("end", () => {
      void finish(exitCode);
    });
    stdin.on("close", () => {
      void finish(exitCode);
    });
    child.on("exit", (code, signal) => {
      if (!shuttingDown && streamEnded(stdin)) {
        void finish(code ?? (signal ? 1 : 0));
        return;
      }
      if (!shuttingDown && code !== 0 && code !== null) {
        exitCode = code;
      }
    });
    child.on("error", (error) => {
      stderr.write(`${error.message}\n`);
      exitCode = 1;
      void finish(1);
    });
  });

  if ("resume" in stdin && typeof stdin.resume === "function") {
    stdin.resume();
  }

  if (streamEnded(stdin)) {
    await shutdown();
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    return exitCode;
  }
  return finished;
}
