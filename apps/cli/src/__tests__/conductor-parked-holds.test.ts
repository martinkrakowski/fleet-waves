// `conductor status --parked-holds`: what is named, what stays unknown, and when a close command is given.
import { describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { PARKED_HOLDS_MAX_LANDED_READS } from '../conductor-parked-holds.js';
import type { CliIo } from '../index.js';

const NOW = '2026-01-01T12:00:00.000Z';
const RUN = `run-${'1'.padStart(26, '0')}`;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MAIN = 'c'.repeat(40);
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
}

function setup(over: Setup = {}) {
  const order = (id: string, prerequisiteWorkOrderIds: string[] = []) => ({
    id, state: 'approved', repository: 'https://github.com/o/r.git', baseBranch: 'main', baseCommit: BASE,
    ownedPaths: ['src/a.ts'], prerequisiteWorkOrderIds, createdAtIso: '2026-01-01T11:00:00.000Z',
  });
  const waiting = { stage: 'held', workOrderId: 'wo-b', blockerKind: 'active-work-order', blockerId: 'wo-a', heldAtIso: '2026-01-01T11:30:00.000Z', request: { ownedPaths: ['src/a.ts'] } };
  const containsCommit = vi.fn(async () => over.contains ?? { outcome: 'answered', contains: true });
  const listForRuns = vi.fn(async (ids: readonly string[]) => new Map(ids.map((runId) => [runId, [
    { version: 1, entryId: 'e1', runId, kind: 'conduct', key: null, state: 'parked', recordedAtIso: '2026-01-01T10:00:00.000Z' },
  ]])));
  const runtime = {
    execution: {
      workOrderRepository: { listWorkOrdersByProject: async () => [order('wo-a'), ...(over.dependent ? [order('wo-c', ['wo-a'])] : [])] },
      heldWorkOrderRepository: { listHeldWorkOrders: async () => over.held ?? { outcome: 'ok', records: [waiting] } },
      executionJournal: { listActiveReservations: async () => [] },
      attemptRepository: { findAttemptById: async () => ({ worktreePath: '/w', baseCommit: BASE, artifacts: over.artifacts ?? { headCommit: HEAD, commitsSinceBase: [HEAD] } }) },
      forgeRead: {
        readBaseBranchCiState: async () => over.base ?? { outcome: 'found', baseBranch: 'main', headSha: MAIN },
        containsCommit,
        listMergedPullRequestsSince: async () => over.listed ?? { outcome: 'listed', pullRequests: [{ number: 7, headRef: 'x', headRefOid: HEAD, baseRefName: 'main', ...over.pullRequest }] },
        readPullRequestChangedFiles: async () => over.files ?? { outcome: 'found', files: ['src/a.ts'] },
      },
      workspace: { inspectWorktree: async () => ({ checkedOutCommit: HEAD, uncommittedPaths: [], untrackedPaths: [], ...over.worktree }) },
    },
    conductor: {
      laneRunRepository: { list: async () => Array.from({ length: over.runs ?? 1 }, (_, index) => ({
          runId: `run-${String(index + 1).padStart(26, '0')}`, workOrderId: 'wo-a', attemptIds: ['attempt-0', 'attempt-1'], parked: { reason: 'gate-unrelated' },
        })) },
      laneRunJournal: { listForRuns },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, containsCommit };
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
    ['no', 'the branch has a commit made after the collection', { worktree: { checkedOutCommit: MAIN } }],
    ['no', 'the worktree has an uncommitted edit', { worktree: { uncommittedPaths: ['src/a.ts'] } }],
    ['no', 'the worktree has a new file', { worktree: { untrackedPaths: ['src/b.ts'] } }],
    ['unknown', 'the run made no commit', { artifacts: { headCommit: HEAD, commitsSinceBase: [] } }],
  ])('says landed %s, and gives no close command, when %s', async (landed, _name, over) => {
    const { document } = await status(setup({ dependent: true, ...over }).runtime);
    expect(document.parkedHolds[0]).toMatchObject({ runId: RUN, landed });
    expect(Object.keys(document.parkedHolds[0]).filter((key) => key.startsWith('close'))).toEqual([]);
  });

  it.each(['containsCommit', 'readBaseBranchCiState', 'listMergedPullRequestsSince', 'readPullRequestChangedFiles'])(
    'still lists the run, as unknown, when the forge throws in %s',
    async (method) => {
      const { runtime } = setup();
      Object.assign(runtime.execution.forgeRead, { [method]: async () => { throw new Error('offline'); } });
      expect(await status(runtime)).toEqual({ code: 0, document: { outcome: 'listed', parkedHolds: [{ ...ROW, landed: 'unknown' }] } });
    },
  );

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
