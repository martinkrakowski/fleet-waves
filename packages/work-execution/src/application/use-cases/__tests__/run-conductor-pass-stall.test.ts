// PT1a (SN2): the conductor pass raises, refreshes and clears one stall attention item per stalled run.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { CapacityReservationRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunParkRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { StallAttentionAdapter } from '../../../infrastructure/adapters/StallAttentionAdapter.adapter.js';
import type { AdvanceLaneRunPort } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type {
  ClearStallAttentionCommand,
  ClearStallAttentionResult,
  ListOpenRunAttentionResult,
  ListOpenStallAttentionResult,
  OpenRunAttentionItem,
  RaiseStallAttentionCommand,
  RaiseStallAttentionResult,
  StallAttentionPort,
} from '../../ports/out/StallAttentionPort.out-port.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';
import type { ConductorDecideCallKind, RunConductorPassResultWithDecideCalls } from '../RunConductorPassUseCase.use-case.js';

/** Ids shaped like `.fleet/state/lane-runs.json`: a run ULID, a work order id, a project id. */
const RUN_ID = 'run-01M63WPH4GMF2CA3NQ7JAM4HS1';
const RUN_ID_2 = 'run-01M63WPH4GMF2CA3NQ7JAM4HS2';
const WORK_ORDER_ID = 'wo-fleet-v2-sr1c-dedupe-2026-10-29';
const PROJECT_ID = 'fleet-v2';
const PARKED_AT = '2026-11-06T20:00:00.000Z';
const HOLDER = 'driver-example-1';

const PARK: LaneRunParkRecord = {
  reason: 'step-refused',
  qualifier: 'prepare',
  parkedFrom: 'fixing',
  questionId: null,
  class: 'step-refused',
};

const WORK_ORDER = { id: WORK_ORDER_ID, projectId: PROJECT_ID } as unknown as WorkOrderRecord;

function at(minutesAfterPark: number): string {
  return new Date(Date.parse(PARKED_AT) + minutesAfterPark * 60_000).toISOString();
}

function record(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: WORK_ORDER_ID,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-01M64PT1PX2MAZVQDYAYMZ7WNB'],
    prNumber: null,
    parked: PARK,
    parkCount: 1,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy:conductor@7844746b0277',
    schemaVersion: 1,
    ...overrides,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

/** A recording fake of the stall attention store: one item per run, like the real attention store. */
class FakeStallAttention implements StallAttentionPort {
  readonly raises: RaiseStallAttentionCommand[] = [];
  readonly clears: ClearStallAttentionCommand[] = [];
  readonly open = new Map<string, ClearStallAttentionCommand>();
  refuseRaises = false;
  listUnavailable = false;
  openStallLists = 0;

  async raiseStallAttention(command: RaiseStallAttentionCommand): Promise<RaiseStallAttentionResult> {
    this.raises.push(command);
    if (this.refuseRaises) {
      return { outcome: 'refused', reasonCode: 'store-unreadable' };
    }
    const had = this.open.has(command.runId);
    this.open.set(command.runId, { projectId: command.projectId, runId: command.runId });
    return { outcome: had ? 'refreshed' : 'raised', reasonCode: null };
  }

  async clearStallAttention(command: ClearStallAttentionCommand): Promise<ClearStallAttentionResult> {
    this.clears.push(command);
    const had = this.open.delete(command.runId);
    return { outcome: had ? 'cleared' : 'not-found', reasonCode: null };
  }

  async listOpenStallAttention(): Promise<ListOpenStallAttentionResult> {
    this.openStallLists += 1;
    return this.listUnavailable ? { outcome: 'unavailable' } : { outcome: 'found', items: [...this.open.values()] };
  }
}

const idleAdvance: AdvanceLaneRunPort = {
  advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'parked' }),
};

/**
 * Extends the stall-attention fake with the run-subject reads and resolves the
 * terminal resolver uses (U7), backed by the same one-item-per-run store.
 */
class FakeRunAttention extends FakeStallAttention {
  readonly resolved: OpenRunAttentionItem[] = [];
  openRunLists = 0;

  seedRunItem(runId: string): void {
    this.open.set(runId, { projectId: PROJECT_ID, runId });
  }

  async listOpenRunAttention(): Promise<ListOpenRunAttentionResult> {
    this.openRunLists += 1;
    return {
      outcome: 'found',
      items: [...this.open.values()].map((item) => ({
        projectId: item.projectId,
        kind: 'conductor-park',
        runId: item.runId,
      })),
    };
  }

  async resolveRunAttention(command: OpenRunAttentionItem): Promise<ClearStallAttentionResult> {
    this.resolved.push(command);
    const had = this.open.delete(command.runId);
    return { outcome: had ? 'cleared' : 'not-found', reasonCode: null };
  }
}

/** The count one pass's `decide` timings carry for one call kind. */
function decideCount(result: unknown, kind: ConductorDecideCallKind): number {
  const calls = (result as RunConductorPassResultWithDecideCalls).decideCalls ?? [];
  const entry = calls.find((call) => call.kind === kind);
  return entry === undefined ? 0 : entry.count;
}

interface Fixture {
  readonly repo: LaneRunRepositoryAdapter;
  readonly journal: LaneRunJournalAdapter;
  readonly attention: FakeStallAttention;
  readonly pass: (nowIso: string, options?: { stallAfterMinutes?: number; wired?: boolean }) => Promise<unknown>;
}

