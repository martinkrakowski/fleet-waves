// Adapter tests for FANOUT-6: workspace support for sibling candidate
// branches and loser cleanup. Fake-executor tests script a recording
// CommandExecutorPort and assert the outcomes and refusals of the two new
// optional WorkspacePort methods and the widened prepare-branch check.

import { describe, expect, it } from 'vitest';

import {
  removeLaneWorktreeRequestIsValid,
  prepareLaneWorktreeRequestIsValid,
  WorkspaceAdapter,
} from '../WorkspaceAdapter.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutorForRecordedHostResult } from '../ExecutorForHost.helper.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  DeleteSiblingBranchRequest,
  PrepareLaneWorktreeRequest,
  RemoveFanOutCandidateWorktreeRequest,
} from '../../../application/ports/out/WorkspacePort.out-port.js';

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

type CannedAnswer = Partial<CommandRunResult> | undefined;
type CannedRun = Partial<CommandRunResult> | readonly CannedAnswer[];

/**
 * Recording fake executor. Canned results are matched by the first marker
 * that is a substring of the joined argv; an array of answers is consumed in
 * order (one per matching run), and unmatched runs default to exit 2 so an
 * unscripted argv is never a silent pass.
 */
function fakeExecutor(
  canned: Readonly<Record<string, CannedRun>> = {},
): { executor: CommandExecutorPort; calls: RunCall[] } {
  const calls: RunCall[] = [];
  const queues = new Map<string, (Partial<CommandRunResult> | undefined)[]>();
  for (const [marker, value] of Object.entries(canned)) {
    queues.set(
      marker,
      Array.isArray(value) && !isRunResult(value)
        ? [...(value as readonly (Partial<CommandRunResult> | undefined)[])]
        : [value as Partial<CommandRunResult>],
    );
  }
  return {
    executor: {
      run: async (
        argv: readonly string[],
        options?: CommandRunOptions,
      ): Promise<CommandRunResult> => {
        const call: RunCall = { argv, options };
        calls.push(call);
        const joined = argv.join(' ');
        const marker = [...queues.keys()].find((key) => joined.includes(key));
        if (marker === undefined) {
          if (joined.includes('pwd -P')) {
            return { signal: null, stdout: `${argv[argv.length - 1]}\n`, stderr: '', exitCode: 0 };
          }
          return { signal: null, stdout: '', stderr: '', exitCode: 2 };
        }
        const queue = queues.get(marker) ?? [];
        const partial = queue.length > 0 ? queue.shift() : undefined;
        if (queue.length === 0) {
          queues.delete(marker);
        }
        return { signal: null, stdout: '', stderr: '', exitCode: 2, ...(partial ?? {}) };
      },
    },
    calls,
  };
}

function isRunResult(value: unknown): value is Partial<CommandRunResult> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE_C1 = `${WORKTREE_ROOT}/wt1-c1`;
const BRANCH_MAIN = `fleet/${RUN_ID}`;
const BRANCH_C1 = `${BRANCH_MAIN}-c1`;
const BRANCH_C2 = `${BRANCH_MAIN}-c2`;
const HEAD = 'a'.repeat(40);

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: 'ex',
  model: 'm',
  variant: null,
};

/** The porcelain list of the primary clone plus one candidate worktree. */
function worktreeList(entries: readonly { path: string; branch: string | null; locked?: boolean }[]): string {
  return (
    entries
      .map((entry) => {
        const lines = [`worktree ${entry.path}`, `HEAD ${HEAD}`];
        if (entry.branch !== null) {
          lines.push(`branch refs/heads/${entry.branch}`);
        }
        if (entry.locked === true) {
          lines.push('locked');
        }
        return lines.join('\n');
      })
      .join('\n\n') + '\n'
  );
}

const CLEAN_LIST = worktreeList([{ path: CLONE, branch: 'main' }]);
const LIST_WITH_C1 = worktreeList([
  { path: CLONE, branch: 'main' },
  { path: WORKTREE_C1, branch: BRANCH_C1 },
]);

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

