import {
  type RedactionHit,
  isSensitiveKey,
  redactSecrets,
  redactValue,
  scanSecrets,
  scanValueSecrets,
} from "../cassette/redact.js";

const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions"]);
const LITERAL_KEYS = new Set(["default", "const", "examples", "enum"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyLiteral(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => isNonEmptyLiteral(item));
  }
  return isObject(value) && Object.keys(value).length > 0;
}

function scanNode(value: unknown, credentialProperty: boolean): RedactionHit[] {
  const hits: RedactionHit[] = [];
  if (typeof value === "string") {
    hits.push(...scanSecrets(value));
    return hits;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      hits.push(...scanNode(item, credentialProperty));
    }
    return hits;
  }
  if (!isObject(value)) {
    return hits;
  }
  for (const [key, nested] of Object.entries(value)) {
    hits.push(...scanSecrets(key));
    if (SCHEMA_MAP_KEYS.has(key) && isObject(nested)) {
      for (const [propName, schema] of Object.entries(nested)) {
        hits.push(...scanSecrets(propName));
        hits.push(...scanNode(schema, isSensitiveKey(propName)));
      }
      continue;
    }
    if (LITERAL_KEYS.has(key)) {
      hits.push(...scanValueSecrets(nested));
      if (credentialProperty && isNonEmptyLiteral(nested)) {
        hits.push({ category: "credential-field", count: 1 });
      }
      continue;
    }
    hits.push(...scanNode(nested, credentialProperty));
  }
  return hits;
}

function redactLiteral(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactLiteral(item));
  }
  if (typeof value === "string") {
    return "[REDACTED]";
  }
  return "[REDACTED]";
}

function redactNode(value: unknown, credentialProperty: boolean): unknown {
  if (typeof value === "string") {
    return redactSecrets(value).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactNode(item, credentialProperty));
  }
  if (!isObject(value)) {
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    const redactedKey = redactSecrets(key).text;
    if (SCHEMA_MAP_KEYS.has(key) && isObject(nested)) {
      const mapped: Record<string, unknown> = {};
      for (const [propName, schema] of Object.entries(nested)) {
        mapped[redactSecrets(propName).text] = redactNode(schema, isSensitiveKey(propName));
      }
      output[redactedKey] = mapped;
      continue;
    }
    if (LITERAL_KEYS.has(key)) {
      const valueRedacted = redactValue(nested);
      output[redactedKey] =
        credentialProperty && isNonEmptyLiteral(nested) ? redactLiteral(nested) : valueRedacted;
      continue;
    }
    output[redactedKey] = redactNode(nested, credentialProperty);
  }
  return output;
}

export function scanSchemaSecrets(value: unknown): RedactionHit[] {
  return scanNode(value, false);
}

export function redactSchemaValue(value: unknown): unknown {
  return redactNode(value, false);
}