async function fixture(
  overrides: Partial<LaneRunRecord> = {},
  attention: FakeStallAttention = new FakeStallAttention(),
): Promise<Fixture> {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const driverLease = new ConductorDriverLeaseAdapter();
  const halt = new ConductorHaltAdapter();
  await repo.create(record(overrides));
  await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_ID, 'parked', PARKED_AT));
  return {
    repo,
    journal,
    attention,
    pass: async (nowIso, options = {}) =>
      new RunConductorPassUseCase({
        isProxy: () => false,
        driverLease,
        runRepo: repo,
        runJournal: journal,
        halt,
        resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
        advance: idleAdvance,
        now: () => nowIso,
        ...(options.wired === false
          ? {}
          : {
              stallAttention: attention,
              workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
              ...(options.stallAfterMinutes === undefined ? {} : { stallAfterMinutes: options.stallAfterMinutes }),
            }),
      }).runPass({ holderId: HOLDER, nowIso }),
  };
}

describe('RunConductorPassUseCase stall attention (PT1a)', () => {
  it('raises nothing before the threshold, then one item after it, carrying the class and the park age', async () => {
    const fx = await fixture();
    expect(await fx.pass(at(29))).toMatchObject({ outcome: 'completed' });
    expect(fx.attention.raises).toEqual([]);

    await fx.pass(at(31));
    expect(fx.attention.raises).toEqual([
      { projectId: PROJECT_ID, workOrderId: WORK_ORDER_ID, runId: RUN_ID, parkClass: 'step-refused', ageMinutes: 31 },
    ]);
    expect(fx.attention.open.size).toBe(1);
  });

  it('refreshes the same item on later passes and never raises a second one', async () => {
    const fx = await fixture();
    await fx.pass(at(31));
    await fx.pass(at(40));
    await fx.pass(at(55));
    expect(fx.attention.raises.map((raise) => raise.runId)).toEqual([RUN_ID, RUN_ID, RUN_ID]);
    expect(fx.attention.raises.map((raise) => raise.ageMinutes)).toEqual([31, 40, 55]);
    expect(fx.attention.open.size).toBe(1);
  });

  it('clears the item when the run leaves parked, and clears nothing while it stays parked', async () => {
    const fx = await fixture();
    await fx.pass(at(31));
    expect(fx.attention.clears).toEqual([]);

    // The run resumes: the park record is reset and the journal projects the state it returned to.
    const parked = await fx.repo.get(RUN_ID);
    if (parked === null) {
      throw new Error('fixture run must exist');
    }
    await fx.repo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: at(120), nowIso: at(35) });
    await fx.repo.save(
      { ...parked, parked: null, revision: parked.revision + 1, lease: { holderId: HOLDER, fence: 1, leaseUntilIso: at(120) } },
      { holderId: HOLDER, fence: 1, nowIso: at(35) },
    );
    await fx.journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN2', RUN_ID, 'fixing', at(35)));

    await fx.pass(at(36));
    expect(fx.attention.clears).toEqual([{ projectId: PROJECT_ID, runId: RUN_ID }]);
    expect(fx.attention.open.size).toBe(0);
    // A later pass has nothing left to clear.
    await fx.pass(at(40));
    expect(fx.attention.clears).toHaveLength(1);
  });

  it('reads the threshold from the policy value: a smaller one raises earlier', async () => {
    const fx = await fixture();
    await fx.pass(at(11), { stallAfterMinutes: 10 });
    expect(fx.attention.raises).toHaveLength(1);
    const later = await fixture();
    await later.pass(at(11), { stallAfterMinutes: 45 });
    expect(later.attention.raises).toEqual([]);
  });

  it('raises nothing for a run the journal does not show parked', async () => {
    const noTime = await fixture();
    const second = record({ runId: RUN_ID_2 });
    await noTime.repo.create(second);
    await noTime.pass(at(31));
    expect(noTime.attention.raises.map((raise) => raise.runId)).toEqual([RUN_ID]);
  });

  it('a run parked past the threshold WITH an open PR raises exactly one stall item', async () => {
    const withPr = await fixture({ prNumber: 812 });
    await withPr.pass(at(60));
    expect(withPr.attention.raises).toEqual([
      { projectId: PROJECT_ID, workOrderId: WORK_ORDER_ID, runId: RUN_ID, parkClass: 'step-refused', ageMinutes: 60 },
    ]);
    expect(withPr.attention.open.size).toBe(1);
  });

  it('a refused raise, an unreadable list and an unwired port never break the pass', async () => {
    const refused = await fixture();
    refused.attention.refuseRaises = true;
    expect(await refused.pass(at(31))).toMatchObject({ outcome: 'completed' });

    const unreadable = await fixture();
    unreadable.attention.listUnavailable = true;
    expect(await unreadable.pass(at(31))).toMatchObject({ outcome: 'completed' });
    expect(unreadable.attention.clears).toEqual([]);

    const unwired = await fixture();
    expect(await unwired.pass(at(31), { wired: false })).toMatchObject({ outcome: 'completed' });
    expect(unwired.attention.raises).toEqual([]);
  });

  it('through the real StallAttentionAdapter: one item per run, keyed by kind and subject, refreshed in place', async () => {
    const records: { body: Record<string, unknown>; actor: string }[] = [];
    const store = new Map<string, Record<string, unknown>>();
    const adapter = new StallAttentionAdapter({
      recordAttentionItem: async (body, actor) => {
        const typed = body as { projectId: string; kind: string; subject: { kind: string; ref: string } };
        records.push({ body: typed, actor });
        const key = JSON.stringify([typed.projectId, typed.subject.kind, typed.subject.ref, typed.kind]);
        const had = store.has(key);
        store.set(key, { item: typed });
        return { outcome: had ? 'refreshed' : 'raised' };
      },
      clearAttentionItem: async (request) => {
        const typed = request as { projectId: string; kind: string; subject: { kind: string; ref: string } };
        const key = JSON.stringify([typed.projectId, typed.subject.kind, typed.subject.ref, typed.kind]);
        return { outcome: store.delete(key) ? 'cleared' : 'not-found' };
      },
      listAttentionItems: async () => ({ items: [...store.values()].map((entry) => ({ item: entry.item })) }),
    });
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await repo.create(record());
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_ID, 'parked', PARKED_AT));
    const pass = (nowIso: string) =>
      new RunConductorPassUseCase({
        isProxy: () => false,
        driverLease: new ConductorDriverLeaseAdapter(),
        runRepo: repo,
        runJournal: journal,
        halt: new ConductorHaltAdapter(),
        resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
        advance: idleAdvance,
        now: () => nowIso,
        stallAttention: adapter,
        workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
      }).runPass({ holderId: HOLDER, nowIso });
    await pass(at(31));
    await pass(at(47));
    expect(store.size).toBe(1);
    expect(records).toHaveLength(2);
    expect(records[1]?.body).toMatchObject({
      projectId: PROJECT_ID,
      kind: 'conductor-stall',
      subject: { kind: 'run', ref: RUN_ID },
      workOrderId: WORK_ORDER_ID,
    });
    expect(String(records[1]?.body.summary)).toBe(`stall:${RUN_ID} class=step-refused parked>=45m work-order=${WORK_ORDER_ID}`);
    expect(records[1]?.actor).toBe('conductor');
  });

  it('a non-parked gating run past the threshold raises one idle item, and a second pass does not open a second one', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const attention = new FakeStallAttention();
    await repo.create(record({ parked: null, parkCount: 0, runId: RUN_ID_2 }));
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN5', RUN_ID_2, 'gating', '2026-11-06T18:45:00.000Z'));
    const pass = (nowIso: string) =>
      new RunConductorPassUseCase({
        isProxy: () => false,
        driverLease: new ConductorDriverLeaseAdapter(),
        runRepo: repo,
        runJournal: journal,
        halt: new ConductorHaltAdapter(),
        resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
        advance: idleAdvance,
        now: () => nowIso,
        stallAttention: attention,
        workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
        stallAfterMinutes: 30,
      }).runPass({ holderId: HOLDER, nowIso });
    await pass('2026-11-06T21:00:00.000Z');
    expect(attention.raises).toEqual([
      { projectId: PROJECT_ID, workOrderId: WORK_ORDER_ID, runId: RUN_ID_2, state: 'gating', ageMinutes: 135, lastAdvancedAtIso: '2026-11-06T18:45:00.000Z' },
    ]);
    expect(attention.open.size).toBe(1);
    await pass('2026-11-06T21:05:00.000Z');
    expect(attention.open.size).toBe(1);
  });

  it('a watching-ci run past the threshold adds no raise', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const attention = new FakeStallAttention();
    await repo.create(record({ parked: null, parkCount: 0, runId: RUN_ID_2 }));
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN6', RUN_ID_2, 'watching-ci', '2026-11-06T18:45:00.000Z'));
    const pass = (nowIso: string) =>
      new RunConductorPassUseCase({
        isProxy: () => false,
        driverLease: new ConductorDriverLeaseAdapter(),
        runRepo: repo,
        runJournal: journal,
        halt: new ConductorHaltAdapter(),
        resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
        advance: idleAdvance,
        now: () => nowIso,
        stallAttention: attention,
        workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
        stallAfterMinutes: 30,
      }).runPass({ holderId: HOLDER, nowIso });
    await pass('2026-11-06T21:00:00.000Z');
    expect(attention.raises).toEqual([]);
  });

  it('a pass with open items reads the runs once for stall and terminal attention', async () => {
    const attention = new FakeRunAttention();
    attention.seedRunItem(RUN_ID);
    const fx = await fixture({}, attention);
    const result = await fx.pass(at(31));
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(decideCount(result, 'run-list')).toBe(2);
    expect(decideCount(result, 'run-journal-read')).toBe(2);
    expect(attention.raises).toHaveLength(1);
    // The run is parked, not terminal, so nothing is resolved.
    expect(attention.resolved).toEqual([]);
    expect(attention.clears).toEqual([]);
  });

  it('a failed shared read leaves attention untouched', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const attention = new FakeRunAttention();
    attention.seedRunItem(RUN_ID);
    await repo.create(record());
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_ID, 'parked', PARKED_AT));
    // The pre-advance read succeeds; the shared read after the advances fails.
    let lists = 0;
    const pass = (nowIso: string) =>
      new RunConductorPassUseCase({
        isProxy: () => false,
        driverLease: new ConductorDriverLeaseAdapter(),
        runRepo: {
          list: async () => {
            lists += 1;
            if (lists > 1) {
              throw new Error('run-store-unreadable');
            }
            return repo.list();
          },
          acquireLease: (runId, request) => repo.acquireLease(runId, request),
          renewLease: (runId, request) => repo.renewLease(runId, request),
          releaseLease: (runId, request) => repo.releaseLease(runId, request),
        },
        runJournal: journal,
        halt: new ConductorHaltAdapter(),
        resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
        advance: idleAdvance,
        now: () => nowIso,
        stallAttention: attention,
        workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
      }).runPass({ holderId: HOLDER, nowIso });
    expect(await pass(at(31))).toMatchObject({ outcome: 'completed' });
    expect(attention.raises).toEqual([]);
    expect(attention.clears).toEqual([]);
    expect(attention.resolved).toEqual([]);
    // The failure is not an empty run list: neither user got past the read.
    expect(attention.openStallLists).toBe(0);
    expect(attention.openRunLists).toBe(1);
  });

  it('terminal attention without open items reads nothing by itself', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const attention = new FakeRunAttention();
    await repo.create(record());
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_ID, 'parked', PARKED_AT));
    const pass = (nowIso: string) =>
      new RunConductorPassUseCase({
        isProxy: () => false,
        driverLease: new ConductorDriverLeaseAdapter(),
        runRepo: repo,
        runJournal: journal,
        halt: new ConductorHaltAdapter(),
        resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
        advance: idleAdvance,
        now: () => nowIso,
        stallAttention: attention,
      }).runPass({ holderId: HOLDER, nowIso });
    const result = await pass(at(31));
    expect(result).toMatchObject({ outcome: 'completed' });
    // Only the pre-advance read: the terminal method returns before it.
    expect(decideCount(result, 'run-list')).toBe(1);
    expect(decideCount(result, 'run-journal-read')).toBe(1);
  });

  it('the next pass reads the runs again', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const attention = new FakeRunAttention();
    attention.seedRunItem(RUN_ID);
    await repo.create(record());
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7WN1', RUN_ID, 'parked', PARKED_AT));
    // One use case over both passes: nothing of the shared read survives between them.
    let nowIso = at(31);
    const useCase = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: new ConductorDriverLeaseAdapter(),
      runRepo: repo,
      runJournal: journal,
      halt: new ConductorHaltAdapter(),
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: idleAdvance,
      now: () => nowIso,
      stallAttention: attention,
      workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    });
    const first = await useCase.runPass({ holderId: HOLDER, nowIso: at(31) });
    expect(first).toMatchObject({ outcome: 'completed' });
    expect(decideCount(first, 'run-list')).toBe(2);
    expect(decideCount(first, 'run-journal-read')).toBe(2);
    nowIso = at(40);
    const second = await useCase.runPass({ holderId: HOLDER, nowIso: at(40) });
    expect(second).toMatchObject({ outcome: 'completed' });
    expect(decideCount(second, 'run-list')).toBe(2);
    expect(decideCount(second, 'run-journal-read')).toBe(2);
    expect(attention.raises.map((raise) => raise.ageMinutes)).toEqual([31, 40]);
  });
});

