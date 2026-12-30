import { spawn } from "node:child_process";
import { sealCassette } from "../../packages/traceproof/dist/cassette/format.js";

function unwrap(result) {
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string") {
    return result;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class DemoSession {
  constructor(command, args, env = {}) {
    this.child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    this.buffer = "";
    this.inbox = [];
    this.pending = new Map();
    this.frames = [
      {
        kind: "header",
        version: 1,
        source: "traceproof",
        recordedAt: new Date().toISOString(),
      },
    ];
    this.seq = 1;
    this.nextId = 1;
    this.stderr = "";
    this.child.stdout.on("data", (chunk) => this.#onData(chunk.toString("utf8")));
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
  }

  #onData(text) {
    this.buffer += text;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        continue;
      }
      const message = JSON.parse(line);
      const waiter = this.pending.get(String(message.id));
      if (waiter) {
        this.pending.delete(String(message.id));
        waiter(message);
      } else {
        this.inbox.push(message);
      }
    }
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  waitFor(id, timeoutMs = 4000) {
    const existing = this.inbox.findIndex((message) => String(message.id) === String(id));
    if (existing >= 0) {
      const [message] = this.inbox.splice(existing, 1);
      return Promise.resolve(message);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Timed out waiting for JSON-RPC id ${id}`));
      }, timeoutMs);
      this.pending.set(String(id), (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  async handshake() {
    const id = this.nextId++;
    this.send({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "traceproof-demo", version: "0.2.0" },
      },
    });
    await this.waitFor(id);
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  async call(name, args) {
    const id = this.nextId++;
    const seq = this.seq++;
    const request = {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    };
    this.frames.push({
      kind: "request",
      seq,
      ts: new Date().toISOString(),
      method: "tools/call",
      id,
      tool: name,
      args,
      raw: request,
    });
    this.send(request);
    const response = await this.waitFor(id);
    const frame = {
      kind: "response",
      seq,
      ts: new Date().toISOString(),
      id,
      raw: response,
    };
    if ("result" in response) {
      frame.result = response.result;
    }
    if ("error" in response) {
      frame.error = response.error;
    }
    this.frames.push(frame);
    if (response.error) {
      throw new Error(response.error.message ?? "tool call failed");
    }
    return unwrap(response.result);
  }

  cassette() {
    return sealCassette(this.frames);
  }

  async close() {
    if (!this.child.killed) {
      this.child.stdin.end();
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 1000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      if (this.child.exitCode !== null) {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
