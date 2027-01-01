/** `WorkspaceAdapter.readPullRequestMerge` against real repositories: a forge with `refs/pull/<n>/merge`, a clone and a lane worktree. */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { mergedTreeSectionOf } from '../../../domain/merged-tree.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

const ENV = {
  PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid',
};
const HOST = { kind: 'opencode', remotePort: null, host: null, hostName: 'local', agent: null, model: null, variant: null } as unknown as AttemptRunnerRecord;
const TEST_FILE = 'packages/example/src/list.test.sh';

let root: string;
let forge: string;
let clone: string;
let lane: string;
let head: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(cwd: string, files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(cwd, file, '..'), { recursive: true });
    writeFileSync(join(cwd, file), text);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** As the forge does it: a merge commit with the base branch first and the head second, under the pull request's ref. */
function forgeMerges(pullRequest: number, base: string, mergedHead: string): string {
  const tree = git(forge, 'merge-tree', '--write-tree', base, mergedHead);
  const merge = git(forge, 'commit-tree', tree, '-p', base, '-p', mergedHead, '-m', 'Merge');
  git(forge, 'update-ref', `refs/pull/${pullRequest}/merge`, merge);
  return merge;
}

function testPasses(): boolean {
  try {
    execFileSync('sh', [TEST_FILE], { cwd: lane, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-pr-merge-'));
  forge = join(root, 'forge');
  clone = join(root, 'clone');
  lane = join(root, 'lane');
  mkdirSync(forge);
  git(forge, 'init', '-q', '-b', 'main');
  git(forge, 'config', 'receive.autogc', 'false');
  commit(forge, { 'packages/example/src/list.txt': 'one\n' }, 'start');
  git(root, 'clone', '-q', '--depth', '1', `file://${forge}`, clone);
  git(clone, 'worktree', 'add', '-q', '-b', 'fleet/run-example', lane);
  // The unit's test holds a copy of the list.
  head = commit(lane, { [TEST_FILE]: '[ "$(cat packages/example/src/list.txt)" = one ]\n' }, 'unit');
  git(lane, 'push', '-q', 'origin', 'HEAD:refs/heads/fleet/run-example');
}, 60_000);

afterEach(() => rmSync(root, { recursive: true, force: true }));

const read = (overrides: Record<string, unknown> = {}, executor: CommandExecutorPort = new LocalExecutor()) =>
  new WorkspaceAdapter({ executor }).readPullRequestMerge({
    clonePath: clone, pullRequestNumber: 7, headCommit: head, recordedHost: HOST, expectedRepository: `file://${forge}`, ...overrides,
  });

/** Runs for real, except that a command with `word` gets the other answer. */
function executorWith(word: string, answer: (argv: readonly string[]) => void | never): CommandExecutorPort {
  const real = new LocalExecutor();
  return {
    run: async (argv, options) => {
      if (argv.includes(word)) {
        answer(argv);
      }
      return real.run(argv, options);
    },
  };
}

// Many git processes per test: the limit leaves room for a loaded host.
describe('WorkspaceAdapter.readPullRequestMerge', { timeout: 60_000 }, () => {
  it('reads the merge commit and its committer time, and leaves head, refs and files as they were', async () => {
    const base = commit(forge, { 'packages/example/src/list.txt': 'one\ntwo\n' }, 'the list grows');
    const merge = forgeMerges(7, base, head);
    const refs = git(clone, 'for-each-ref');
    expect(testPasses()).toBe(true);

    expect(await read()).toEqual({
      outcome: 'read', mergeCommit: merge, baseCommit: base,
      committedAtMs: Number(git(forge, 'show', '-s', '--format=%ct', merge)) * 1000,
      changedPaths: ['packages/example/src/list.txt'],
    });
    expect(git(clone, 'for-each-ref')).toBe(refs);
    expect(git(lane, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(lane, 'status', '--porcelain')).toBe('');

    // The two commands of the section, as the lane is told to run them.
    const section = mergedTreeSectionOf({ mergeCommit: merge, baseCommit: base, changedPaths: ['packages/example/src/list.txt'], ownedPaths: [] })!;
    const [put, takeOut] = section.filter((line) => line.startsWith('git diff --binary'));
    execFileSync('sh', ['-c', put!], { cwd: lane, env: ENV });
    expect(testPasses()).toBe(false);
    execFileSync('sh', ['-c', takeOut!], { cwd: lane, env: ENV });
    expect(git(lane, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(lane, 'packages/example/src/list.txt'), 'utf8')).toBe('one\n');
  });

  it('answers no changed path when the head already contains the base branch', async () => {
    forgeMerges(7, git(forge, 'rev-parse', 'main'), head);
    expect(await read()).toMatchObject({ outcome: 'read', changedPaths: [] });
  });

  it('follows the base branch when it moves again', async () => {
    forgeMerges(7, commit(forge, { 'a.txt': 'a\n' }, 'first move'), head);
    expect(await read()).toMatchObject({ changedPaths: ['a.txt'] });
    const second = commit(forge, { 'b.txt': 'b\n' }, 'second move');
    forgeMerges(7, second, head);
    expect(await read()).toMatchObject({ baseCommit: second, changedPaths: ['a.txt', 'b.txt'] });
  });

  // Recorded from the forge; the signature is cut to its first and last line.
  const COMMITTER = 'committer GitHub <noreply@github.com> 1798791716 -0500';
  const RECORDED = [
    'tree eb89ff3e2caee58b1f307c53db0e8fae8416489e', 'parent b2a04104f6114e8e770caf51ac5b9e7e48ae05e9',
    'parent 0156414abcea7c31a081fdc2b9e7f727b034f225', 'author Example <example@example.invalid> 1798791716 -0500',
    COMMITTER, 'gpgsig -----BEGIN PGP SIGNATURE-----', ' ',
    ' wsFcBAABCAAQBQJrN2IkCRC1aQ7uu5UhlAAABjcQAK7QELlTz68yvH8NfY2igVph', ' =S9rR', ' -----END PGP SIGNATURE-----', ' ', '',
    'Merge 0156414abcea7c31a081fdc2b9e7f727b034f225 into b2a04104f6114e8e770caf51ac5b9e7e48ae05e9',
  ].join('\n');
  const MERGE = '99c3cb84066ca37177c344744c25598f18ccec28';
  const LISTING = `${MERGE}\trefs/pull/7/merge\n`;

  /** The read over given answers of the listing and of the commit. */
  const readOver = (listing: string, rawCommit: string) => {
    const stdoutOf = (argv: readonly string[]): string => {
      if (argv.includes('remote.origin.url')) return `file://${forge}\0`;
      if (argv.includes('get-url')) return `file://${forge}\n`;
      if (argv.includes('ls-remote')) return listing;
      if (argv.includes('cat-file')) return rawCommit;
      return argv.includes('diff') ? 'a b.ts\0c.ts\0' : '';
    };
    const executor: CommandExecutorPort = {
      run: async (argv) => ({ exitCode: 0, signal: null, stdout: stdoutOf(argv), stderr: '' }),
    };
    return read({ headCommit: '0156414abcea7c31a081fdc2b9e7f727b034f225' }, executor);
  };

  it('reads the parents and committer time of a signed merge commit as the forge writes it', async () => {
    expect(await readOver(LISTING, RECORDED)).toEqual({
      outcome: 'read', mergeCommit: MERGE, baseCommit: 'b2a04104f6114e8e770caf51ac5b9e7e48ae05e9',
      committedAtMs: 1798791716 * 1000, changedPaths: ['a b.ts', 'c.ts'],
    });
  });

  it('is unknown when the commit header does not have exactly one valid committer timestamp', async () => {
    const withoutCommitter = RECORDED.replace(`${COMMITTER}\n`, '');
    const bodyOnly = withoutCommitter.replace('\n\n', `\n\n${COMMITTER}\n`);
    const malformed = [
      ['missing', withoutCommitter],
      ['duplicated', RECORDED.replace('\n\n', `\n${COMMITTER}\n\n`)],
      ['only in the body', bodyOnly],
      ['not numeric', RECORDED.replace(COMMITTER, 'committer GitHub <noreply@github.com> later -0500')],
      ['not an integer', RECORDED.replace(COMMITTER, 'committer GitHub <noreply@github.com> 1798791716.5 -0500')],
      ['negative', RECORDED.replace(COMMITTER, 'committer GitHub <noreply@github.com> -1 -0500')],
      ['out of range', RECORDED.replace(COMMITTER, 'committer GitHub <noreply@github.com> 99999999999999999999 -0500')],
      ['malformed zone', RECORDED.replace(COMMITTER, 'committer GitHub <noreply@github.com> 1798791716 -05:00')],
    ];
    for (const [name, raw] of malformed) {
      expect(await readOver(LISTING, raw), name).toEqual({ outcome: 'unknown' });
    }
  });

  it('is unknown for an unknown or reserved commit header key', async () => {
    for (const key of ['unknown', '__proto__', 'constructor', 'prototype']) {
      const raw = RECORDED.replace('\n\n', `\n${key} value\n\n`);
      expect(await readOver(LISTING, raw), key).toEqual({ outcome: 'unknown' });
    }
  });

  it('is unknown for output it cannot read', async () => {
    for (const listing of ['', 'x\n', LISTING + LISTING, LISTING.replace('/7/', '/8/'), LISTING.replace('99c3', '')]) {
      expect(await readOver(listing, RECORDED), listing).toEqual({ outcome: 'unknown' });
    }
    const second = 'parent 0156414abcea7c31a081fdc2b9e7f727b034f225\n';
    for (const raw of ['', RECORDED.replace(second, ''), RECORDED.replace(second, second + second), RECORDED.replace('parent b2a0', 'parent ')]) {
      expect(await readOver(LISTING, raw), raw).toEqual({ outcome: 'unknown' });
    }
  });

  it('answers missing without a merge commit, as for a pull request in conflict', async () => {
    expect(await read()).toEqual({ outcome: 'missing' });
  });

  it('answers other-head when the merge commit holds another head', async () => {
    forgeMerges(7, commit(forge, { 'a.txt': 'a\n' }, 'move'), head);
    expect(await read({ headCommit: git(forge, 'rev-parse', 'main') })).toEqual({ outcome: 'other-head' });
  });

  it('is unknown when the fetch fails or the ref moves between the listing and the fetch', async () => {
    forgeMerges(7, commit(forge, { 'a.txt': 'a\n' }, 'move'), head);
    expect(await read({}, executorWith('fetch', () => { throw new Error('no connection'); }))).toEqual({ outcome: 'unknown' });
    const moves = executorWith('fetch', () => { forgeMerges(7, commit(forge, { 'b.txt': 'b\n' }, 'move again'), head); });
    expect(await read({}, moves)).toEqual({ outcome: 'unknown' });
  });

  it('is unknown for a clone of another repository and for a malformed request', async () => {
    forgeMerges(7, commit(forge, { 'a.txt': 'a\n' }, 'move'), head);
    expect(await read({ expectedRepository: 'https://forge.example/other/repository' })).toEqual({ outcome: 'unknown' });
    const silent: CommandExecutorPort = { run: async () => { throw new Error('no command may run'); } };
    for (const wrong of [{ pullRequestNumber: 0 }, { pullRequestNumber: 1.5 }, { headCommit: 'HEAD' }, { clonePath: 'clone' }]) {
      expect(await read(wrong, silent)).toEqual({ outcome: 'unknown' });
    }
  });
});
