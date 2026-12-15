// Adapter tests for FANOUT-6: Workspace support for sibling candidate branches
// and loser cleanup. The tests script a recording CommandExecutorPort and
// assert the guards, the exact command shapes and the refusals of the new
// `removeFanOutCandidateWorktree` and `deleteSiblingBranch` methods, the
// widened prepare-branch pattern and the unchanged removal validation.

import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  DeleteSiblingBranchRequest,
  RemoveFanOutCandidateWorktreeRequest,
} from '../../../application/ports/out/WorkspacePort.out-port.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

type Canned =
  | Partial<CommandRunResult>
  | ((argv: readonly string[], index: number) => Partial<CommandRunResult>);

/**
 * Recording fake executor. Canned results are matched by the first marker
 * that is a substring of the joined argv; a canned function receives the
 * exact argv and the zero-based call index. Unmatched runs default to exit 2
 * so an unscripted argv is never a silent pass.
 */
function fakeExecutor(canned: Readonly<Record<string, Canned>> = {}): {
  executor: CommandExecutorPort;
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  return {
    executor: {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        const index = calls.length;
        calls.push({ argv, options });
        const joined = argv.join(' ');
        const marker = Object.keys(canned).find((key) => joined.includes(key));
        if (marker === undefined) {
          return { signal: null, stdout: '', stderr: '', exitCode: 2 };
        }
        const raw = canned[marker]!;
        const partial = typeof raw === 'function' ? raw(argv, index) : raw;
        return { signal: null, stdout: '', stderr: '', exitCode: 0, ...partial };
      },
    },
    calls,
  };
}

const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE = `${WORKTREE_ROOT}/wt1`;

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SIBLING_BRANCH = `fleet/${RUN_ID}-c1`;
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

