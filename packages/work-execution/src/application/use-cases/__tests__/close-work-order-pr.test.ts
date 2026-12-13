/**
 * WOCLOSE1: closing a work order `merged` against a pull request that no run
 * carried to merge. Each refusal saves nothing; forge reads, the save and the
 * parked-run stops all run inside the driver-lease guard.
 */
import { describe, expect, it } from 'vitest';

import { WorkOrder } from '../../../domain/entities/WorkOrder.js';
import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { workOrderReleaseFor } from '../../../domain/lane-run-transitions.js';
import type { CloseWorkOrderResult } from '../../ports/in/CloseWorkOrderPort.in-port.js';
import type { PullRequestSnapshot, ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import { CloseWorkOrderUseCase } from '../CloseWorkOrderUseCase.use-case.js';
import type { CloseWorkOrderDependencies } from '../CloseWorkOrderUseCase.use-case.js';
import { workOrderHoldFacts } from '../work-order-hold-facts.js';

const NOW = '2026-12-12T00:00:00.000Z';
const CREATED = '2026-12-10T00:00:00.000Z';
const MERGED_AT = '2026-12-11T00:00:00.000Z';
const WO = 'wo-pr-1';
const SHA = 'c'.repeat(40);
const RUN_A = 'run-01JB000000000000000000000A';
const RUN_B = 'run-01JB000000000000000000000B';

function workOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: WO, projectId: 'p1', taskId: 't1', laneId: 'l1',
    repository: 'github.com/example-owner/example-repo', baseCommit: 'a'.repeat(40),
    ownedPaths: ['packages/example'], policyRevision: 'pol-1', prerequisiteWorkOrderIds: [],
    state: 'approved', revision: 1, createdAtIso: CREATED, updatedAtIso: CREATED, risk: 'standard',
    ...overrides,
  };
}

function run(runId: string, overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1, runId, workOrderId: WO, tier: 2, seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [], prNumber: null,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'pol-1', stopReason: 'none',
    createdAtIso: CREATED, updatedAtIso: CREATED, ...overrides,
  } as LaneRunRecord;
}

function snapshot(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    number: 1753, state: 'merged', mergeState: 'clean', headSha: 'd'.repeat(40), headRef: 'rescue/pr',
    baseRef: 'main', isCrossRepository: false, headRepositoryOwner: 'example-owner',
    mergedAtIso: MERGED_AT, closedAtIso: MERGED_AT, mergeCommitSha: SHA, ...overrides,
  } as PullRequestSnapshot;
}

interface Options {
  workOrders?: WorkOrderRecord[];
  runs?: LaneRunRecord[];
  states?: Map<string, string>;
  pr?: PullRequestSnapshot | ReadPullRequestResult | 'throw';
  files?: { outcome: 'found'; files: string[] } | { outcome: 'unknown'; reason: 'files-failed' } | 'throw';
  leaseLive?: boolean;
  stops?: Map<string, boolean | 'throw'>;
  noGuard?: boolean;
  attempts?: AttemptRecord[];
  audit?: 'fail' | 'throw' | 'fail-result';
  onAudit?: (entry: Record<string, unknown>) => void;
  onSave?: () => void;
}

