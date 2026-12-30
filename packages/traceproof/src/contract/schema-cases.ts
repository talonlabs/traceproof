import type { McpTool, SchemaCase } from "../types.js";

function asSchema(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function typeName(schema: Record<string, unknown>): string | undefined {
  const type = schema["type"];
  if (typeof type === "string") {
    return type;
  }
  if (Array.isArray(type) && typeof type[0] === "string") {
    return type[0];
  }
  return undefined;
}

function enumValues(schema: Record<string, unknown>): unknown[] | undefined {
  const values = schema["enum"];
  return Array.isArray(values) && values.length > 0 ? values : undefined;
}

function sampleValue(schema: unknown, kind: "valid" | "boundary"): unknown {
  const record = asSchema(schema);
  const enumerated = enumValues(record);
  if (enumerated) {
    return kind === "boundary" ? enumerated[enumerated.length - 1] : enumerated[0];
  }
  const type = typeName(record) ?? "string";
  if (type === "string") {
    if (kind === "boundary") {
      const minLength = record["minLength"];
      if (typeof minLength === "number" && minLength > 0) {
        return "x".repeat(minLength);
      }
      return "";
    }
    return "traceproof";
  }
  if (type === "integer" || type === "number") {
    if (kind === "boundary") {
      const minimum = record["minimum"];
      return typeof minimum === "number" ? minimum : 0;
    }
    return 1;
  }
  if (type === "boolean") {
    return kind !== "boundary";
  }
  if (type === "array") {
    if (kind === "boundary") {
      return [];
    }
    return [sampleValue(record["items"] ?? { type: "string" }, "valid")];
  }
  if (type === "object" || record["properties"]) {
    return sampleObject(record, kind);
  }
  return kind === "boundary" ? null : "traceproof";
}

function sampleObject(
  schema: Record<string, unknown>,
  kind: "valid" | "boundary",
): Record<string, unknown> {
  const properties = asSchema(schema["properties"]);
  const required = Array.isArray(schema["required"])
    ? schema["required"].map((item) => String(item))
    : Object.keys(properties);
  const output: Record<string, unknown> = {};
  const keys = kind === "valid" ? required : Object.keys(properties);
  for (const key of keys) {
    if (key in properties) {
      output[key] = sampleValue(properties[key], kind);
    }
  }
  return output;
}

function invalidCases(tool: McpTool, schema: Record<string, unknown>): SchemaCase[] {
  const cases: SchemaCase[] = [];
  const properties = asSchema(schema["properties"]);
  const required = Array.isArray(schema["required"])
    ? schema["required"].map((item) => String(item))
    : [];
  if (required.length > 0) {
    const missing = sampleObject(schema, "valid");
    const first = required[0];
    if (first) {
      delete missing[first];
      cases.push({
        tool: tool.name,
        kind: "invalid",
        name: `missing-required-${first}`,
        args: missing,
      });
    }
  }
  const firstProp = Object.keys(properties)[0];
  if (firstProp) {
    const wrong = sampleObject(schema, "valid");
    wrong[firstProp] = { unexpected: true };
    cases.push({
      tool: tool.name,
      kind: "invalid",
      name: `wrong-type-${firstProp}`,
      args: wrong,
    });
    const enumerated = enumValues(asSchema(properties[firstProp]));
    if (enumerated) {
      const badEnum = sampleObject(schema, "valid");
      badEnum[firstProp] = "__traceproof_invalid_enum__";
      cases.push({
        tool: tool.name,
        kind: "invalid",
        name: `invalid-enum-${firstProp}`,
        args: badEnum,
      });
    }
  } else {
    cases.push({
      tool: tool.name,
      kind: "invalid",
      name: "non-object-args",
      args: "not-an-object",
    });
  }
  if (schema["additionalProperties"] === false) {
    const extra = sampleObject(schema, "valid");
    extra["__traceproof_extra__"] = true;
    cases.push({
      tool: tool.name,
      kind: "invalid",
      name: "additional-property",
      args: extra,
    });
  }
  return cases;
}

export function generateSchemaCases(tool: McpTool): SchemaCase[] {
  const schema = asSchema(tool.inputSchema ?? { type: "object", properties: {} });
  return [
    {
      tool: tool.name,
      kind: "valid",
      name: "valid-required",
      args: sampleObject(schema, "valid"),
    },
    {
      tool: tool.name,
      kind: "boundary",
      name: "boundary-values",
      args: sampleObject(schema, "boundary"),
    },
    ...invalidCases(tool, schema),
  ];
}
