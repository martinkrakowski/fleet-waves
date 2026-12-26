/**
 * Unit tests for GCU3: the operator-opt-in orphan-worktree sweep
 * (`ReapOrphanWorktreesUseCase`). Fakes cover every class of the rule and
 * every fail-closed path: nothing is removed on an unreadable, malformed or
 * late answer, and the protected classes are never touched.
 */

import { describe, expect, it } from 'vitest';

import type {
  ArchiveWorktreeHeadRequest,
  InspectWorktreeForRemovalResult,
  ListedWorktree,
  RemoveOrphanWorktreeRequest,
  WorktreeRemovalFacts,
} from '../../ports/out/WorkspacePort.out-port.js';
import type { ReapOrphanWorktreesResult } from '../../ports/in/ReapOrphanWorktreesPort.in-port.js';
import {
  ReapOrphanWorktreesUseCase,
  type ReapOrphanWorktreesDependencies,
} from '../ReapOrphanWorktreesUseCase.use-case.js';

const NOW = '2026-11-30T00:00:00.000Z';
const OLD = '2026-10-01T00:00:00.000Z';
const CLONE = '/srv/clone';
const ROOT = '/srv/worktrees';
const HEAD = 'a'.repeat(40);
const RUN_LIVE = 'run-01JB000000000000000000000A';

type Facts = Partial<Omit<WorktreeRemovalFacts, 'status' | 'lastActivity'>> & {
  readonly status?: Partial<WorktreeRemovalFacts['status']>;
  readonly lastActivity?: WorktreeRemovalFacts['lastActivity'];
};

interface Scenario {
  readonly worktreeHostOf?: (hostName: string) => string | undefined;
  readonly worktrees?: readonly Partial<ListedWorktree>[];
  readonly entries?: readonly { readonly name: string; readonly kind: 'dir' | 'file' }[];
  readonly facts?: Readonly<Record<string, Facts>>;
  readonly archive?: (request: ArchiveWorktreeHeadRequest) => unknown;
  readonly remove?: (request: RemoveOrphanWorktreeRequest) => unknown;
  readonly runs?: unknown;
  readonly attempts?: unknown;
  /** Absent: no work-order repository is wired (every attempt owns its worktree). */
  readonly workOrders?: unknown;
  readonly reservations?: unknown;
  readonly profiles?: unknown;
  readonly listWorktrees?: () => Promise<unknown>;
  readonly listEntries?: () => Promise<unknown>;
  readonly inspect?: (path: string) => Promise<unknown>;
  readonly storeCallTimeoutMs?: number;
  readonly omit?: readonly string[];
}

interface Harness {
  readonly useCase: ReapOrphanWorktreesUseCase;
  readonly archiveCalls: ArchiveWorktreeHeadRequest[];
  readonly removeCalls: RemoveOrphanWorktreeRequest[];
  readonly inspectCalls: string[];
  readonly allCalls: () => number;
}

function wt(name: string, extra: Partial<ListedWorktree> = {}): Partial<ListedWorktree> {
  return { path: `${ROOT}/${name}`, head: HEAD, branch: `fleet/${name}`, locked: false, prunable: false, ...extra };
}

function factsFor(name: string, extra: Facts = {}): WorktreeRemovalFacts {
  return {
    path: `${ROOT}/${name}`,
    head: HEAD,
    branch: `fleet/${name}`,
    detached: false,
    headOnDefault: true,
    locked: false,
    inProgressOperations: [],
    sizeBytes: 1,
    lastActivity: { iso: OLD, unknown: false },
    ...extra,
    status: { tracked: 0, untracked: 0, unmerged: 0, ...(extra.status ?? {}) },
  } as WorktreeRemovalFacts;
}