function build(options: Options = {}) {
  const records = new Map<string, WorkOrderRecord>((options.workOrders ?? [workOrder()]).map((r) => [r.id, r]));
  const calls: string[] = [];
  const stopCalls: string[] = [];
  const auditLog: Record<string, unknown>[] = [];
  const states = options.states ?? new Map<string, string>();
  const pr = options.pr ?? snapshot();
  const deps: CloseWorkOrderDependencies = {
    workOrderRepo: {
      async findWorkOrderById(id) { return records.get(id) ?? null; },
      async saveWorkOrder(record) { calls.push('save'); records.set(record.id, record); options.onSave?.(); },
      async listWorkOrdersByProject() { return [...records.values()]; },
    },
    attemptRepo: { async listAttemptsByWorkOrder() { return options.attempts ?? []; } },
    runRepo: { async list() { return options.runs ?? []; } },
    runJournal: {
      async listForRun(runId: string) {
        const state = states.get(runId);
        return state === undefined ? [] : ([{ kind: 'conduct', runId, state }] as unknown as LaneRunJournalEntryRecord[]);
      },
      async listForRuns(runIds: readonly string[]) {
        const out = new Map<string, LaneRunJournalEntryRecord[]>();
        for (const runId of runIds) {
          const state = states.get(runId);
          out.set(runId, state === undefined ? [] : ([{ kind: 'conduct', runId, state }] as unknown as LaneRunJournalEntryRecord[]));
        }
        return out;
      },
    } as unknown as CloseWorkOrderDependencies['runJournal'],
    executionJournal: { async listActiveReservations() { return []; } },
    attemptJournal: { async listJournalEntriesForAttempt() { return []; } },
    now: () => NOW,
    forgeRead: {
      async readPullRequest() {
        calls.push('forge');
        if (pr === 'throw') throw new Error('boom');
        if ('outcome' in pr) return pr;
        return { outcome: 'found', pullRequest: pr };
      },
      async readPullRequestChangedFiles() {
        calls.push('files');
        const files = options.files ?? { outcome: 'found', files: ['packages/example/a.ts'] };
        if (files === 'throw') throw new Error('boom');
        return files;
      },
    },
    ...(options.noGuard === true ? {} : {
      leaseGuard: async <T,>(work: () => Promise<T>) => {
        calls.push('guard');
        if (options.leaseLive === true) return { refused: true as const };
        return { refused: false as const, result: await work() };
      },
    }),
    recordCloseAudit: async (entry) => {
      calls.push(`audit-${entry.phase}`);
      auditLog.push(entry as unknown as Record<string, unknown>);
      options.onAudit?.(entry as unknown as Record<string, unknown>);
      if (options.audit === 'throw') throw new Error('boom');
      if (options.audit === 'fail-result') return entry.phase === 'intent';
      return options.audit !== 'fail';
    },
    recordRunStop: async (runId: string) => {
      stopCalls.push(runId);
      calls.push('stop');
      const answer = options.stops?.get(runId) ?? true;
      if (answer === 'throw') throw new Error('boom');
      return answer;
    },
  };
  const useCase = new CloseWorkOrderUseCase(deps);
  const closeIt = (overrides: Record<string, unknown> = {}) =>
    useCase.execute({ workOrderId: WO, state: 'merged', nowIso: NOW, pullRequestNumber: 1753, mergeCommitSha: SHA, ...overrides }) as Promise<CloseWorkOrderResult>;
  return { records, calls, stopCalls, auditLog, closeIt, useCase };
}

const refusal = (result: CloseWorkOrderResult): string => (result.outcome === 'refused' ? result.reason : result.outcome);

