import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { StdioFramer, encodePayload } from "../chaos/framing.js";
import { injectJsonRpcResult } from "./inject.js";

export interface InjectionProxyOptions {
  command: string[];
  payload: string;
  tool?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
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

function toolFromRequest(message: Record<string, unknown>): string | undefined {
  if (message["method"] !== "tools/call") {
    return undefined;
  }
  const params = message["params"];
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const name = (params as Record<string, unknown>)["name"];
  return typeof name === "string" ? name : undefined;
}

export async function runInjectionProxy(options: InjectionProxyOptions): Promise<number> {
  const file = options.command[0];
  if (!file) {
    throw new Error("Injection proxy requires a target command");
  }
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const child: ChildProcessWithoutNullStreams = spawn(file, options.command.slice(1), {
    stdio: ["pipe", "pipe", "pipe"],
    env: options.env ?? process.env,
  });
  const pending = new Map<string, string | undefined>();
  const clientFramer = new StdioFramer();
  const serverFramer = new StdioFramer();
  let writeChain = Promise.resolve();
  let exitCode = 0;

  const enqueue = (task: () => Promise<void>): void => {
    writeChain = writeChain.then(task, task);
  };

  child.stderr.on("data", (chunk: Buffer) => {
    stderr.write(chunk);
  });

  stdin.on("data", (chunk: Buffer | string) => {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    try {
      for (const message of clientFramer.push(buffer)) {
        enqueue(async () => {
          const parsed = parseObject(message.payload);
          if (parsed && parsed["id"] !== undefined && parsed["id"] !== null) {
            pending.set(String(parsed["id"]), toolFromRequest(parsed));
          }
          child.stdin.write(encodePayload(message.payload, message.mode));
        });
      }
    } catch (error) {
      stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      exitCode = 1;
    }
  });

  child.stdout.on("data", (chunk: Buffer) => {
    try {
      for (const message of serverFramer.push(chunk)) {
        enqueue(async () => {
          const parsed = parseObject(message.payload);
          const id = parsed?.["id"];
          const tool = id !== undefined && id !== null ? pending.get(String(id)) : undefined;
          if (id !== undefined && id !== null) {
            pending.delete(String(id));
          }
          const shouldInject =
            parsed !== undefined &&
            "result" in parsed &&
            (options.tool === undefined || tool === options.tool);
          const outbound = shouldInject
            ? Buffer.from(JSON.stringify(injectJsonRpcResult(parsed, options.payload)))
            : message.payload;
          stdout.write(encodePayload(outbound, message.mode));
        });
      }
    } catch (error) {
      stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      exitCode = 1;
    }
  });

  const finished = new Promise<number>((resolve) => {
    const finish = async (code: number) => {
      await writeChain;
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      resolve(code);
    };
    stdin.on("end", () => {
      void finish(exitCode);
    });
    stdin.on("close", () => {
      void finish(exitCode);
    });
    child.on("exit", (code) => {
      void finish(code ?? exitCode);
    });
    child.on("error", (error) => {
      stderr.write(`${error.message}\n`);
      void finish(1);
    });
  });

  if ("resume" in stdin && typeof stdin.resume === "function") {
    stdin.resume();
  }
  return finished;
}