function makeAdapter(executor: CommandExecutorPort): WorkspaceAdapter {
  return new WorkspaceAdapter({
    executor,
    executorForRecordedHost: executorForRecordedHost(executor),
  });
}

function makeRemoveFanOutRequest(
  overrides: Partial<RemoveFanOutCandidateWorktreeRequest> = {},
): RemoveFanOutCandidateWorktreeRequest {
  return {
    clonePath: CLONE,
    worktreeRoot: WORKTREE_ROOT,
    worktreePath: WORKTREE_C1,
    expectedBranch: BRANCH_C1,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

function makeDeleteSiblingRequest(
  overrides: Partial<DeleteSiblingBranchRequest> = {},
): DeleteSiblingBranchRequest {
  return {
    clonePath: CLONE,
    runId: RUN_ID,
    branch: BRANCH_C1,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

function makePrepareRequest(overrides: Partial<PrepareLaneWorktreeRequest> = {}): PrepareLaneWorktreeRequest {
  return {
    clonePath: CLONE,
    worktreePath: `${WORKTREE_ROOT}/wt1`,
    branch: BRANCH_MAIN,
    baseCommit: 'a'.repeat(40),
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

/** The clone-config read answers trusted: an empty local key list. */
const CONFIG_TRUSTED: CannedRun = { exitCode: 0, stdout: '' };

// --- Test: prepareLaneWorktree accepts fleet/<runId>-c1 and fleet/<runId>-c2 and refuses -c0, -c3, a second suffix and a non-run branch ---

describe('prepareLaneWorktree accepts fleet/<runId>-c1 and fleet/<runId>-c2 and refuses -c0, -c3, a second suffix and a non-run branch', () => {
  it('accepts the primary run branch form', () => {
    expect(prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: BRANCH_MAIN }))).toBe(true);
  });

  it('accepts -c1 and -c2', () => {
    expect(prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: BRANCH_C1 }))).toBe(true);
    expect(prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: BRANCH_C2 }))).toBe(true);
  });

  it('refuses -c0', () => {
    expect(
      prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: `${BRANCH_MAIN}-c0` })),
    ).toBe(false);
  });

  it('refuses -c3', () => {
    expect(
      prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: `${BRANCH_MAIN}-c3` })),
    ).toBe(false);
  });

  it('refuses a second suffix', () => {
    expect(
      prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: `${BRANCH_C1}-c2` })),
    ).toBe(false);
  });

  it('refuses a non-run branch', () => {
    expect(prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: 'main' }))).toBe(false);
    expect(prepareLaneWorktreeRequestIsValid(makePrepareRequest({ branch: 'feature/x' }))).toBe(false);
  });
});

// --- Test: removeLaneWorktree still refuses the sibling branch form ---

describe('removeLaneWorktree still refuses the sibling branch form', () => {
  it('rejects fleet/<runId>-c1 in removeLaneWorktreeRequestIsValid', () => {
    expect(removeLaneWorktreeRequestIsValid({ ...makePrepareRequest(), worktreeRoot: WORKTREE_ROOT, branch: BRANCH_C1 })).toBe(false);
  });

  it('still accepts the primary run branch form', () => {
    expect(removeLaneWorktreeRequestIsValid({ ...makePrepareRequest(), worktreeRoot: WORKTREE_ROOT, branch: BRANCH_MAIN })).toBe(true);
  });
});

// --- Test: removeFanOutCandidateWorktree removes dirty uncollected sibling worktree and never deletes branch ---

