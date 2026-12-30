import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ChaosEngine } from "../../packages/traceproof/src/chaos/engine.js";
import { StdioFramer, encodePayload } from "../../packages/traceproof/src/chaos/framing.js";
import { serializeLedger } from "../../packages/traceproof/src/chaos/ledger.js";
import { mulberry32 } from "../../packages/traceproof/src/chaos/prng.js";
import { loadFaultProfile } from "../../packages/traceproof/src/chaos/profile.js";
import { dummyGithubPat, repoRoot, withTempDirAsync } from "./helpers.js";

const cliPath = join(repoRoot, "packages/traceproof/dist/cli.js");
const pidServer = join(repoRoot, "tests/fixtures/pid-mcp-server.mjs");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class LineClient {
  private buffer = "";
  private readonly lines: string[] = [];
  private waiters: Array<(line: string) => void> = [];

  constructor(private readonly stdout: NodeJS.ReadableStream) {
    stdout.on("data", (chunk: Buffer | string) => {
      this.buffer += chunk.toString();
      const parts = this.buffer.split(/\r?\n/);
      this.buffer = parts.pop() ?? "";
      for (const line of parts) {
        if (line.length === 0) {
          continue;
        }
        const waiter = this.waiters.shift();
        if (waiter) {
          waiter(line);
        } else {
          this.lines.push(line);
        }
      }
    });
  }

  readLine(timeoutMs = 5000): Promise<string> {
    const existing = this.lines.shift();
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for chaos proxy stdout"));
      }, timeoutMs);
      this.waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  }

  async readJson(timeoutMs = 5000): Promise<Record<string, unknown>> {
    return JSON.parse(await this.readLine(timeoutMs)) as Record<string, unknown>;
  }
}