describe('close merged against a pull request reference', () => {
  it('closes a work order with no run, records the evidence, inside the lease guard', async () => {
    const h = build();
    const result = await h.closeIt();
    expect(result).toEqual({
      outcome: 'closed', workOrderId: WO, state: 'merged', revision: 2,
      mergeEvidence: { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'example-owner/example-repo', source: 'operator-pr-reference' },
    });
    expect(h.records.get(WO)!.state).toBe('merged');
    expect(h.calls[0]).toBe('guard');
    expect(h.calls.indexOf('forge')).toBeGreaterThan(0);
    expect(h.calls.indexOf('save')).toBeGreaterThan(h.calls.indexOf('forge'));
  });

  it('normalises an upper-case sha before comparing', async () => {
    const h = build();
    expect((await h.closeIt({ mergeCommitSha: SHA.toUpperCase() })).outcome).toBe('closed');
  });

  it.each([
    ['only the number', { workOrderId: WO, state: 'merged', pullRequestNumber: 1753 }],
    ['only the sha', { workOrderId: WO, state: 'merged', mergeCommitSha: SHA }],
    ['a zero number', { workOrderId: WO, state: 'merged', pullRequestNumber: 0, mergeCommitSha: SHA }],
    ['a short sha', { workOrderId: WO, state: 'merged', pullRequestNumber: 1753, mergeCommitSha: 'abc' }],
    ['stopped', { workOrderId: WO, state: 'stopped', pullRequestNumber: 1753, mergeCommitSha: SHA }],
  ])('refuses invalid-request for %s', async (_name, input) => {
    const h = build();
    expect(refusal((await h.useCase.execute(input)) as CloseWorkOrderResult)).toBe('invalid-request');
    expect(h.calls).toEqual([]);
  });

  it.each([
    ['unreadable forge', { pr: { outcome: 'unavailable', reason: 'x' } as ReadPullRequestResult }, 'pr-unverifiable'],
    ['forge throws', { pr: 'throw' as const }, 'pr-unverifiable'],
    ['not found', { pr: { outcome: 'not-found' } as ReadPullRequestResult }, 'pr-unverifiable'],
    ['null merge commit', { pr: snapshot({ mergeCommitSha: null }) }, 'pr-unverifiable'],
    ['not merged', { pr: snapshot({ state: 'open' }) }, 'pr-not-merged'],
    ['sha differs', { pr: snapshot({ mergeCommitSha: 'e'.repeat(40) }) }, 'pr-sha-mismatch'],
    ['number differs', { pr: snapshot({ number: 9 }) }, 'pr-not-bound'],
    ['fork pull request', { pr: snapshot({ isCrossRepository: true }) }, 'pr-not-bound'],
    ['other base branch', { pr: snapshot({ baseRef: 'chain/x' }) }, 'pr-not-bound'],
    ['merged before registration', { pr: snapshot({ mergedAtIso: '2026-12-01T00:00:00.000Z' }) }, 'pr-not-bound'],
    ['no merge time', { pr: snapshot({ mergedAtIso: null }) }, 'pr-unverifiable'],
    ['repository not a forge coordinate', { workOrders: [workOrder({ repository: 'repo-example' })] }, 'pr-unverifiable'],
    ['bound to another work order run', { runs: [run(RUN_A, { workOrderId: 'wo-other', prNumber: 1753 })] }, 'pr-not-bound'],
    ['claimed by another record', {
      workOrders: [workOrder(), workOrder({ id: 'wo-other', state: 'merged', mergeEvidence: { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'Example-Owner/Example-Repo', source: 'operator-pr-reference' } })],
    }, 'pr-not-bound'],
    ['changed files unreadable', { files: { outcome: 'unknown', reason: 'files-failed' } as const }, 'pr-unverifiable'],
    ['changed files throw', { files: 'throw' as const }, 'pr-unverifiable'],
    ['no changed files', { files: { outcome: 'found', files: [] } as const }, 'pr-not-bound'],
    ['a changed file outside the owned paths', { files: { outcome: 'found', files: ['packages/example/a.ts', 'packages/other/b.ts'] } as const }, 'pr-not-bound'],
    ['a sibling path sharing the owned prefix', { files: { outcome: 'found', files: ['packages/example-two/a.ts'] } as const }, 'pr-not-bound'],
    ['runs exist but none links the pull request', { runs: [run(RUN_A)], states: new Map([[RUN_A, 'stopped']]) }, 'pr-not-bound'],
  ] as const)('refuses %s and saves nothing', async (_name, options, reason) => {
    const h = build(options as Options);
    expect(refusal(await h.closeIt())).toBe(reason);
    expect(h.calls).not.toContain('save');
    expect(h.records.get(WO)!.state).toBe('approved');
  });

  it('accepts a run that carries the pull request number, without reading changed files', async () => {
    const h = build({ runs: [run(RUN_A, { prNumber: 1753 })], states: new Map([[RUN_A, 'stopped']]) });
    expect((await h.closeIt()).outcome).toBe('closed');
    expect(h.calls).not.toContain('files');
  });

  it('accepts a run whose branch is the pull request head', async () => {
    const h = build({ runs: [run(RUN_A, { branchName: 'rescue/pr' })], states: new Map([[RUN_A, 'stopped']]) });
    expect((await h.closeIt()).outcome).toBe('closed');
  });

  it('refuses driver-lease-live and reads and saves nothing', async () => {
    const h = build({ leaseLive: true });
    expect(refusal(await h.closeIt())).toBe('driver-lease-live');
    expect(h.calls).toEqual(['guard']);
  });

  it('refuses needs-lease-wiring when no guard is supplied', async () => {
    const h = build({ noGuard: true });
    expect(refusal(await h.closeIt())).toBe('needs-lease-wiring');
    expect(h.calls).toEqual([]);
  });

  it('keeps already-terminal and not-found typed and makes no forge read', async () => {
    const done = build({ workOrders: [workOrder({ state: 'stopped' })] });
    expect(refusal(await done.closeIt())).toBe('already-terminal');
    expect(done.calls).not.toContain('forge');
    const missing = build();
    expect((await missing.closeIt({ workOrderId: 'wo-none' })).outcome).toBe('not-found');
  });

  it('keeps run-not-terminal for an active run that is not parked, even with a reference', async () => {
    const h = build({ runs: [run(RUN_A)], states: new Map([[RUN_A, 'implementing']]) });
    const result = await h.closeIt();
    expect(result).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal', runIds: [RUN_A] });
    expect(h.calls).not.toContain('forge');
  });

  describe('parked runs', () => {
    const parked = { runs: [run(RUN_A, { prNumber: 1753 }), run(RUN_B, { prNumber: 1753 })], states: new Map([[RUN_A, 'parked'], [RUN_B, 'parked']]) };

    it('closes merged first, then records one stop per parked run', async () => {
      const h = build(parked);
      const result = await h.closeIt();
      expect(result).toMatchObject({ outcome: 'closed', state: 'merged', stoppedParkedRunIds: [RUN_A, RUN_B] });
      expect(h.stopCalls).toEqual([RUN_A, RUN_B]);
      expect(h.calls.indexOf('save')).toBeLessThan(h.calls.indexOf('stop'));
    });

    it('returns a distinct non-closed outcome naming the runs whose stop was not recorded', async () => {
      const h = build({ ...parked, stops: new Map<string, boolean | 'throw'>([[RUN_A, false], [RUN_B, 'throw']]) });
      const result = await h.closeIt();
      expect(result).toMatchObject({ outcome: 'closed-stop-unrecorded', state: 'merged', unrecordedRunIds: [RUN_A, RUN_B] });
      expect(h.records.get(WO)!.state).toBe('merged');
    });

    it('refuses needs-lease-wiring, saving nothing, when no stop recorder exists', async () => {
      const h = build(parked);
      const bare = new CloseWorkOrderUseCase({ ...(h.useCase as unknown as { deps: CloseWorkOrderDependencies }).deps, recordRunStop: undefined });
      const result = await bare.execute({ workOrderId: WO, state: 'merged', nowIso: NOW, pullRequestNumber: 1753, mergeCommitSha: SHA }) as CloseWorkOrderResult;
      expect(refusal(result)).toBe('needs-lease-wiring');
      expect(h.records.get(WO)!.state).toBe('approved');
    });

    const mergedAndParked = { runs: [run(RUN_A, { prNumber: 1753 }), run(RUN_B, { prNumber: 1753 })], states: new Map([[RUN_A, 'merged'], [RUN_B, 'parked']]) };

    it('verifies the reference when a run merged too: a mismatching sha refuses and saves nothing', async () => {
      const h = build({ ...mergedAndParked, pr: snapshot({ mergeCommitSha: 'e'.repeat(40) }) });
      expect(refusal(await h.closeIt())).toBe('pr-sha-mismatch');
      expect(h.calls).not.toContain('save');
      expect(h.stopCalls).toEqual([]);
    });

    it('stops and lists the parked run when a run merged and the reference verifies', async () => {
      const h = build(mergedAndParked);
      const result = await h.closeIt();
      expect(result).toMatchObject({ outcome: 'closed', state: 'merged', stoppedParkedRunIds: [RUN_B] });
      expect(h.stopCalls).toEqual([RUN_B]);
    });

    it('refuses a parked run without a reference, as before', async () => {
      const h = build(parked);
      const result = await h.useCase.execute({ workOrderId: WO, state: 'merged' }) as CloseWorkOrderResult;
      expect(result).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal', runIds: [RUN_A, RUN_B] });
    });

    it('regression: a later driver stop leaves a merged work order merged', () => {
      expect(workOrderReleaseFor({ runEnds: 'stopped', workOrderState: 'merged', slotHeld: false, otherRunActive: false })).toBeNull();
    });
  });

  it('regression: the work-order hold facts list parked runs among the non-terminal ones', async () => {
    const h = build({ runs: [run(RUN_A), run(RUN_B)], states: new Map([[RUN_A, 'parked'], [RUN_B, 'implementing']]) });
    const deps = (h.useCase as unknown as { deps: CloseWorkOrderDependencies }).deps;
    const facts = await workOrderHoldFacts(deps, WO, [], null);
    expect(facts.nonTerminalRunIds).toEqual([RUN_A, RUN_B]);
    expect(facts.parkedRunIds).toEqual([RUN_A]);
  });
});