function harness(scenario: Scenario = {}): Harness {
  const archiveCalls: ArchiveWorktreeHeadRequest[] = [];
  const removeCalls: RemoveOrphanWorktreeRequest[] = [];
  const inspectCalls: string[] = [];
  let calls = 0;
  const count = <T,>(value: T): T => {
    calls += 1;
    return value;
  };
  const worktrees = scenario.worktrees ?? [];
  const workspace = {
    listWorktrees: async () => {
      count(0);
      if (scenario.listWorktrees !== undefined) {
        return scenario.listWorktrees();
      }
      return { outcome: 'listed', worktrees: [{ path: CLONE, head: HEAD, branch: 'main', locked: false, prunable: false }, ...worktrees] };
    },
    listWorktreeRootEntries: async () => {
      count(0);
      if (scenario.listEntries !== undefined) {
        return scenario.listEntries();
      }
      return { outcome: 'listed', entries: scenario.entries ?? [] };
    },
    inspectWorktreeForRemoval: async (request: { readonly worktreePath: string }): Promise<unknown> => {
      count(0);
      inspectCalls.push(request.worktreePath);
      if (scenario.inspect !== undefined) {
        return scenario.inspect(request.worktreePath);
      }
      const name = request.worktreePath.slice(ROOT.length + 1);
      return { outcome: 'inspected', facts: factsFor(name, scenario.facts?.[name] ?? {}) } satisfies InspectWorktreeForRemovalResult;
    },
    archiveWorktreeHead: async (request: ArchiveWorktreeHeadRequest): Promise<unknown> => {
      count(0);
      archiveCalls.push(request);
      return scenario.archive !== undefined ? scenario.archive(request) : { outcome: 'published' };
    },
    removeOrphanWorktree: async (request: RemoveOrphanWorktreeRequest): Promise<unknown> => {
      count(0);
      removeCalls.push(request);
      return scenario.remove !== undefined ? scenario.remove(request) : { outcome: 'removed', branchTip: HEAD };
    },
  };
  for (const key of scenario.omit ?? []) {
    delete (workspace as Record<string, unknown>)[key];
  }
  const deps = {
    runRepo: { list: async () => count(scenario.runs ?? []) },
    runJournal: {
      listForRun: async () => [],
      listForRuns: async (ids: readonly string[]) => new Map(ids.map((id) => [id, []])),
    },
    attemptRepo: { listAllAttempts: async () => count(scenario.attempts ?? []) },
    ...(scenario.workOrders === undefined ? {} : { workOrderRepo: { listWorkOrdersByProject: async () => count(scenario.workOrders) } }),
    executionJournal: { listActiveReservations: async () => count(scenario.reservations ?? []) },
    profileRead: {
      readProjectProfile: async () => null,
      listActiveProfiles: async () =>
        scenario.profiles ?? [
          {
            projectId: 'p1',
            status: 'active',
            repository: 'r',
            clones: { 'lane-host': { path: CLONE, worktreeRoot: ROOT } },
            gateProcedures: [],
            revision: 1,
          },
        ],
    },
    workspace,
    now: () => NOW,
    ...(scenario.worktreeHostOf === undefined ? {} : { worktreeHostOf: scenario.worktreeHostOf }),
    ...(scenario.storeCallTimeoutMs === undefined ? {} : { storeCallTimeoutMs: scenario.storeCallTimeoutMs }),
  } as unknown as ReapOrphanWorktreesDependencies;
  return { useCase: new ReapOrphanWorktreesUseCase(deps), archiveCalls, removeCalls, inspectCalls, allCalls: () => calls };
}

function completed(result: ReapOrphanWorktreesResult) {
  if (result.outcome !== 'completed') {
    throw new Error(`expected completed, got ${JSON.stringify(result)}`);
  }
  return result;
}

