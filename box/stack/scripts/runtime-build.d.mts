export const runtimeInputPaths: string[];
export function expectedRuntimeHash(root?: string): string;
export function compareRuntimeBuild(expected: string, text?: string): string | undefined;
export function checkRuntimeBuilds(options: {
  project: string;
  cwd: string;
  allowStale?: boolean;
  expectedHash?: string;
  run?: (command: string, args: string[], cwd: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<void>;