const NOW = '2026-11-06T21:00:00.000Z';
const RESERVED_AT = '2026-11-06T20:15:00.000Z';

function heldReservation(overrides: Record<string, unknown> = {}): CapacityReservationRecord {
  return {
    id: 'res-1',
    attemptId: 'attempt-res-1',
    hostId: 'lane-example',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    workOrderId: 'wo-res-1',
    reservedAtIso: RESERVED_AT,
    releasedAtIso: null,
    ...overrides,
  } as unknown as CapacityReservationRecord;
}

interface RecordedAttentionRaise {
  readonly body: Record<string, unknown>;
  readonly actor: string;
}

interface RecordedAttentionClear {
  readonly request: Record<string, unknown>;
  readonly via: string;
  readonly actor: string;
}

interface StoredAttentionItem {
  readonly item: Record<string, unknown>;
  readonly revision: number;
}

interface AttentionDelegateStub {
  readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
  readonly clearAttentionItem: (request: unknown, via: string, actor: string) => Promise<unknown>;
  readonly listAttentionItems: (request: {
    readonly kind?: string;
    readonly state: 'open';
  }) => Promise<unknown>;
}

function attentionHarness() {
  const raised: RecordedAttentionRaise[] = [];
  const cleared: RecordedAttentionClear[] = [];
  const stored = new Map<string, StoredAttentionItem>();
  let listOverride: (() => Promise<unknown>) | null = null;
  let nextId = 0;
  const keyOf = (projectId: unknown, kind: unknown, subject: unknown): string => {
    const typed = subject as { readonly kind?: unknown; readonly ref?: unknown };
    return JSON.stringify([projectId, kind, typed.kind, typed.ref]);
  };
  const delegate: AttentionDelegateStub = {
    recordAttentionItem: async (body, actor) => {
      const typed = body as Record<string, unknown>;
      raised.push({ body: typed, actor });
      const key = keyOf(typed['projectId'], typed['kind'], typed['subject']);
      const previous = stored.get(key);
      nextId += 1;
      const item: Record<string, unknown> = {
        itemId: `item-${nextId}`,
        projectId: typed['projectId'],
        kind: typed['kind'],
        subject: typed['subject'],
        workOrderId: typed['workOrderId'],
        summary: typed['summary'],
        state: 'open',
      };
      stored.set(key, { item, revision: nextId });
      if (previous === undefined) {
        return { outcome: 'raised', item, revision: nextId, previousRaisedAtIso: null };
      }
      return {
        outcome: previous.item['state'] === 'open' ? 'refreshed' : 'reopened',
        item,
        revision: nextId,
        previousRaisedAtIso: '2026-11-06T20:00:00.000Z',
      };
    },
    clearAttentionItem: async (request, via, actor) => {
      const typed = request as Record<string, unknown>;
      cleared.push({ request: typed, via, actor });
      const key = keyOf(typed['projectId'], typed['kind'], typed['subject']);
      const entry = stored.get(key);
      if (entry === undefined) {
        return { outcome: 'not-found' };
      }
      if (entry.item['state'] === 'cleared') {
        return { outcome: 'unchanged', items: [entry.item] };
      }
      entry.item['state'] = 'cleared';
      return { outcome: 'cleared', items: [entry.item] };
    },
    listAttentionItems: async (request) => {
      if (listOverride !== null) {
        return await listOverride();
      }
      const items = [...stored.values()].filter(({ item }) => {
        if (request.state === 'open' && item['state'] !== 'open') {
          return false;
        }
        return request.kind === undefined || item['kind'] === request.kind;
      });
      return { items: items.map(({ item, revision }) => ({ item, revision })) };
    },
  };
  return {
    raised,
    cleared,
    stored,
    delegate,
    setListOverride: (override: (() => Promise<unknown>) | null): void => {
      listOverride = override;
    },
  };
}