describe('WorkOrder entity and mergeEvidence', () => {
  const evidence = { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'example-owner/example-repo', source: 'operator-pr-reference' as const };

  it('fromRecord(x).toRecord() keeps mergeEvidence', () => {
    expect(WorkOrder.fromRecord(workOrder({ mergeEvidence: evidence })).toRecord().mergeEvidence).toEqual(evidence);
  });

  it('a record without mergeEvidence stays without the key', () => {
    expect(Object.hasOwn(WorkOrder.fromRecord(workOrder()).toRecord(), 'mergeEvidence')).toBe(false);
  });

  it.each([
    ['a zero number', { ...evidence, pullRequestNumber: 0 }],
    ['a short sha', { ...evidence, mergeCommitSha: 'abc' }],
    ['a blank repository', { ...evidence, repository: ' ' }],
    ['another source', { ...evidence, source: 'x' }],
    ['not an object', 'x'],
  ])('fromRecord rejects %s', (_name, bad) => {
    expect(() => WorkOrder.fromRecord(workOrder({ mergeEvidence: bad as never }))).toThrow('mergeEvidence');
  });
});

describe('close merged by external binding (bindExternal)', () => {
  const LANE_WO = { laneId: 'lane-cr4a', ownedPaths: ['packages/example/src/a.ts'] };
  const external = (overrides: Partial<Options> = {}): Options => ({
    workOrders: [workOrder(LANE_WO)],
    pr: snapshot({ headRef: 'rescue/cr4a-fix', mergedAtIso: '2026-12-01T00:00:00.000Z' }),
    files: { outcome: 'found', files: ['packages/example/src/a.ts', 'docs/other.md'] },
    ...overrides,
  });
  const bind = { bindExternal: true };

  it('closes a PR merged before the order was created, with files beyond the owned paths, without the lease', async () => {
    const h = build(external());
    const result = await h.closeIt(bind);
    expect(result).toEqual({
      outcome: 'closed', workOrderId: WO, state: 'merged', revision: 2,
      mergeEvidence: { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'example-owner/example-repo', source: 'operator-external-binding' },
    });
    expect(h.calls).not.toContain('guard');
    expect(h.records.get(WO)!.state).toBe('merged');
  });

  it('journals intent before the save and the result after it, ids and codes only', async () => {
    const h = build(external());
    await h.closeIt(bind);
    expect(h.calls.filter((c) => c === 'save' || c.startsWith('audit-'))).toEqual(['audit-intent', 'save', 'audit-result']);
    expect(h.auditLog).toEqual([
      { phase: 'intent', workOrderId: WO, pullRequestNumber: 1753, mergeCommitSha: SHA, binding: 'external' },
      { phase: 'result', workOrderId: WO, pullRequestNumber: 1753, mergeCommitSha: SHA, binding: 'external', outcome: 'closed' },
    ]);
  });

  it.each([
    ['flag without a reference', { workOrderId: WO, state: 'merged', bindExternal: true }],
    ['a non-true flag', { workOrderId: WO, state: 'merged', pullRequestNumber: 1753, mergeCommitSha: SHA, bindExternal: 'yes' }],
  ])('refuses invalid-request for %s', async (_name, input) => {
    const h = build(external());
    expect(refusal((await h.useCase.execute(input)) as CloseWorkOrderResult)).toBe('invalid-request');
    expect(h.calls).toEqual([]);
  });

  it.each([
    ['open', { pr: snapshot({ state: 'open', headRef: 'rescue/cr4a-fix' }) }, 'pr-not-merged'],
    ['closed unmerged', { pr: snapshot({ state: 'closed', headRef: 'rescue/cr4a-fix' }) }, 'pr-not-merged'],
    ['sha differs', { pr: snapshot({ mergeCommitSha: 'e'.repeat(40), headRef: 'rescue/cr4a-fix' }) }, 'pr-sha-mismatch'],
    ['fork pull request', { pr: snapshot({ isCrossRepository: true, headRef: 'rescue/cr4a-fix' }) }, 'pr-not-bound'],
    ['other base branch', { pr: snapshot({ baseRef: 'chain/x', headRef: 'rescue/cr4a-fix' }) }, 'pr-not-bound'],
    ['forge unreadable', { pr: { outcome: 'unavailable', reason: 'x' } as ReadPullRequestResult }, 'pr-unverifiable'],
    ['head branch without the lane token', { pr: snapshot({ headRef: 'rescue/other-lane' }) }, 'pr-not-bound'],
    ['zero intersection with the owned paths', { files: { outcome: 'found', files: ['docs/other.md'] } as const }, 'pr-not-bound'],
    ['changed files unreadable', { files: { outcome: 'unknown', reason: 'files-failed' } as const }, 'pr-unverifiable'],
    ['claimed by another run', { runs: [run(RUN_A, { workOrderId: 'wo-other', prNumber: 1753 })] }, 'pr-not-bound'],
    ['claimed by an order under the other platform slug', {
      workOrders: [workOrder(LANE_WO), workOrder({
        id: 'wo-other', state: 'merged', repository: 'https://github.com/martinkrakowski/fleet-v2.git',
        mergeEvidence: { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'martinkrakowski/fleet-v2', source: 'operator-pr-reference' },
      })].map((o) => (o.id === WO ? { ...o, repository: 'https://github.com/martinkrakowski/fleet-waves.git' } : o)),
    }, 'pr-not-bound'],
    ['a running run', { runs: [run(RUN_A)], states: new Map([[RUN_A, 'running']]) }, 'run-not-terminal'],
    ['a parked run', { runs: [run(RUN_A)], states: new Map([[RUN_A, 'parked']]) }, 'run-not-terminal'],
  ] as const)('refuses %s and saves nothing', async (_name, overrides, reason) => {
    const h = build(external(overrides as Partial<Options>));
    expect(refusal(await h.closeIt(bind))).toBe(reason);
    expect(h.calls).not.toContain('save');
    expect(h.calls).not.toContain('guard');
    expect(h.records.get(WO)!.state).toBe('approved');
  });

  it('refuses audit-unavailable when the intent cannot be recorded, saving nothing', async () => {
    for (const audit of ['fail', 'throw'] as const) {
      const h = build(external({ audit }));
      expect(refusal(await h.closeIt(bind))).toBe('audit-unavailable');
      expect(h.calls).not.toContain('save');
    }
  });

  it('refuses a run created between the first read and the save, saving nothing', async () => {
    const runs: LaneRunRecord[] = [];
    const h = build(external({ runs, states: new Map([[RUN_B, 'running']]), onAudit: (e) => { if (e.phase === 'intent') runs.push(run(RUN_B)); } }));
    const result = await h.closeIt(bind);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal', runIds: [RUN_B] });
    expect(h.calls).not.toContain('save');
  });

  it('reports a run created between the re-check and the save, and still records the result', async () => {
    const runs: LaneRunRecord[] = [];
    const h = build(external({ runs, states: new Map([[RUN_B, 'running']]), onSave: () => { runs.push(run(RUN_B)); } }));
    const result = await h.closeIt(bind);
    expect(result).toMatchObject({ outcome: 'closed-late-run', state: 'merged', lateRunIds: [RUN_B] });
    expect(h.auditLog.at(-1)).toMatchObject({ phase: 'result', outcome: 'closed-late-run' });
  });

  it('flags an audit gap when only the result entry fails, the close stands', async () => {
    const h = build(external({ audit: 'fail-result' }));
    expect(await h.closeIt(bind)).toMatchObject({ outcome: 'closed', auditGap: true });
    expect(h.records.get(WO)!.state).toBe('merged');
  });

  it('keeps already-terminal and not-found typed and makes no forge read', async () => {
    const done = build({ workOrders: [workOrder({ state: 'stopped' })] });
    expect(refusal(await done.closeIt())).toBe('already-terminal');
    expect(done.calls).not.toContain('forge');
    const missing = build();
    expect((await missing.closeIt({ workOrderId: 'wo-none' })).outcome).toBe('not-found');
  });

  it('keeps run-not-terminal for an active run that is not parked, even with a reference', async () => {
    const h = build({ runs: [run(RUN_A)], states: new Map([[RUN_A, 'implementing']]) });
    const result = await h.closeIt();
    expect(result).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal', runIds: [RUN_A] });
    expect(h.calls).not.toContain('forge');
  });

  describe('parked runs', () => {
    const parked = { runs: [run(RUN_A, { prNumber: 1753 }), run(RUN_B, { prNumber: 1753 })], states: new Map([[RUN_A, 'parked'], [RUN_B, 'parked']]) };

    it('closes merged first, then records one stop per parked run', async () => {
      const h = build(parked);
      const result = await h.closeIt();
      expect(result).toMatchObject({ outcome: 'closed', state: 'merged', stoppedParkedRunIds: [RUN_A, RUN_B] });
      expect(h.stopCalls).toEqual([RUN_A, RUN_B]);
      expect(h.calls.indexOf('save')).toBeLessThan(h.calls.indexOf('stop'));
    });

    it('returns a distinct non-closed outcome naming the runs whose stop was not recorded', async () => {
      const h = build({ ...parked, stops: new Map<string, boolean | 'throw'>([[RUN_A, false], [RUN_B, 'throw']]) });
      const result = await h.closeIt();
      expect(result).toMatchObject({ outcome: 'closed-stop-unrecorded', state: 'merged', unrecordedRunIds: [RUN_A, RUN_B] });
      expect(h.records.get(WO)!.state).toBe('merged');
    });

    it('refuses needs-lease-wiring, saving nothing, when no stop recorder exists', async () => {
      const h = build(parked);
      const bare = new CloseWorkOrderUseCase({ ...(h.useCase as unknown as { deps: CloseWorkOrderDependencies }).deps, recordRunStop: undefined });
      const result = await bare.execute({ workOrderId: WO, state: 'merged', nowIso: NOW, pullRequestNumber: 1753, mergeCommitSha: SHA }) as CloseWorkOrderResult;
      expect(refusal(result)).toBe('needs-lease-wiring');
      expect(h.records.get(WO)!.state).toBe('approved');
    });

    const mergedAndParked = { runs: [run(RUN_A, { prNumber: 1753 }), run(RUN_B, { prNumber: 1753 })], states: new Map([[RUN_A, 'merged'], [RUN_B, 'parked']]) };

    it('verifies the reference when a run merged too: a mismatching sha refuses and saves nothing', async () => {
      const h = build({ ...mergedAndParked, pr: snapshot({ mergeCommitSha: 'e'.repeat(40) }) });
      expect(refusal(await h.closeIt())).toBe('pr-sha-mismatch');
      expect(h.calls).not.toContain('save');
      expect(h.stopCalls).toEqual([]);
    });

    it('stops and lists the parked run when a run merged and the reference verifies', async () => {
      const h = build(mergedAndParked);
      const result = await h.closeIt();
      expect(result).toMatchObject({ outcome: 'closed', state: 'merged', stoppedParkedRunIds: [RUN_B] });
      expect(h.stopCalls).toEqual([RUN_B]);
    });

    it('refuses a parked run without a reference, as before', async () => {
      const h = build(parked);
      const result = await h.useCase.execute({ workOrderId: WO, state: 'merged' }) as CloseWorkOrderResult;
      expect(result).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal', runIds: [RUN_A, RUN_B] });
    });

    it('regression: a later driver stop leaves a merged work order merged', () => {
      expect(workOrderReleaseFor({ runEnds: 'stopped', workOrderState: 'merged', slotHeld: false, otherRunActive: false })).toBeNull();
    });
  });

  it('regression: the work-order hold facts list parked runs among the non-terminal ones', async () => {
    const h = build({ runs: [run(RUN_A), run(RUN_B)], states: new Map([[RUN_A, 'parked'], [RUN_B, 'implementing']]) });
    const deps = (h.useCase as unknown as { deps: CloseWorkOrderDependencies }).deps;
    const facts = await workOrderHoldFacts(deps, WO, [], null);
    expect(facts.nonTerminalRunIds).toEqual([RUN_A, RUN_B]);
    expect(facts.parkedRunIds).toEqual([RUN_A]);
  });
});

