// Adapter tests for WorkspaceAdapter.removeWorktree (KW3', conductor plan
// §3.10.3): fake-executor tests script a recording CommandExecutorPort and
// assert the exact argv sequence, the re-read guards and the refusals; a
// real-git describe proves the removal against actual git in a temporary
// repository. The guards under test include containment against the resolved
// physical paths (a symlinked path may not escape the worktree root), the
// in-progress operation probes (only exit 1 means "absent") and the bounded
// activity re-check (a write to an ignored file after the read refuses busy).

import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutorForRecordedHostResult } from '../ExecutorForHost.helper.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  RemoveWorktreeManifestCheck,
  RemoveWorktreeRequest,
} from '../../../application/ports/out/WorkspacePort.out-port.js';
import type {
  ArtifactManifestRemovalCheckResult,
  VerifyArtifactManifestRequest,
} from '../../../application/ports/out/AttemptArtifactPort.out-port.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { AttemptArtifactAdapter } from '../AttemptArtifactAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { CLONE_GIT_CONFIG_PINS } from '../GitClonePinning.helper.js';

// The last describe runs real git and shell probes: up to 170 processes in one test, one after the other.
vi.setConfig({ testTimeout: 30_000 });

const execFileAsync = promisify(execFile);

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

type CannedSpec =
  | Partial<CommandRunResult>
  | ((ctx: { callIndex: number; argv: readonly string[]; joined: string }) => Partial<CommandRunResult>);

/**
 * Recording fake executor. Canned results are matched by the first marker that
 * is a substring of the joined argv; unmatched runs default to exit 2 so an
 * unscripted argv is never a silent pass. A canned value may be a function of
 * the call index and argv, for commands that repeat with different answers
 * (the re-list after a removal, the post-removal existence probe vs the
 * in-progress probes, the physical-path questions, the two stat reads).
 */
function fakeExecutor(
  canned: Readonly<Record<string, CannedSpec>> = {},
): { executor: CommandExecutorPort; calls: RunCall[] } {
  const calls: RunCall[] = [];
  const markerCounts = new Map<string, number>();
  return {
    executor: {
      run: async (
        argv: readonly string[],
        options?: CommandRunOptions,
      ): Promise<CommandRunResult> => {
        const call: RunCall = { argv, options };
        calls.push(call);
        const joined = argv.join(' ');
        const marker = Object.keys(canned).find((key) => joined.includes(key));
        if (marker === undefined) {
          return { signal: null, stdout: '', stderr: '', exitCode: argv.includes('ls-files') ? 0 : 2 }; // An index without nested repositories.
        }
        const callIndex = markerCounts.get(marker) ?? 0;
        markerCounts.set(marker, callIndex + 1);
        const spec = canned[marker];
        const partial =
          typeof spec === 'function' ? spec({ callIndex, argv, joined }) : spec;
        return { signal: null, stdout: '', stderr: '', exitCode: 0, ...partial };
      },
    },
    calls,
  };
}

const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE = `${WORKTREE_ROOT}/wt1`;
const LINKED_WORKTREE = '/elsewhere/wt1';
const BRANCH = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER_BRANCH = 'fleet/run-02ARZ3NDEKTSV4RRFFQ69G5FAV';
const HEAD = 'a'.repeat(40);

/** The caller-read activity baseline (KW2 `lastActivity.iso`). */
const ACTIVITY_ISO = '2026-11-06T00:00:00.000Z';

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: 'ex',
  model: 'm',
  variant: null,
};

/** C2': the sealed manifest coordinates every fake-executor request is gated on. */
const MANIFEST_SHA = 'a'.repeat(64);
const SEALED_MANIFEST: RemoveWorktreeManifestCheck = {
  kind: 'sealed',
  attemptId: 'attempt-1',
  manifestPath: `.lane/artifacts-manifest-${'a'.repeat(16)}.json`,
  expectedManifestSha256: MANIFEST_SHA,
};

/**
 * C2': the hardened git-read prefix every read inside `removeWorktree` runs
 * under — no protocol, no lazy fetch, no prompt, no optional locks, no hooks,
 * no fsmonitor.
 */
const GIT_READ_PREFIX = [
  'env',
  'GIT_ALLOW_PROTOCOL=none',
  'GIT_NO_LAZY_FETCH=1',
  'GIT_TERMINAL_PROMPT=0',
  'GIT_NO_REPLACE_OBJECTS=1',
  'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
  'git',
  '--no-optional-locks',
  ...CLONE_GIT_CONFIG_PINS,
  '-c',
  'protocol.allow=never',
] as const;

/** One hardened git read argv, as the adapter must issue it. */
function hardenedRead(atPath: string, ...args: string[]): string[] {
  return [...GIT_READ_PREFIX, '-C', atPath, ...args];
}

/** The removal itself, with the fixed environment and config pins. */
function pinnedRemove(): string[] {
  return [
    'env',
    'GIT_ALLOW_PROTOCOL=none',
    'GIT_NO_LAZY_FETCH=1',
    'GIT_TERMINAL_PROMPT=0',
    'GIT_NO_REPLACE_OBJECTS=1',
    'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
    'git',
    '-C',
    CLONE,
    ...CLONE_GIT_CONFIG_PINS,
    'worktree',
    'remove',
    WORKTREE,
  ];
}

function makeRequest(overrides: Partial<RemoveWorktreeRequest> = {}): RemoveWorktreeRequest {
  return {
    repositoryRoot: CLONE,
    worktreeRoot: WORKTREE_ROOT,
    worktreePath: WORKTREE,
    expectedHead: HEAD,
    expectedBranch: BRANCH,
    expectedLastActivityIso: ACTIVITY_ISO,
    recordedHost: RECORDED_HOST,
    manifest: SEALED_MANIFEST,
    ...overrides,
  };
}

/** The recorded host resolves to the scripted executor; anything else refuses. */
function executorForRecordedHost(executor: CommandExecutorPort): {
  (recorded: AttemptRunnerRecord | null | undefined): ExecutorForRecordedHostResult;
} {
  return (recorded) => {
    if (recorded !== null && recorded !== undefined && recorded.hostName === 'lane-host') {
      return { ok: true, executor };
    }
    return { ok: false, reason: 'no executor for the recorded host' };
  };
}

/** The porcelain list of one clean linked worktree at WORKTREE on BRANCH. */
function worktreeList(head: string = HEAD): string {
  return (
    `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\n` +
    `worktree ${WORKTREE}\nHEAD ${head}\nbranch refs/heads/${BRANCH}\n`
  );
}

/** The porcelain list with only the clone: the worktree is not listed. */
function listWithoutWorktree(): string {
  return `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n`;
}