describe('removeFanOutCandidateWorktree removes dirty uncollected sibling worktree and never deletes branch', () => {
  it('removes the worktree with git worktree remove --force and runs no branch delete', async () => {
    const { executor, calls } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': [{ exitCode: 0, stdout: LIST_WITH_C1 }, { exitCode: 0, stdout: CLEAN_LIST }],
      'worktree remove': { exitCode: 0 },
      'test -e': { exitCode: 1 },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'removed' });
    const joined = calls.map((call) => call.argv.join(' '));
    expect(joined.some((argv) => argv.includes('worktree remove --force'))).toBe(true);
    expect(joined.some((argv) => argv.includes('branch -D'))).toBe(false);
    expect(joined.some((argv) => argv.includes('update-ref -d'))).toBe(false);
  });

  it('runs on the recorded host executor and never a local fallback', async () => {
    const { executor } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': { exitCode: 0, stdout: LIST_WITH_C1 },
      'worktree remove': { exitCode: 0 },
    });
    const adapter = new WorkspaceAdapter({
      executor,
      executorForRecordedHost: (recorded) => {
        if (recorded !== null && recorded !== undefined && recorded.hostName === 'lane-host') {
          return { ok: true, executor };
        }
        return { ok: false, reason: 'no executor for the recorded host' };
      },
    });
    const missingHost = await adapter.removeFanOutCandidateWorktree(
      makeRemoveFanOutRequest({ recordedHost: { ...RECORDED_HOST, hostName: '' } }),
    );
    expect(missingHost).toEqual({ outcome: 'unknown', reason: 'no executor for the recorded host' });
  });
});

// --- Test: removeFanOutCandidateWorktree returns already-removed when absent and unlisted ---

describe('removeFanOutCandidateWorktree returns already-removed when absent and unlisted', () => {
  it('returns already-removed when the path is unlisted and absent', async () => {
    const { executor, calls } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': { exitCode: 0, stdout: CLEAN_LIST },
      'test -e': { exitCode: 1 },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'already-removed' });
    expect(calls.some((call) => call.argv.join(' ').includes('worktree remove'))).toBe(false);
  });

  it('refuses not-a-worktree when the path is unlisted but present', async () => {
    const { executor } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': { exitCode: 0, stdout: CLEAN_LIST },
      'test -e': { exitCode: 0 },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-worktree' });
  });
});

// --- Test: removeFanOutCandidateWorktree refuses locked, branch-mismatch, escaping path, and hostile inputs ---