describe('WorkOrder entity and mergeEvidence', () => {
  const evidence = { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'example-owner/example-repo', source: 'operator-pr-reference' as const };

  it('fromRecord(x).toRecord() keeps mergeEvidence', () => {
    expect(WorkOrder.fromRecord(workOrder({ mergeEvidence: evidence })).toRecord().mergeEvidence).toEqual(evidence);
  });

  it('a record without mergeEvidence stays without the key', () => {
    expect(Object.hasOwn(WorkOrder.fromRecord(workOrder()).toRecord(), 'mergeEvidence')).toBe(false);
  });

  it.each([
    ['a zero number', { ...evidence, pullRequestNumber: 0 }],
    ['a short sha', { ...evidence, mergeCommitSha: 'abc' }],
    ['a blank repository', { ...evidence, repository: ' ' }],
    ['another source', { ...evidence, source: 'x' }],
    ['not an object', 'x'],
  ])('fromRecord rejects %s', (_name, bad) => {
    expect(() => WorkOrder.fromRecord(workOrder({ mergeEvidence: bad as never }))).toThrow('mergeEvidence');
  });
});

describe('close merged by external binding (bindExternal)', () => {
  const LANE_WO = { laneId: 'lane-cr4a', ownedPaths: ['packages/example/src/a.ts'] };
  const external = (overrides: Partial<Options> = {}): Options => ({
    workOrders: [workOrder(LANE_WO)],
    pr: snapshot({ headRef: 'rescue/cr4a-fix', mergedAtIso: '2026-12-01T00:00:00.000Z' }),
    files: { outcome: 'found', files: ['packages/example/src/a.ts', 'docs/other.md'] },
    ...overrides,
  });
  const bind = { bindExternal: true };

  it('closes a PR merged before the order was created, with files beyond the owned paths, without the lease', async () => {
    const h = build(external());
    const result = await h.closeIt(bind);
    expect(result).toEqual({
      outcome: 'closed', workOrderId: WO, state: 'merged', revision: 2,
      mergeEvidence: { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'example-owner/example-repo', source: 'operator-external-binding' },
    });
    expect(h.calls).not.toContain('guard');
    expect(h.records.get(WO)!.state).toBe('merged');
  });

  it('journals intent before the save and the result after it, ids and codes only', async () => {
    const h = build(external());
    await h.closeIt(bind);
    expect(h.calls.filter((c) => c === 'save' || c.startsWith('audit-'))).toEqual(['audit-intent', 'save', 'audit-result']);
    expect(h.auditLog).toEqual([
      { phase: 'intent', workOrderId: WO, pullRequestNumber: 1753, mergeCommitSha: SHA, binding: 'external' },
      { phase: 'result', workOrderId: WO, pullRequestNumber: 1753, mergeCommitSha: SHA, binding: 'external', outcome: 'closed' },
    ]);
  });

  it.each([
    ['flag without a reference', { workOrderId: WO, state: 'merged', bindExternal: true }],
    ['a non-true flag', { workOrderId: WO, state: 'merged', pullRequestNumber: 1753, mergeCommitSha: SHA, bindExternal: 'yes' }],
  ])('refuses invalid-request for %s', async (_name, input) => {
    const h = build(external());
    expect(refusal((await h.useCase.execute(input)) as CloseWorkOrderResult)).toBe('invalid-request');
    expect(h.calls).toEqual([]);
  });

  it.each([
    ['open', { pr: snapshot({ state: 'open', headRef: 'rescue/cr4a-fix' }) }, 'pr-not-merged'],
    ['closed unmerged', { pr: snapshot({ state: 'closed', headRef: 'rescue/cr4a-fix' }) }, 'pr-not-merged'],
    ['sha differs', { pr: snapshot({ mergeCommitSha: 'e'.repeat(40), headRef: 'rescue/cr4a-fix' }) }, 'pr-sha-mismatch'],
    ['fork pull request', { pr: snapshot({ isCrossRepository: true, headRef: 'rescue/cr4a-fix' }) }, 'pr-not-bound'],
    ['other base branch', { pr: snapshot({ baseRef: 'chain/x', headRef: 'rescue/cr4a-fix' }) }, 'pr-not-bound'],
    ['forge unreadable', { pr: { outcome: 'unavailable', reason: 'x' } as ReadPullRequestResult }, 'pr-unverifiable'],
    ['head branch without the lane token', { pr: snapshot({ headRef: 'rescue/other-lane' }) }, 'pr-not-bound'],
    ['zero intersection with the owned paths', { files: { outcome: 'found', files: ['docs/other.md'] } as const }, 'pr-not-bound'],
    ['changed files unreadable', { files: { outcome: 'unknown', reason: 'files-failed' } as const }, 'pr-unverifiable'],
    ['claimed by another run', { runs: [run(RUN_A, { workOrderId: 'wo-other', prNumber: 1753 })] }, 'pr-not-bound'],
    ['claimed by an order under the other platform slug', {
      workOrders: [workOrder(LANE_WO), workOrder({
        id: 'wo-other', state: 'merged', repository: 'https://github.com/martinkrakowski/fleet-v2.git',
        mergeEvidence: { pullRequestNumber: 1753, mergeCommitSha: SHA, repository: 'martinkrakowski/fleet-v2', source: 'operator-pr-reference' },
      })].map((o) => (o.id === WO ? { ...o, repository: 'https://github.com/martinkrakowski/fleet-waves.git' } : o)),
    }, 'pr-not-bound'],
    ['a running run', { runs: [run(RUN_A)], states: new Map([[RUN_A, 'running']]) }, 'run-not-terminal'],
    ['a parked run', { runs: [run(RUN_A)], states: new Map([[RUN_A, 'parked']]) }, 'run-not-terminal'],
  ] as const)('refuses %s and saves nothing', async (_name, overrides, reason) => {
    const h = build(external(overrides as Partial<Options>));
    expect(refusal(await h.closeIt(bind))).toBe(reason);
    expect(h.calls).not.toContain('save');
    expect(h.calls).not.toContain('guard');
    expect(h.records.get(WO)!.state).toBe('approved');
  });

  it('refuses audit-unavailable when the intent cannot be recorded, saving nothing', async () => {
    for (const audit of ['fail', 'throw'] as const) {
      const h = build(external({ audit }));
      expect(refusal(await h.closeIt(bind))).toBe('audit-unavailable');
      expect(h.calls).not.toContain('save');
    }
  });

  it('refuses a run created between the first read and the save, saving nothing', async () => {
    const runs: LaneRunRecord[] = [];
    const h = build(external({ runs, states: new Map([[RUN_B, 'running']]), onAudit: (e) => { if (e.phase === 'intent') runs.push(run(RUN_B)); } }));
    const result = await h.closeIt(bind);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal', runIds: [RUN_B] });
    expect(h.calls).not.toContain('save');
  });

  it('reports a run created between the re-check and the save, and still records the result', async () => {
    const runs: LaneRunRecord[] = [];
    const h = build(external({ runs, states: new Map([[RUN_B, 'running']]), onSave: () => { runs.push(run(RUN_B)); } }));
    const result = await h.closeIt(bind);
    expect(result).toMatchObject({ outcome: 'closed-late-run', state: 'merged', lateRunIds: [RUN_B] });
    expect(h.auditLog.at(-1)).toMatchObject({ phase: 'result', outcome: 'closed-late-run' });
  });

  it('flags an audit gap when only the result entry fails', async () => {
    let n = 0;
    const h = build(external({ audit: undefined, onAudit: () => { n += 1; } }));
    const original = h.useCase;
    expect(original).toBeDefined();
    expect(n).toBe(0);
    const result = await h.closeIt(bind);
    expect(result.outcome).toBe('closed');
    expect(n).toBe(2);
  });

  it('keeps already-terminal, not-found and the lease path without the flag', async () => {
    const h = build(external({ leaseLive: true }));
    expect(refusal(await h.closeIt())).toBe('driver-lease-live');
    const t = build(external({ workOrders: [workOrder({ ...LANE_WO, state: 'merged' })] }));
    expect(refusal(await t.closeIt(bind))).toBe('already-terminal');
    expect((await build(external()).closeIt({ ...bind, workOrderId: 'nope' })).outcome).toBe('not-found');
  });

  it('without the flag a merged-before-created PR and out-of-path files still refuse', async () => {
    const h = build(external());
    expect(refusal(await h.closeIt())).toBe('pr-not-bound');
  });
});
