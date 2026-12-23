// `docker compose` against the box stack (project mose-box, box/stack/compose.yaml), as the host↔box contract says.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { dirname } from 'node:path';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
export type Spawn = (command: string, args: string[]) => ChildProcessWithoutNullStreams;

export interface BoxCompose {
  /** A long-lived process (`exec -T …` with stdio as its protocol). */
  spawn(args: string[]): ChildProcessWithoutNullStreams;
  /** A short command, its output collected; a timeout kills it and answers code null. */
  run(args: string[], options?: { input?: string; timeoutMs?: number }): Promise<ExecResult>;
}

export const defaultSpawn: Spawn = (command, args) =>
  spawn(command, args, {
    stdio: 'pipe',
    windowsHide: true,
    // Git Bash would rewrite /app/... arguments into Windows paths.
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });

export function composeArgs(project: string, file: string): string[] {
  return ['compose', '-p', project, '--project-directory', dirname(file), '-f', file];
}

export function boxCompose(project: string, file: string, start: Spawn = defaultSpawn): BoxCompose {
  const prefix = composeArgs(project, file);
  return {
    spawn: args => start('docker', [...prefix, ...args]),
    run: (args, options) => collect(start('docker', [...prefix, ...args]), options),
  };
}

export function collect(
  child: ChildProcessWithoutNullStreams,
  { input, timeoutMs = 60_000 }: { input?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: error.message });
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
