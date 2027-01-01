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
  "pwd",
  "privatekey",
  "sessionid",
]);

const ASSIGNMENT_CATEGORY = "credential-assignment";
const ASSIGNMENT_PLACEHOLDER = `[REDACTED:${ASSIGNMENT_CATEGORY}]`;

interface SensitiveAssignment {
  valueStart: number;
  valueEnd: number;
  replacement: string;
}

function globalize(re: RegExp): RegExp {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

const SENSITIVE_SUFFIXES = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "key",
  "apikey",
  "accesskey",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "clientsecret",
  "sessionid",
]);

function splitKeyParts(key: string): string[] {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1\0$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1\0$2");
  return spaced
    .split(/[-_\0]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
}

export function isSensitiveKey(key: string): boolean {
  if (SENSITIVE_KEYS.has(normalizeKey(key))) {
    return true;
  }
  const parts = splitKeyParts(key);
  if (parts.length < 2) {
    return false;
  }
  const last = parts[parts.length - 1];
  if (last !== undefined && (SENSITIVE_KEYS.has(last) || SENSITIVE_SUFFIXES.has(last))) {
    return true;
  }
  const previous = parts[parts.length - 2];
  if (previous !== undefined && last !== undefined) {
    const pair = `${previous}${last}`;
    return SENSITIVE_KEYS.has(pair) || SENSITIVE_SUFFIXES.has(pair);
  }
  return false;
}

const PII_PATTERNS: Array<{ category: string; re: RegExp }> = [
  { category: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { category: "cn-id", re: /\b\d{17}[\dXx]\b/g },
];

function isEmailLocalChar(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "." ||
    ch === "_" ||
    ch === "%" ||
    ch === "+" ||
    ch === "-"
  );
}

function isEmailDomainChar(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "." ||
    ch === "-"
  );
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

/** Linear-time email span scan around `@` so long non-email strings cannot ReDoS. */
export function findEmailSpans(input: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  if (!input.includes("@")) {
    return spans;
  }
  let searchFrom = 0;
  while (searchFrom < input.length) {
    const at = input.indexOf("@", searchFrom);
    if (at < 0) {
      break;
    }
    let start = at;
    while (start > 0 && isEmailLocalChar(input.charAt(start - 1))) {
      start -= 1;
    }
    if (start === at) {
      searchFrom = at + 1;
      continue;
    }
    let cursor = at + 1;
    let lastDot = -1;
    while (cursor < input.length && isEmailDomainChar(input.charAt(cursor))) {
      if (input.charAt(cursor) === ".") {
        lastDot = cursor;
      }
      cursor += 1;
    }
    const tld = lastDot >= 0 ? input.slice(lastDot + 1, cursor) : "";
    if (lastDot > at + 1 && tld.length >= 2 && [...tld].every((ch) => isAsciiLetter(ch))) {
      spans.push({ start, end: cursor });
      searchFrom = cursor;
      continue;
    }
    searchFrom = at + 1;
  }
  return spans;
}

export function countEmails(input: string): number {
  return findEmailSpans(input).length;
}

export function redactEmails(input: string): { text: string; count: number } {
  const spans = findEmailSpans(input);
  if (spans.length === 0) {
    return { text: input, count: 0 };
  }
  let text = "";
  let cursor = 0;
  for (const span of spans) {
    text += input.slice(cursor, span.start);
    text += "[REDACTED:email]";
    cursor = span.end;
  }
  text += input.slice(cursor);
  return { text, count: spans.length };
}

export function redactPii(input: string): { text: string; hits: RedactionHit[] } {
  let text = input;
  const hits: RedactionHit[] = [];
  const emails = redactEmails(text);
  if (emails.count > 0) {
    hits.push({ category: "email", count: emails.count });
    text = emails.text;
  }
  for (const rule of PII_PATTERNS) {
    const matcher = new RegExp(
      rule.re.source,
      rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`,
    );
    const matches = text.match(matcher);
    if (matches && matches.length > 0) {
      hits.push({ category: rule.category, count: matches.length });
      text = text.replace(new RegExp(rule.re.source, matcher.flags), `[REDACTED:${rule.category}]`);
    }
  }
  return { text, hits };
}

export function scanPii(input: string): RedactionHit[] {
  const hits: RedactionHit[] = [];
  const emails = countEmails(input);
  if (emails > 0) {
    hits.push({ category: "email", count: emails });
  }
  for (const rule of PII_PATTERNS) {
    const matches = input.match(
      new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`),
    );
    if (matches && matches.length > 0) {
      hits.push({ category: rule.category, count: matches.length });
    }
  }
  return hits;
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

function isKeyChar(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_" ||
    ch === "-"
  );
}

function isKeyStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function skipWhitespace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && isWhitespace(text.charAt(cursor))) {
    cursor += 1;
  }
  return cursor;
}

const MAX_QUOTED_KEY_LENGTH = 64;
const TYPE_DIFF_VALUE =
  /^(?:string|number|integer|boolean|object|array|null|undefined|any|unknown)\s*->\s*(?:string|number|integer|boolean|object|array|null|undefined|any|unknown)$/i;

function readQuoted(
  text: string,
  start: number,
  quote: string,
  escaped: boolean,
  maxInner = Number.POSITIVE_INFINITY,
): { inner: string; end: number; closed: boolean } {
  let cursor = start;
  while (cursor < text.length) {
    if (cursor - start > maxInner) {
      return { inner: text.slice(start, cursor), end: cursor, closed: false };
    }
    const ch = text.charAt(cursor);
    if (escaped && ch === "\\" && text.charAt(cursor + 1) === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "\\" && cursor + 1 < text.length) {
      const next = text.charAt(cursor + 1);
      if (escaped && next === quote) {
        return { inner: text.slice(start, cursor), end: cursor + 2, closed: true };
      }
      cursor += 2;
      continue;
    }
    if (!escaped && ch === quote) {
      return { inner: text.slice(start, cursor), end: cursor + 1, closed: true };
    }
    cursor += 1;
  }
  return { inner: text.slice(start, text.length), end: text.length, closed: false };
}

function readRedactedPlaceholder(text: string, start: number): number | undefined {
  if (!text.startsWith("[REDACTED", start)) {
    return undefined;
  }
  const close = text.indexOf("]", start);
  if (close === -1) {
    return undefined;
  }
  const placeholder = text.slice(start, close + 1);
  return isRedactedPlaceholder(placeholder) ? close + 1 : undefined;
}

const BENIGN_UNQUOTED_VALUES = new Set([
  "string",
  "integer",
  "number",
  "boolean",
  "object",
  "array",
  "null",
  "undefined",
]);

function readUnquotedValue(text: string, start: number): { raw: string; end: number } {
  let cursor = start;
  while (cursor < text.length) {
    const ch = text.charAt(cursor);
    if (
      ch === "," ||
      ch === "}" ||
      ch === "]" ||
      ch === "&" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === '"' ||
      ch === "'"
    ) {
      break;
    }
    cursor += 1;
  }
  let end = cursor;
  while (end > start && isWhitespace(text.charAt(end - 1))) {
    end -= 1;
  }
  return { raw: text.slice(start, end), end };
}

function isBenignUnquotedValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (BENIGN_UNQUOTED_VALUES.has(trimmed.toLowerCase())) {
    return true;
  }
  return TYPE_DIFF_VALUE.test(trimmed);
}

function quotedValueReplacement(quote: string, escaped: boolean, closed: boolean): string {
  if (escaped) {
    return closed
      ? `\\${quote}${ASSIGNMENT_PLACEHOLDER}\\${quote}`
      : `\\${quote}${ASSIGNMENT_PLACEHOLDER}`;
  }
  return closed ? `${quote}${ASSIGNMENT_PLACEHOLDER}${quote}` : `${quote}${ASSIGNMENT_PLACEHOLDER}`;
}