interface ReservationFixtureOptions {
  readonly attention: ReturnType<typeof attentionHarness>;
  readonly readReservations: () => Promise<unknown>;
  readonly withJournal?: boolean;
  readonly runs?: readonly LaneRunRecord[];
  readonly journalEntries?: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly workOrderRepo?: {
    readonly findWorkOrderById: (workOrderId: string) => Promise<WorkOrderRecord | null>;
  };
}

async function reservationFixture(options: ReservationFixtureOptions) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  for (const run of options.runs ?? []) {
    const created = await repo.create(run);
    if (created.outcome !== 'saved') {
      throw new Error('fixture run must be created');
    }
  }
  for (const entries of options.journalEntries?.values() ?? []) {
    for (const entry of entries) {
      const appended = await journal.append(entry);
      if (appended.outcome !== 'appended') {
        throw new Error('fixture journal entry must be appended');
      }
    }
  }
  const journalStub = { listActiveReservations: options.readReservations };
  const adapter =
    options.withJournal === false
      ? new StallAttentionAdapter(options.attention.delegate)
      : new StallAttentionAdapter(options.attention.delegate, journalStub as never);
  const workOrderRepo = options.workOrderRepo ?? {
    findWorkOrderById: async () => ({ id: 'wo-res-1', projectId: PROJECT_ID }) as unknown as WorkOrderRecord,
  };
  return {
    repo,
    journal,
    adapter,
    attention: options.attention,
    pass: async (nowIso: string) =>
      new RunConductorPassUseCase({
        isProxy: types.isProxy,
        driverLease: new ConductorDriverLeaseAdapter(),
        runRepo: repo,
        runJournal: journal,
        halt: new ConductorHaltAdapter(),
        resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
        advance: idleAdvance,
        now: () => nowIso,
        stallAttention: adapter,
        workOrderRepo,
      }).runPass({ holderId: HOLDER, nowIso }),
  };
}