describe('removeFanOutCandidateWorktree refuses locked, branch-mismatch, escaping path, and hostile inputs', () => {
  it('refuses a locked worktree', async () => {
    const { executor, calls } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': {
        exitCode: 0,
        stdout: worktreeList([
          { path: CLONE, branch: 'main' },
          { path: WORKTREE_C1, branch: BRANCH_C1, locked: true },
        ]),
      },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'locked' });
    expect(calls.some((call) => call.argv.join(' ').includes('worktree remove'))).toBe(false);
  });

  it('refuses a branch-mismatch worktree', async () => {
    const { executor } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': {
        exitCode: 0,
        stdout: worktreeList([
          { path: CLONE, branch: 'main' },
          { path: WORKTREE_C1, branch: BRANCH_C2 },
        ]),
      },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'branch-mismatch' });
  });

  it('refuses a detached worktree', async () => {
    const { executor } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': {
        exitCode: 0,
        stdout: worktreeList([
          { path: CLONE, branch: 'main' },
          { path: WORKTREE_C1, branch: null },
        ]),
      },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'detached' });
  });

  it('refuses a worktree path outside the worktree root', async () => {
    const adapter = makeAdapter(fakeExecutor().executor);
    const result = await adapter.removeFanOutCandidateWorktree(
      makeRemoveFanOutRequest({ worktreePath: '/srv/fleet/elsewhere/wt1-c1' }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('refuses a worktree path inside the clone', async () => {
    const adapter = makeAdapter(fakeExecutor().executor);
    const result = await adapter.removeFanOutCandidateWorktree(
      makeRemoveFanOutRequest({ worktreePath: `${CLONE}/wt1-c1` }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('refuses a missing recorded host name with unknown and runs nothing', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = makeAdapter(executor);
    const result = await adapter.removeFanOutCandidateWorktree(
      makeRemoveFanOutRequest({ recordedHost: { ...RECORDED_HOST, hostName: '' } }),
    );
    expect(result.outcome).toBe('unknown');
    expect(calls).toEqual([]);
  });

  it('refuses hostile inputs with invalid-request and zero executor calls', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = makeAdapter(executor);
    const hostile: readonly unknown[] = [
      null,
      undefined,
      42,
      'string',
      ['a'],
      new Proxy({}, {}),
      { get clonePath() { throw new Error('getter'); } },
      { clonePath: CLONE, __proto__: { worktreeRoot: WORKTREE_ROOT } },
      { clonePath: 'x'.repeat(4097), worktreeRoot: WORKTREE_ROOT, worktreePath: WORKTREE_C1, expectedBranch: BRANCH_C1, recordedHost: RECORDED_HOST },
      makeRemoveFanOutRequest({ expectedBranch: 'main' }),
      makeRemoveFanOutRequest({ expectedBranch: `${BRANCH_MAIN}-c3` }),
    ];
    for (const input of hostile) {
      const result = await adapter.removeFanOutCandidateWorktree(input);
      expect(result.outcome).toBe('refused');
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(calls).toEqual([]);
  });

  it('refuses absolute normalised paths longer than 4096 characters', async () => {
    const { executor, calls } = fakeExecutor({ 'config -z': CONFIG_TRUSTED });
    const adapter = makeAdapter(executor);
    const longTail = 'a'.repeat(4097);
    const overlong: readonly unknown[] = [
      makeRemoveFanOutRequest({ clonePath: `${CLONE}/${longTail}` }),
      makeRemoveFanOutRequest({ worktreeRoot: `${WORKTREE_ROOT}/${longTail}` }),
      makeRemoveFanOutRequest({ worktreePath: `${WORKTREE_C1}/${longTail}` }),
    ];
    for (const input of overlong) {
      const result = await adapter.removeFanOutCandidateWorktree(input);
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(calls).toEqual([]);
  });

  it('refuses an over-wide request with more than 16 own keys', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = makeAdapter(executor);
    const wide: Record<string, unknown> = { ...makeRemoveFanOutRequest() };
    for (let i = 0; i < 20; i += 1) {
      wide[`extra${i}`] = i;
    }
    const result = await adapter.removeFanOutCandidateWorktree(wide);
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toEqual([]);
  });
});

// --- Test: deleteSiblingBranch deletes fleet/<runId>-c<k> and returns already-deleted when absent ---

describe('removeFanOutCandidateWorktree never rejects and never reports an unverified removal', () => {
  it('answers unknown when the worktree list rejects', async () => {
    const { executor: base } = fakeExecutor({ 'config -z': CONFIG_TRUSTED });
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        if (argv.join(' ').includes('worktree list')) {
          throw new Error('ssh dropped');
        }
        return base.run(argv, options);
      },
    };
    const result = await makeAdapter(executor).removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'git command failed' });
  });

  it('refuses a worktree path whose physical location escapes the worktree root', async () => {
    const { executor: base, calls } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': { exitCode: 0, stdout: LIST_WITH_C1 },
    });
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        if (argv.join(' ').includes('pwd -P') && argv[argv.length - 1] === WORKTREE_C1) {
          return { signal: null, stdout: '/srv/elsewhere/wt1-c1\n', stderr: '', exitCode: 0 };
        }
        return base.run(argv, options);
      },
    };
    const result = await makeAdapter(executor).removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls.some((call) => call.argv.join(' ').includes('worktree remove'))).toBe(false);
  });

  it('reports partial directory-present when the directory survives removal', async () => {
    const { executor } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': [{ exitCode: 0, stdout: LIST_WITH_C1 }, { exitCode: 0, stdout: CLEAN_LIST }],
      'worktree remove': { exitCode: 0 },
      'test -e': { exitCode: 0 },
    });
    const result = await makeAdapter(executor).removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'partial', detail: 'directory-present' });
  });

  it('reports partial admin-entry-present when git still lists the worktree', async () => {
    const { executor } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': [{ exitCode: 0, stdout: LIST_WITH_C1 }, { exitCode: 0, stdout: LIST_WITH_C1 }],
      'worktree remove': { exitCode: 0 },
      'test -e': { exitCode: 1 },
    });
    const result = await makeAdapter(executor).removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'partial', detail: 'admin-entry-present' });
  });

  it('answers unknown when the post-removal list is unreadable', async () => {
    const { executor } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'worktree list': [{ exitCode: 0, stdout: LIST_WITH_C1 }, { exitCode: 2 }],
      'worktree remove': { exitCode: 0 },
      'test -e': { exitCode: 1 },
    });
    const result = await makeAdapter(executor).removeFanOutCandidateWorktree(makeRemoveFanOutRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'post-removal check unreadable' });
  });
});

