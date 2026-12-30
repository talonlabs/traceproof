import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { checkStdoutPurity } from "./purity.js";

export interface StdioSession {
  child: ChildProcessWithoutNullStreams;
  stdout: string;
  stderr: string;
  send: (message: unknown) => void;
  waitFor: (id: string | number, timeoutMs?: number) => Promise<unknown>;
  close: () => Promise<void>;
}

function splitCommand(command: string): { file: string; args: string[] } {
  const parts =
    command.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((part) => part.replace(/^"|"$/g, "")) ?? [];
  const file = parts[0];
  if (!file) {
    throw new Error("MCP command is empty");
  }
  return { file, args: parts.slice(1) };
}

export function spawnMcp(command: string): StdioSession {
  const { file, args } = splitCommand(command);
  const child = spawn(file, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  });
  let stdout = "";
  let stderr = "";
  let buffer = "";
  const inbox: unknown[] = [];
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  function take(id: string): unknown | undefined {
    const index = inbox.findIndex((message) => {
      if (!message || typeof message !== "object") {
        return false;
      }
      return String((message as { id?: unknown }).id) === id;
    });
    if (index < 0) {
      return undefined;
    }
    const [message] = inbox.splice(index, 1);
    return message;
  }

  function drainMessages(): void {
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (line.length === 0 || line.startsWith("Content-Length:")) {
        continue;
      }
      try {
        const message = JSON.parse(line) as { id?: string | number | null };
        if (message.id !== undefined && message.id !== null) {
          const waiter = pending.get(String(message.id));
          if (waiter) {
            pending.delete(String(message.id));
            waiter.resolve(message);
            continue;
          }
        }
        inbox.push(message);
      } catch {
        inbox.push({ impure: line });
      }
    }
  }

  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stdout += text;
    buffer += text;
    drainMessages();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  return {
    child,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    send(message: unknown) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    waitFor(id: string | number, timeoutMs = 5000) {
      const existing = take(String(id));
      if (existing !== undefined) {
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(String(id));
          reject(new Error(`Timed out waiting for JSON-RPC id ${id}`));
        }, timeoutMs);
        pending.set(String(id), {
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
    async close() {
      if (!child.killed) {
        child.stdin.end();
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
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
    },
  };
}

export async function handshakeAndListTools(command: string): Promise<{
  stdout: string;
  stderr: string;
  purity: ReturnType<typeof checkStdoutPurity>;
  initialize: unknown;
  tools: unknown;
}> {
  const session = spawnMcp(command);
  try {
    session.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "traceproof", version: "0.2.1" },
      },
    });
    const initialize = await session.waitFor(1);
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    session.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = await session.waitFor(2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await session.close();
    const purity = checkStdoutPurity(session.stdout);
    return {
      stdout: session.stdout,
      stderr: session.stderr,
      purity,
      initialize,
      tools,
    };
  } catch (error) {
    await session.close();
    const purity = checkStdoutPurity(session.stdout);
    if (!purity.pure) {
      return {
        stdout: session.stdout,
        stderr: session.stderr,
        purity,
        initialize: {},
        tools: {},
      };
    }
    throw error;
  }
}
