export function commandOnPath(binary: string, env?: NodeJS.ProcessEnv): string;

export function resolvePnpmInvocation(env?: NodeJS.ProcessEnv): {
  command: string;
  args: string[];
};

export function runPnpm(
  pnpmArgs: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): { status: number; stdout: string; stderr: string };
