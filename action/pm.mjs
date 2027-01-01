import { spawnSync } from "node:child_process";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    timeout: options.timeout ?? 120000,
  });
  const spawnError = result.error instanceof Error ? result.error.message : "";
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr || spawnError,
  };
}

export function commandOnPath(binary, env = process.env) {
  const result = spawnSync("bash", ["-c", `command -v ${binary}`], {
    encoding: "utf8",
    env,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

export function resolvePnpmInvocation(env = process.env) {
  if (commandOnPath("pnpm", env)) {
    return { command: "pnpm", args: [] };
  }
  if (commandOnPath("corepack", env)) {
    run("corepack", ["enable"], { env });
    if (commandOnPath("pnpm", env)) {
      return { command: "pnpm", args: [] };
    }
    const probe = run("corepack", ["pnpm", "--version"], { env });
    if (probe.status === 0) {
      return { command: "corepack", args: ["pnpm"] };
    }
  }
  return { command: "npx", args: ["--yes", "pnpm@10.33.4"] };
}

export function runPnpm(pnpmArgs, options = {}) {
  const invocation = resolvePnpmInvocation(options.env ?? process.env);
  return run(invocation.command, [...invocation.args, ...pnpmArgs], options);
}
