#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { stdin, stdout } from "node:process";

const pidFile = process.env["TRACEPROOF_PID_FILE"];
if (pidFile) {
  writeFileSync(pidFile, String(process.pid), "utf8");
}

function handle(message) {
  if (message.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "pid-mcp-server", version: "0.2.0" },
      },
    };
  }
  if (message.method === "notifications/initialized") {
    return undefined;
  }
  if (message.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          { name: "echo", description: "Echo text", inputSchema: { type: "object" } },
          { name: "ping", description: "Health ping", inputSchema: { type: "object" } },
        ],
      },
    };
  }
  if (message.method === "tools/call") {
    const text = String(message.params?.arguments?.text ?? "ok");
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text }] },
    };
  }
  if (message.id !== undefined) {
    return {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Unknown method ${message.method}` },
    };
  }
  return undefined;
}

let buffer = "";
stdin.setEncoding("utf8");
stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const message = JSON.parse(trimmed);
    const response = handle(message);
    if (response) {
      stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
});
