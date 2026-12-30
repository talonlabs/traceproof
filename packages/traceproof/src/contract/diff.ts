import { type Finding, createFinding } from "../receipt.js";
import type { ContractSnapshot, McpTool } from "../types.js";
import { DEFAULT_MAX_SCHEMA_BYTES, schemaBudget } from "./budget.js";

function asSchema(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function requiredList(schema: Record<string, unknown>): string[] {
  const required = schema["required"];
  return Array.isArray(required) ? required.map((item) => String(item)) : [];
}

function enumList(schema: Record<string, unknown>): string[] | undefined {
  const values = schema["enum"];
  return Array.isArray(values) ? values.map((item) => String(item)) : undefined;
}

function typeName(schema: Record<string, unknown>): string | undefined {
  const types = typeList(schema);
  if (!types) {
    return undefined;
  }
  return types.length === 1 ? types[0] : types.join("|");
}

function typeList(schema: Record<string, unknown>): string[] | undefined {
  const type = schema["type"];
  if (typeof type === "string") {
    return [type];
  }
  if (Array.isArray(type)) {
    return type.map((item) => String(item));
  }
  return undefined;
}

function candidateAccepts(candidateTypes: string[], baselineType: string): boolean {
  if (candidateTypes.includes(baselineType)) {
    return true;
  }
  return baselineType === "integer" && candidateTypes.includes("number");
}

function incompatibleTypeChange(
  baseline: Record<string, unknown>,
  candidate: Record<string, unknown>,
): string | undefined {
  const left = typeList(baseline);
  const right = typeList(candidate);
  if (!left) {
    return undefined;
  }
  if (!right) {
    return `${left.join("|")} -> <missing>`;
  }
  const rejected = left.filter((item) => !candidateAccepts(right, item));
  if (rejected.length === 0) {
    return undefined;
  }
  return `${left.join("|")} -> ${right.join("|")}`;
}

function walkSchema(
  tool: string,
  path: string,
  baseline: unknown,
  candidate: unknown,
  findings: Finding[],
): void {
  const left = asSchema(baseline);
  const right = asSchema(candidate);
  const leftType = typeName(left);
  const typeChange = incompatibleTypeChange(left, right);
  if (typeChange) {
    findings.push(
      createFinding(
        1,
        "narrowed-type",
        `Tool ${tool} narrowed type at ${path}: ${typeChange}`,
        path,
      ),
    );
  }
  const leftEnum = enumList(left);
  const rightEnum = enumList(right);
  if (leftEnum && rightEnum) {
    const removed = leftEnum.filter((value) => !rightEnum.includes(value));
    if (removed.length > 0) {
      findings.push(
        createFinding(
          1,
          "narrowed-enum",
          `Tool ${tool} removed enum values at ${path}: ${removed.join(", ")}`,
          path,
        ),
      );
    }
  } else if (!leftEnum && rightEnum && leftType === "string") {
    findings.push(
      createFinding(1, "narrowed-enum", `Tool ${tool} narrowed string to enum at ${path}`, path),
    );
  }

  const leftRequired = new Set(requiredList(left));
  for (const name of requiredList(right)) {
    if (!leftRequired.has(name)) {
      findings.push(
        createFinding(
          1,
          "new-required-arg",
          `Tool ${tool} added required argument ${name} at ${path}`,
          `${path}.${name}`,
        ),
      );
    }
  }

  const leftProps = asSchema(left["properties"]);
  const rightProps = asSchema(right["properties"]);
  const nestedKeys = new Set([...Object.keys(leftProps), ...Object.keys(rightProps)]);
  for (const key of nestedKeys) {
    if (!(key in rightProps) && key in leftProps) {
      findings.push(
        createFinding(
          1,
          "nested-schema-changed",
          `Tool ${tool} removed property ${key} at ${path}`,
          `${path}.${key}`,
        ),
      );
      continue;
    }
    if (key in leftProps && key in rightProps) {
      walkSchema(tool, `${path}.${key}`, leftProps[key], rightProps[key], findings);
    }
  }

  if ("items" in left || "items" in right) {
    walkSchema(tool, `${path}[]`, left["items"], right["items"], findings);
  }

  const leftAdditional = left["additionalProperties"];
  const rightAdditional = right["additionalProperties"];
  if (leftAdditional !== false && rightAdditional === false) {
    findings.push(
      createFinding(
        1,
        "nested-schema-changed",
        `Tool ${tool} disabled additionalProperties at ${path}`,
        path,
      ),
    );
  }
}

export function diffContracts(
  baseline: ContractSnapshot,
  candidate: ContractSnapshot,
  maxSchemaBytes = DEFAULT_MAX_SCHEMA_BYTES,
): Finding[] {
  const findings: Finding[] = [];
  if (!candidate.stdoutPure) {
    findings.push(
      createFinding(1, "stdout-impure", "Candidate MCP stdout is not pure JSON-RPC 2.0"),
    );
  }
  const baselineTools = new Map(baseline.tools.map((tool) => [tool.name, tool]));
  const candidateTools = new Map(candidate.tools.map((tool) => [tool.name, tool]));
  for (const name of baselineTools.keys()) {
    if (!candidateTools.has(name)) {
      findings.push(createFinding(1, "removed-tool", `Candidate removed tool ${name}`, name));
    }
  }
  for (const [name, candidateTool] of candidateTools) {
    const baselineTool = baselineTools.get(name);
    if (!baselineTool) {
      const required = requiredList(asSchema(candidateTool.inputSchema));
      if (required.length > 0) {
        findings.push(
          createFinding(
            1,
            "new-required-arg",
            `New tool ${name} requires arguments: ${required.join(", ")}`,
            name,
          ),
        );
      }
      continue;
    }
    walkSchema(
      name,
      name,
      baselineTool.inputSchema ?? {},
      candidateTool.inputSchema ?? {},
      findings,
    );
  }
  const budget = schemaBudget(candidate.tools);
  if (budget.bytes > maxSchemaBytes) {
    findings.push(
      createFinding(
        1,
        "schema-budget",
        `Candidate schema is ${budget.bytes} bytes, exceeding budget ${maxSchemaBytes}`,
      ),
    );
  }
  return findings;
}

export function toolsByName(tools: McpTool[]): Map<string, McpTool> {
  return new Map(tools.map((tool) => [tool.name, tool]));
}
