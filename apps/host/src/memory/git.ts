// Memory's history: a git repository of its own in the memory directory, one commit per change set, so any edit
// can be looked at or undone. Without git (a bare test machine) the history is skipped and said once.
//
// Git here never reads the user's global or system config (signing, hooks, templates, credential helpers): those
// can hang or fail a commit. Commits run one at a time on a queue of child processes, so they never block the event
// loop or overlap. A git killed by the timeout can leave `.git/index.lock` behind: the lock is removed before the next
// command only then, or when it is older than the timeout (a git of ours killed with the host). A fresh lock is
// someone else's git at work (the user's, by hand) and is left alone; that command fails and says so.
import { type ChildProcess, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** A git that waits for something must not stall the queue. */
const TIMEOUT_MS = 30_000;
/** After a kill, how long to wait for the process to report it ended before moving on anyway. */
const KILL_GRACE_MS = 5_000;
/** Git for Windows maps /dev/null to NUL; os.devNull ("\\.\nul") is rejected as a config file there. */
const EMPTY_CONFIG = '/dev/null';

/** Settings that must hold whatever the repository or the machine says. */
const PINNED_CONFIG = [
  'commit.gpgsign=false',
  // Empty: no hooks at all, also none copied into .git/hooks from a template by an older Mose.
  'core.hooksPath=',
  // The memory directory is ours even when its owner differs (a Docker volume); discovery is capped below.
  'safe.directory=*',
  'init.defaultBranch=main',
  // Housekeeping runs inside our process and its timeout, never as a detached git that holds locks.
  'gc.autoDetach=false',
  'maintenance.autoDetach=false',
].flatMap(setting => ['-c', setting]);

/** One version of a memory file: the commit, its ISO date and its subject line. */
export interface MemoryCommit {
  hash: string;
  date: string;
  message: string;
}

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export class MemoryGit {
  readonly #directory: string;
  readonly #log: (line: string) => void;
  readonly #env: NodeJS.ProcessEnv;
  #available: Promise<boolean> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  /** A git of ours was killed by the timeout: the lock it may have left is ours to remove. */
  #killed = false;

  constructor(directory: string, log: (line: string) => void = () => {}) {
    this.#directory = directory;
    this.#log = log;
    this.#env = gitEnvironment(directory);
  }

  /** Queues a commit of whatever changed; nothing when nothing did. Returns at once; failures are logged. */
  commit(message: string): void {
    this.#enqueue(() => this.#commit(message)).catch(() => {});
  }

  /** Resolves when every queued command, including ones queued while waiting, has finished. */
  async flush(): Promise<void> {
    let tail: Promise<unknown>;
    do {
      tail = this.#tail;
      await tail;
    } while (tail !== this.#tail);
  }

  /** Newest first; includes every commit queued before the call. */
  log(limit = 20): Promise<{ hash: string; message: string }[]> {
    return this.#enqueue(async () => {
      if (!(await this.#ready())) return [];
      const out = await this.#git(['log', `-${Math.max(1, Math.floor(limit))}`, '--format=%H%x00%s']);
      if (out.status !== 0) return [];
      return out.stdout
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const [hash = '', message = ''] = line.split('\0');
          return { hash, message };
        });
    });
  }

  /** The commits that changed one file (a path inside memory), newest first, with their ISO dates; includes every
   * commit queued before the call. Empty without git or history. */
  history(path: string, limit = 30): Promise<MemoryCommit[]> {
    return this.#enqueue(async () => {
      if (!(await this.#ready())) return [];
      const out = await this.#git([
        'log',
        `-${Math.max(1, Math.floor(limit))}`,
        '--format=%H%x00%cI%x00%s',
        '--',
        path,
      ]);
      if (out.status !== 0) return [];
      return out.stdout
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const [hash = '', date = '', message = ''] = line.split('\0');
          return { hash, date, message };
        });
    });
  }

  /** A file's text at a commit; undefined when git is off, the commit is unknown or the file was not in it. */
  fileAt(hash: string, path: string): Promise<string | undefined> {
    if (!/^[0-9a-f]{7,64}$/u.test(hash)) return Promise.resolve(undefined);
    return this.#enqueue(async () => {
      if (!(await this.#ready())) return undefined;
      const commit = await this.#git(['cat-file', '-e', `${hash}^{commit}`]);
      if (commit.status !== 0) return undefined;
      const listed = await this.#git(['ls-tree', '--name-only', hash, '--', path]);
      if (listed.status !== 0 || !listed.stdout.trim()) return undefined;
      const show = await this.#git(['show', `${hash}:${path}`]);
      return show.status === 0 ? show.stdout : undefined;
    });
  }

  #enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(job).catch(error => {
      this.#log(`[memory] git failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    });
    this.#tail = run.catch(() => {});
    return run;
  }

  async #commit(message: string): Promise<void> {
    if (!(await this.#ready())) return;
    const add = await this.#git(['add', '--all', '--', '.']);
    if (add.status !== 0) return this.#failed('add', add);
    const status = await this.#git(['status', '--porcelain']);
    if (status.status !== 0) return this.#failed('status', status);
    if (!status.stdout.trim()) return;
    const commit = await this.#git(['commit', '--quiet', '--no-verify', '-m', message]);
    if (commit.status !== 0) this.#failed('commit', commit);
  }

  #failed(step: string, result: GitResult): void {
    const detail = result.error?.message ?? result.stderr.trim().split('\n')[0] ?? '';
    this.#log(`[memory] git ${step} failed (${result.status ?? 'killed'}): ${detail}`);
  }

  #ready(): Promise<boolean> {
    this.#available ??= (async () => {
      const version = await this.#git(['--version']);
      if (version.error || version.status !== 0) {
        this.#log('[memory] git is not installed; memory history is off');
        return false;
      }
      if (!existsSync(join(this.#directory, '.git'))) {
        const init = await this.#git(['init', '--quiet']);
        if (init.status !== 0) {
          this.#failed('init', init);
          return false;
        }
      }
      this.#excludeTemporaryFiles();
      return true;
    })();
    return this.#available;
  }

  /** The store writes `<file>.<pid>.tmp` and renames it over the file; a commit running meanwhile must not take it. */
  #excludeTemporaryFiles(): void {
    const file = join(this.#directory, '.git', 'info', 'exclude');
    try {
      let text = '';
      try {
        text = readFileSync(file, 'utf8');
      } catch {}
      if (text.split(/\r?\n/u).includes('*.tmp')) return;
      mkdirSync(join(this.#directory, '.git', 'info'), { recursive: true });
      appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}*.tmp\n`);
    } catch (error) {
      this.#log(`[memory] could not exclude temporary files from git: ${(error as Error).message}`);
    }
  }

  /** Runs one git command; only ever called from the queue, so no other git of ours is running. */
  #git(args: string[]): Promise<GitResult> {
    this.#removeStaleLock();
    return new Promise(resolve => {
      let child: ChildProcess;
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timers: NodeJS.Timeout[] = [];
      const finish = (result: GitResult) => {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        resolve(result);
      };
      try {
        child = spawn('git', [...PINNED_CONFIG, ...args], {
          cwd: this.#directory,
          env: this.#env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ status: null, stdout, stderr, error: error as Error });
        return;
      }
      child.stdout?.setEncoding('utf8').on('data', chunk => {
        stdout += chunk;
      });
      child.stderr?.setEncoding('utf8').on('data', chunk => {
        stderr += chunk;
      });
      child.on('error', error => finish({ status: null, stdout, stderr, error }));
      child.on('close', status => finish({ status, stdout, stderr }));
      timers.push(
        setTimeout(() => {
          this.#killed = true;
          killTree(child);
          timers.push(
            setTimeout(
              () => finish({ status: null, stdout, stderr: `${stderr}\ntimed out after ${TIMEOUT_MS} ms` }),
              KILL_GRACE_MS,
            ),
          );
        }, TIMEOUT_MS),
      );
    });
  }

  #removeStaleLock(): void {
    const killed = this.#killed;
    this.#killed = false;
    const lock = join(this.#directory, '.git', 'index.lock');
    let age: number;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      return;
    }
    if (!killed && age < TIMEOUT_MS) return;
    try {
      rmSync(lock, { force: true });
      this.#log('[memory] removed a stale git index.lock');
    } catch (error) {
      this.#log(`[memory] could not remove a stale git index.lock: ${(error as Error).message}`);
    }
  }
}

/** The host's environment without any GIT_* that could point git elsewhere, plus isolation and a fixed identity. */
function gitEnvironment(directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^GIT_/i.test(key)) env[key] = value;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
    GIT_CONFIG_SYSTEM: EMPTY_CONFIG,
    GIT_CONFIG_NOSYSTEM: '1',
    // Never discover or touch a parent repository, and never ask anything.
    GIT_CEILING_DIRECTORIES: join(directory, '..'),
    GIT_TERMINAL_PROMPT: '0',
    // Reads (status) must not take the index lock.
    GIT_OPTIONAL_LOCKS: '0',
    // A path is a file name, never a pattern: `a[b].md` must not also mean ab.md.
    GIT_LITERAL_PATHSPECS: '1',
    GIT_AUTHOR_NAME: 'Mose',
    GIT_AUTHOR_EMAIL: 'mose@localhost',
    GIT_COMMITTER_NAME: 'Mose',
    GIT_COMMITTER_EMAIL: 'mose@localhost',
  };
}

/** On Windows `git` is often a wrapper that starts the real git; killing only the wrapper leaves that running. */
function killTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
    return;
  }
  child.kill('SIGKILL');
}