describe('deleteSiblingBranch deletes fleet/<runId>-c<k> and returns already-deleted when absent', () => {
  it('deletes a sibling branch with git branch -D -- and confirms the re-probe', async () => {
    const { executor, calls } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'rev-parse': [{ exitCode: 0 }, { exitCode: 1 }],
      'worktree list': { exitCode: 0, stdout: CLEAN_LIST },
      'branch -D': { exitCode: 0 },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.deleteSiblingBranch(makeDeleteSiblingRequest({ branch: BRANCH_C2 }));
    expect(result).toEqual({ outcome: 'deleted' });
    const joined = calls.map((call) => call.argv.join(' '));
    expect(joined.some((argv) => argv.includes('branch -D --'))).toBe(true);  });

  it('returns already-deleted when the branch is absent', async () => {
    const { executor, calls } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'rev-parse': { exitCode: 1 },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.deleteSiblingBranch(makeDeleteSiblingRequest());
    expect(result).toEqual({ outcome: 'already-deleted' });
    expect(calls.some((call) => call.argv.join(' ').includes('branch -D'))).toBe(false);
  });
});

// --- Test: deleteSiblingBranch refuses fleet/<runId> and main ---

describe('deleteSiblingBranch refuses fleet/<runId> and main', () => {
  it('refuses to delete fleet/<runId> (the primary run branch)', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = makeAdapter(executor);
    const result = await adapter.deleteSiblingBranch(
      makeDeleteSiblingRequest({ branch: BRANCH_MAIN }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toEqual([]);
  });

  it('refuses to delete main', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = makeAdapter(executor);
    const result = await adapter.deleteSiblingBranch(makeDeleteSiblingRequest({ branch: 'main' }));
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toEqual([]);
  });

  it('refuses a branch that does not match ^fleet/<runId>-c[1-2]$', async () => {
    const { executor, calls } = fakeExecutor({});
    const adapter = makeAdapter(executor);
    for (const branch of ['feature/x', `${BRANCH_MAIN}-c0`, `${BRANCH_MAIN}-c3`, `${BRANCH_C1}-x`]) {
      const result = await adapter.deleteSiblingBranch(makeDeleteSiblingRequest({ branch }));
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(calls).toEqual([]);
  });
});

// --- Test: deleteSiblingBranch refuses branch still checked out in a worktree ---

describe('deleteSiblingBranch refuses branch still checked out in a worktree', () => {
  it('refuses with branch-in-use and deletes nothing', async () => {
    const { executor, calls } = fakeExecutor({
      'config -z': CONFIG_TRUSTED,
      'rev-parse': { exitCode: 0 },
      'worktree list': { exitCode: 0, stdout: LIST_WITH_C1 },
    });
    const adapter = makeAdapter(executor);
    const result = await adapter.deleteSiblingBranch(makeDeleteSiblingRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'branch-in-use' });
    expect(calls.some((call) => call.argv.join(' ').includes('branch -D'))).toBe(false);
  });
});