function makeRequest(
  overrides: Partial<RemoveFanOutCandidateWorktreeRequest> = {},
): RemoveFanOutCandidateWorktreeRequest {
  return {
    clonePath: CLONE,
    worktreeRoot: WORKTREE_ROOT,
    worktreePath: WORKTREE,
    expectedBranch: SIBLING_BRANCH,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

function makeSiblingRequest(overrides: Partial<DeleteSiblingBranchRequest> = {}): DeleteSiblingBranchRequest {
  return {
    clonePath: CLONE,
    runId: RUN_ID,
    branch: SIBLING_BRANCH,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

/** The recorded host resolves to the scripted executor; anything else refuses. */
function executorForRecordedHost(executor: CommandExecutorPort): {
  (recorded: AttemptRunnerRecord | null | undefined): { ok: true; executor: CommandExecutorPort } | { ok: false; reason: string };
} {
  return (recorded) => {
    if (recorded !== null && recorded !== undefined && recorded.hostName === 'lane-host') {
      return { ok: true, executor };
    }
    return { ok: false, reason: 'no executor for the recorded host' };
  };
}

/** The porcelain list of one linked worktree at WORKTREE on `branch`. */
function worktreeList(branch: string = SIBLING_BRANCH, extraLines: readonly string[] = []): string {
  return (
    `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\n` +
    `worktree ${WORKTREE}\nHEAD ${HEAD}\n${[...extraLines, `branch refs/heads/${branch}`].join('\n')}\n`
  );
}

/** The porcelain list with only the clone: the worktree is not listed. */
function listWithoutWorktree(): string {
  return `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n`;
}

/** Canned answers for the physical-path probes: one stdout per exact path. */
function physicalPaths(map: Readonly<Record<string, string>>): Canned {
  return (argv: readonly string[]) => ({ stdout: map[argv[argv.length - 1] as string] ?? '' });
}

const TRUSTED_CONFIG: Record<string, Canned> = { '--name-only': { stdout: '' } };

/** The physical resolution of the test's clone, root and worktree paths. */
const PHYSICAL: Record<string, string> = {
  [CLONE]: CLONE,
  [WORKTREE_ROOT]: WORKTREE_ROOT,
  [WORKTREE]: WORKTREE,
};

describe('FANOUT-6: workspace fan-out cleanup', () => {
  describe('prepareLaneWorktree', () => {
    it('accepts fleet/<runId>-c1 and fleet/<runId>-c2 and refuses -c0, -c3, a second suffix and a non-run branch', async () => {
      const { executor, calls } = fakeExecutor();
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
      const base = {
        clonePath: CLONE,
        worktreePath: WORKTREE,
        baseCommit: 'a'.repeat(40),
        recordedHost: RECORDED_HOST,
      };

      // The sibling forms and the plain run branch pass validation and reach
      // the host: commands run.
      for (const branch of [`fleet/${RUN_ID}`, `fleet/${RUN_ID}-c1`, `fleet/${RUN_ID}-c2`]) {
        const result = await adapter.prepareLaneWorktree({ ...base, branch });
        expect(result.outcome).not.toBe('refused');
        expect(calls.length).toBeGreaterThan(0);
        calls.length = 0;
      }

      // Every non-sibling form is refused before any command runs.
      for (const branch of [
        `fleet/${RUN_ID}-c0`,
        `fleet/${RUN_ID}-c3`,
        `fleet/${RUN_ID}-c1-c2`,
        'feature/other',
      ]) {
        const result = await adapter.prepareLaneWorktree({ ...base, branch });
        expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
        expect(calls.length).toBe(0);
      }
    });
  });

  describe('removeLaneWorktree', () => {
    it('still refuses the sibling branch form', async () => {
      const { executor, calls } = fakeExecutor();
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
      const result = await adapter.removeLaneWorktree({
        clonePath: CLONE,
        worktreeRoot: WORKTREE_ROOT,
        worktreePath: WORKTREE,
        branch: SIBLING_BRANCH,
        recordedHost: RECORDED_HOST,
      });
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(calls.length).toBe(0);
    });

    it('answers unknown when the path is unlisted and the existence probe is inconclusive', async () => {
      const { executor } = fakeExecutor({
        ...TRUSTED_CONFIG,
        'worktree list --porcelain': { stdout: listWithoutWorktree() },
        'test -e': { exitCode: 2 },
      });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
      const result = await adapter.removeLaneWorktree({
        clonePath: CLONE,
        worktreeRoot: WORKTREE_ROOT,
        worktreePath: WORKTREE,
        branch: `fleet/${RUN_ID}`,
        recordedHost: RECORDED_HOST,
      });
      expect(result).toEqual({ outcome: 'unknown' });
    });
  });

  describe('removeFanOutCandidateWorktree', () => {
    it('removes dirty uncollected sibling worktree and never deletes branch', async () => {
      let removed = false;
      const { executor, calls } = fakeExecutor({
        ...TRUSTED_CONFIG,
        'worktree list --porcelain': () => ({ stdout: removed ? listWithoutWorktree() : worktreeList() }),
        'pwd -P': physicalPaths(PHYSICAL),
        'worktree remove --force': () => {
          removed = true;
          return { exitCode: 0 };
        },
        // Post-removal: the path is physically gone.
        'test -e': { exitCode: 1 },
      });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });

      const result = await adapter.removeFanOutCandidateWorktree(makeRequest());

      expect(result).toEqual({ outcome: 'removed' });
      // The removal is `git worktree remove --force <path>`, never a branch command.
      const removeCall = calls.find((call) => call.argv.join(' ').includes('worktree remove --force'));
      expect(removeCall).toBeDefined();
      expect(removeCall!.argv[removeCall!.argv.length - 1]).toBe(WORKTREE);
      expect(calls.some((call) => call.argv.includes('branch'))).toBe(false);
    });

    it('returns already-removed when absent and unlisted', async () => {
      const { executor, calls } = fakeExecutor({
        ...TRUSTED_CONFIG,
        'worktree list --porcelain': { stdout: listWithoutWorktree() },
        'test -e': { exitCode: 1 },
      });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });

      const result = await adapter.removeFanOutCandidateWorktree(makeRequest());

      expect(result).toEqual({ outcome: 'already-removed' });
      expect(calls.some((call) => call.argv.join(' ').includes('worktree remove'))).toBe(false);
    });

    it('refuses locked, branch-mismatch, escaping path, and hostile inputs', async () => {
      // Locked worktree: refused before any write.
      const locked = fakeExecutor({
        ...TRUSTED_CONFIG,
        'worktree list --porcelain': { stdout: worktreeList(SIBLING_BRANCH, ['locked']) },
        'pwd -P': physicalPaths(PHYSICAL),
      });
      const lockedAdapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(locked.executor) });
      expect(await lockedAdapter.removeFanOutCandidateWorktree(makeRequest())).toEqual({
        outcome: 'refused',
        reason: 'locked',
      });
      expect(locked.calls.some((call) => call.argv.join(' ').includes('worktree remove'))).toBe(false);

      // Branch mismatch: listed on another branch.
      const mismatch = fakeExecutor({
        ...TRUSTED_CONFIG,
        'worktree list --porcelain': { stdout: worktreeList(`fleet/${RUN_ID}-c2`) },
        'pwd -P': physicalPaths(PHYSICAL),
      });
      const mismatchAdapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(mismatch.executor) });
      expect(await mismatchAdapter.removeFanOutCandidateWorktree(makeRequest())).toEqual({
        outcome: 'refused',
        reason: 'branch-mismatch',
      });

      // Detached listed entry.
      const detached = fakeExecutor({
        ...TRUSTED_CONFIG,
        'worktree list --porcelain': {
          stdout: `worktree ${CLONE}\nHEAD ${'c'.repeat(40)}\nbranch refs/heads/main\n\nworktree ${WORKTREE}\nHEAD ${HEAD}\ndetached\n`,
        },
        'pwd -P': physicalPaths(PHYSICAL),
      });
      const detachedAdapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(detached.executor) });
      expect(await detachedAdapter.removeFanOutCandidateWorktree(makeRequest())).toEqual({
        outcome: 'refused',
        reason: 'detached',
      });

      // Escaping paths and hostile inputs are refused before any command runs.
      const hostile = fakeExecutor();
      const hostileAdapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(hostile.executor) });
      const hostileRequests: readonly unknown[] = [
        null,
        undefined,
        42,
        ['nope'],
        new Proxy(makeRequest(), {}),
        { ...makeRequest(), get clonePath(): string { throw new Error('getter'); } },
        makeRequest({ worktreePath: '/srv/fleet/elsewhere/wt' }),
        makeRequest({ worktreePath: `${CLONE}/wt` }),
        makeRequest({ clonePath: `/${'a'.repeat(4097)}` }),
        makeRequest({ expectedBranch: `fleet/${RUN_ID}-c3` }),
        makeRequest({ expectedBranch: `fleet/${RUN_ID}` }),
      ];
      for (const request of hostileRequests) {
        const result = await hostileAdapter.removeFanOutCandidateWorktree(request as RemoveFanOutCandidateWorktreeRequest);
        expect(result.outcome).toBe('refused');
        expect(hostile.calls.length).toBe(0);
      }

      // A recorded host with no name never resolves an executor: unknown, nothing runs.
      const unnamed = fakeExecutor();
      const unnamedAdapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(unnamed.executor) });
      const unnamedResult = await unnamedAdapter.removeFanOutCandidateWorktree(
        makeRequest({ recordedHost: { ...RECORDED_HOST, hostName: '' } }),
      );
      expect(unnamedResult.outcome).toBe('unknown');
      expect(unnamed.calls.length).toBe(0);

      const missingName = fakeExecutor();
      const missingNameAdapter = new WorkspaceAdapter({
        executorForRecordedHost: executorForRecordedHost(missingName.executor),
      });
      const unnamedHost: Record<string, unknown> = { ...RECORDED_HOST };
      delete unnamedHost['hostName'];
      const missingNameResult = await missingNameAdapter.removeFanOutCandidateWorktree(
        makeRequest({ recordedHost: unnamedHost as unknown as AttemptRunnerRecord }),
      );
      expect(missingNameResult.outcome).toBe('unknown');
      expect(missingName.calls.length).toBe(0);
    });

    it('answers unknown on an inconclusive probe or a rejected removal command', async () => {
      const inconclusive = fakeExecutor({
        ...TRUSTED_CONFIG,
        'worktree list --porcelain': { stdout: listWithoutWorktree() },
        'test -e': { exitCode: 1, error: 'probe failed' },
      });
      const inconclusiveAdapter = new WorkspaceAdapter({
        executorForRecordedHost: executorForRecordedHost(inconclusive.executor),
      });
      expect(await inconclusiveAdapter.removeFanOutCandidateWorktree(makeRequest())).toEqual({
        outcome: 'unknown',
        reason: 'path-check-unreadable',
      });

      let removeAttempted = false;
      const rejecting: CommandExecutorPort = {
        run: async (argv: readonly string[]): Promise<CommandRunResult> => {
          if (argv.join(' ').includes('worktree remove --force')) {
            removeAttempted = true;
            throw new Error('executor aborted');
          }
          const canned = fakeExecutor({
            ...TRUSTED_CONFIG,
            'worktree list --porcelain': { stdout: worktreeList() },
            'pwd -P': physicalPaths(PHYSICAL),
          });
          return canned.executor.run(argv);
        },
      };
      const rejectingAdapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(rejecting) });
      expect(await rejectingAdapter.removeFanOutCandidateWorktree(makeRequest())).toEqual({
        outcome: 'unknown',
        reason: 'remove-command-failed',
      });
      expect(removeAttempted).toBe(true);
    });
  });

  describe('deleteSiblingBranch', () => {
    it('deletes fleet/<runId>-c<k> and returns already-deleted when absent', async () => {
      // Deletion: probe finds the branch, no worktree holds it, `branch -D`
      // runs, the re-probe confirms absence.
      let probes = 0;
      let deleted = false;
      const { executor, calls } = fakeExecutor({
        ...TRUSTED_CONFIG,
        'rev-parse --verify --quiet': () => {
          probes += 1;
          return { exitCode: probes === 1 ? 0 : 1 };
        },
        'worktree list --porcelain': () => ({ stdout: listWithoutWorktree() }),
        'branch -D': () => {
          deleted = true;
          return { exitCode: 0 };
        },
      });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });

      const result = await adapter.deleteSiblingBranch(makeSiblingRequest());

      expect(result).toEqual({ outcome: 'deleted' });
      expect(deleted).toBe(true);
      const deleteCall = calls.find((call) => call.argv.includes('branch'));
      expect(deleteCall).toBeDefined();
      expect(deleteCall!.argv.slice(-2)).toEqual(['--', SIBLING_BRANCH]);

      // Already deleted: the first probe finds no branch, nothing else runs.
      const absent = fakeExecutor({
        ...TRUSTED_CONFIG,
        'rev-parse --verify --quiet': { exitCode: 1 },
      });
      const absentAdapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(absent.executor) });
      expect(await absentAdapter.deleteSiblingBranch(makeSiblingRequest())).toEqual({
        outcome: 'already-deleted',
      });
      expect(absent.calls.some((call) => call.argv.includes('branch'))).toBe(false);
    });

    it('refuses fleet/<runId> and main', async () => {
      const { executor, calls } = fakeExecutor();
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });
      for (const branch of [`fleet/${RUN_ID}`, 'main']) {
        const result = await adapter.deleteSiblingBranch(makeSiblingRequest({ branch }));
        expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
        expect(calls.length).toBe(0);
      }
    });

    it('refuses branch still checked out in a worktree', async () => {
      const { executor, calls } = fakeExecutor({
        ...TRUSTED_CONFIG,
        'rev-parse --verify --quiet': { exitCode: 0 },
        'worktree list --porcelain': { stdout: worktreeList() },
      });
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: executorForRecordedHost(executor) });

      const result = await adapter.deleteSiblingBranch(makeSiblingRequest());

      expect(result).toEqual({ outcome: 'refused', reason: 'branch-in-use' });
      expect(calls.some((call) => call.argv.includes('branch'))).toBe(false);
    });
  });
});
