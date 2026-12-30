export interface ParsedArgs {
  command: string | undefined;
  subcommand: string | undefined;
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean | string[]> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        setFlag(flags, body.slice(0, eq), body.slice(eq + 1));
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        setFlag(flags, body, next);
        i += 1;
      } else {
        flags[body] = true;
      }
      continue;
    }
    positionals.push(token);
  }
  return {
    command: positionals[0],
    subcommand: positionals[1],
    flags,
    positionals,
  };
}

function setFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
  value: string,
): void {
  const existing = flags[key];
  if (existing === undefined) {
    flags[key] = value;
    return;
  }
  if (Array.isArray(existing)) {
    existing.push(value);
    return;
  }
  flags[key] = [String(existing), value];
}

export function flagString(
  flags: Record<string, string | boolean | string[]>,
  key: string,
): string | undefined {
  const value = flags[key];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value[value.length - 1];
  }
  return undefined;
}

export function flagStrings(
  flags: Record<string, string | boolean | string[]>,
  key: string,
): string[] {
  const value = flags[key];
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value;
  }
  return [];
}

export function flagBool(flags: Record<string, string | boolean | string[]>, key: string): boolean {
  return flags[key] === true || flags[key] === "true";
}

export function flagNumber(
  flags: Record<string, string | boolean | string[]>,
  key: string,
): number | undefined {
  const raw = flagString(flags, key);
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Flag --${key} must be a number`);
  }
  return value;
}
