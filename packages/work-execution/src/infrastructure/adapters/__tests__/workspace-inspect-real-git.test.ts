import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { parsePorcelainStatus } from '../WorktreeInspectVerb.helper.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

const NESTED = 'Unable to inspect: a nested repository is checked out in the worktree';
const UNTRUSTED = 'Unable to inspect: the clone configuration holds settings that are not trusted';

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'inspect-real-git-'));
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

/** A program that leaves a mark when it runs, set as the clean filter of `file.txt`, which is then changed. */
function filterWithMark(repo: string): string {
  const mark = path.join(root, 'mark');
  const program = path.join(root, 'program.sh');
  writeFileSync(program, `#!/bin/sh\necho ran >> '${mark}'\ncat\n`);
  chmodSync(program, 0o755);
  writeFileSync(path.join(repo, '.git', 'info', 'attributes'), 'file.txt filter=x\n');
  git(repo, 'config', 'filter.x.clean', program);
  writeFileSync(path.join(repo, 'file.txt'), 'changed\n');
  return mark;
}

/** Runs each command for real; `before` sees it first. */
function adapterWith(before: (argv: readonly string[]) => void = () => undefined): WorkspaceAdapter {
  const executor: CommandExecutorPort = {
    async run(argv) {
      before(argv);
      const run = spawnSync(argv[0]!, argv.slice(1), { env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
      return { exitCode: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr };
    },
  };
  return new WorkspaceAdapter({ executor });
}

const inspect = (worktreePath: string, adapter = adapterWith()) =>
  adapter.inspectWorktree({ worktreePath, baseCommit: git(worktreePath, 'rev-parse', 'HEAD').trim(), expectedArtifactPaths: [] });

describe('WorkspaceAdapter.inspectWorktree with a real git', () => {
  it('uses only the settings of the inspected worktree when a nested repository is recorded in it', async () => {
    const outer = initRepo('outer');
    const nested = initRepo('outer/nested');
    git(outer, 'add', 'nested');
    git(outer, 'commit', '-q', '-m', 'nested');
    const mark = filterWithMark(nested);
    // The set-up is effective: a plain status does read the nested settings.
    git(outer, 'status', '--porcelain=v1');
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    await expect(inspect(outer)).rejects.toThrow(NESTED);
    expect(existsSync(mark)).toBe(false);
  });

  it('never reads a changed nested repository as clean', async () => {
    const outer = initRepo('outer');
    const nested = initRepo('outer/nested');
    git(outer, 'add', 'nested');
    writeFileSync(path.join(nested, 'file.txt'), 'changed\n');
    await expect(inspect(outer)).rejects.toThrow(NESTED);
  });

  it('starts no status in a nested repository that appears after the check', async () => {
    const outer = initRepo('outer');
    const nested = initRepo('outer/nested');
    git(outer, 'add', 'nested');
    git(outer, 'commit', '-q', '-m', 'nested');
    const mark = filterWithMark(nested);
    const aside = path.join(root, 'aside');
    renameSync(path.join(nested, '.git'), aside);
    const adapter = adapterWith((argv) => {
      if (argv.includes('status')) renameSync(aside, path.join(nested, '.git'));
    });
    await inspect(outer, adapter);
    expect(existsSync(path.join(nested, '.git'))).toBe(true);
    expect(existsSync(mark)).toBe(false);
  });

  it('refuses a clone configuration that sets a work tree', async () => {
    const clone = initRepo('clone');
    const other = initRepo('other');
    writeFileSync(path.join(clone, 'new.txt'), 'x\n');
    git(clone, 'config', 'core.worktree', other);
    // The set-up is effective: a plain status describes the other folder.
    expect(git(clone, 'status', '--porcelain=v1')).toBe('');
    await expect(inspect(clone)).rejects.toThrow(UNTRUSTED);
  });

  it('refuses when the index cannot be read', async () => {
    const clone = initRepo('clone');
    const head = git(clone, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(clone, '.git', 'index'), 'not an index');
    await expect(
      adapterWith().inspectWorktree({ worktreePath: clone, baseCommit: head, expectedArtifactPaths: [] }),
    ).rejects.toThrow('Unable to inspect: the index of the worktree could not be read');
  });

  it('answers as a plain status does for a linked worktree, clean and with every kind of change', async () => {
    const clone = initRepo('clone');
    writeFileSync(path.join(clone, 'gone.txt'), 'x\n');
    writeFileSync(path.join(clone, 'old.txt'), 'one\ntwo\nthree\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'more');
    // Two recorded submodules that are not checked out: one empty folder, one missing.
    for (const name of ['absent', 'missing']) {
      git(clone, 'update-index', '--add', '--cacheinfo', `160000,${git(clone, 'rev-parse', 'HEAD').trim()},${name}`);
    }
    git(clone, 'commit', '-q', '-m', 'submodules');
    const linked = path.join(root, 'linked');
    git(clone, 'worktree', 'add', '-q', '-b', 'lane', linked);

    const clean = await inspect(linked);
    expect(clean).toMatchObject({ matchesBaseCommit: true, uncommittedPaths: [], untrackedPaths: [] });

    writeFileSync(path.join(linked, 'file.txt'), 'changed\n');
    rmSync(path.join(linked, 'gone.txt'));
    git(linked, 'mv', 'old.txt', 'renamed.txt');
    rmSync(path.join(linked, 'missing'), { recursive: true });
    mkdirSync(path.join(linked, 'folder'));
    writeFileSync(path.join(linked, 'folder', 'new.txt'), 'x\n');
    initRepo('linked/untracked-repo');

    const plain = parsePorcelainStatus(git(linked, 'status', '--porcelain=v1', '-uall'));
    expect(plain.uncommittedPaths).toHaveLength(4);
    expect(plain.untrackedPaths).toEqual(['folder/new.txt', 'untracked-repo/']);
    expect(await inspect(linked)).toMatchObject(plain);
  });
});
