// Memory's git history against a real git (skipped when git is missing): commits queue in order without blocking,
// flush waits for them, the user's global config (a failing hook, signing) is never read, and a stale index.lock
// left by a killed git does not stop the next commit, while a fresh one (someone else's git at work) is left alone.
// A file's history takes its path literally, not as a pattern.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryGit } from '../../src/memory/git.ts';
import { replaceFile } from '../../src/memory/store.ts';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;

function memoryDirectory(): string {
  const directory = join(mkdtempSync(join(tmpdir(), 'mose-git-')), 'memory');
  mkdirSync(directory, { recursive: true });
  return directory;
}

const savedEnv = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

describe('memory file writes', () => {
  it('replace the file, and when the rename keeps failing remove the temporary file and throw', () => {
    const directory = memoryDirectory();
    writeFileSync(join(directory, 'a.md.tmp'), 'new');
    writeFileSync(join(directory, 'a.md'), 'old');
    replaceFile(join(directory, 'a.md.tmp'), join(directory, 'a.md'), [1]);
    expect(readFileSync(join(directory, 'a.md'), 'utf8')).toBe('new');
    // A directory in the way: EPERM on Windows (retried, then given up), EISDIR elsewhere.
    mkdirSync(join(directory, 'b.md', 'inner'), { recursive: true });
    writeFileSync(join(directory, 'b.md.tmp'), 'new');
    expect(() => replaceFile(join(directory, 'b.md.tmp'), join(directory, 'b.md'), [1, 1, 1])).toThrow();
    expect(readdirSync(directory).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe.skipIf(!hasGit)('memory git', () => {
  it('queues commits without blocking and runs them in call order, one at a time', async () => {
    const directory = memoryDirectory();
    const logs: string[] = [];
    const git = new MemoryGit(directory, line => logs.push(line));
    for (const n of [1, 2, 3]) {
      writeFileSync(join(directory, `note-${n}.md`), `note ${n}\n`);
      git.commit(`change ${n}`);
      // Queued, not run: the call returns before git has done anything.
      if (n === 1) expect(existsSync(join(directory, '.git'))).toBe(false);
      // A read queued behind the commit sees it.
      expect((await git.log(1)).map(entry => entry.message)).toEqual([`change ${n}`]);
    }
    // A burst: each commit takes the files as they are when it runs, so the later ones find nothing and skip.
    for (const n of [4, 5, 6]) {
      writeFileSync(join(directory, `note-${n}.md`), `note ${n}\n`);
      git.commit(`change ${n}`);
    }
    await git.flush();
    expect((await git.log()).map(entry => entry.message)).toEqual(['change 4', 'change 3', 'change 2', 'change 1']);
    expect(logs).toEqual([]);
    // Many git processes in a row: slow on Windows when the whole suite runs at once.
  }, 20_000);

  it('never commits a temporary file of a write in progress', async () => {
    const directory = memoryDirectory();
    const git = new MemoryGit(directory);
    writeFileSync(join(directory, 'a.md'), 'a\n');
    writeFileSync(join(directory, 'a.md.123.tmp'), 'half written');
    git.commit('first');
    await git.flush();
    const files = spawnSync('git', ['ls-files'], { cwd: directory, encoding: 'utf8', windowsHide: true }).stdout;
    expect(files.split('\n').filter(Boolean)).toEqual(['a.md']);
    expect(readFileSync(join(directory, '.git', 'info', 'exclude'), 'utf8')).toMatch(/^\*\.tmp$/mu);
  });

  it('flush also waits for commands queued while it waits', async () => {
    const directory = memoryDirectory();
    const git = new MemoryGit(directory);
    writeFileSync(join(directory, 'a.md'), 'a\n');
    git.commit('first');
    const flushed = git.flush();
    let read = false;
    void git.log().then(() => {
      read = true;
    });
    await flushed;
    expect(read).toBe(true);
  });

  it('ignores a global config that turns on signing and a failing hook', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mose-git-home-'));
    const hooks = join(home, 'hooks');
    mkdirSync(hooks);
    for (const hook of ['pre-commit', 'commit-msg', 'post-commit'])
      writeFileSync(join(hooks, hook), '#!/bin/sh\necho hook ran >&2\nexit 1\n', { mode: 0o755 });
    const config = join(home, 'gitconfig');
    const slashed = (path: string) => path.split('\\').join('/');
    writeFileSync(
      config,
      `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${slashed(join(home, 'no-such-gpg'))}\n[core]\n\thooksPath = ${slashed(hooks)}\n`,
    );
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CONFIG_PARAMETERS = "'commit.gpgsign'='true'";

    // The trap is real: a plain git with this environment cannot commit.
    const trapped = memoryDirectory();
    const plain = (args: string[]) =>
      spawnSync('git', args, {
        cwd: trapped,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'x',
          GIT_AUTHOR_EMAIL: 'x@x',
          GIT_COMMITTER_NAME: 'x',
          GIT_COMMITTER_EMAIL: 'x@x',
        },
      });
    plain(['init', '--quiet']);
    writeFileSync(join(trapped, 'a.md'), 'a\n');
    plain(['add', '--all']);
    expect(plain(['commit', '--quiet', '-m', 'trapped']).status).not.toBe(0);

    const directory = memoryDirectory();
    const logs: string[] = [];
    const git = new MemoryGit(directory, line => logs.push(line));
    writeFileSync(join(directory, 'a.md'), 'a\n');
    git.commit('isolated');
    await git.flush();
    expect((await git.log()).map(entry => entry.message)).toEqual(['isolated']);
    expect(logs).toEqual([]);
  });

  it('takes a path as a file name, never a pattern: a[b].md is not ab.md', async () => {
    const directory = memoryDirectory();
    const git = new MemoryGit(directory);
    writeFileSync(join(directory, 'a[b].md'), 'brackets\n');
    git.commit('brackets');
    await git.flush();
    writeFileSync(join(directory, 'ab.md'), 'plain\n');
    git.commit('plain');
    await git.flush();
    writeFileSync(join(directory, 'ab.md'), 'plain, changed\n');
    git.commit('plain again');
    await git.flush();
    expect((await git.history('a[b].md')).map(entry => entry.message)).toEqual(['brackets']);
    expect((await git.history('ab.md')).map(entry => entry.message)).toEqual(['plain again', 'plain']);
    const [brackets] = await git.history('a[b].md');
    expect(await git.fileAt(brackets!.hash, 'a[b].md')).toBe('brackets\n');
    expect(await git.fileAt(brackets!.hash, 'a*.md')).toBeUndefined();
  });

  it('removes a stale index.lock before the next command, and leaves a fresh one alone', async () => {
    const directory = memoryDirectory();
    const logs: string[] = [];
    const git = new MemoryGit(directory, line => logs.push(line));
    const lock = join(directory, '.git', 'index.lock');
    writeFileSync(join(directory, 'a.md'), 'a\n');
    git.commit('before the crash');
    await git.flush();
    // A fresh lock: another git may be at work (the user's, by hand). It stays; the commit fails and says so.
    writeFileSync(lock, '');
    writeFileSync(join(directory, 'b.md'), 'b\n');
    git.commit('while locked');
    await git.flush();
    expect(existsSync(lock)).toBe(true);
    expect(logs).toEqual([expect.stringMatching(/^\[memory\] git add failed/)]);
    logs.length = 0;
    // What a git killed with the host leaves behind: a lock older than any command of ours runs.
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(lock, old, old);
    git.commit('after the crash');
    await git.flush();
    expect((await git.log()).map(entry => entry.message)).toEqual(['after the crash', 'before the crash']);
    expect(existsSync(lock)).toBe(false);
    expect(logs).toEqual(['[memory] removed a stale git index.lock']);
  });
});