const LIST_MARKER = 'worktree list --porcelain';
const STATUS_MARKER = 'status --porcelain --untracked-files=all';
const GIT_DIR_MARKER = 'rev-parse --git-dir';
const TEST_E_MARKER = 'test -e';
const HEAD_MARKER = 'rev-parse HEAD';
const REMOVE_MARKER = 'worktree remove';
const PWD_MARKER = 'pwd -P';
const REFLOG_MARKER = 'reflog show';
const FIND_MARKER = 'find';
/** The process probe is a `find` too: its marker is matched first, and by default it finds no process. */
const PROCESS_MARKER = 'find /proc';
const PROCESS_PROBE = ['find', '/proc', '-maxdepth', '2', '-name', 'cwd', '(', '-lname', WORKTREE, '-o', '-lname', `${WORKTREE}/*`, ')', '-print'];
const STAT_MARKER = 'stat -c %Y';
/** 2026-11-06T00:00:00Z, the epoch second of `ACTIVITY_ISO`. */
const ACTIVITY_EPOCH = 1793923200;
/** A stat answer with a sub-second part, older than `ACTIVITY_ISO`. */
const QUIET_STAT = '1700000000 2023-11-14 22:13:20.123456789 +0000\n';
/** A whole-second stat answer with an all-zero fraction, older than `ACTIVITY_ISO`. */
const OLD_WHOLE_SECOND_STAT = '1700000000 2023-11-14 22:13:20.000000000 +0000\n';
/** A whole-second stat answer with no fraction token, just older than `ACTIVITY_ISO`. */
const WHOLE_SECOND_STAT = '1793923199 2026-11-05 23:59:59 +0000\n';
/** A fine stat answer just older than `ACTIVITY_ISO`. */
const OLD_FINE_STAT = '1793923199 2026-11-05 23:59:59.500000000 +0000\n';
/** Sub-millisecond fine reading: its millisecond is the same as `WHOLE_SECOND_STAT`'s. */
const SUB_MS_FINE_STAT = '1793923199 2026-11-05 23:59:59.000000001 +0000\n';
/** The all-zero-fraction reading tied with `SUB_MS_FINE_STAT` at the same millisecond. */
const TIED_WHOLE_SECOND_STAT = '1793923199 2026-11-05 23:59:59.000000000 +0000\n';
/** A fine stat answer after `ACTIVITY_ISO`. */
const NEWER_FINE_STAT = '1793923200 2026-11-06 00:00:00.500000000 +0000\n';
const INDEX_MARKER = 'rev-parse --git-path index';
/** The nested-commit probe (it starts with `sh` and answers the removal too). */
const NESTED_MARKER = 'fleet-nested-commits';

/**
 * The canned answers for a quiet activity re-read: the physical-path questions
 * answer with the path as given, and every activity read answers with an mtime
 * older than `ACTIVITY_ISO`, so the bounded-activity guard passes. The `find`
 * marker precedes `stat` so the tree-walk command (which embeds `stat -c %Y`)
 * matches the walk marker, not the stat marker.
 */
