#!/usr/bin/env node
/**
 * Tiny ticket-note MCP server for the TraceProof acceptance demo.
 * DEMO_DEFECT=none|duplicate-write|accept-invalid
 */
import { stdin, stdout } from "node:process";

const defect = process.env["DEMO_DEFECT"] ?? "none";
const tickets = new Map();
const seenKeys = new Map();

function ticket(id) {
  const existing = tickets.get(id);
  if (existing) {
    return existing;
  }
  const created = { ticketId: id, notes: [], writeCount: 0 };
  tickets.set(id, created);
  return created;
}

function tools() {
  return [
    {
      name: "observe_ticket",
      description: "Read the current ticket observation",
      inputSchema: {
        type: "object",
        properties: { ticketId: { type: "string" } },
        required: ["ticketId"],
        additionalProperties: false,
      },
    },
    {
      name: "write_note",
      description: "Append a note to a ticket",
      inputSchema: {
        type: "object",
        properties: {
          ticketId: { type: "string" },
          text: { type: "string" },
          idempotencyKey: { type: "string" },
        },
        required: ["ticketId", "text", "idempotencyKey"],
        additionalProperties: false,
      },
    },
    {
      name: "get_ticket",
      description: "Return the ticket resource state",
      inputSchema: {
        type: "object",
        properties: { ticketId: { type: "string" } },
        required: ["ticketId"],
        additionalProperties: false,
      },
    },
  ];
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function rpcResult(id, payload) {
  return {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
  };
}

function validate(schema, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return "arguments must be an object";
  }
  for (const key of schema.required ?? []) {
    if (!(key in args)) {
      return `missing required argument ${key}`;
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!schema.properties[key]) {
        return `unexpected argument ${key}`;
      }
    }
  }
  for (const [key, value] of Object.entries(args)) {
    const expected = schema.properties[key]?.type;
    if (expected === "string" && typeof value !== "string") {
      return `argument ${key} must be a string`;
    }
    if (expected === "number" && typeof value !== "number") {
      return `argument ${key} must be a number`;
    }
    if (expected === "boolean" && typeof value !== "boolean") {
      return `argument ${key} must be a boolean`;
    }
    if (expected === "string" && value.length === 0) {
      return `argument ${key} must be a non-empty string`;
    }
  }
  return undefined;
}

function handle(message) {
  if (message.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "traceproof-acceptance-demo", version: "0.2.0" },
      },
    };
  }
  if (message.method === "notifications/initialized") {
    return undefined;
  }
  if (message.method === "tools/list") {
    return { jsonrpc: "2.0", id: message.id, result: { tools: tools() } };
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    const tool = tools().find((item) => item.name === name);
    if (!tool) {
      return rpcError(message.id, -32601, `Unknown tool ${name}`);
    }
    if (defect !== "accept-invalid") {
      const invalid = validate(tool.inputSchema, args);
      if (invalid) {
        return rpcError(message.id, -32602, invalid);
      }
    }
    if (name === "observe_ticket") {
      const current = ticket(String(args.ticketId ?? "T-100"));
      return rpcResult(message.id, {
        ticketId: current.ticketId,
        notes: current.notes,
        observation: `Ticket ${current.ticketId} has ${current.notes.length} note(s)`,
      });
    }
    if (name === "write_note") {
      const current = ticket(String(args.ticketId ?? "T-100"));
      const key = String(args.idempotencyKey ?? "");
      if (defect !== "duplicate-write" && key && seenKeys.has(key)) {
        return rpcResult(message.id, ticket(String(args.ticketId)));
      }
      current.notes.push(String(args.text ?? ""));
      current.writeCount += 1;
      if (key) {
        seenKeys.set(key, current.writeCount);
      }
      return rpcResult(message.id, current);
    }
    if (name === "get_ticket") {
      return rpcResult(message.id, ticket(String(args.ticketId ?? "T-100")));
    }
  }
  if (message.id !== undefined) {
    return rpcError(message.id, -32601, `Unknown method ${message.method}`);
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
