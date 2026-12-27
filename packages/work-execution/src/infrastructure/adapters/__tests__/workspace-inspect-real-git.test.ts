import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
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
  return new WorkspaceAdapter({ executor, executorForRecordedHost: () => ({ ok: true, executor }) });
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

  it('reads a linked worktree from its own folder, whichever file names another work tree', async () => {
    const clone = initRepo('clone');
    const other = initRepo('other');
    const linked = path.join(root, 'linked');
    git(clone, 'worktree', 'add', '-q', '-b', 'lane', linked);
    writeFileSync(path.join(linked, 'new.txt'), 'x\n');
    // Without the extension git does not read the per-worktree file.
    writeFileSync(path.join(clone, '.git', 'worktrees', 'linked', 'config.worktree'), `[core]\n\tworktree = ${other}\n`);
    expect((await inspect(linked)).untrackedPaths).toEqual(['new.txt']);
    git(clone, 'config', 'extensions.worktreeConfig', 'true');
    await expect(inspect(linked)).rejects.toThrow(UNTRUSTED);
    git(clone, 'config', '--unset', 'extensions.worktreeConfig');
    git(clone, 'config', 'core.worktree', other);
    await expect(inspect(linked)).rejects.toThrow(UNTRUSTED);
  });

  it('refuses when the index cannot be read', async () => {
    const clone = initRepo('clone');
    const head = git(clone, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(clone, '.git', 'index'), 'not an index');
    await expect(
      adapterWith().inspectWorktree({ worktreePath: clone, baseCommit: head, expectedArtifactPaths: [] }),
    ).rejects.toThrow('Unable to inspect: the nested repositories of the worktree could not be read');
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

describe('the other status reads of a lane worktree with a real git', () => {
  const HOST: AttemptRunnerRecord = {
    kind: 'opencode', remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: null, model: null, variant: null,
  };
  const BRANCH = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV';

  /** A lane worktree of a clone whose commit records one nested repository, not checked out. */
  function laneWorktree() {
    const source = initRepo('source');
    const origin = initRepo('origin');
    git(origin, 'update-index', '--add', '--cacheinfo', `160000,${git(source, 'rev-parse', 'HEAD').trim()},nested`);
    git(origin, 'commit', '-q', '-m', 'nested');
    const clone = path.join(root, 'clone');
    git(root, 'clone', '-q', origin, clone);
    const base = git(clone, 'rev-parse', 'HEAD').trim();
    const worktreeRoot = path.join(root, 'worktrees');
    const worktree = path.join(worktreeRoot, 'wt');
    mkdirSync(worktreeRoot);
    git(clone, 'worktree', 'add', '-q', '-b', BRANCH, worktree);
    const checkOutNested = (): string => {
      const nested = path.join(worktree, 'nested');
      git(root, 'clone', '-q', source, nested);
      return nested;
    };
    return { origin, clone, base, worktreeRoot, worktree, checkOutNested };
  }

  type Lane = ReturnType<typeof laneWorktree>;

  const prepare = (lane: Lane, adapter = adapterWith()) =>
    adapter.prepareLaneWorktree!({
      clonePath: lane.clone, worktreePath: lane.worktree, branch: BRANCH, baseCommit: lane.base, recordedHost: HOST,
    });
  const refresh = (lane: Lane, adapter = adapterWith()) =>
    adapter.refreshFromMain({ worktreePath: lane.worktree, oldBaseCommit: lane.base, headCommit: lane.base });
  const removeLane = (lane: Lane, adapter = adapterWith()) =>
    adapter.removeLaneWorktree({
      clonePath: lane.clone, worktreeRoot: lane.worktreeRoot, worktreePath: lane.worktree, branch: BRANCH, recordedHost: HOST,
    });
  const inspectForRemoval = (lane: Lane, adapter = adapterWith()) =>
    adapter.inspectWorktreeForRemoval({
      repositoryRoot: lane.clone, worktreePath: lane.worktree, defaultRef: 'origin/main', recordedHost: HOST,
    });
  const remove = (lane: Lane, expectedLastActivityIso: string | null, adapter = adapterWith()) =>
    adapter.removeWorktree({
      repositoryRoot: lane.clone, worktreeRoot: lane.worktreeRoot, worktreePath: lane.worktree, expectedHead: lane.base,
      expectedBranch: BRANCH, expectedLastActivityIso, recordedHost: HOST,
      manifest: { kind: 'force-unsealed', attemptId: 'attempt-1', approvalReference: 'archive-ref' },
    });

  const calls: ReadonlyArray<readonly [string, (lane: Lane, adapter?: WorkspaceAdapter) => Promise<unknown>, object, object]> = [
    ['prepareLaneWorktree', prepare, { outcome: 'refused', reason: 'path-exists-other' }, { outcome: 'unknown' }],
    ['refreshFromMain', refresh, { outcome: 'refused', reason: 'git-refused' }, { outcome: 'unknown' }],
    ['removeLaneWorktree', removeLane, { outcome: 'refused', reason: 'git-refused' }, { outcome: 'unknown' }],
    ['inspectWorktreeForRemoval', inspectForRemoval, { outcome: 'unknown' }, { outcome: 'unknown' }],
    ['removeWorktree', (lane, adapter) => remove(lane, null, adapter), { outcome: 'unknown' }, { outcome: 'unknown' }],
  ];

  it.each(calls)('%s does not take a worktree with a changed nested repository as clean, and reads no nested settings', async (_name, call, refusal) => {
    const lane = laneWorktree();
    const mark = filterWithMark(lane.checkOutNested());
    expect(await call(lane)).toMatchObject(refusal);
    expect(existsSync(mark)).toBe(false);
    expect(existsSync(path.join(lane.worktree, 'nested', 'file.txt'))).toBe(true);
  });

  it.each(calls)('%s does not take a worktree as clean when its nested repositories cannot be listed', async (_name, call, _refusal, unknown) => {
    const lane = laneWorktree();
    const executor: CommandExecutorPort = {
      async run(argv) {
        if (argv.includes('ls-files')) return { exitCode: 128, signal: null, stdout: '', stderr: '' };
        const run = spawnSync(argv[0]!, argv.slice(1), { env, encoding: 'utf8', timeout: 20_000 });
        return { exitCode: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr };
      },
    };
    const adapter = new WorkspaceAdapter({ executor, executorForRecordedHost: () => ({ ok: true, executor }) });
    expect(await call(lane, adapter)).toMatchObject(unknown);
    expect(existsSync(lane.worktree)).toBe(true);
  });

  it('gives the former answers for a clean worktree whose nested repository is not checked out', async () => {
    const lane = laneWorktree();
    expect(await prepare(lane)).toEqual({ outcome: 'already-prepared' });
    expect(await inspect(lane.worktree)).toMatchObject({ uncommittedPaths: [], untrackedPaths: [] });
    const seen = await inspectForRemoval(lane);
    expect(seen).toMatchObject({ outcome: 'inspected', facts: { status: { tracked: 0, untracked: 0, unmerged: 0 } } });
    writeFileSync(path.join(lane.origin, 'moved.txt'), 'x\n');
    git(lane.origin, 'add', 'moved.txt');
    git(lane.origin, 'commit', '-q', '-m', 'moved');
    const moved = git(lane.origin, 'rev-parse', 'HEAD').trim();
    expect(await refresh(lane)).toEqual({ outcome: 'refreshed', newBaseCommit: moved, newHeadCommit: moved });
    expect(await removeLane(lane)).toEqual({ outcome: 'removed', branchTip: moved });
    expect(existsSync(lane.worktree)).toBe(false);
  });

  it('gives the former answers for a changed worktree', async () => {
    const lane = laneWorktree();
    writeFileSync(path.join(lane.worktree, 'file.txt'), 'changed\n');
    writeFileSync(path.join(lane.worktree, 'new.txt'), 'x\n');
    expect(await prepare(lane)).toEqual({ outcome: 'refused', reason: 'path-exists-other' });
    expect(await refresh(lane)).toEqual({ outcome: 'refused', reason: 'dirty-worktree' });
    expect(await removeLane(lane)).toEqual({ outcome: 'refused', reason: 'dirty' });
    expect(await remove(lane, null)).toEqual({ outcome: 'refused', reason: 'dirty' });
    expect(await inspectForRemoval(lane)).toMatchObject({ facts: { status: { tracked: 1, untracked: 1, unmerged: 0 } } });
    expect(existsSync(lane.worktree)).toBe(true);
  });
});