function quietActivityCanned(): Readonly<Record<string, CannedSpec>> {
  return {
    [PWD_MARKER]: ({ argv }) => ({ stdout: `${argv[argv.length - 1]}\n` }),
    [REFLOG_MARKER]: { stdout: 'HEAD@{2026-11-05T00:00:00+00:00}\n' },
    [FIND_MARKER]: { stdout: QUIET_STAT },
    [STAT_MARKER]: { stdout: QUIET_STAT },
    [INDEX_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
  };
}

/** The reads every activity-resolution test needs before reaching the activity check. */
function quietPreActivityCanned(): Readonly<Record<string, CannedSpec>> {
  return {
    [LIST_MARKER]: ({ callIndex }) =>
      callIndex === 0 ? { stdout: worktreeList() } : { stdout: listWithoutWorktree() },
    [HEAD_MARKER]: { stdout: `${HEAD}\n` },
    [STATUS_MARKER]: { stdout: '' },
    [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
    [TEST_E_MARKER]: { exitCode: 1 },
    [REMOVE_MARKER]: { exitCode: 0 },
  };
}

/** The default manifest check: the sealed manifest verifies. */
function sealedCheck(): (
  request: VerifyArtifactManifestRequest,
) => Promise<ArtifactManifestRemovalCheckResult> {
  return async () => ({ outcome: 'sealed' }) as ArtifactManifestRemovalCheckResult;
}

async function removeWith(
  canned: Readonly<Record<string, CannedSpec>>,
  request: RemoveWorktreeRequest = makeRequest(),
  checkArtifactManifest: (
    request: VerifyArtifactManifestRequest,
  ) => Promise<ArtifactManifestRemovalCheckResult> = sealedCheck(),
): Promise<{ result: Awaited<ReturnType<WorkspaceAdapter['removeWorktree']>>; calls: RunCall[] }> {
  const { executor, calls } = fakeExecutor({
    // The nested-commit probe is asked after the last guard, so a scripted
    // empty answer (no nested repository) must be matched FIRST: the probe's
    // text holds `find`, which the walk marker would otherwise read.
    [NESTED_MARKER]: { stdout: '' },
    [PWD_MARKER]: ({ argv }) => ({ stdout: `${argv[argv.length - 1]}\n` }),
    [PROCESS_MARKER]: { stdout: '' },
    ...canned,
  });
  const adapter = new WorkspaceAdapter({
    executorForRecordedHost: executorForRecordedHost(executor),
    checkArtifactManifest,
  });
  const result = await adapter.removeWorktree(request);
  return { result, calls };
}

describe('removeWorktree over a fake executor', () => {
  it('removes a clean listed worktree with the exact argv sequence and no branch command', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: ({ callIndex }) =>
        callIndex === 0 ? { stdout: worktreeList() } : { stdout: listWithoutWorktree() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'removed', branchTip: HEAD });
    // The nested-commit probe is left out of the compared list by its marker
    // and asserted separately: exactly once, after the last `test -e` of the
    // in-progress operations and before the reflog read.
    const argvs = calls.map((call) => call.argv);
    const probe = calls.filter((call) => call.argv.includes(NESTED_MARKER));
    expect(probe).toHaveLength(1);
    expect(probe[0]!.argv[0]).toBe('sh');
    expect(probe[0]!.options?.maxBufferBytes).toBe(64 * 1024);
    const lastOperationProbe = argvs.findIndex((argv) => argv.join(' ').endsWith('BISECT_LOG'));
    const reflogRead = argvs.findIndex((argv) => argv.includes('reflog'));
    expect(argvs.indexOf(probe[0]!.argv)).toBe(lastOperationProbe + 1);
    expect(argvs.indexOf(probe[0]!.argv)).toBeLessThan(reflogRead);
    expect(calls.filter((call) => !call.argv.includes(NESTED_MARKER)).map((call) => call.argv)).toEqual([
      hardenedRead(CLONE, 'worktree', 'list', '--porcelain'),
      ['sh', '-c', 'cd -- "$1" && pwd -P', 'sh', CLONE],
      ['sh', '-c', 'cd -- "$1" && pwd -P', 'sh', WORKTREE_ROOT],
      ['sh', '-c', 'cd -- "$1" && pwd -P', 'sh', WORKTREE],
      ['sh', '-c', 'cd -- "$1" && pwd -P', 'sh', CLONE],
      hardenedRead(WORKTREE, 'rev-parse', 'HEAD'),
      hardenedRead(WORKTREE, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty'),
      hardenedRead(WORKTREE, 'ls-files', '-z', '--stage'),
      hardenedRead(WORKTREE, 'rev-parse', '--git-dir'),
      ['test', '-e', `${WORKTREE}/.git/rebase-merge`],
      ['test', '-e', `${WORKTREE}/.git/rebase-apply`],
      ['test', '-e', `${WORKTREE}/.git/MERGE_HEAD`],
      ['test', '-e', `${WORKTREE}/.git/CHERRY_PICK_HEAD`],
      ['test', '-e', `${WORKTREE}/.git/REVERT_HEAD`],
      ['test', '-e', `${WORKTREE}/.git/BISECT_LOG`],
      hardenedRead(WORKTREE, 'reflog', 'show', '-1', '--date=iso-strict', '--format=%gD', 'HEAD'),
      ['stat', '-c', '%Y', WORKTREE],
      hardenedRead(WORKTREE, 'rev-parse', '--git-path', 'index'),
      ['stat', '-c', '%Y %y', `${WORKTREE}/.git/index`],
      ['find', WORKTREE, '-name', '.git', '-prune', '-o', '-type', 'f', '-exec', 'stat', '-c', '%Y %y', '{}', '+'],
      PROCESS_PROBE,
      pinnedRemove(),
      ['test', '-e', WORKTREE],
      hardenedRead(CLONE, 'worktree', 'list', '--porcelain'),
    ]);
    const removeCalls = calls.filter((call) => call.argv.includes('remove'));
    expect(removeCalls).toHaveLength(1);
    expect(removeCalls[0]?.argv).toEqual(pinnedRemove());
    // No argv token is a banned git operation or flag; the in-progress probe
    // path `rebase-merge` is a file name, not a git command, so the check is
    // per token, never a substring of a path.
    const allArgvTokens = calls.flatMap((call) => [...call.argv]);
    for (const banned of ['--force', 'prune', 'branch', 'checkout', 'fetch', 'push', 'reset', 'clean', 'update-ref', 'merge', 'rm']) {
      expect(allArgvTokens).not.toContain(banned);
    }
  });

  it('`removeWorktree` runs reads and worktree remove with the clone pins', async () => {
    const { calls } = await removeWith({
      [LIST_MARKER]: ({ callIndex }) =>
        callIndex === 0 ? { stdout: worktreeList() } : { stdout: listWithoutWorktree() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    const gitCalls = calls.map((call) => call.argv).filter((argv) => argv.includes('git') && !argv.includes(NESTED_MARKER));
    const reads = gitCalls.filter((argv) => !argv.includes('remove'));
    // list, HEAD, status, index entries, git-dir, reflog, index path, re-list.
    expect(reads).toHaveLength(8);
    for (const argv of reads) {
      expect(argv.slice(0, GIT_READ_PREFIX.length)).toEqual(GIT_READ_PREFIX);
    }
    expect(gitCalls.filter((argv) => argv.includes('remove'))).toEqual([pinnedRemove()]);
  });

  it('refuses head-moved when the live HEAD differs from expectedHead and issues no remove', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${'b'.repeat(40)}\n` },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'head-moved' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses detached when the listed entry carries no branch', async () => {
    const detachedList = worktreeList().replace(`branch refs/heads/${BRANCH}\n`, 'detached\n');
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: detachedList },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'detached' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses branch-mismatch when the branch is not the expected one', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList().replace(BRANCH, OTHER_BRANCH) },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'branch-mismatch' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses dirty when the porcelain output names a changed path', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: ' M src/a.ts\n' },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'dirty' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses locked when the list carries the lock', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: `${worktreeList()}locked reason here\n` },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'locked' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when an in-progress operation file is present', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('keeps a worktree that holds a repository with unpublished commits', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
      [NESTED_MARKER]: { stdout: 'own\n' },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
    // The probe is asked after the in-progress operations, exactly once.
    expect(calls.filter((call) => call.argv.includes(NESTED_MARKER))).toHaveLength(1);
  });

  it('answers unknown when the nested search does not answer the removal', async () => {
    for (const probe of [
      { exitCode: 2 },
      { exitCode: 1, stderr: 'lost' },
      { exitCode: null, error: 'timeout' },
      { stdout: 'unread\n' },
      { stdout: 'unfamiliar\n' },
    ]) {
      const { result, calls } = await removeWith({
        [LIST_MARKER]: { stdout: worktreeList() },
        [HEAD_MARKER]: { stdout: `${HEAD}\n` },
        [STATUS_MARKER]: { stdout: '' },
        [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
        [TEST_E_MARKER]: { exitCode: 1 },
        ...quietActivityCanned(),
        [REMOVE_MARKER]: { exitCode: 0 },
        [NESTED_MARKER]: probe,
      });
      expect(result, JSON.stringify(probe)).toEqual({
        outcome: 'unknown',
        reason: 'the nested commit search could not answer',
      });
      expect(calls.some((call) => call.argv.includes('remove')), JSON.stringify(probe)).toBe(false);
    }
  });

  it('does not ask the nested search when an earlier guard refuses', async () => {
    const { calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: ' M src/a.ts\n' },
    });
    expect(calls.some((call) => call.argv.includes(NESTED_MARKER))).toBe(false);
  });

  it('refuses not-a-linked-worktree when the list does not carry the path', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: listWithoutWorktree() },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses path-refused for a path outside the worktree root, with no command run', async () => {
    const { result, calls } = await removeWith(
      {},
      makeRequest({ worktreePath: '/srv/fleet/elsewhere/wt1' }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'path-refused' });
    expect(calls).toHaveLength(0);
  });

  it('refuses path-refused when a symlinked path resolves to a worktree outside the root', async () => {
    const list = worktreeList().replace(
      `worktree ${WORKTREE}\nHEAD ${HEAD}\nbranch refs/heads/${BRANCH}\n`,
      `worktree ${LINKED_WORKTREE}\nHEAD ${HEAD}\nbranch refs/heads/${BRANCH}\n`,
    );
    const { result, calls } = await removeWith(
      {
        [LIST_MARKER]: { stdout: list },
        [PWD_MARKER]: ({ argv }) => {
          const target = argv[argv.length - 1];
          if (target === `${WORKTREE_ROOT}/link`) {
            return { stdout: `${LINKED_WORKTREE}\n` };
          }
          return { stdout: `${target}\n` };
        },
      },
      makeRequest({ worktreePath: `${WORKTREE_ROOT}/link` }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'path-refused' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it.each([
    ['a malformed expectedHead', { expectedHead: 'not-a-sha' }],
    ['an all-zero expectedHead', { expectedHead: '0'.repeat(40) }],
    ['branch main', { expectedBranch: 'main' }],
    ['an empty expectedLastActivityIso', { expectedLastActivityIso: '' }],
    ['a non-timestamp expectedLastActivityIso', { expectedLastActivityIso: 'zz' }],
    ['a normalised calendar date in expectedLastActivityIso', { expectedLastActivityIso: '2026-11-31T00:00:00.000Z' }],
    ['a whole-second expectedLastActivityIso', { expectedLastActivityIso: '2026-11-06T00:00:00Z' }],
    ['a record without a host name', { recordedHost: { ...RECORDED_HOST, hostName: null } }],
  ])('refuses invalid-request for %s, with no command run', async (_label, overrides) => {
    const { result, calls } = await removeWith({}, makeRequest(overrides));
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });

  it('answers unknown when the recorded host does not resolve and runs nothing', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
    const result = await adapter.removeWorktree(
      makeRequest({ recordedHost: { ...RECORDED_HOST, hostName: 'gone-host' } }),
    );
    expect(result).toEqual({ outcome: 'unknown', reason: 'no executor for the recorded host' });
    expect(calls).toHaveLength(0);
  });

  it('answers unknown when the remove never reports an exit code', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: null, signal: 'SIGTERM' },
    });
    expect(result.outcome).toBe('unknown');
  });

  it('refuses git-refused when the remove exits non-zero', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 128, stderr: 'fatal' },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'git-refused' });
  });

  it('answers partial when the directory is still there after a successful remove', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: ({ joined }) =>
        joined === `test -e ${WORKTREE}` ? { exitCode: 0 } : { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'partial', detail: 'directory-present' });
  });

  it('answers partial when git still lists the path after a successful remove', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'partial', detail: 'admin-entry-present' });
  });

  it('answers unknown when the existence probe never reports an exit code', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: ({ joined }) =>
        joined === `test -e ${WORKTREE}` ? { exitCode: null } : { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result.outcome).toBe('unknown');
  });

  it('answers unknown when the existence probe fails with an unexpected exit', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: ({ joined }) =>
        joined === `test -e ${WORKTREE}` ? { exitCode: 127 } : { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result.outcome).toBe('unknown');
  });

  it('answers unknown when the post-removal worktree list fails', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: ({ callIndex }) =>
        callIndex === 0 ? { stdout: worktreeList() } : { exitCode: 128 },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result.outcome).toBe('unknown');
  });

  it('answers unknown when the post-removal worktree list cannot be parsed', async () => {
    const { result } = await removeWith({
      [LIST_MARKER]: ({ callIndex }) =>
        callIndex === 0 ? { stdout: worktreeList() } : { stdout: 'not porcelain' },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result.outcome).toBe('unknown');
  });

  it('answers unknown when an in-progress operation probe exits with an unexpected status', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 127 },
    });
    expect(result.outcome).toBe('unknown');
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy for a write later in the same whole second as the caller-read baseline', async () => {
    const canned = (fraction: string): Record<string, CannedSpec> => ({
      [LIST_MARKER]: ({ callIndex }) =>
        callIndex === 0 ? { stdout: worktreeList() } : { stdout: listWithoutWorktree() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REMOVE_MARKER]: { exitCode: 0 },
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: `${ACTIVITY_EPOCH} 2026-11-06 00:00:00.${fraction} +0000\n` },
    });
    const baseline = makeRequest({ expectedLastActivityIso: '2026-11-06T00:00:00.200Z' });
    const later = await removeWith(canned('600000000'), baseline);
    expect(later.result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(later.calls.some((call) => call.argv.includes('remove'))).toBe(false);
    const same = await removeWith(canned('200000000'), baseline);
    expect(same.result).toEqual({ outcome: 'removed', branchTip: HEAD });
  });

  it('removes when only an older file has a whole-second time', async () => {
    const { result, calls } = await removeWith({
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: `${OLD_WHOLE_SECOND_STAT}${OLD_FINE_STAT}` },
    });
    expect(result).toEqual({ outcome: 'removed', branchTip: HEAD });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(true);
  });

  it('refuses busy when the newest reading has no sub-second part', async () => {
    const { result, calls } = await removeWith({
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: `${QUIET_STAT}${WHOLE_SECOND_STAT}` },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when a whole-second reading ties with the newest', async () => {
    const { result, calls } = await removeWith({
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: `${SUB_MS_FINE_STAT}${TIED_WHOLE_SECOND_STAT}` },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when a write after the baseline sits beside an old whole-second file', async () => {
    const canned = {
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: `${OLD_WHOLE_SECOND_STAT}${NEWER_FINE_STAT}` },
    };
    const later = await removeWith(canned, makeRequest({ expectedLastActivityIso: '2026-11-06T00:00:00.200Z' }));
    expect(later.result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(later.calls.some((call) => call.argv.includes('remove'))).toBe(false);
    const after = await removeWith(canned, makeRequest({ expectedLastActivityIso: '2026-11-06T00:00:01.000Z' }));
    expect(after.result).toEqual({ outcome: 'removed', branchTip: HEAD });
  });

  it('refuses busy with the unchanged walk buffer bound when the walk output is over the limit', async () => {
    const { result, calls } = await removeWith({
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { exitCode: null, error: 'output exceeded maxBufferBytes' },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    const walk = calls.find((call) => call.argv[0] === 'find' && call.argv.includes('-exec'));
    expect(walk?.options?.maxBufferBytes).toBe(32 * 1024 * 1024);
  });

  it('refuses busy when the walk emits an unparseable line beside fine readings', async () => {
    const malformed = await removeWith({
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: `garbage\n${QUIET_STAT}\nnull\n` },
    });
    expect(malformed.result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(malformed.calls.some((call) => call.argv.includes('remove'))).toBe(false);

    const none = await removeWith({
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: 'garbage\n' },
      [STAT_MARKER]: { stdout: '' },
    });
    expect(none.result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(none.calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when a walk line carries malformed stat fields', async () => {
    const malformed = await removeWith({
      ...quietPreActivityCanned(),
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: '1700000000 garbage 22:13:20.123 +0000\n' },
    });
    expect(malformed.result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(malformed.calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when the activity readings carry no sub-second part', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: '1700000000\n' },
      [STAT_MARKER]: { stdout: '1700000000\n' },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses not-a-linked-worktree when the repository root cannot be resolved to a physical path', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [PWD_MARKER]: ({ argv }) =>
        argv[argv.length - 1] === CLONE ? { exitCode: 1 } : { stdout: `${argv[argv.length - 1]}\n` },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses path-refused when the requested path now resolves outside the listed physical path', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [PWD_MARKER]: ({ argv }) =>
        argv[argv.length - 1] === WORKTREE ? { stdout: '/elsewhere/other-worktree\n' } : { stdout: `${argv[argv.length - 1]}\n` },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'path-refused' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses path-refused when the requested path is a symlink to a listed worktree inside the root', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList().replace(WORKTREE, `${WORKTREE_ROOT}/real-wt`) },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [PWD_MARKER]: ({ argv }) =>
        argv[argv.length - 1] === WORKTREE
          ? { stdout: `${WORKTREE_ROOT}/real-wt\n` }
          : { stdout: `${argv[argv.length - 1]}\n` },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'path-refused' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when a stat answers a fraction of all zeros (a whole-second filesystem)', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [FIND_MARKER]: { stdout: OLD_WHOLE_SECOND_STAT },
      [STAT_MARKER]: { stdout: OLD_WHOLE_SECOND_STAT },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when the reflog activity cannot be read', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [REFLOG_MARKER]: { exitCode: 128 },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when the index activity cannot be read', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [INDEX_MARKER]: { exitCode: 128 },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses path-refused when the worktree lies inside the physical repository root', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [PWD_MARKER]: ({ argv }) =>
        argv[argv.length - 1] === CLONE ? { stdout: `${WORKTREE_ROOT}\n` } : { stdout: `${argv[argv.length - 1]}\n` },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'path-refused' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('answers unknown when the worktree root cannot be resolved to a physical path', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: ({ callIndex }) =>
        callIndex === 0 ? { stdout: worktreeList() } : { stdout: listWithoutWorktree() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      ...quietActivityCanned(),
      [PWD_MARKER]: ({ argv }) =>
        argv[argv.length - 1] === WORKTREE_ROOT ? { exitCode: 1 } : { stdout: `${argv[argv.length - 1]}\n` },
      [REMOVE_MARKER]: { exitCode: 0 },
    });
    expect(result.outcome).toBe('unknown');
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when the newest activity moved past the caller-read baseline', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: 'HEAD@{2026-11-05T00:00:00+00:00}\n' },
      [FIND_MARKER]: { stdout: '1900000000 2030-03-23 22:13:20.123456789 +0000\n' },
      [STAT_MARKER]: { stdout: QUIET_STAT },
      [INDEX_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when the bounded activity walk cannot answer', async () => {
    const { result, calls } = await removeWith({
      [LIST_MARKER]: { stdout: worktreeList() },
      [HEAD_MARKER]: { stdout: `${HEAD}\n` },
      [STATUS_MARKER]: { stdout: '' },
      [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
      [TEST_E_MARKER]: { exitCode: 1 },
      [REFLOG_MARKER]: { stdout: 'HEAD@{2026-11-05T00:00:00+00:00}\n' },
      [FIND_MARKER]: { exitCode: 128 },
      [STAT_MARKER]: { stdout: QUIET_STAT },
      [INDEX_MARKER]: { stdout: `${WORKTREE}/.git/index\n` },
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('refuses busy when no activity baseline was read under the hold', async () => {
    const { result, calls } = await removeWith(
      {
        [LIST_MARKER]: { stdout: worktreeList() },
        [HEAD_MARKER]: { stdout: `${HEAD}\n` },
        [STATUS_MARKER]: { stdout: '' },
        [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
        [TEST_E_MARKER]: { exitCode: 1 },
        ...quietActivityCanned(),
      },
      makeRequest({ expectedLastActivityIso: null }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });
});

describe('removeWorktree manifest gate and hardening (C2\')', () => {
  const CLEAN_CANNED: Readonly<Record<string, CannedSpec>> = {
    [LIST_MARKER]: ({ callIndex }) =>
      callIndex === 0 ? { stdout: worktreeList() } : { stdout: listWithoutWorktree() },
    [HEAD_MARKER]: { stdout: `${HEAD}\n` },
    [STATUS_MARKER]: { stdout: '' },
    [GIT_DIR_MARKER]: { stdout: `${WORKTREE}/.git\n` },
    [TEST_E_MARKER]: { exitCode: 1 },
    ...quietActivityCanned(),
    [REMOVE_MARKER]: { exitCode: 0 },
  };

  it('removes a clean unsealed worktree under force-unsealed with a bounded approval reference', async () => {
    const { result, calls } = await removeWith(
      CLEAN_CANNED,
      makeRequest({
        manifest: {
          kind: 'force-unsealed',
          attemptId: 'attempt-1',
          approvalReference: 'oq-1:cr-1:grant-1',
        },
      }),
    );
    expect(result).toEqual({ outcome: 'removed', branchTip: HEAD });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(true);
  });

  it.each([
    ['uncollected', { kind: 'uncollected' } as RemoveWorktreeManifestCheck, 'artifacts not collected', undefined as unknown as () => Promise<ArtifactManifestRemovalCheckResult>],
    [
      'a sealed manifest whose file is gone',
      SEALED_MANIFEST,
      'artifacts not collected',
      (async () => ({ outcome: 'missing' })) as () => Promise<ArtifactManifestRemovalCheckResult>,
    ],
    [
      'a sealed manifest whose artifact changed',
      SEALED_MANIFEST,
      'artifacts changed since collection',
      (async () => ({
        outcome: 'mismatch',
        mismatches: [{ path: '.lane/notes.md', kind: 'sha256' }],
      })) as () => Promise<ArtifactManifestRemovalCheckResult>,
    ],
  ])('refuses %s and keeps the worktree', async (_label, manifest, reason, check) => {
    const { result, calls } = await removeWith(CLEAN_CANNED, makeRequest({ manifest }), check ?? sealedCheck());
    expect(result).toEqual({ outcome: 'refused', reason });
    expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('answers unknown when the manifest check answers unknown or throws, and issues no remove', async () => {
    const unknown = await removeWith(CLEAN_CANNED, makeRequest(), async () => ({
      outcome: 'unknown',
      reason: 'manifest-read-failed',
    }));
    expect(unknown.result).toEqual({ outcome: 'unknown', reason: 'artifact-manifest-unreadable' });
    expect(unknown.calls.some((call) => call.argv.includes('remove'))).toBe(false);

    const thrown = await removeWith(CLEAN_CANNED, makeRequest(), async () => {
      throw new Error('check exploded');
    });
    expect(thrown.result).toEqual({ outcome: 'unknown', reason: 'artifact-manifest-unreadable' });
    expect(thrown.calls.some((call) => call.argv.includes('remove'))).toBe(false);
  });

  it('still refuses dirty, locked and busy under force-unsealed', async () => {
    const force: RemoveWorktreeManifestCheck = {
      kind: 'force-unsealed',
      attemptId: 'attempt-1',
      approvalReference: 'oq-1:cr-1:grant-1',
    };
    const dirty = await removeWith(
      { ...CLEAN_CANNED, [STATUS_MARKER]: { stdout: ' M src/a.ts\n' } },
      makeRequest({ manifest: force }),
    );
    expect(dirty.result).toEqual({ outcome: 'refused', reason: 'dirty' });

    const locked = await removeWith(
      { ...CLEAN_CANNED, [LIST_MARKER]: { stdout: `${worktreeList()}locked reason here\n` } },
      makeRequest({ manifest: force }),
    );
    expect(locked.result).toEqual({ outcome: 'refused', reason: 'locked' });

    const busy = await removeWith(
      { ...CLEAN_CANNED, [FIND_MARKER]: { stdout: '1900000000 2030-03-23 22:13:20.123456789 +0000\n' } },
      makeRequest({ manifest: force }),
    );
    expect(busy.result).toEqual({ outcome: 'refused', reason: 'busy' });
  });

  it('never throws and returns invalid-request on null, primitive, unknown manifest kind, malformed manifest fields, and throwing getters', async () => {
    const { executor } = fakeExecutor({});
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(executor),
      checkArtifactManifest: sealedCheck(),
    });
    const throwing = {
      get repositoryRoot(): string {
        throw new Error('getter exploded');
      },
    } as unknown as RemoveWorktreeRequest;
    for (const bad of [
      null,
      'not-a-request',
      7,
      throwing,
      makeRequest({ manifest: { kind: 'some-other-kind' } as unknown as RemoveWorktreeManifestCheck }),
      makeRequest({ manifest: {} as unknown as RemoveWorktreeManifestCheck }),
      makeRequest({
        manifest: {
          kind: 'sealed',
          attemptId: 'attempt-1',
          manifestPath: '.lane/artifacts-manifest-deadbeefdeadbeef.json',
          expectedManifestSha256: MANIFEST_SHA,
        },
      }),
      makeRequest({
        manifest: {
          kind: 'sealed',
          attemptId: 'attempt-1',
          manifestPath: SEALED_MANIFEST.manifestPath,
          expectedManifestSha256: 'ZZ'.repeat(32),
        },
      }),
      makeRequest({
        manifest: {
          kind: 'force-unsealed',
          attemptId: 'attempt-1',
          approvalReference: 'has a slash/in it',
        },
      }),
      makeRequest({
        manifest: {
          kind: 'force-unsealed',
          attemptId: 'attempt-1',
          approvalReference: 'o'.repeat(300),
        },
      }),
    ] as unknown as RemoveWorktreeRequest[]) {
      await expect(adapter.removeWorktree(bad)).resolves.toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
  });

  it('refuses a manifest whose nested getter throws, never throws itself', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: executorForRecordedHost(executor),
      checkArtifactManifest: sealedCheck(),
    });
    for (const field of ['kind', 'attemptId', 'manifestPath', 'approvalReference']) {
      const manifest = {
        kind: 'force-unsealed',
        attemptId: 'attempt-1',
        approvalReference: 'oq-1:req-1:grant-1',
        get [field](): string {
          throw new Error('nested getter exploded');
        },
      } as unknown as RemoveWorktreeManifestCheck;
      await expect(adapter.removeWorktree(makeRequest({ manifest }))).resolves.toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses invalid-request without throwing when manifest.kind is an unknown enum value', async () => {
    for (const kind of ['bypass', '', 'Sealed', 'force-unsealed ', 7, null, undefined]) {
      const { result, calls } = await removeWith(
        CLEAN_CANNED,
        makeRequest({ manifest: { kind: kind as never } as unknown as RemoveWorktreeManifestCheck }),
      );
      expect(result, String(kind)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(calls, String(kind)).toHaveLength(0);
    }
    const { result, calls } = await removeWith(
      CLEAN_CANNED,
      makeRequest({ manifest: { kind: 'bypass' as never } as RemoveWorktreeManifestCheck }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['sealed', SEALED_MANIFEST],
    ['force-unsealed', { kind: 'force-unsealed', attemptId: 'attempt-1', approvalReference: 'archive-ref' }],
  ] as [string, RemoveWorktreeManifestCheck][])('refuses busy and issues no remove when a %s request finds a process inside, or cannot tell', async (_kind, manifest) => {
    for (const probe of [
      { stdout: '/proc/42/cwd\n' },
      { stdout: '/proc/42/cwd\n', exitCode: 1, stderr: 'find: ‘/proc/1/cwd’: Permission denied\n' },
      { exitCode: 2 },
      { exitCode: 255, stderr: 'ssh: lost' },
      { exitCode: null, error: 'timeout' },
      { exitCode: 1, stderr: 'find: something else' },
    ]) {
      const { result, calls } = await removeWith({ [PROCESS_MARKER]: probe, ...CLEAN_CANNED }, makeRequest({ manifest }));
      expect(result, JSON.stringify(probe)).toEqual({ outcome: 'refused', reason: 'busy' });
      expect(calls.some((call) => call.argv.includes('remove'))).toBe(false);
      // Every other guard had passed: the probe is the last thing read.
      expect(calls[calls.length - 1]!.argv).toEqual(PROCESS_PROBE);
    }
  });

  it('refuses oversized paths and fields before running any command and sets maxBufferBytes on subprocess reads', async () => {
    const oversized = makeRequest({
      worktreePath: `/srv/fleet/worktrees/${'w'.repeat(5000)}`,
    });
    const { result, calls } = await removeWith(CLEAN_CANNED, oversized);
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);

    const longBranch = makeRequest({ expectedBranch: 'b'.repeat(300) });
    const branchResult = await removeWith(CLEAN_CANNED, longBranch);
    expect(branchResult.result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(branchResult.calls).toHaveLength(0);

    // Every subprocess call in the happy path carries an explicit budget, and
    // every call except the shared physical-path helper (`sh -c ... pwd -P`)
    // carries a bounded output buffer.
    const happy = await removeWith(CLEAN_CANNED);
    expect(happy.result.outcome).toBe('removed');
    for (const call of happy.calls) {
      expect(call.options?.timeoutMs ?? 0).toBeGreaterThan(0);
      if (call.argv[0] !== 'sh') {
        expect(call.options?.maxBufferBytes ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it('passes protocol-off, lazy-fetch-off, no-optional-locks, hooks-off, and fsmonitor-off on every git read in removeWorktree', async () => {
    const { result, calls } = await removeWith(CLEAN_CANNED);
    expect(result.outcome).toBe('removed');
    const gitReads = calls.filter(
      (call) => call.argv[0] === 'env' && call.argv.includes('git') && !call.argv.includes('remove'),
    );
    // The two worktree lists, HEAD, status, git-dir, reflog and the index path.
    expect(gitReads.length).toBeGreaterThanOrEqual(7);
    for (const call of gitReads) {
      expect(call.argv.slice(0, GIT_READ_PREFIX.length)).toEqual([...GIT_READ_PREFIX]);
      expect(call.argv).toContain('-C');
    }
    // The one write carries the clone pins, not the read prefix.
    const removes = calls.filter((call) => call.argv.includes('remove'));
    expect(removes).toHaveLength(1);
    expect(removes[0]!.argv).toEqual(pinnedRemove());
  });
});

describe('removeWorktree against real git', () => {
  const createdDirs = new Set<string>();

  afterAll(async () => {
    await Promise.all(
      [...createdDirs].map((directory) => fs.rm(directory, { recursive: true, force: true })),
    );
  });

  async function setup(): Promise<{
    clonePath: string;
    worktreeRoot: string;
    worktreePath: string;
    physicalWorktreePath: string;
    branch: string;
    head: string;
    sealed: { manifestPath: string; manifestSha256: string };
    adapter: WorkspaceAdapter;
  }> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-remove-wt-'));
    createdDirs.add(root);
    const clonePath = path.join(root, 'clone');
    const worktreeRoot = path.join(root, 'worktrees');
    const worktreePath = path.join(worktreeRoot, 'wt');
    const git = (args: readonly string[], cwd: string = clonePath) =>
      execFileAsync(
        'git',
        ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', ...args],
        { cwd },
      );
    await fs.mkdir(clonePath);
    await git(['init']);
    await fs.writeFile(path.join(clonePath, 'README.md'), '# fleet test\n', 'utf8');
    await git(['add', '.']);
    await git(['commit', '-m', 'initial commit']);
    const { stdout: head } = await git(['rev-parse', 'HEAD']);
    const branch = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
    await fs.mkdir(worktreeRoot);
    await git(['worktree', 'add', '-b', branch, worktreePath, head.trim()]);
    // C2': `.lane/` is ignored in managed clones and every real-git test runs
    // with a real sealed manifest on disk.
    await fs.appendFile(path.join(clonePath, '.git', 'info', 'exclude'), '\n.lane/\nscratch/\n', 'utf8');
    await fs.mkdir(path.join(worktreePath, '.lane'));
    await fs.writeFile(path.join(worktreePath, '.lane', 'notes.md'), 'notes\n', 'utf8');
    const artifactAdapter = new AttemptArtifactAdapter({ executor: new LocalExecutor() });
    const sealed = await artifactAdapter.sealArtifactManifest({
      attemptId: 'attempt-1',
      worktreePath,
      artifactPaths: ['.lane/notes.md'],
    });
    if (sealed.outcome !== 'sealed') {
      throw new Error(`fixture must seal a manifest: ${sealed.reason}`);
    }
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }),
    });
    return {
      clonePath,
      worktreeRoot,
      worktreePath,
      physicalWorktreePath: await fs.realpath(worktreePath),
      branch,
      head: head.trim(),
      sealed,
      adapter,
    };
  }

  it.skipIf(process.platform !== 'linux')('keeps a worktree with a silent process inside, sees it at inspection, and removes it once the process has gone', async () => {
    const s = await setup();
    const inside = path.join(s.physicalWorktreePath, 'src');
    await fs.mkdir(inside);
    const real = { ...s, worktreeRoot: await fs.realpath(s.worktreeRoot), worktreePath: s.physicalWorktreePath };
    const baseline = await lastActivityIso(real);
    const quiet = spawn('sleep', ['60'], { cwd: inside, stdio: 'ignore' });
    try {
      await once(quiet, 'spawn');
      const seen = await s.adapter.inspectWorktreeForRemoval({
        repositoryRoot: s.clonePath, worktreePath: s.physicalWorktreePath, defaultRef: 'origin/main', recordedHost: RECORDED_HOST,
      });
      expect(seen).toMatchObject({ outcome: 'inspected', facts: { processInside: true, lastActivity: { iso: baseline } } });
      expect(await removeWorktree(real, { expectedLastActivityIso: baseline })).toEqual({ outcome: 'refused', reason: 'busy' });
      expect((await fs.stat(inside)).isDirectory()).toBe(true);
    } finally {
      quiet.kill();
      await once(quiet, 'exit');
    }
    expect(await removeWorktree(real, { expectedLastActivityIso: baseline })).toMatchObject({ outcome: 'removed' });
  });

  /** The activity baseline a caller reads under its hold (KW2 `lastActivity.iso`). */
  async function lastActivityIso(
    s: Awaited<ReturnType<typeof setup>>,
  ): Promise<string | null> {
    const inspected = await s.adapter.inspectWorktreeForRemoval({
      repositoryRoot: s.clonePath,
      worktreePath: s.worktreePath,
      defaultRef: 'origin/main',
      recordedHost: RECORDED_HOST,
    });
    if (inspected.outcome !== 'inspected') {
      throw new Error(`inspect for the activity baseline failed: ${inspected.outcome}`);
    }
    return inspected.facts.lastActivity.iso;
  }

  async function removeWorktree(
    s: Awaited<ReturnType<typeof setup>>,
    overrides: Partial<RemoveWorktreeRequest> = {},
  ): Promise<Awaited<ReturnType<WorkspaceAdapter['removeWorktree']>>> {
    // The baseline costs a whole inspection: it is read only when the caller has none.
    const baseline = overrides.expectedLastActivityIso ?? (await lastActivityIso(s));
    return s.adapter.removeWorktree(
      makeRequest({
        repositoryRoot: s.clonePath,
        worktreeRoot: s.worktreeRoot,
        worktreePath: s.worktreePath,
        expectedHead: s.head,
        expectedBranch: s.branch,
        expectedLastActivityIso: baseline,
        manifest: {
          kind: 'sealed',
          attemptId: 'attempt-1',
          manifestPath: s.sealed.manifestPath,
          expectedManifestSha256: s.sealed.manifestSha256,
        },
        ...overrides,
      }),
    );
  }

  async function cloneState(clonePath: string): Promise<{ listed: string; head: string; status: string }> {
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: clonePath });
    const head = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: clonePath });
    const status = await execFileAsync('git', ['status', '--porcelain'], { cwd: clonePath });
    return { listed: listed.stdout, head: head.stdout.trim(), status: status.stdout };
  }

  it('removes a clean worktree, keeps the branch and leaves the clone unchanged', async () => {
    const s = await setup();
    const before = await cloneState(s.clonePath);
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'removed', branchTip: s.head });
    const after = await cloneState(s.clonePath);
    // git lists the physical path; compare against it so a symlinked TMPDIR cannot make this vacuous.
    expect(before.listed).toContain(s.physicalWorktreePath);
    expect(after.listed).not.toContain(s.physicalWorktreePath);
    await expect(
      execFileAsync('git', ['rev-parse', '--verify', `refs/heads/${s.branch}`], { cwd: s.clonePath }),
    ).resolves.toBeTruthy();
    expect(after.head).toBe(before.head);
    expect(after.status).toBe(before.status);
  });

  it('refuses head-moved for a moved HEAD and keeps the worktree listed', async () => {
    const s = await setup();
    const gitInWorktree = (args: readonly string[]) =>
      execFileAsync(
        'git',
        ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', ...args],
        { cwd: s.worktreePath },
      );
    await fs.writeFile(path.join(s.worktreePath, 'new.txt'), 'new\n', 'utf8');
    await gitInWorktree(['add', '.']);
    await gitInWorktree(['commit', '-m', 'move head']);
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'refused', reason: 'head-moved' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses dirty for a file written after the read and keeps the worktree listed', async () => {
    const s = await setup();
    await fs.writeFile(path.join(s.worktreePath, 'untracked.txt'), 'x\n', 'utf8');
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'refused', reason: 'dirty' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses locked for a locked worktree and keeps the worktree listed', async () => {
    const s = await setup();
    await execFileAsync('git', ['worktree', 'lock', s.worktreePath], { cwd: s.clonePath });
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'refused', reason: 'locked' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses busy for an operation in progress and keeps the worktree listed', async () => {
    const s = await setup();
    const rawGitDir = (await execFileAsync('git', ['rev-parse', '--git-dir'], { cwd: s.worktreePath })).stdout.trim();
    const gitDir = rawGitDir.startsWith('/') ? rawGitDir : path.join(s.worktreePath, rawGitDir);
    await fs.writeFile(path.join(gitDir, 'MERGE_HEAD'), 'x\n', 'utf8');
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses busy for an ignored file written after the read and keeps the worktree listed', async () => {
    const s = await setup();
    // Ignore a name through the clone's exclude file so the porcelain status
    // stays clean: only the bounded-activity re-check can see this write.
    await fs.appendFile(path.join(s.clonePath, '.git', 'info', 'exclude'), '\nignored-activity.txt\n', 'utf8');
    const baseline = await lastActivityIso(s);
    const ignored = path.join(s.worktreePath, 'ignored-activity.txt');
    await fs.writeFile(ignored, 'x\n', 'utf8');
    // Force a distinctly newer mtime than the baseline read, so the walk's
    // second resolution cannot make the comparison vacuous.
    await fs.utimes(ignored, new Date('2030-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'));
    const result = await s.adapter.removeWorktree(
      makeRequest({
        repositoryRoot: s.clonePath,
        worktreeRoot: s.worktreeRoot,
        worktreePath: s.worktreePath,
        expectedHead: s.head,
        expectedBranch: s.branch,
        expectedLastActivityIso: baseline,
        manifest: {
          kind: 'sealed',
          attemptId: 'attempt-1',
          manifestPath: s.sealed.manifestPath,
          expectedManifestSha256: s.sealed.manifestSha256,
        },
      }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses busy for an ignored-file write in the same whole second as the baseline and keeps the worktree listed', async () => {
    const s = await setup();
    await fs.appendFile(path.join(s.clonePath, '.git', 'info', 'exclude'), '\nignored-activity.txt\n', 'utf8');
    const ignored = path.join(s.worktreePath, 'ignored-activity.txt');
    await fs.writeFile(ignored, 'x\n', 'utf8');
    // The ignored file is the newest activity at a controlled sub-second time.
    const first = new Date('2030-01-01T00:00:00.125Z');
    await fs.utimes(ignored, first, first);
    const baseline = await lastActivityIso(s);
    expect(baseline).toBe('2030-01-01T00:00:00.125Z');
    // A later write inside the same whole second: whole-second mtimes cannot tell it apart.
    const second = new Date('2030-01-01T00:00:00.750Z');
    await fs.utimes(ignored, second, second);
    const result = await removeWorktree(s, { expectedLastActivityIso: baseline });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  /** A nested repository in the ignored `scratch/` folder of the worktree: a clone, optionally with a commit of its own (an empty one, and nothing else in the folder). */
  async function addNested(s: Awaited<ReturnType<typeof setup>>, commit: boolean): Promise<string> {
    const nestedPath = path.join(s.worktreePath, 'scratch', 'clone');
    await execFileAsync('git', ['clone', '-q', s.clonePath, nestedPath]);
    if (commit) {
      await execFileAsync(
        'git',
        ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'own'],
        { cwd: nestedPath },
      );
    }
    return nestedPath;
  }

  it('removes a worktree that holds a clone without commits of its own', async () => {
    const s = await setup();
    await addNested(s, false);
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'removed', branchTip: s.head });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).not.toContain(s.physicalWorktreePath);
  });

  it('keeps a worktree that holds a repository with unpublished commits', async () => {
    const s = await setup();
    await addNested(s, true);
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses the removal when a repository appeared after the inspection', async () => {
    const s = await setup();
    const baseline = await lastActivityIso(s);
    await addNested(s, true);
    const result = await removeWorktree(s, { expectedLastActivityIso: baseline });
    expect(result).toEqual({ outcome: 'refused', reason: 'busy' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses not-a-linked-worktree for a plain directory and leaves it untouched', async () => {
    const s = await setup();
    const plainDir = path.join(s.worktreeRoot, 'plain');
    await fs.mkdir(plainDir);
    await fs.writeFile(path.join(plainDir, 'keep.txt'), 'keep\n', 'utf8');
    const result = await s.adapter.removeWorktree(
      makeRequest({
        repositoryRoot: s.clonePath,
        worktreeRoot: s.worktreeRoot,
        worktreePath: plainDir,
        expectedHead: s.head,
        expectedBranch: s.branch,
        expectedLastActivityIso: null,
        manifest: {
          kind: 'sealed',
          attemptId: 'attempt-1',
          manifestPath: s.sealed.manifestPath,
          expectedManifestSha256: s.sealed.manifestSha256,
        },
      }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    const kept = await fs.readFile(path.join(plainDir, 'keep.txt'), 'utf8');
    expect(kept).toBe('keep\n');
  });

  it('refuses artifacts not collected for an uncollected manifest and keeps the worktree', async () => {
    const s = await setup();
    const result = await removeWorktree(s, { manifest: { kind: 'uncollected' } });
    expect(result).toEqual({ outcome: 'refused', reason: 'artifacts not collected' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses artifacts not collected when the sealed manifest file is gone and keeps the worktree', async () => {
    const s = await setup();
    await fs.rm(path.join(s.worktreePath, s.sealed.manifestPath));
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'refused', reason: 'artifacts not collected' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('refuses artifacts changed since collection when a sealed artifact was modified and keeps the worktree', async () => {
    const s = await setup();
    const artifact = path.join(s.worktreePath, '.lane', 'notes.md');
    await fs.writeFile(artifact, 'tampered\n', 'utf8');
    // The activity re-check must pass: the mtime stays older than every
    // baseline the caller reads after the modification, and carries a
    // non-zero sub-second part so the reading is not too coarse to prove
    // quiet.
    const past = new Date('2020-01-01T00:00:00.123Z');
    await fs.utimes(artifact, past, past);
    const result = await removeWorktree(s);
    expect(result).toEqual({ outcome: 'refused', reason: 'artifacts changed since collection' });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).toContain(s.physicalWorktreePath);
  });

  it('removes a clean unsealed worktree under force-unsealed with a valid approval reference', async () => {
    const s = await setup();
    const result = await removeWorktree(s, {
      manifest: {
        kind: 'force-unsealed',
        attemptId: 'attempt-1',
        approvalReference: 'oq-1:cr-1:grant-1',
      },
    });
    expect(result).toEqual({ outcome: 'removed', branchTip: s.head });
    const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
    expect(listed.stdout).not.toContain(s.physicalWorktreePath);
  });

  it.each([
    ['dirty', async (s) => {
      await fs.writeFile(path.join(s.worktreePath, 'untracked.txt'), 'x\n', 'utf8');
    }],
    ['locked', async (s) => {
      await execFileAsync('git', ['worktree', 'lock', s.worktreePath], { cwd: s.clonePath });
    }],
    ['busy', async (s) => {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--git-dir'], { cwd: s.worktreePath });
      await fs.writeFile(path.resolve(s.worktreePath, stdout.trim(), 'MERGE_HEAD'), 'x\n', 'utf8');
    }],
  ] as ReadonlyArray<readonly [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<void>]>)(
    'still refuses %s under force-unsealed and keeps the worktree',
    async (reason, change) => {
      const s = await setup();
      await change(s);
      const manifest: RemoveWorktreeManifestCheck = {
        kind: 'force-unsealed',
        attemptId: 'attempt-1',
        approvalReference: 'oq-1:cr-1:grant-1',
      };
      expect(await removeWorktree(s, { manifest })).toEqual({ outcome: 'refused', reason });
      const listed = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: s.clonePath });
      expect(listed.stdout).toContain(s.physicalWorktreePath);
    },
  );
});
