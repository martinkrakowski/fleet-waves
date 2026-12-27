import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorktreeInspectHandler } from '../handlers/worktree-inspect.js';

const INTERNAL = { ok: false, code: 'internal' };

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'hostd-inspect-pinned-')));
  mkdirSync(path.join(root, 'home'));
  env = {
    PATH: process.env['PATH'],
    HOME: path.join(root, 'home'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

function initRepo(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'file.txt'), 'content\n');
  git(dir, 'add', 'file.txt');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** A program that leaves a mark when it runs. */
function programWithMark(): { program: string; mark: string } {
  const mark = path.join(root, 'mark');
  const program = path.join(root, 'program.sh');
  writeFileSync(program, `#!/bin/sh\necho ran >> '${mark}'\nexit 1\n`);
  chmodSync(program, 0o755);
  return { program, mark };
}

function inspect(worktree: string) {
  const config = { worktreeRoots: [root], auditLogPath: '/state/audit.jsonl', gateStateDir: path.join(root, 'gate-jobs') };
  return createWorktreeInspectHandler({ config: { ok: true, config } }).handle({ worktree, existsPaths: [] });
}

function setCleanFilter(repo: string, program: string): void {
  writeFileSync(path.join(repo, '.git', 'info', 'attributes'), 'file.txt filter=x\n');
  git(repo, 'config', 'filter.x.clean', program);
  writeFileSync(path.join(repo, 'file.txt'), 'changed\n');
}

describe('worktree.inspect under the shared git settings', () => {
  it('refuses a clone whose configuration sets a filter', async () => {
    const repo = initRepo('repo');
    const { program, mark } = programWithMark();
    setCleanFilter(repo, program);
    git(repo, 'status', '--porcelain=v1');
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    expect(await inspect(repo)).toEqual(INTERNAL);
    expect(existsSync(mark)).toBe(false);
  });

  it('reads only local objects, as the shared settings say', async () => {
    const repo = initRepo('repo');
    writeFileSync(path.join(repo, 'big.txt'), Array.from({ length: 50 }, (_, i) => `line ${i}\n`).join(''));
    git(repo, 'add', 'big.txt');
    git(repo, 'commit', '-q', '-m', 'big');
    const id = git(repo, 'rev-parse', 'HEAD:big.txt').trim();
    const source = path.join(root, 'source.git');
    git(repo, 'clone', '-q', '--bare', '--no-local', repo, source);
    // A staged rename with a change makes the status read the former content.
    git(repo, 'mv', 'big.txt', 'moved.txt');
    writeFileSync(path.join(repo, 'moved.txt'), Array.from({ length: 51 }, (_, i) => `line ${i}\n`).join(''));
    git(repo, 'add', 'moved.txt');
    rmSync(path.join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2)));
    // The remote holds the object, and every key passes the configuration check.
    git(repo, 'config', 'core.repositoryformatversion', '1');
    git(repo, 'config', 'extensions.partialClone', 'origin');
    git(repo, 'config', 'remote.origin.url', source);
    expect(await inspect(repo)).toEqual(INTERNAL);
    // The set-up is effective: a plain status fetches the object and succeeds.
    expect(git(repo, 'status', '--porcelain=v1')).toContain('moved.txt');
  });

  it('refuses a clone configuration that sets a work tree', async () => {
    const repo = initRepo('repo');
    writeFileSync(path.join(repo, 'new.txt'), 'x\n');
    git(repo, 'config', 'core.worktree', initRepo('other'));
    expect(git(repo, 'status', '--porcelain=v1')).toBe('');
    expect(await inspect(repo)).toEqual(INTERNAL);
  });

  it('refuses a worktree with a nested repository checked out', async () => {
    const outer = initRepo('outer');
    const nested = initRepo('outer/nested');
    git(outer, 'add', 'nested');
    git(outer, 'commit', '-q', '-m', 'nested');
    const { program, mark } = programWithMark();
    setCleanFilter(nested, program);
    git(outer, 'status', '--porcelain=v1');
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    expect(await inspect(outer)).toEqual(INTERNAL);
    expect(existsSync(mark)).toBe(false);
  });

  it('answers as a plain status does for a linked worktree with changes and absent submodules', async () => {
    const clone = initRepo('clone');
    git(clone, 'update-index', '--add', '--cacheinfo', `160000,${git(clone, 'rev-parse', 'HEAD').trim()},absent`);
    git(clone, 'commit', '-q', '-m', 'submodule');
    const linked = path.join(root, 'linked');
    git(clone, 'worktree', 'add', '-q', '-b', 'lane', linked);
    for (const change of [() => undefined, () => writeFileSync(path.join(linked, 'file.txt'), 'changed\n'), () => writeFileSync(path.join(linked, 'new.txt'), 'x\n')]) {
      change();
      const plain = Buffer.from(git(linked, 'status', '--porcelain=v1', '-uall'));
      expect(await inspect(linked)).toEqual({
        ok: true,
        result: {
          head: git(linked, 'rev-parse', 'HEAD').trim(),
          status: { bytes: plain.byteLength, b64: plain.toString('base64') },
          exists: [],
        },
      });
    }
  });
});