function openReservationItems(attention: ReturnType<typeof attentionHarness>): StoredAttentionItem[] {
  return [...attention.stored.values()].filter(({ item }) => item['state'] === 'open');
}

describe('RunConductorPassUseCase reservation stall attention', () => {
  it('the first pass records one reservation stall and the second pass does not record it again', async () => {
    const attention = attentionHarness();
    const fx = await reservationFixture({
      attention,
      readReservations: async () => [heldReservation()],
    });
    expect(await fx.pass(NOW)).toMatchObject({ outcome: 'completed' });
    expect(attention.raised).toEqual([
      {
        actor: 'conductor',
        body: {
          projectId: PROJECT_ID,
          kind: 'reservation-stall',
          subject: { kind: 'reservation', ref: 'res-1' },
          workOrderId: 'wo-res-1',
          summary: 'reservation-stall reservation=res-1 slot=0 attempt=attempt-res-1',
        },
      },
    ]);
    const summary = String(attention.raised[0]?.body['summary']);
    expect(summary).toContain('res-1');
    expect(summary).toContain('slot=0');
    expect(summary).toContain('attempt-res-1');
    expect(summary).not.toMatch(/parked|idle|blocked|minutes/);

    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toEqual([]);
    expect(openReservationItems(attention)).toHaveLength(1);
  });

  it('a released reservation absent from the next active read clears the item and does not record', async () => {
    const attention = attentionHarness();
    let active: unknown = [heldReservation()];
    const fx = await reservationFixture({ attention, readReservations: async () => active });
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);

    active = [];
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toEqual([
      {
        actor: 'conductor',
        via: 'machine',
        request: {
          action: 'resolve',
          projectId: PROJECT_ID,
          kind: 'reservation-stall',
          subject: { kind: 'reservation', ref: 'res-1' },
          reason: 'resolved',
        },
      },
    ]);
    expect(openReservationItems(attention)).toHaveLength(0);
  });

  it('a reservation with no timestamp raises nothing and does not clear an open item', async () => {
    const attention = attentionHarness();
    let active: unknown = [heldReservation()];
    const fx = await reservationFixture({ attention, readReservations: async () => active });
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);

    active = [heldReservation({ reservedAtIso: null })];
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toEqual([]);
    expect(openReservationItems(attention)).toHaveLength(1);
  });

  it('a future reservation timestamp clears an open item and does not record', async () => {
    const attention = attentionHarness();
    let active: unknown = [heldReservation()];
    const fx = await reservationFixture({ attention, readReservations: async () => active });
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);

    active = [heldReservation({ reservedAtIso: '2026-11-07T00:00:00.000Z' })];
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toHaveLength(1);
    expect(attention.cleared[0]?.request).toMatchObject({
      action: 'resolve',
      projectId: PROJECT_ID,
      kind: 'reservation-stall',
      subject: { kind: 'reservation', ref: 'res-1' },
      reason: 'resolved',
    });
    expect(openReservationItems(attention)).toHaveLength(0);
  });

  it('an unavailable reservation read neither raises nor clears', async () => {
    const attention = attentionHarness();
    const seed = await reservationFixture({
      attention,
      readReservations: async () => [heldReservation()],
    });
    await seed.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    expect(openReservationItems(attention)).toHaveLength(1);

    const noJournal = await reservationFixture({
      attention,
      withJournal: false,
      readReservations: async () => [heldReservation({ id: 'res-2', attemptId: 'attempt-res-2' })],
    });
    expect(await noJournal.adapter.loadHeldReservations()).toEqual({ outcome: 'unavailable' });
    await noJournal.pass(NOW);

    const throwing = await reservationFixture({
      attention,
      readReservations: async () => {
        throw new Error('reservations unreadable');
      },
    });
    expect(await throwing.adapter.loadHeldReservations()).toEqual({ outcome: 'unavailable' });
    await throwing.pass(NOW);

    const nonArray = await reservationFixture({
      attention,
      readReservations: async () => 'not-an-array',
    });
    expect(await nonArray.adapter.loadHeldReservations()).toEqual({ outcome: 'unavailable' });
    await nonArray.pass(NOW);

    const arrayLike = {
      0: heldReservation({ id: 'res-2', attemptId: 'attempt-res-2' }),
      length: 1_000_000,
    };
    const arrayLikeFx = await reservationFixture({
      attention,
      readReservations: async () => arrayLike,
    });
    expect(await arrayLikeFx.adapter.loadHeldReservations()).toEqual({ outcome: 'unavailable' });
    await arrayLikeFx.pass(NOW);

    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toEqual([]);
    expect(openReservationItems(attention)).toHaveLength(1);
  });

  it('an unreadable open reservation list neither raises nor clears', async () => {
    const attention = attentionHarness();
    let active: unknown = [heldReservation()];
    const fx = await reservationFixture({ attention, readReservations: async () => active });
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    active = [heldReservation({ id: 'res-2', attemptId: 'attempt-res-2' })];

    const sparseItems: unknown[] = [];
    sparseItems.length = 1;
    let getterCalls = 0;
    const getterAnswer: Record<string, unknown> = {};
    Object.defineProperty(getterAnswer, 'items', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter');
      },
    });
    const variants: (() => Promise<unknown>)[] = [
      async () => {
        throw new Error('list unreadable');
      },
      async () => ({ items: 'not-an-array' }),
      async () => ({ items: { 0: {}, length: 1_000_000 } }),
      async () => ({ items: sparseItems }),
      async () => new Proxy({ items: [] }, {}),
      async () => getterAnswer,
    ];
    for (const variant of variants) {
      attention.setListOverride(variant);
      expect(await fx.adapter.listOpenReservationStalls()).toEqual({ outcome: 'unavailable' });
      await fx.pass(NOW);
    }

    expect(getterCalls).toBe(0);
    expect(await new StallAttentionAdapter().listOpenReservationStalls()).toEqual({ outcome: 'unavailable' });
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toEqual([]);
    expect(openReservationItems(attention)).toHaveLength(1);
  });

  it('a blocking reservation whose work order cannot be read raises no attention item', async () => {
    for (const mode of ['null', 'throw'] as const) {
      const attention = attentionHarness();
      const fx = await reservationFixture({
        attention,
        readReservations: async () => [
          heldReservation({ id: 'res-bad', attemptId: 'attempt-bad', workOrderId: 'wo-bad' }),
          heldReservation({ id: 'res-ok', attemptId: 'attempt-ok', workOrderId: 'wo-ok' }),
        ],
        workOrderRepo: {
          findWorkOrderById: async (workOrderId) => {
            if (workOrderId === 'wo-bad') {
              if (mode === 'throw') {
                throw new Error('work order unreadable');
              }
              return null;
            }
            return { id: workOrderId, projectId: PROJECT_ID } as unknown as WorkOrderRecord;
          },
        },
      });
      expect(await fx.pass(NOW)).toMatchObject({ outcome: 'completed' });
      expect(attention.raised).toHaveLength(1);
      expect(attention.raised[0]?.body).toMatchObject({
        projectId: PROJECT_ID,
        workOrderId: 'wo-ok',
        subject: { kind: 'reservation', ref: 'res-ok' },
      });
      expect(attention.cleared).toEqual([]);
    }
  });

  it('a clock that moves backwards below the threshold clears the reservation item and does not record again', async () => {
    const attention = attentionHarness();
    const fx = await reservationFixture({
      attention,
      readReservations: async () => [heldReservation()],
    });
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);

    await fx.pass('2026-11-06T20:30:00.000Z');
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toHaveLength(1);
    expect(attention.cleared[0]?.request).toMatchObject({
      subject: { kind: 'reservation', ref: 'res-1' },
      reason: 'resolved',
    });
    expect(openReservationItems(attention)).toHaveLength(0);
  });

  it('raises and clears reservation stalls when more than 1000 stored runs exist', async () => {
    const runs: LaneRunRecord[] = [];
    const journalEntries = new Map<string, readonly LaneRunJournalEntryRecord[]>();
    for (let index = 1; index <= 1050; index += 1) {
      const runId = `run-01M63WPH4GMF2CA3NQ7J${String(index).padStart(6, '0')}`;
      const attemptId = index === 1050 ? 'attempt-run-1050' : `attempt-run-${index}`;
      runs.push(record({ runId, attemptIds: [attemptId], parked: null, parkCount: 0 }));
      if (index <= 1000) {
        const entryId = `01M64PT1PX2MAZVQDYAYMZ${String(index).padStart(4, '0')}`;
        journalEntries.set(runId, [laneRunConductEntry(entryId, runId, 'merged', PARKED_AT)]);
      }
    }
    const attention = attentionHarness();
    let active: unknown = [
      heldReservation({ id: 'res-matched', attemptId: 'attempt-run-1050', workOrderId: 'wo-matched' }),
      heldReservation({ id: 'res-unmatched', attemptId: 'attempt-unmatched', workOrderId: 'wo-unmatched' }),
    ];
    const fx = await reservationFixture({
      attention,
      readReservations: async () => active,
      runs,
      journalEntries,
      workOrderRepo: {
        findWorkOrderById: async (workOrderId) =>
          ({ id: workOrderId, projectId: PROJECT_ID }) as unknown as WorkOrderRecord,
      },
    });
    expect(await fx.pass(NOW)).toMatchObject({ outcome: 'completed' });
    expect(attention.raised).toHaveLength(1);
    expect(attention.raised[0]?.body).toMatchObject({
      projectId: PROJECT_ID,
      kind: 'reservation-stall',
      subject: { kind: 'reservation', ref: 'res-unmatched' },
      workOrderId: 'wo-unmatched',
      summary: 'reservation-stall reservation=res-unmatched slot=0 attempt=attempt-unmatched',
    });

    active = [heldReservation({ id: 'res-matched', attemptId: 'attempt-run-1050', workOrderId: 'wo-matched' })];
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toHaveLength(1);
    expect(attention.cleared[0]?.request).toMatchObject({
      action: 'resolve',
      subject: { kind: 'reservation', ref: 'res-unmatched' },
    });
    await fx.pass(NOW);
    expect(attention.cleared).toHaveLength(1);
    expect(openReservationItems(attention)).toHaveLength(0);
  });

  it('refuses invalid and hostile reservation-stall commands without calling the delegate', async () => {
    let recordCalls = 0;
    let clearCalls = 0;
    const adapter = new StallAttentionAdapter({
      recordAttentionItem: async () => {
        recordCalls += 1;
        return { outcome: 'raised' };
      },
      clearAttentionItem: async () => {
        clearCalls += 1;
        return { outcome: 'cleared' };
      },
    });
    const validRaise: Record<string, unknown> = {
      projectId: PROJECT_ID,
      workOrderId: 'wo-res-1',
      reservationId: 'res-1',
      slotIndex: 0,
      attemptId: 'attempt-res-1',
    };
    const validClear: Record<string, unknown> = { projectId: PROJECT_ID, reservationId: 'res-1' };
    const secret = 'sk-' + 'a1'.repeat(15);
    const withOwnKey = (base: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> =>
      Object.defineProperty({ ...base }, key, { value, enumerable: true, configurable: true, writable: true });
    let getterCalls = 0;
    let proxyTrapCalls = 0;
    const throwingRaise: Record<string, unknown> = { ...validRaise };
    Object.defineProperty(throwingRaise, 'reservationId', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter');
      },
    });
    const throwingClear: Record<string, unknown> = { ...validClear };
    Object.defineProperty(throwingClear, 'reservationId', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter');
      },
    });
    const trapProxy = <T extends Record<string, unknown>>(base: T): T =>
      new Proxy(base, {
        get() {
          proxyTrapCalls += 1;
          return undefined;
        },
        ownKeys() {
          proxyTrapCalls += 1;
          return [];
        },
      });
    const manyKeys: Record<string, unknown> = { ...validRaise };
    for (let index = 0; index < 17; index += 1) {
      manyKeys[`extra${index}`] = index;
    }
    const missingRaiseKey: Record<string, unknown> = { ...validRaise };
    delete missingRaiseKey['attemptId'];
    const missingClearKey: Record<string, unknown> = { ...validClear };
    delete missingClearKey['reservationId'];

    const badRaise: readonly unknown[] = [
      null,
      undefined,
      42,
      'string',
      true,
      [],
      { ...validRaise, slotIndex: '0' },
      { ...validRaise, reservationId: 7 },
      { ...validRaise, attemptId: 7 },
      { ...validRaise, projectId: 7 },
      { ...validRaise, workOrderId: null },
      { ...validRaise, slotIndex: 1.5 },
      { ...validRaise, slotIndex: -1 },
      { ...validRaise, slotIndex: -0 },
      { ...validRaise, slotIndex: 100_001 },
      { ...validRaise, slotIndex: Number.NaN },
      { ...validRaise, reservationId: 'res 1' },
      { ...validRaise, projectId: secret },
      { ...validRaise, workOrderId: secret },
      { ...validRaise, reservationId: secret },
      { ...validRaise, attemptId: secret },
      { ...validRaise, projectId: '__proto__' },
      { ...validRaise, workOrderId: 'constructor' },
      { ...validRaise, reservationId: 'prototype' },
      { ...validRaise, attemptId: 'constructor' },
      { ...validRaise, extra: 'x' },
      withOwnKey(validRaise, '__proto__', { polluted: true }),
      withOwnKey(validRaise, 'constructor', { polluted: true }),
      withOwnKey(validRaise, 'prototype', { polluted: true }),
      missingRaiseKey,
      manyKeys,
      throwingRaise,
      trapProxy({ ...validRaise }),
    ];
    const badClear: readonly unknown[] = [
      null,
      undefined,
      42,
      'string',
      true,
      [],
      { ...validClear, projectId: 7 },
      { ...validClear, reservationId: 7 },
      { ...validClear, projectId: secret },
      { ...validClear, reservationId: secret },
      { ...validClear, projectId: '__proto__' },
      { ...validClear, reservationId: 'constructor' },
      { ...validClear, extra: 'x' },
      withOwnKey(validClear, '__proto__', { polluted: true }),
      withOwnKey(validClear, 'constructor', { polluted: true }),
      missingClearKey,
      throwingClear,
      trapProxy({ ...validClear }),
    ];
    for (const bad of badRaise) {
      expect(await adapter.raiseReservationStall(bad as never)).toEqual({
        outcome: 'refused',
        reasonCode: 'invalid-request',
      });
    }
    for (const bad of badClear) {
      expect(await adapter.clearReservationStall(bad as never)).toEqual({
        outcome: 'refused',
        reasonCode: 'invalid-request',
      });
    }
    expect(recordCalls).toBe(0);
    expect(clearCalls).toBe(0);
    expect(getterCalls).toBe(0);
    expect(proxyTrapCalls).toBe(0);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('a sparse active reservation array is refused by the pass without raising or clearing', async () => {
    const attention = attentionHarness();
    let active: unknown = [heldReservation()];
    const fx = await reservationFixture({ attention, readReservations: async () => active });
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);

    const sparse: unknown[] = [];
    sparse.length = 1;
    active = sparse;
    expect(await fx.adapter.loadHeldReservations()).toMatchObject({ outcome: 'read' });
    await fx.pass(NOW);
    expect(attention.raised).toHaveLength(1);
    expect(attention.cleared).toEqual([]);
    expect(openReservationItems(attention)).toHaveLength(1);
  });

  it('listOpenReservationStalls accepts 1000 open items and refuses more than 1000', async () => {
    const entryOf = (index: number) => ({
      item: {
        itemId: `item-${index}`,
        projectId: PROJECT_ID,
        kind: 'reservation-stall',
        subject: { kind: 'reservation', ref: `res-${index}` },
        workOrderId: 'wo-res-1',
        summary: `reservation-stall reservation=res-${index} slot=0 attempt=attempt-res-1`,
        state: 'open',
      },
      revision: 1,
    });
    const adapterAt = (count: number) =>
      new StallAttentionAdapter({
        listAttentionItems: async () => ({
          items: Array.from({ length: count }, (_, index) => entryOf(index)),
        }),
      });
    const atLimit = await adapterAt(1000).listOpenReservationStalls();
    expect(atLimit.outcome).toBe('found');
    if (atLimit.outcome === 'found') {
      expect(atLimit.items).toHaveLength(1000);
      expect(atLimit.items[999]).toEqual({ projectId: PROJECT_ID, reservationId: 'res-999' });
    }
    expect(await adapterAt(1001).listOpenReservationStalls()).toEqual({ outcome: 'unavailable' });
  });

  it('refuses a delegate answer with an unknown, reserved or missing key, and reads a well-formed one', async () => {
    const raiseCommand = {
      projectId: PROJECT_ID,
      workOrderId: 'wo-res-1',
      reservationId: 'res-1',
      slotIndex: 0,
      attemptId: 'attempt-res-1',
    };
    const clearCommand = { projectId: PROJECT_ID, reservationId: 'res-1' };
    const storedItem = {
      itemId: 'item-1',
      projectId: PROJECT_ID,
      kind: 'reservation-stall',
      subject: { kind: 'reservation', ref: 'res-1' },
      workOrderId: 'wo-res-1',
      summary: 'reservation-stall reservation=res-1 slot=0 attempt=attempt-res-1',
      state: 'open',
    };
    const withOwnKey = (base: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> =>
      Object.defineProperty({ ...base }, key, { value, enumerable: true, configurable: true, writable: true });
    const raisedAnswer = (item: unknown, revision: unknown, previousRaisedAtIso: unknown): Record<string, unknown> => ({
      outcome: 'raised',
      item,
      revision,
      previousRaisedAtIso,
    });
    let delegateCalls = 0;
    const adapterAnswering = (answer: unknown) =>
      new StallAttentionAdapter({
        recordAttentionItem: async () => {
          delegateCalls += 1;
          return answer;
        },
        clearAttentionItem: async () => {
          delegateCalls += 1;
          return answer;
        },
      });
    const malformedRaiseAnswers: readonly unknown[] = [
      { outcome: 'raised', extra: true },
      { outcome: 'raised' },
      { outcome: 'raised', item: storedItem, revision: 1 },
      { ...raisedAnswer(storedItem, 1, null), extra: true },
      withOwnKey(raisedAnswer(storedItem, 1, null), '__proto__', { polluted: true }),
      withOwnKey(raisedAnswer(storedItem, 1, null), 'constructor', { polluted: true }),
      withOwnKey(raisedAnswer(storedItem, 1, null), 'prototype', { polluted: true }),
      raisedAnswer(storedItem, '1', null),
      raisedAnswer('not-an-item', 1, null),
      raisedAnswer(storedItem, 1, 42),
      { outcome: 'made-up' },
      { outcome: 'refused', code: 'store-unreadable' },
    ];
    for (const answer of malformedRaiseAnswers) {
      const callsBefore = delegateCalls;
      expect(await adapterAnswering(answer).raiseReservationStall(raiseCommand)).toEqual({
        outcome: 'refused',
        reasonCode: 'unreadable',
      });
      // The command is well formed, so the delegate is called and its answer alone is refused.
      expect(delegateCalls).toBe(callsBefore + 1);
    }
    const malformedClearAnswers: readonly unknown[] = [
      { outcome: 'cleared', extra: true },
      { outcome: 'cleared' },
      { outcome: 'cleared', items: 'not-an-array' },
      { outcome: 'unchanged', items: [], extra: true },
      { outcome: 'not-found', extra: true },
      withOwnKey({ outcome: 'cleared', items: [] }, '__proto__', { polluted: true }),
      withOwnKey({ outcome: 'cleared', items: [] }, 'constructor', { polluted: true }),
    ];
    for (const answer of malformedClearAnswers) {
      expect(await adapterAnswering(answer).clearReservationStall(clearCommand)).toEqual({
        outcome: 'refused',
        reasonCode: 'unreadable',
      });
    }
    expect(await adapterAnswering(raisedAnswer(storedItem, 1, null)).raiseReservationStall(raiseCommand)).toEqual({
      outcome: 'raised',
      reasonCode: null,
    });
    expect(
      await adapterAnswering({ outcome: 'refreshed', item: storedItem, revision: 2, previousRaisedAtIso: RESERVED_AT }).raiseReservationStall(
        raiseCommand,
      ),
    ).toEqual({ outcome: 'refreshed', reasonCode: null });
    expect(
      await adapterAnswering({ outcome: 'reopened', item: storedItem, revision: 3, previousRaisedAtIso: RESERVED_AT }).raiseReservationStall(
        raiseCommand,
      ),
    ).toEqual({ outcome: 'reopened', reasonCode: null });
    expect(
      await adapterAnswering({ outcome: 'refused', code: 'store-unreadable', reason: 'the store could not be read' }).raiseReservationStall(
        raiseCommand,
      ),
    ).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(await adapterAnswering({ outcome: 'cleared', items: [storedItem] }).clearReservationStall(clearCommand)).toEqual({
      outcome: 'cleared',
      reasonCode: null,
    });
    expect(await adapterAnswering({ outcome: 'unchanged', items: [] }).clearReservationStall(clearCommand)).toEqual({
      outcome: 'unchanged',
      reasonCode: null,
    });
    expect(await adapterAnswering({ outcome: 'not-found' }).clearReservationStall(clearCommand)).toEqual({
      outcome: 'not-found',
      reasonCode: null,
    });
    expect(
      await adapterAnswering({ outcome: 'refused', code: 'store-unreadable', reason: 'the store could not be read' }).clearReservationStall(
        clearCommand,
      ),
    ).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