function findSensitiveAssignmentAt(text: string, index: number): SensitiveAssignment | undefined {
  let cursor = index;
  let escaped = false;
  if (
    text.charAt(cursor) === "\\" &&
    (text.charAt(cursor + 1) === '"' || text.charAt(cursor + 1) === "'")
  ) {
    escaped = true;
    cursor += 1;
  }

  let key = "";
  const quote = text.charAt(cursor);
  if (quote === '"' || quote === "'") {
    const quoted = readQuoted(text, cursor + 1, quote, escaped, MAX_QUOTED_KEY_LENGTH);
    if (!quoted.closed) {
      return undefined;
    }
    key = quoted.inner;
    cursor = quoted.end;
  } else if (!escaped && isKeyStart(quote)) {
    if (index > 0 && isKeyChar(text.charAt(index - 1))) {
      return undefined;
    }
    let end = cursor + 1;
    while (end < text.length && isKeyChar(text.charAt(end))) {
      end += 1;
    }
    key = text.slice(cursor, end);
    cursor = end;
  } else {
    return undefined;
  }

  if (!isSensitiveKey(key)) {
    return undefined;
  }

  cursor = skipWhitespace(text, cursor);
  const separator = text.charAt(cursor);
  if (separator !== ":" && separator !== "=") {
    return undefined;
  }
  cursor = skipWhitespace(text, cursor + 1);
  if (cursor >= text.length) {
    return undefined;
  }

  let valueEscaped = false;
  let valueCursor = cursor;
  if (
    text.charAt(valueCursor) === "\\" &&
    (text.charAt(valueCursor + 1) === '"' || text.charAt(valueCursor + 1) === "'")
  ) {
    valueEscaped = true;
    valueCursor += 1;
  }
  const valueQuote = text.charAt(valueCursor);
  if (valueQuote === '"' || valueQuote === "'") {
    const quoted = readQuoted(text, valueCursor + 1, valueQuote, valueEscaped);
    if (!isNonEmptyCredentialValue(quoted.inner)) {
      return undefined;
    }
    return {
      valueStart: cursor,
      valueEnd: quoted.end,
      replacement: quotedValueReplacement(valueQuote, valueEscaped, quoted.closed),
    };
  }

  const placeholderEnd = readRedactedPlaceholder(text, cursor);
  if (placeholderEnd !== undefined) {
    return undefined;
  }

  const unquoted = readUnquotedValue(text, cursor);
  if (
    !isNonEmptyCredentialValue(unquoted.raw) ||
    isBenignUnquotedValue(unquoted.raw) ||
    unquoted.raw.startsWith("[REDACTED")
  ) {
    return undefined;
  }
  return {
    valueStart: cursor,
    valueEnd: unquoted.end,
    replacement: ASSIGNMENT_PLACEHOLDER,
  };
}

function collectSensitiveAssignments(text: string): SensitiveAssignment[] {
  const assignments: SensitiveAssignment[] = [];
  let index = 0;
  while (index < text.length) {
    const match = findSensitiveAssignmentAt(text, index);
    if (match) {
      assignments.push(match);
      index = Math.max(match.valueEnd, index + 1);
      continue;
    }
    index += 1;
  }
  return assignments;
}

export function redactSensitiveAssignments(input: string): { text: string; hits: RedactionHit[] } {
  const assignments = collectSensitiveAssignments(input);
  if (assignments.length === 0) {
    return { text: input, hits: [] };
  }
  let text = "";
  let cursor = 0;
  for (const assignment of assignments) {
    text += input.slice(cursor, assignment.valueStart);
    text += assignment.replacement;
    cursor = assignment.valueEnd;
  }
  text += input.slice(cursor);
  return { text, hits: [{ category: ASSIGNMENT_CATEGORY, count: assignments.length }] };
}

export function scanSensitiveAssignments(input: string): RedactionHit[] {
  const count = collectSensitiveAssignments(input).length;
  return count > 0 ? [{ category: ASSIGNMENT_CATEGORY, count }] : [];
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
  const assignments = redactSensitiveAssignments(text);
  if (assignments.hits.length > 0) {
    hits.push(...assignments.hits);
    text = assignments.text;
  }
  const pii = redactPii(text);
  if (pii.hits.length > 0) {
    hits.push(...pii.hits);
    text = pii.text;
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
  return (
    REPLACEMENTS.some((rule) => globalize(rule.re).test(input)) ||
    scanSensitiveAssignments(input).length > 0 ||
    scanPii(input).length > 0
  );
}

export function scanSecrets(input: string): RedactionHit[] {
  const hits: RedactionHit[] = [];
  for (const rule of REPLACEMENTS) {
    const matches = input.match(globalize(rule.re));
    if (matches && matches.length > 0) {
      hits.push({ category: rule.category, count: matches.length });
    }
  }
  hits.push(...scanSensitiveAssignments(input));
  return hits;
}

export function scanCredentialFields(value: unknown, path = "$"): RedactionHit[] {
  const hits: RedactionHit[] = [];
  if (typeof value === "string") {
    hits.push(...scanSecrets(value));
    return hits;
  }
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
  return scanCredentialFields(value);
}