async function withChaosCli<T>(
  args: string[],
  run: (session: {
    child: ReturnType<typeof spawn>;
    client: LineClient;
    send: (message: unknown) => void;
  }) => Promise<T>,
  env: NodeJS.ProcessEnv = {},
): Promise<T> {
  const child = spawn(process.execPath, [cliPath, "chaos", ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  if (!child.stdin || !child.stdout) {
    throw new Error("chaos proxy stdio is unavailable");
  }
  const client = new LineClient(child.stdout);
  try {
    return await run({
      child,
      client,
      send(message: unknown) {
        child.stdin?.write(`${JSON.stringify(message)}\n`);
      },
    });
  } finally {
    child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

describe("layer 4 chaos proxy", () => {
  it("uses a deterministic Mulberry32 stream and never needs Math.random", () => {
    const first = mulberry32(42);
    const second = mulberry32(42);
    const left = [first(), first(), first()];
    const right = [second(), second(), second()];
    expect(left).toEqual(right);
    expect(mulberry32(42)()).not.toBe(mulberry32(43)());
    const source = readFileSync(join(repoRoot, "packages/traceproof/src/chaos/engine.ts"), "utf8");
    expect(source.includes("Math.random")).toBe(false);
    const prng = readFileSync(join(repoRoot, "packages/traceproof/src/chaos/prng.ts"), "utf8");
    expect(prng.includes("Math.random")).toBe(false);
  });

  it("replays the same seeded decisions for the same profile", () => {
    const profile = loadFaultProfile("flaky");
    const run = (seed: number) => {
      const engine = new ChaosEngine(seed, profile);
      return Array.from({ length: 12 }, (_, index) =>
        engine.decide({
          callIndex: engine.nextCallIndex(),
          method: "tools/call",
          tool: index % 2 === 0 ? "echo" : "ping",
        }),
      );
    };
    expect(run(7)).toEqual(run(7));
  });

  it("frames payloads larger than 64 KiB without truncation", () => {
    const payload = Buffer.from(JSON.stringify({ blob: "x".repeat(70_000) }), "utf8");
    expect(payload.length).toBeGreaterThan(64 * 1024);
    const encoded = encodePayload(payload, "ndjson");
    const framer = new StdioFramer();
    const first = framer.push(encoded.subarray(0, 1000));
    const rest = framer.push(encoded.subarray(1000));
    const messages = [...first, ...rest];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.payload.equals(payload)).toBe(true);

    const framed = encodePayload(payload, "content-length");
    const headerFramer = new StdioFramer();
    const decoded = headerFramer.push(framed);
    expect(decoded[0]?.payload.equals(payload)).toBe(true);
  });

  it("passes through initialize, tools/list, and tools/call when profile is none", async () => {
    await withChaosCli(
      ["--seed", "1", "--profile", "none", "--", process.execPath, pidServer],
      async ({ client, send }) => {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t" } },
        });
        const initialize = await client.readJson();
        expect(initialize["id"]).toBe(1);
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        const listed = await client.readJson();
        const tools = (listed["result"] as { tools: Array<{ name: string }> }).tools;
        expect(tools.map((tool) => tool.name)).toEqual(["echo", "ping"]);
        send({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "echo", arguments: { text: "hello" } },
        });
        const echoed = await client.readJson();
        expect(JSON.stringify(echoed)).toContain("hello");
      },
    );
  });

  it("injects rate-limit, server-error, malformed-json, timeout, latency, and tool-drop", async () => {
    await withChaosCli(
      ["--seed", "9", "--profile", "rate-limit", "--", process.execPath, pidServer],
      async ({ client, send }) => {
        send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
        const limited = await client.readJson();
        expect((limited["error"] as { code: number }).code).toBe(-32029);
      },
    );

    await withChaosCli(
      ["--seed", "9", "--profile", "server-error", "--", process.execPath, pidServer],
      async ({ client, send }) => {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "echo", arguments: { text: "x" } },
        });
        const failed = await client.readJson();
        expect((failed["error"] as { code: number }).code).toBe(-32000);
      },
    );

    await withChaosCli(
      ["--seed", "9", "--profile", "malformed-json", "--", process.execPath, pidServer],
      async ({ client, send }) => {
        send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
        const raw = await client.readLine();
        expect(() => JSON.parse(raw)).toThrow();
      },
    );

    await withChaosCli(
      ["--seed", "9", "--profile", "timeout", "--", process.execPath, pidServer],
      async ({ client, send }) => {
        send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
        await expect(client.readLine(250)).rejects.toThrow(/Timed out/);
      },
    );

    await withChaosCli(
      [
        "--seed",
        "9",
        "--faults",
        JSON.stringify({
          name: "latency-fixed",
          rules: [{ type: "latency", rate: 1, minMs: 40, maxMs: 40 }],
        }),
        "--",
        process.execPath,
        pidServer,
      ],
      async ({ client, send }) => {
        const started = Date.now();
        send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
        await client.readJson();
        expect(Date.now() - started).toBeGreaterThanOrEqual(35);
      },
    );

    await withChaosCli(
      ["--seed", "9", "--profile", "tool-drop", "--", process.execPath, pidServer],
      async ({ client, send }) => {
        send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
        const listed = await client.readJson();
        const tools = (listed["result"] as { tools: Array<{ name: string }> }).tools;
        expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      },
    );
  });

  it("honors targeted tool and callIndex rules and writes a replayable ledger", async () => {
    await withTempDirAsync("traceproof-chaos-ledger-", async (dir) => {
      const ledgerPath = join(dir, "ledger.jsonl");
      const faults = JSON.stringify({
        name: "targeted",
        rules: [{ type: "server-error", rate: 1, tool: "echo", callIndex: 2 }],
      });
      const runOnce = async () => {
        await withChaosCli(
          [
            "--seed",
            "11",
            "--faults",
            faults,
            "--ledger",
            ledgerPath,
            "--",
            process.execPath,
            pidServer,
          ],
          async ({ client, send }) => {
            send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
            const listed = await client.readJson();
            expect(listed["result"]).toBeTruthy();
            send({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "echo", arguments: { text: "one" } },
            });
            const faulted = await client.readJson();
            expect((faulted["error"] as { code: number }).code).toBe(-32000);
            send({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "ping", arguments: { text: "two" } },
            });
            const ping = await client.readJson();
            expect(ping["result"]).toBeTruthy();
          },
        );
        return readFileSync(ledgerPath, "utf8");
      };
      const first = await runOnce();
      const second = await runOnce();
      expect(first).toBe(second);
      expect(first).toContain('"callIndex":2');
      expect(first).toContain('"fault":"server-error"');
      expect(first).toContain('"seed":11');
    });
  });

  it("forwards stdio payloads larger than 64 KiB", async () => {
    const blob = "y".repeat(70_000);
    await withChaosCli(
      ["--seed", "3", "--profile", "none", "--", process.execPath, pidServer],
      async ({ client, send }) => {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "echo", arguments: { text: blob } },
        });
        const echoed = await client.readLine(5000);
        expect(Buffer.byteLength(echoed, "utf8")).toBeGreaterThan(64 * 1024);
        expect(echoed.includes(blob)).toBe(true);
      },
    );
  });

  it("redacts secrets in the fault ledger and shuts down the child on EOF", async () => {
    await withTempDirAsync("traceproof-chaos-pid-", async (dir) => {
      const pidFile = join(dir, "child.pid");
      const ledgerPath = join(dir, "ledger.jsonl");
      const leaked = dummyGithubPat();
      const faults = JSON.stringify({
        name: "secret-tool",
        rules: [{ type: "tool-drop", rate: 1, tool: leaked }],
      });
      await withChaosCli(
        [
          "--seed",
          "4",
          "--faults",
          faults,
          "--ledger",
          ledgerPath,
          "--",
          process.execPath,
          pidServer,
        ],
        async ({ client, send }) => {
          send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
          await client.readJson();
        },
        { TRACEPROOF_PID_FILE: pidFile },
      );
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isInteger(pid)).toBe(true);
      expect(isAlive(pid)).toBe(false);
      const ledger = readFileSync(ledgerPath, "utf8");
      expect(ledger.includes(leaked)).toBe(false);
      expect(ledger).toMatch(/REDACTED/);
    });
  });

  it("kills the child process on SIGTERM", async () => {
    await withTempDirAsync("traceproof-chaos-term-", async (dir) => {
      const pidFile = join(dir, "child.pid");
      const child = spawn(
        process.execPath,
        [cliPath, "chaos", "--seed", "5", "--profile", "none", "--", process.execPath, pidServer],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, TRACEPROOF_PID_FILE: pidFile },
        },
      );
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`,
      );
      const started = Date.now();
      while (Date.now() - started < 3000) {
        try {
          const pid = Number(readFileSync(pidFile, "utf8"));
          if (Number.isInteger(pid) && pid > 0) {
            break;
          }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(isAlive(pid)).toBe(true);
      child.kill("SIGTERM");
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(false);
        }, 2000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      expect(exited).toBe(true);
      const stopped = Date.now();
      while (Date.now() - stopped < 2000 && isAlive(pid)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(isAlive(pid)).toBe(false);
    });
  });

  it("serializes ledger headers without raw secrets", () => {
    const leaked = dummyGithubPat();
    const text = serializeLedger([
      {
        kind: "header",
        schema: "traceproof.chaos-ledger.v1",
        seed: 1,
        profile: leaked,
      },
    ]);
    expect(text.includes(leaked)).toBe(false);
    expect(text).toMatch(/REDACTED/);
  });
});
