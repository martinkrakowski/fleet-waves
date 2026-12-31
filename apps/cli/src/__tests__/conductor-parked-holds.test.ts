// `conductor status --parked-holds`: what is named, what stays unknown, and when a close command is given.
import { describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { PARKED_HOLDS_MAX_JOURNAL_READS, PARKED_HOLDS_MAX_LANDED_READS, PARKED_HOLDS_MAX_ROWS, PARKED_HOLDS_MAX_WAITING } from '../conductor-parked-holds.js';
import type { CliIo } from '../index.js';

const NOW = '2026-01-01T12:00:00.000Z';
const RUN = `run-${'1'.padStart(26, '0')}`;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MAIN = 'c'.repeat(40);
const BRANCH = `fleet/${RUN}`;
const localTip = (head: string, branch: string | null = BRANCH) => ({ outcome: 'listed', worktrees: [{ path: '/w', head, branch, locked: false, prunable: false }] });
const options = { now: () => NOW } as ConductorCliOptions;

interface Setup {
  readonly held?: unknown;
  readonly dependent?: boolean;
  readonly artifacts?: unknown;
  readonly contains?: unknown;
  readonly base?: unknown;
  readonly worktree?: object;
  readonly pullRequest?: object;
  readonly listed?: unknown;
  readonly files?: unknown;
  readonly runs?: number;
  /** The worktrees git lists, and what the remote says of the run's own branch. */
  readonly local?: unknown;
  readonly remote?: unknown;
  readonly waiting?: number;
  /** What is at the lane's path when the attempt's record calls it a repository of its own. */
  readonly own?: object;
}

function setup(over: Setup = {}) {
  const order = (id: string, prerequisiteWorkOrderIds: string[] = []) => ({
    id, projectId: 'p', state: 'approved', repository: 'https://github.com/o/r.git', baseBranch: 'main', baseCommit: BASE,
    ownedPaths: ['src/a.ts'], prerequisiteWorkOrderIds, createdAtIso: '2026-01-01T11:00:00.000Z',
  });
  const waiting = { stage: 'held', workOrderId: 'wo-b', blockerKind: 'active-work-order', blockerId: 'wo-a', heldAtIso: '2026-01-01T11:30:00.000Z', request: { ownedPaths: ['src/a.ts'] } };
  const runIds = Array.from({ length: over.runs ?? 1 }, (_, index) => `run-${String(index + 1).padStart(26, '0')}`);
  const readRemoteBranchHead = vi.fn(async () => over.remote ?? { outcome: 'read', headSha: HEAD });
  const containsCommit = vi.fn(async () => over.contains ?? { outcome: 'answered', contains: true });
  const listForRuns = vi.fn(async (ids: readonly string[]) => new Map(ids.map((runId) => [runId, [
    { version: 1, entryId: 'e1', runId, kind: 'conduct', key: null, state: 'parked', recordedAtIso: '2026-01-01T10:00:00.000Z' },
  ]])));
  const readLaneFolder = vi.fn(async () => over.own);
  const runtime = {
    execution: {
      workOrderRepository: { findWorkOrderById: async () => order('wo-a'), listWorkOrdersByProject: async () => [order('wo-a'), ...(over.dependent ? [order('wo-c', ['wo-a'])] : [])] },
      heldWorkOrderRepository: { listHeldWorkOrders: async () => over.held ?? { outcome: 'ok', records: Array.from({ length: over.waiting ?? 1 }, () => waiting) } },
      executionJournal: { listActiveReservations: async () => [] },
      attemptRepository: { findAttemptById: async () => ({ id: 'attempt-1', workOrderId: 'wo-a', ...(over.own === undefined ? {} : { laneFolder: { form: 'own', baseCommit: BASE, receivedHead: null } }), worktreePath: '/w', baseCommit: BASE, runner: { hostName: 'h' }, artifacts: over.artifacts ?? { headCommit: HEAD, commitsSinceBase: [HEAD] } }) },
      forgeRead: {
        readBaseBranchCiState: async () => over.base ?? { outcome: 'found', baseBranch: 'main', headSha: MAIN },
        containsCommit,
        listMergedPullRequestsSince: async () => over.listed ?? { outcome: 'listed', pullRequests: [{ number: 7, headRef: 'x', headRefOid: HEAD, baseRefName: 'main', ...over.pullRequest }] },
        readPullRequestChangedFiles: async () => over.files ?? { outcome: 'found', files: ['src/a.ts'] },
      },
      laneRepository: { readLaneFolder },
      workspace: {
        inspectWorktree: async () => ({ checkedOutCommit: HEAD, uncommittedPaths: [], untrackedPaths: [], ...over.worktree }),
        listWorktrees: async () => over.local ?? { outcome: 'listed', worktrees: runIds.map((runId) => ({ path: '/w', head: HEAD, branch: `fleet/${runId}`, locked: false, prunable: false })) },
      },
    },
    conductor: {
      laneRunRepository: { list: async () => runIds.map((runId) => ({
          runId, workOrderId: 'wo-a', attemptIds: ['attempt-0', 'attempt-1'], parked: { reason: 'gate-unrelated' },
        })) },
      laneRunJournal: { listForRuns },
      profileRead: { readProjectProfile: async () => ({ repository: 'https://github.com/o/r.git', clones: { h: { path: '/clone', worktreeRoot: '/' } } }) },
      readRemoteBranchHead,
    },
  } as unknown as FleetCliRuntime;
  return { runtime, containsCommit, listForRuns, readRemoteBranchHead, readLaneFolder };
}

async function status(runtime: FleetCliRuntime, extra: readonly string[] = []) {
  const out: string[] = [];
  const io: CliIo = { stdout: (text) => void out.push(text), stderr: () => undefined };
  const code = await conductorCommand(['status', '--parked-holds', ...extra], io, runtime, options);
  return { code, document: out.length === 0 ? null : JSON.parse(out.join('')) };
}

const ROW = {
  runId: RUN, workOrderId: 'wo-a', state: 'parked', parkedMinutes: 120, laneSlot: 'none',
  waiting: [{ workOrderId: 'wo-b', waitsFor: 'files', files: ['src/a.ts'], waitedMinutes: 30 }],
};

describe('conductor status --parked-holds', () => {
  it('names the run, what waits, the close command and that its own head has landed', async () => {
    const { runtime, containsCommit } = setup();
    expect(await status(runtime)).toEqual({ code: 0, document: { outcome: 'listed', parkedHolds: [{ ...ROW, landed: 'yes', closeCommand: `fleet-v2 conductor stop ${RUN}` }] } });
    expect(containsCommit).toHaveBeenCalledWith({ ancestorSha: HEAD, descendantSha: MAIN, repository: { owner: 'o', repo: 'r' } });
  });

  it('gives the close-as-merged command when an order waits for the merge', async () => {
    const { document } = await status(setup({ dependent: true }).runtime);
    expect(document.parkedHolds[0].closeAsMergedCommand).toBe(
      'fleet-v2 conductor close-work-order --work-order-id wo-a --pr 7 --merge-sha <sha> --yes',
    );
  });

  it.each([
    ['no', 'the head is not on the base', { contains: { outcome: 'answered', contains: false } }],
    ['unknown', 'the compare is unavailable', { contains: { outcome: 'unavailable', reason: 'x' } }],
    ['unknown', 'the base head is unavailable', { base: { outcome: 'unavailable', reason: 'x' } }],
    ['unknown', 'another base branch answers', { base: { outcome: 'found', baseBranch: 'other', headSha: MAIN } }],
    ['unknown', 'the head is the base commit', { artifacts: { headCommit: BASE, commitsSinceBase: [BASE] } }],
    ['unknown', 'the head is a commit of the base the run only fast-forwarded to', { listed: { outcome: 'listed', pullRequests: [] } }],
    ['unknown', 'another pull request head is on the base', { pullRequest: { headRefOid: MAIN } }],
    ['unknown', 'the pull request was merged into another branch', { pullRequest: { baseRefName: 'other' } }],
    ['unknown', 'the pull request changed none of the files', { files: { outcome: 'found', files: ['src/a.tsx'] } }],
    ['unknown', 'the changed files cannot be read', { files: { outcome: 'unknown', reason: 'x' } }],
    ['unknown', 'the merged list is partial', { listed: { outcome: 'unavailable', reason: 'x' } }],
    ['unknown', 'the worktree has another commit checked out', { worktree: { checkedOutCommit: MAIN } }],
    ['unknown', 'the local branch has a newer commit', { local: localTip(MAIN) }],
    ['unknown', 'the worktree is detached, so the local tip is not known', { local: localTip(HEAD, null) }],
    ['unknown', 'the worktrees cannot be listed', { local: { outcome: 'unknown', reason: 'x' } }],
    ['unknown', 'the remote branch has a newer commit', { remote: { outcome: 'read', headSha: MAIN } }],
    ['unknown', 'the remote branch cannot be read', { remote: { outcome: 'unknown', reason: 'x' } }],
    ['unknown', 'the remote branch is gone and the merged pull request had another one', { remote: { outcome: 'read', headSha: null } }],
    ['no', 'the worktree has an uncommitted edit', { worktree: { uncommittedPaths: ['src/a.ts'] } }],
    ['no', 'the worktree has a new file', { worktree: { untrackedPaths: ['src/b.ts'] } }],
    ['unknown', 'the run made no commit', { artifacts: { headCommit: HEAD, commitsSinceBase: [] } }],
  ])('says landed %s, and gives no close command, when %s', async (landed, _name, over) => {
    const { document } = await status(setup({ dependent: true, ...over }).runtime);
    expect(document.parkedHolds[0]).toMatchObject({ runId: RUN, landed });
    expect(Object.keys(document.parkedHolds[0]).filter((key) => key.startsWith('close'))).toEqual([]);
  });

  describe('with a lane that is a repository of its own, which git does not list', () => {
    const PRESENT = { outcome: 'present', head: HEAD, branch: BRANCH, clean: true };
    const notAWorktree = { local: { outcome: 'listed', worktrees: [] }, worktree: { checkedOutCommit: MAIN, uncommittedPaths: ['x'] } };

    it('reads the folder its record names', async () => {
      const { runtime, readLaneFolder } = setup({ ...notAWorktree, own: PRESENT });
      expect((await status(runtime)).document.parkedHolds[0]).toMatchObject({ landed: 'yes', closeCommand: `fleet-v2 conductor stop ${RUN}` });
      expect(readLaneFolder).toHaveBeenCalledWith({
        clonePath: '/clone', worktreeRoot: '/', worktreePath: '/w', branchName: BRANCH, baseCommit: BASE,
        repositoryAddress: 'https://github.com/o/r.git', recordedHost: { hostName: 'h' },
      });
    });

    it.each([
      ['no', 'it has edits', { ...PRESENT, clean: false }],
      ['unknown', 'it has another commit', { ...PRESENT, head: MAIN }],
      ['unknown', 'it has another branch', { ...PRESENT, branch: 'other' }],
      ['unknown', 'it is gone', { outcome: 'missing' }],
      ['unknown', 'it is refused', { outcome: 'refused', reason: 'lane-config-untrusted' }],
    ])('says landed %s when %s', async (landed, _name, own) => {
      const row = (await status(setup({ own }).runtime)).document.parkedHolds[0];
      expect(row).toMatchObject({ runId: RUN, landed });
      expect(row).not.toHaveProperty('closeCommand');
    });

    it('is not asked about for a worktree', async () => {
      const { runtime, readLaneFolder } = setup();
      await status(runtime);
      expect(readLaneFolder).not.toHaveBeenCalled();
    });
  });

  it.each(['containsCommit', 'readBaseBranchCiState', 'listMergedPullRequestsSince', 'readPullRequestChangedFiles'])(
    'still lists the run, as unknown, when the forge throws in %s',
    async (method) => {
      const { runtime } = setup();
      Object.assign(runtime.execution.forgeRead, { [method]: async () => { throw new Error('offline'); } });
      expect(await status(runtime)).toEqual({ code: 0, document: { outcome: 'listed', parkedHolds: [{ ...ROW, landed: 'unknown' }] } });
    },
  );

  it('takes the merged pull request of the run\'s own branch as its last remote tip once that branch is deleted', async () => {
    const { document } = await status(setup({ remote: { outcome: 'read', headSha: null }, pullRequest: { headRef: BRANCH } }).runtime);
    expect(document.parkedHolds[0].landed).toBe('yes');
  });

  it('reads both tips of the run\'s own branch in its recorded clone', async () => {
    const { runtime, readRemoteBranchHead } = setup();
    await status(runtime);
    expect(readRemoteBranchHead).toHaveBeenCalledWith({ repositoryRoot: '/clone', branchName: BRANCH, projectId: 'p', recordedHost: { hostName: 'h' } });
  });

  it('says unknown when the local or the remote tip read throws', async () => {
    const fail = async () => { throw new Error('offline'); };
    const local = setup().runtime;
    Object.assign(local.execution.workspace, { listWorktrees: fail });
    const remote = setup().runtime;
    Object.assign(remote.conductor, { readRemoteBranchHead: fail });
    for (const runtime of [local, remote]) {
      expect((await status(runtime)).document.parkedHolds[0].landed).toBe('unknown');
    }
  });

  it('shows a bounded number of rows and says how many more there are', async () => {
    const { document } = await status(setup({ runs: PARKED_HOLDS_MAX_ROWS + 3 }).runtime);
    expect(document.parkedHolds).toHaveLength(PARKED_HOLDS_MAX_ROWS);
    expect(document.more).toBe('3 more not shown');
    expect(document.unread).toBeUndefined();
  });

  it('reads a bounded number of journals and says how many runs it did not read', async () => {
    const { runtime, listForRuns } = setup({ runs: PARKED_HOLDS_MAX_JOURNAL_READS + 4 });
    const { document } = await status(runtime);
    expect(listForRuns.mock.calls.map(([ids]) => ids.length)).toEqual([PARKED_HOLDS_MAX_JOURNAL_READS]);
    expect(document.more).toBe(`${PARKED_HOLDS_MAX_JOURNAL_READS - PARKED_HOLDS_MAX_ROWS} more not shown`);
    expect(document.unread).toBe('4 more not read, some may be parked');
  });

  it('shows a bounded number of waiting orders in a row', async () => {
    const [row] = (await status(setup({ waiting: PARKED_HOLDS_MAX_WAITING + 2 }).runtime)).document.parkedHolds;
    expect(row.waiting).toHaveLength(PARKED_HOLDS_MAX_WAITING);
    expect(row.waitingMore).toBe('2 more not shown');
  });

  it('asks the forge about 20 runs and lists the others as unknown', async () => {
    const { runtime, containsCommit } = setup({ runs: PARKED_HOLDS_MAX_LANDED_READS + 2 });
    const landed = (await status(runtime)).document.parkedHolds.map((row: { landed: string }) => row.landed);
    expect(PARKED_HOLDS_MAX_LANDED_READS).toBe(20);
    expect(containsCommit).toHaveBeenCalledTimes(20);
    expect(landed).toEqual([...Array(20).fill('yes'), 'unknown', 'unknown']);
  });

  it('exits 1 with unknown on an unreadable store, and 2 with another argument', async () => {
    const unreadable = await status(setup({ held: { outcome: 'unreadable' } }).runtime);
    expect(unreadable).toEqual({ code: 1, document: { outcome: 'unknown', reason: 'store-unreadable' } });
    expect((await status(setup().runtime, ['--live'])).code).toBe(2);
  });
});
