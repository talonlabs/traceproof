export interface RedactionHit {
  category: string;
  count: number;
}

const REPLACEMENTS: Array<{ category: string; re: RegExp }> = [
  { category: "bearer", re: /Bearer\s+[A-Za-z0-9._\-+=/]+/gi },
  { category: "github-pat", re: new RegExp(`${"ghp"}_[A-Za-z0-9]{20,}`, "g") },
  { category: "github-fine-pat", re: /github_pat_[A-Za-z0-9_]{20,}/g },
  { category: "slack-token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { category: "openai-key", re: new RegExp(`${"sk"}-[A-Za-z0-9_\\-]{20,}`, "g") },
  { category: "aws-key", re: /AKIA[0-9A-Z]{16}/g },
  { category: "api-key", re: /(?:api[_-]?key|x-api-key)\s*[:=]\s*['"]?[A-Za-z0-9._\-]{8,}/gi },
  { category: "auth-header", re: /(?:authorization|proxy-authorization)\s*[:=]\s*['"]?[^\s'"]+/gi },
  { category: "cookie", re: /(?:cookie|set-cookie)\s*[:=]\s*['"]?[^\n'"]+/gi },
  {
    category: "url-query",
    re: /([?&](?:token|key|secret|password|auth|access_token|api_key)=)[^&\s]+/gi,
  },
];

const SENSITIVE_KEYS = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "apikey",
  "xapikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "clientsecret",
  "password",
  "passwd",
  "privatekey",
]);

function globalize(re: RegExp): RegExp {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(normalizeKey(key));
}

export function isRedactedPlaceholder(value: unknown): boolean {
  return typeof value === "string" && /^\[REDACTED(?::[^\]]+)?\]$/.test(value);
}

function isNonEmptyCredentialValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    return value.length > 0 && !isRedactedPlaceholder(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => isNonEmptyCredentialValue(item));
  }
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return false;
}

export function redactSecrets(input: string): { text: string; hits: RedactionHit[] } {
  let text = input;
  const hits: RedactionHit[] = [];
  for (const rule of REPLACEMENTS) {
    const matcher = globalize(rule.re);
    const matches = text.match(matcher);
    if (matches && matches.length > 0) {
      hits.push({ category: rule.category, count: matches.length });
      text = text.replace(globalize(rule.re), `[REDACTED:${rule.category}]`);
    }
  }
  return { text, hits };
}

export function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const redactedKey = redactSecrets(key).text;
      if (isSensitiveKey(key)) {
        output[redactedKey] = "[REDACTED]";
        continue;
      }
      output[redactedKey] = redactValue(nested);
    }
    return output;
  }
  return value;
}

export function containsSecret(input: string): boolean {
  return REPLACEMENTS.some((rule) => globalize(rule.re).test(input));
}

export function scanSecrets(input: string): RedactionHit[] {
  const hits: RedactionHit[] = [];
  for (const rule of REPLACEMENTS) {
    const matches = input.match(globalize(rule.re));
    if (matches && matches.length > 0) {
      hits.push({ category: rule.category, count: matches.length });
    }
  }
  return hits;
}

export function scanCredentialFields(value: unknown, path = "$"): RedactionHit[] {
  const hits: RedactionHit[] = [];
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      hits.push(...scanCredentialFields(item, `${path}[${index}]`));
    }
    return hits;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (scanSecrets(key).length > 0) {
        hits.push({ category: "secret-key", count: 1 });
      }
      if (isSensitiveKey(key) && isNonEmptyCredentialValue(nested)) {
        hits.push({ category: "credential-field", count: 1 });
      }
      hits.push(...scanCredentialFields(nested, `${path}.${key}`));
    }
  }
  return hits;
}

export function scanValueSecrets(value: unknown): RedactionHit[] {
  return [...scanSecrets(JSON.stringify(value)), ...scanCredentialFields(value)];
}