describe('ReapOrphanWorktreesUseCase', () => {
  it('dry run lists wouldRemove paths and calls neither writeRef true nor removeOrphanWorktree', async () => {
    const h = harness({ worktrees: [wt('xa1111'), wt('xb2222')] });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: true }));
    expect([...result.wouldRemove].sort()).toEqual([`${ROOT}/xa1111`, `${ROOT}/xb2222`]);
    expect(result.removedPaths).toEqual([]);
    expect(result.counts.eligible).toBe(2);
    expect(h.removeCalls).toEqual([]);
    expect(h.archiveCalls.every((call) => call.writeRef === false)).toBe(true);
  });

  it('a dry run lists unpublished work as eligible but writes no archive ref', async () => {
    const h = harness({ worktrees: [wt('xa1111')], archive: () => ({ outcome: 'unpublished' }) });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: true }));
    expect(result.wouldRemove).toEqual([`${ROOT}/xa1111`]);
    expect(h.archiveCalls[0]?.writeRef).toBe(false);
    expect(h.removeCalls).toEqual([]);
  });

  it('--apply removes only clean, attached, unlocked, idle, unowned worktrees whose head is published, patch-equivalent or archived', async () => {
    const h = harness({
      worktrees: [wt('published1'), wt('patcheq1'), wt('archived1'), wt('unpublished1'), wt('archunknown1')],
      archive: (request) => {
        if (request.runId.includes('patcheq1')) {
          return { outcome: 'patch-equivalent' };
        }
        if (request.runId.includes('archived1')) {
          return { outcome: 'archived', ref: 'refs/archive/orphan-archived1' };
        }
        if (request.runId.includes('unpublished1')) {
          return { outcome: 'unpublished' };
        }
        if (request.runId.includes('archunknown1')) {
          return { outcome: 'unknown', reason: 'x' };
        }
        return { outcome: 'published' };
      },
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect([...result.removedPaths].sort()).toEqual([`${ROOT}/archived1`, `${ROOT}/published1`]);
    // patch-equivalent leaves no archive ref, so it is not removed; unpublished cannot happen on a live run.
    expect(result.counts).toMatchObject({ removed: 2, refused: 2, unknown: 1 });
    expect(h.archiveCalls.every((call) => call.writeRef === true && call.defaultRef === 'refs/remotes/origin/main')).toBe(true);
    expect(h.removeCalls.map((call) => call.worktreePath).sort()).toEqual(result.removedPaths.slice().sort());
    expect(h.removeCalls[0]).toMatchObject({ repositoryRoot: CLONE, worktreeRoot: ROOT, expectedHead: HEAD, expectedLastActivityIso: OLD });
  });

  it('an archived answer without a ref read back is never removed', async () => {
    const h = harness({ worktrees: [wt('xa1111')], archive: () => ({ outcome: 'archived' }) });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(result.removedPaths).toEqual([]);
    expect(h.removeCalls).toEqual([]);
    expect(result.counts.unknown).toBe(1);
  });

  it('never touches any helper prefix, and never inspects them', async () => {
    const names = [
      'brief-main', 'brief-main-2', 'hand-fix', 'salv1', 'salvage-x', 'review-luna-1', 'h0-a', 'h9-b', 'h14-async',
      'doc-dx', 'pf1', 'aa-gate', 'rem-gate', 'inv7', 'gcu1',
    ];
    const h = harness({ worktrees: names.map((name) => wt(name)) });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(result.counts.helperPrefixed).toBe(names.length);
    expect(result.counts.registered).toBe(names.length);
    expect(h.inspectCalls).toEqual([]);
    expect(h.removeCalls).toEqual([]);
  });

  it('never touches detached-HEAD worktrees', async () => {
    const h = harness({
      worktrees: [wt('listed-detached', { branch: null }), wt('facts-detached')],
      facts: { 'facts-detached': { detached: true, branch: null } },
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(result.counts.detachedHead).toBe(2);
    expect(result.removedPaths).toEqual([]);
    expect(h.removeCalls).toEqual([]);
  });

  it('unregistered dirs and non-dir files are report-only', async () => {
    const h = harness({
      worktrees: [wt('xa1111')],
      entries: [
        { name: 'xa1111', kind: 'dir' },
        { name: 'stray-dir', kind: 'dir' },
        { name: 'another-dir', kind: 'dir' },
        { name: 'x.patch', kind: 'file' },
      ],
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(result.counts).toMatchObject({ unregisteredDirs: 2, nonDirFiles: 1, removed: 1 });
    expect(h.removeCalls.map((call) => call.worktreePath)).toEqual([`${ROOT}/xa1111`]);
  });

  it('never touches a worktree a live run, an unfinished attempt, a finished attempt of a live run, or a held reservation names', async () => {
    const h = harness({
      worktrees: [wt('livepath1'), wt(RUN_LIVE), wt('runattempt1'), wt('reserved1'), wt('finished1')],
      runs: [{ runId: RUN_LIVE, attemptIds: ['att-live'], branchName: `fleet/${RUN_LIVE}` }],
      attempts: [
        { id: 'att-unfinished', state: 'running', worktreePath: `${ROOT}/livepath1` },
        { id: 'att-live', state: 'collected', worktreePath: `${ROOT}/runattempt1` },
        { id: 'att-done', state: 'collected', worktreePath: `${ROOT}/finished1` },
      ],
      reservations: [{ attemptId: 'x', worktreePath: `${ROOT}/reserved1` }, { attemptId: 'y', worktreePath: null }],
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    // A finished (even uncollected) attempt's worktree belongs to the run GC, never to this sweep.
    expect(result.counts.liveReferenced).toBe(5);
    expect(result.removedPaths).toEqual([]);
    expect(h.removeCalls).toEqual([]);
  });

  it('GCU4: a released attempt of a merged or stopped work order owns nothing; any other work order, or none known, still does', async () => {
    const h = harness({
      worktrees: [wt('stopped1'), wt('merged1'), wt('approved1'), wt('running1'), wt('unknownwo1'), wt('cancelledstopped1')],
      attempts: [
        { id: 'a1', state: 'collected', workOrderId: 'wo-stopped', worktreePath: `${ROOT}/stopped1` },
        { id: 'a2', state: 'collected', workOrderId: 'wo-merged', worktreePath: `${ROOT}/merged1` },
        { id: 'a3', state: 'collected', workOrderId: 'wo-approved', worktreePath: `${ROOT}/approved1` },
        { id: 'a4', state: 'running', workOrderId: 'wo-stopped', worktreePath: `${ROOT}/running1` },
        { id: 'a5', state: 'collected', workOrderId: 'wo-missing', worktreePath: `${ROOT}/unknownwo1` },
        { id: 'a6', state: 'cancelled', workOrderId: 'wo-stopped', worktreePath: `${ROOT}/cancelledstopped1` },
      ],
      workOrders: [
        { id: 'wo-stopped', state: 'stopped' },
        { id: 'wo-merged', state: 'merged' },
        { id: 'wo-approved', state: 'approved' },
      ],
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: true }));
    expect(result.counts.liveReferenced).toBe(3);
    expect([...result.wouldRemove].sort()).toEqual([`${ROOT}/cancelledstopped1`, `${ROOT}/merged1`, `${ROOT}/stopped1`]);
  });

  it('GCU4: an ended (uncollected) attempt still owns its worktree; so does any attempt a run lists, whatever the branch', async () => {
    const h = harness({
      worktrees: [wt('endedwt1'), wt('hashname1', { branch: 'fleet/other' })],
      runs: [{ runId: RUN_LIVE, attemptIds: ['a2'], branchName: 'fleet/not-this-one' }],
      attempts: [
        { id: 'a1', state: 'ended', workOrderId: 'wo-stopped', worktreePath: `${ROOT}/endedwt1` },
        { id: 'a2', state: 'collected', workOrderId: 'wo-stopped', worktreePath: `${ROOT}/hashname1` },
      ],
      workOrders: [{ id: 'wo-stopped', state: 'stopped' }],
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: true }));
    expect(result.counts.liveReferenced).toBe(2);
    expect(result.wouldRemove).toEqual([]);
  });

  it('GCU4: never touches a helper/* branch under any directory name, nor a worktree with a live process inside', async () => {
    const h = harness({
      worktrees: [wt('plainname1', { branch: 'helper/fix-it' }), wt('facthelper1'), wt('procyes1'), wt('procnull1'), wt('procno1')],
      facts: {
        facthelper1: { branch: 'helper/late' },
        procyes1: { processInside: true },
        procnull1: { processInside: null },
        procno1: { processInside: false },
      },
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(h.removeCalls.map((call) => call.worktreePath)).toEqual([`${ROOT}/procno1`]);
    expect(result.counts.helperPrefixed).toBe(2);
    expect(result.counts.dirtyOrBusy).toBe(2);
  });

  it('GCU4: hostNames limits the scan to those hosts clones', async () => {
    let listed = 0;
    const two = [
      { projectId: 'p1', status: 'active', repository: 'r', clones: { solstice: { path: CLONE, worktreeRoot: ROOT }, midnight: { path: '/m/clone', worktreeRoot: '/m/wt' } }, gateProcedures: [], revision: 1 },
    ];
    const all = harness({ profiles: two, listWorktrees: async () => { listed += 1; return { outcome: 'listed', worktrees: [] }; } });
    completed(await all.useCase.reapOrphanWorktrees({ dryRun: true }));
    expect(listed).toBe(2);
    listed = 0;
    const only = harness({ profiles: two, listWorktrees: async () => { listed += 1; return { outcome: 'listed', worktrees: [] }; } });
    const result = completed(await only.useCase.reapOrphanWorktrees({ dryRun: true, hostNames: ['solstice'] }));
    expect(listed).toBe(1);
    expect(result.counts.clones).toBe(1);
    expect(await only.useCase.reapOrphanWorktrees({ dryRun: true, hostNames: [1] as never })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('GCU4: a worktree a run still names stays owned even when its attempts are released against a stopped work order', async () => {
    const h = harness({
      worktrees: [wt(RUN_LIVE)],
      runs: [{ runId: RUN_LIVE, attemptIds: ['a1'], branchName: `fleet/${RUN_LIVE}` }],
      attempts: [{ id: 'a1', state: 'collected', workOrderId: 'wo-stopped', worktreePath: `${ROOT}/${RUN_LIVE}` }],
      workOrders: [{ id: 'wo-stopped', state: 'stopped' }],
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: true }));
    expect(result.counts.liveReferenced).toBe(1);
    expect(result.wouldRemove).toEqual([]);
  });

  it('GCU4: an unreadable work-order list fails closed with nothing inspected', async () => {
    const h = harness({ worktrees: [wt('x1')], workOrders: 'not-an-array' });
    const result = await h.useCase.reapOrphanWorktrees({ dryRun: false });
    expect(result.outcome).toBe('unknown');
    expect(h.removeCalls).toEqual([]);
  });

  it('never touches dirty, untracked, locked, busy or recently active worktrees', async () => {
    const h = harness({
      worktrees: [wt('dirty1'), wt('untracked1'), wt('unmerged1'), wt('lockedlisted1', { locked: true }), wt('lockedfact1'), wt('busy1'), wt('recent1'), wt('unknownact1'), wt('noact1')],
      facts: {
        dirty1: { status: { tracked: 1 } },
        untracked1: { status: { untracked: 2 } },
        unmerged1: { status: { unmerged: 1 } },
        lockedfact1: { locked: true },
        busy1: { inProgressOperations: ['MERGE_HEAD'] },
        recent1: { lastActivity: { iso: '2026-11-29T00:00:00.000Z', unknown: false } },
        unknownact1: { lastActivity: { iso: OLD, unknown: true } },
        noact1: { lastActivity: { iso: null, unknown: false } },
      },
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(result.counts).toMatchObject({ dirtyOrBusy: 6, recentOrActive: 3, removed: 0 });
    expect(h.removeCalls).toEqual([]);
  });

  it('honours retentionHours and maxRemovals, and a registered worktree whose directory is gone is only counted', async () => {
    const h = harness({
      worktrees: [wt('xa1111'), wt('xb2222'), wt('xc3333'), wt('gone1', { prunable: true })],
      facts: { xa1111: { lastActivity: { iso: '2026-11-29T00:00:00.000Z', unknown: false } } },
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false, retentionHours: 24 * 7, maxRemovals: 1 }));
    expect(result.counts).toMatchObject({ removed: 1, recentOrActive: 1, prunable: 1 });
    expect(result.capped).toBe(true);
    const longer = completed(await harness({ worktrees: [wt('xa1111')] }).useCase.reapOrphanWorktrees({ dryRun: true, retentionHours: 8760 }));
    expect(longer.counts.recentOrActive).toBe(1);
  });

  it('ignores the main checkout and worktrees outside the root or below a direct child', async () => {
    const h = harness({
      worktrees: [wt('xa1111'), { path: '/elsewhere/other', head: HEAD, branch: 'x', locked: false, prunable: false }, { path: `${ROOT}/a/b`, head: HEAD, branch: 'y', locked: false, prunable: false }],
    });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: true }));
    expect(result.counts.registered).toBe(1);
  });

  it('stops cleanly and sets capped when deadlineAtMs or maxRemovals is exhausted', async () => {
    const worktrees = ['xa1111', 'xb2222', 'xc3333', 'xd4444', 'xe5555'].map((name) => wt(name));
    const past = harness({ worktrees });
    const expired = completed(await past.useCase.reapOrphanWorktrees({ dryRun: false, deadlineAtMs: Date.now() - 1 }));
    expect(expired).toMatchObject({ capped: true, removedPaths: [] });
    expect(past.removeCalls).toEqual([]);
    const bounded = harness({ worktrees });
    const some = completed(await bounded.useCase.reapOrphanWorktrees({ dryRun: false, maxRemovals: 2 }));
    expect(some.capped).toBe(true);
    expect(some.removedPaths).toHaveLength(2);
  });

  it('re-reads the live set before each removal and keeps a worktree a reservation started naming meanwhile', async () => {
    let reservationReads = 0;
    const h = harness({ worktrees: [wt('xa1111'), wt('xb2222')] });
    const deps = (h.useCase as unknown as { deps: { executionJournal: { listActiveReservations: () => Promise<unknown> } } }).deps;
    deps.executionJournal.listActiveReservations = async () => {
      reservationReads += 1;
      return reservationReads >= 2 ? [{ attemptId: 'late', worktreePath: `${ROOT}/xa1111` }] : [];
    };
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(result.removedPaths).toEqual([`${ROOT}/xb2222`]);
    expect(result.counts.liveReferenced).toBe(1);
    // An unreadable re-read removes nothing for that worktree.
    const broken = harness({ worktrees: [wt('xa1111')] });
    let reads = 0;
    (broken.useCase as unknown as { deps: { runRepo: { list: () => Promise<unknown> } } }).deps.runRepo.list = async () => {
      reads += 1;
      return reads >= 2 ? 'nope' : [];
    };
    const unreadable = completed(await broken.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(unreadable.counts).toMatchObject({ unknown: 1, removed: 0 });
    expect(broken.removeCalls).toEqual([]);
  });

  it('keeps a worktree whose branch a live run names, at the re-read too, and starts no removal after the deadline passed during the archive', async () => {
    const branchRun = { runId: RUN_LIVE, attemptIds: [], branchName: 'fleet/some-branch' };
    const byBranch = harness({ worktrees: [wt('xa1111', { branch: 'fleet/some-branch' })], runs: [branchRun] });
    expect(completed(await byBranch.useCase.reapOrphanWorktrees({ dryRun: false })).counts).toMatchObject({ liveReferenced: 1, removed: 0 });
    let reads = 0;
    const late = harness({ worktrees: [wt('xa1111', { branch: 'fleet/late-branch' })] });
    (late.useCase as unknown as { deps: { runRepo: { list: () => Promise<unknown> } } }).deps.runRepo.list = async () => {
      reads += 1;
      return reads >= 2 ? [{ runId: RUN_LIVE, attemptIds: [], branchName: 'fleet/late-branch' }] : [];
    };
    expect(completed(await late.useCase.reapOrphanWorktrees({ dryRun: false })).counts).toMatchObject({ liveReferenced: 1, removed: 0 });
    expect(late.removeCalls).toEqual([]);
    const slowArchive = harness({
      worktrees: [wt('xa1111')],
      archive: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { outcome: 'published' };
      },
    });
    const result = completed(await slowArchive.useCase.reapOrphanWorktrees({ dryRun: false, deadlineAtMs: Date.now() + 15 }));
    expect(result).toMatchObject({ capped: true, removedPaths: [] });
    expect(slowArchive.removeCalls).toEqual([]);
  });

  it('routes every workspace call through the host block the composition resolves', async () => {
    const h = harness({ worktrees: [wt('xa1111')] });
    const blocks: unknown[] = [];
    const deps = (h.useCase as unknown as { deps: Record<string, unknown> }).deps;
    deps['recordedHostFor'] = (hostName: string) => ({ kind: 'opencode', remotePort: 4166, host: 'sol', hostName, agent: null, model: null, variant: null });
    for (const method of ['listWorktrees', 'listWorktreeRootEntries', 'inspectWorktreeForRemoval', 'archiveWorktreeHead', 'removeOrphanWorktree']) {
      const workspace = deps['workspace'] as Record<string, (request: { recordedHost: unknown }) => Promise<unknown>>;
      const original = workspace[method]!;
      workspace[method] = async (request) => {
        blocks.push(request.recordedHost);
        return original(request);
      };
    }
    completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(blocks).toHaveLength(5);
    expect(blocks.every((block) => (block as { host: string; remotePort: number }).host === 'sol' && (block as { remotePort: number }).remotePort === 4166)).toBe(true);
  });

  it('an already expired deadline makes no outbound call at all', async () => {
    const h = harness({ worktrees: [wt('xa1111')] });
    const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false, deadlineAtMs: Date.now() - 1 }));
    expect(result.capped).toBe(true);
    expect(h.allCalls()).toBe(0);
  });

  it('refuses null, primitive, and throwing-getter requests without calling any port', async () => {
    const h = harness({ worktrees: [wt('xa1111')] });
    const throwing = {
      get dryRun(): boolean {
        throw new Error('boom');
      },
    };
    for (const request of [null, undefined, 'x', 7, [], throwing]) {
      expect(await h.useCase.reapOrphanWorktrees(request as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(h.allCalls()).toBe(0);
  });

  it('refuses out-of-bounds retentionHours, maxRemovals, or malformed nowIso', async () => {
    const h = harness({ worktrees: [wt('xa1111')] });
    const bad = [
      { dryRun: 'yes' },
      { dryRun: true, retentionHours: 0 },
      { dryRun: true, retentionHours: 8761 },
      { dryRun: true, retentionHours: 1.5 },
      { dryRun: true, maxRemovals: 0 },
      { dryRun: true, maxRemovals: 1001 },
      { dryRun: true, deadlineAtMs: Number.NaN },
      { dryRun: true, nowIso: 'tomorrow' },
      { dryRun: true, renew: 'yes' },
    ];
    for (const request of bad) {
      expect(await h.useCase.reapOrphanWorktrees(request as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(h.allCalls()).toBe(0);
  });

  it('returns unknown not-configured when required optional port methods are missing', async () => {
    for (const omit of ['listWorktrees', 'listWorktreeRootEntries', 'inspectWorktreeForRemoval', 'archiveWorktreeHead', 'removeOrphanWorktree']) {
      const h = harness({ worktrees: [wt('xa1111')], omit: [omit] });
      const apply = await h.useCase.reapOrphanWorktrees({ dryRun: false });
      expect(apply).toEqual({ outcome: 'unknown', reason: 'not-configured', removedPaths: [] });
      expect(h.removeCalls).toEqual([]);
      if (omit === 'removeOrphanWorktree') {
        completed(await h.useCase.reapOrphanWorktrees({ dryRun: true }));
      }
    }
    const noProfiles = new ReapOrphanWorktreesUseCase({
      runRepo: { list: async () => [] },
      runJournal: { listForRun: async () => [] },
      attemptRepo: { listAllAttempts: async () => [] },
      executionJournal: { listActiveReservations: async () => [] },
    } as unknown as ReapOrphanWorktreesDependencies);
    expect(await noProfiles.reapOrphanWorktrees({ dryRun: true })).toEqual({ outcome: 'unknown', reason: 'not-configured', removedPaths: [] });
  });

  it('fails closed when any repository or workspace list returns non-array', async () => {
    const cases: readonly [Scenario, string][] = [
      [{ runs: { not: 'an array' } }, 'store-unreadable'],
      [{ attempts: 'nope' }, 'store-unreadable'],
      [{ reservations: 'nope' }, 'store-unreadable'],
      [{ profiles: {} }, 'store-unreadable'],
      [{ listWorktrees: async () => ({ outcome: 'listed', worktrees: 'x' }) }, 'listing-unreadable'],
      [{ listEntries: async () => ({ outcome: 'listed', entries: {} }) }, 'listing-unreadable'],
      [{ listWorktrees: async () => ({ outcome: 'unknown', reason: 'x' }) }, 'listing-unreadable'],
    ];
    for (const [scenario, reason] of cases) {
      const h = harness({ worktrees: [wt('xa1111')], ...scenario });
      const result = await h.useCase.reapOrphanWorktrees({ dryRun: false });
      expect(result).toEqual({ outcome: 'unknown', reason, removedPaths: [] });
      expect(h.removeCalls).toEqual([]);
      expect(h.archiveCalls).toEqual([]);
    }
  });

  it('fails closed on malformed store or worktree records', async () => {
    const cases: readonly Scenario[] = [
      { runs: [null] },
      { runs: [{ runId: 'bad', attemptIds: [] }] },
      { attempts: [{ id: 'a', state: 'running' }] },
      { attempts: [null] },
      { reservations: [{ worktreePath: 7 }] },
      { profiles: [{ projectId: 'p', status: 'active', clones: { h: { path: 'relative', worktreeRoot: ROOT } } }] },
      { profiles: [null] },
    ];
    for (const scenario of cases) {
      const h = harness({ worktrees: [wt('xa1111')], ...scenario });
      expect(await h.useCase.reapOrphanWorktrees({ dryRun: false })).toEqual({ outcome: 'unknown', reason: 'record-malformed', removedPaths: [] });
      expect(h.removeCalls).toEqual([]);
    }
    const listing = harness({ listWorktrees: async () => ({ outcome: 'listed', worktrees: [{ path: `${ROOT}/x`, head: null, branch: 7, locked: false, prunable: false }] }) });
    expect(await listing.useCase.reapOrphanWorktrees({ dryRun: false })).toEqual({ outcome: 'unknown', reason: 'record-malformed', removedPaths: [] });
    const unreadable = harness({
      worktrees: [wt('xa1111'), wt('xb2222')],
      inspect: async (path) => (path.endsWith('xa1111') ? { outcome: 'inspected', facts: { head: 'nothex' } } : { outcome: 'unknown', reason: 'x' }),
    });
    const result = completed(await unreadable.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(result.counts).toMatchObject({ unknown: 2, removed: 0 });
    expect(unreadable.removeCalls).toEqual([]);
  });

  it('fails closed when a store or workspace call times out', async () => {
    const never = (): Promise<unknown> => new Promise(() => undefined);
    const store = harness({ worktrees: [wt('xa1111')], storeCallTimeoutMs: 5, listWorktrees: never });
    expect(await store.useCase.reapOrphanWorktrees({ dryRun: false })).toEqual({ outcome: 'unknown', reason: 'timeout', removedPaths: [] });
    const inspect = harness({ worktrees: [wt('xa1111')], storeCallTimeoutMs: 5, inspect: never });
    const inspected = completed(await inspect.useCase.reapOrphanWorktrees({ dryRun: false }));
    expect(inspected.counts).toMatchObject({ unknown: 1, removed: 0 });
    const archive = harness({ worktrees: [wt('xa1111')], storeCallTimeoutMs: 5, archive: never });
    expect(completed(await archive.useCase.reapOrphanWorktrees({ dryRun: false })).counts).toMatchObject({ unknown: 1, removed: 0 });
    expect(archive.removeCalls).toEqual([]);
    // A removal that never answered may still be running: the pass stops and starts nothing further.
    const remove = harness({ worktrees: [wt('xa1111'), wt('xb2222')], storeCallTimeoutMs: 5, remove: never });
    expect(await remove.useCase.reapOrphanWorktrees({ dryRun: false })).toEqual({ outcome: 'unknown', reason: 'removal-timeout', removedPaths: [] });
    expect(remove.removeCalls).toHaveLength(1);
  });

  it('fails closed on failed, empty, or unparseable workspace commands', async () => {
    for (const remove of [
      () => ({ outcome: 'unknown', reason: 'x' }),
      () => ({ outcome: 'partial', detail: 'directory-present' }),
      () => ({ outcome: 'refused', reason: 'dirty' }),
      () => null,
      () => 'removed',
    ] as const) {
      const h = harness({ worktrees: [wt('xa1111')], remove: remove as never });
      const result = completed(await h.useCase.reapOrphanWorktrees({ dryRun: false }));
      expect(result.removedPaths).toEqual([]);
      expect(result.counts.removed).toBe(0);
      expect(result.counts.refused + result.counts.unknown).toBe(1);
    }
    const threw = harness({ worktrees: [wt('xa1111')], remove: async () => { throw new Error('ssh'); } });
    expect(completed(await threw.useCase.reapOrphanWorktrees({ dryRun: false })).counts.unknown).toBe(1);
  });

  it('stops removing when GC lease renewal returns false', async () => {
    const worktrees = [wt('xa1111'), wt('xb2222'), wt('xc3333')];
    let renewals = 0;
    const h = harness({ worktrees });
    const result = await h.useCase.reapOrphanWorktrees({
      dryRun: false,
      renew: async () => {
        renewals += 1;
        return renewals < 2;
      },
    });
    expect(result).toEqual({ outcome: 'unknown', reason: 'lease-lost', removedPaths: [`${ROOT}/xa1111`] });
    expect(h.removeCalls).toHaveLength(1);
    const throwing = harness({ worktrees });
    expect(await throwing.useCase.reapOrphanWorktrees({ dryRun: false, renew: async () => { throw new Error('x'); } })).toMatchObject({ outcome: 'unknown', reason: 'lease-lost' });
    expect(throwing.removeCalls).toEqual([]);
  });
});

describe('ReapOrphanWorktreesUseCase with a homed host', () => {
  const homed = (name: string): string | undefined => (name === 'agy-host' ? 'lane-host' : undefined);
  const home = { path: CLONE, worktreeRoot: ROOT };
  const sweep = (clones: Record<string, unknown>, hostNames?: readonly string[]) => {
    const h = harness({
      worktrees: [wt('xa1111')],
      worktreeHostOf: homed,
      profiles: [{ projectId: 'p1', status: 'active', repository: 'r', clones, gateProcedures: [], revision: 1 }],
    });
    return { h, result: h.useCase.reapOrphanWorktrees({ dryRun: false, ...(hostNames === undefined ? {} : { hostNames }) }) };
  };

  it('scans a clone listed with the same path and root once, under the worktree host', async () => {
    const { h, result } = sweep({ 'agy-host': home, 'lane-host': home });
    const done = completed(await result);
    expect(done.counts.clones).toBe(1);
    expect(done.counts.hostsFailed).toBeUndefined();
    expect(h.removeCalls).toHaveLength(1);
  });

  it.each([
    ['a different path', { 'lane-host': home, 'agy-host': { path: '/srv/elsewhere', worktreeRoot: ROOT } }],
    ['a different root', { 'lane-host': home, 'agy-host': { path: CLONE, worktreeRoot: '/srv/elsewhere' } }],
    ['no worktree-host entry', { 'agy-host': home }],
  ])('counts a homed entry with %s as failed and scans nothing under its name', async (_what, clones) => {
    const { h, result } = sweep(clones, ['agy-host']);
    const done = completed(await result);
    expect(done.counts).toMatchObject({ clones: 0, hostsFailed: 1 });
    expect(h.removeCalls).toEqual([]);
    expect(h.inspectCalls).toEqual([]);
  });

  it('a sweep limited to the homed host removes nothing', async () => {
    const { h, result } = sweep({ 'lane-host': home, 'agy-host': home }, ['agy-host']);
    const done = completed(await result);
    expect(done.counts.clones).toBe(0);
    expect(done.counts.hostsFailed).toBeUndefined();
    expect(h.removeCalls).toEqual([]);
  });
});
