/**
 * R7b1: a parked run escalates once to the configured `escalationSeat` through
 * `checkParkEscalation` (the resume-order guards first) and
 * `AdvanceLaneRunUseCase` (`tryEscalatePark`). The conduct entry into `fixing`
 * itself carries `mode: 'escalation-seat'`, so a crash between the conduct, the
 * save and the `park-escalated` result can never permit a second escalation.
 * Without the `escalationSeat` key nothing changes. Stores are the real
 * in-memory adapters; the worktree port is a fake. No runner, subprocess or
 * network.
 *
 * Hostile input: every refusal of `checkParkEscalation` and
 * `decideSeatEscalation` is a TYPED result, never a throw; each test below
 * asserts that no call throws and names the typed reason it pins.
 */

import { isProxy } from 'node:util/types';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunParkReason, LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { checkParkEscalation } from '../../../domain/lane-run-transitions.js';
import { PARK_ESCALATION_HISTORY_MAX, decideSeatEscalation } from '../../../domain/park-escalation.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
} from '../../../domain/lane-run-step-facts.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { WorkOrderRepositoryAdapter } from '../../../infrastructure/adapters/WorkOrderRepositoryAdapter.adapter.js';
import { LaneRunBoardReads } from '../run-journal-reads.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { WorktreeInspectionRequest } from '../../ports/out/WorkspacePort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const FIRST_ULID = '01JB0000000000000000000000';
const SEAT = 'escalation';
const REVIEWER = 'reviewer-model';
const SEAT_REASONS = ['blocker-after-round-2', 'fix-no-progress', 'seat-plan-exhausted'] as const;

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [
    { id: 'fx-1', model: 'model-example-1', tool: 'opencode' },
    { id: SEAT, model: 'model-example-2', tool: 'opencode' },
  ],
  review: [],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const PARKED = {
  reason: 'blocker-after-round-2' as LaneRunParkReason,
  qualifier: null,
  parkedFrom: 'collecting' as const,
  questionId: null,
  class: 'other' as const,
};

const FINDING = { findingId: 'F-1', severity: 'blocker', summary: 'Fix the race in the queue', filePath: 'src/queue.ts', line: 3 };

// ---------------------------------------------------------------------------
// Domain fixtures: `checkParkEscalation` and `decideSeatEscalation`.
// ---------------------------------------------------------------------------

function createdRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

const REVISION = 3;

/** A plain record shaped like a parked run at `round` (the guard reads only own data descriptors). */
function parkedRun(parked: unknown = PARKED, round = 2): Record<string, unknown> {
  return { ...createdRecord(), round, parked, parkCount: 1, revision: REVISION };
}

function seatInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    record: parkedRun(),
    state: 'parked',
    stopMode: null,
    expectedRevision: REVISION,
    history: [],
    escalationSeat: SEAT,
    reviewerModel: REVIEWER,
    isProxy,
    ...overrides,
  };
}

function check(input: unknown): ReturnType<typeof checkParkEscalation> {
  let result: ReturnType<typeof checkParkEscalation> | undefined;
  expect(() => {
    result = checkParkEscalation(input as never);
  }).not.toThrow();
  if (result === undefined) {
    throw new Error('checkParkEscalation did not return');
  }
  return result;
}

function decide(input: unknown): ReturnType<typeof decideSeatEscalation> {
  let result: ReturnType<typeof decideSeatEscalation> | undefined;
  expect(() => {
    result = decideSeatEscalation(input, isProxy);
  }).not.toThrow();
  if (result === undefined) {
    throw new Error('decideSeatEscalation did not return');
  }
  return result;
}

const ESCALATED = {
  ok: true,
  to: 'fixing',
  mode: 'escalation-seat',
  journalReasonCode: 'park-escalated',
  journalDetail: 'escalation-seat',
  seat: SEAT,
  freshSession: true,
  findings: [],
};

function historyEntry(index = 0): Record<string, unknown> {
  return { ...laneRunConductEntry('01JB00000000000000000000' + String(index % 100).padStart(2, '0'), RUN_ID, 'parked', NOW) };
}

/** Trap lookups on the handler are recorded and forwarded to the target: a transparent Proxy that counts. */
function observedProxy<T extends object>(target: T): { readonly proxy: T; readonly traps: string[] } {
  const traps: string[] = [];
  const handler = new Proxy({}, {
    get(_handler, trap) {
      traps.push(String(trap));
      return undefined;
    },
  });
  return { proxy: new Proxy(target, handler), traps };
}

function getterThatThrows(target: Record<string, unknown>, key: string): { readonly reads: () => number } {
  let reads = 0;
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      throw new Error(`${key} getter ran`);
    },
  });
  return { reads: () => reads };
}

describe('checkParkEscalation: seat escalation', () => {
  it.each(SEAT_REASONS)('escalates a %s park at round 2 to the seat in a fresh session', (reason) => {
    expect(check(seatInput({ record: parkedRun({ ...PARKED, reason }) }))).toEqual(ESCALATED);
  });

  it('hands the trimmed configured seat and the bounded park findings to the escalation', () => {
    const parked = { ...PARKED, findings: [FINDING] };
    expect(check(seatInput({ record: parkedRun(parked), escalationSeat: ' other-seat ' }))).toEqual({
      ...ESCALATED,
      seat: 'other-seat',
      findings: [FINDING],
    });
  });

  it('keeps a capped seat escalation parked when the run cost or gate file is not eligible', () => {
    const gating = { ...PARKED, parkedFrom: 'gating' as const };
    expect(
      check(seatInput({
        record: parkedRun(gating),
        costUsd: 1,
        costCapUsd: 2,
        gateFileOwned: true,
      })),
    ).toEqual(ESCALATED);
    expect(
      check(seatInput({
        record: parkedRun(gating),
        costUsd: 2,
        costCapUsd: 2,
        gateFileOwned: true,
      })),
    ).toEqual({ ok: false, reason: 'escalation-cost-cap' });
    expect(
      check(seatInput({
        record: parkedRun(gating),
        costUsd: 1,
        costCapUsd: 2,
        gateFileOwned: false,
      })),
    ).toEqual({ ok: false, reason: 'gate-file-not-owned' });
    expect(
      check(seatInput({
        record: parkedRun(gating),
        costUsd: 100,
        gateFileOwned: false,
      })),
    ).toEqual(ESCALATED);
  });

  it('does not use the seat path below round 2: a fix-no-progress park keeps the dirty-worktree decision', () => {
    const fixNoProgress = { ...PARKED, reason: 'fix-no-progress' };
    const round1 = parkedRun(fixNoProgress, 1);
    expect(check(seatInput({ record: round1, dirtyWorktree: { trackedFilesChanged: 2 } }))).toEqual({
      ok: true,
      to: 'fixing',
      mode: 'commit-pending',
      journalReasonCode: 'park-escalated',
      journalDetail: 'commit-pending',
    });
    expect(check(seatInput({ record: round1 }))).toEqual({ ok: false, reason: 'missing-dirty-worktree-fact' });
    expect(check(seatInput({ record: parkedRun(PARKED, 1) }))).toEqual({
      ok: false,
      reason: 'park-reason-not-escalatable',
    });
  });

  it('stays parked for a reason outside the eligible list even at round 2', () => {
    for (const reason of ['ambiguous', 'owner-merge', 'cost-ceiling', 'halted'] as const) {
      expect(check(seatInput({ record: parkedRun({ ...PARKED, reason }) }))).toEqual({
        ok: false,
        reason: 'park-reason-not-escalatable',
      });
    }
  });

  it('refuses seat escalation when escalationSeat matches reviewerModel (case and spacing aside)', () => {
    expect(check(seatInput({ escalationSeat: 'Escalation ', reviewerModel: ' escalation' }))).toEqual({
      ok: false,
      reason: 'escalation-seat-equals-reviewer',
    });
    expect(check(seatInput({ reviewerModel: null }))).toEqual(ESCALATED);
    expect(check(seatInput({ reviewerModel: 'another-model' }))).toEqual(ESCALATED);
  });

  it('keeps the CE1 result for an absent or null escalationSeat, round-limit-reached included', () => {
    const fixNoProgress = parkedRun({ ...PARKED, reason: 'fix-no-progress' }, 2);
    for (const off of [{}, { escalationSeat: null }]) {
      const withoutSeat = (overrides: Record<string, unknown>): Record<string, unknown> => {
        const input = seatInput(overrides);
        delete input.escalationSeat;
        return { ...input, ...off };
      };
      expect(check(withoutSeat({ record: fixNoProgress, dirtyWorktree: { trackedFilesChanged: 2 } }))).toEqual({
        ok: false,
        reason: 'round-limit-reached',
      });
      expect(check(withoutSeat({ record: parkedRun(PARKED, 2) }))).toEqual({
        ok: false,
        reason: 'park-reason-not-escalatable',
      });
      expect(check(withoutSeat({ record: parkedRun({ ...PARKED, reason: 'fix-no-progress' }, 1), dirtyWorktree: { trackedFilesChanged: 2 } }))).toEqual({
        ok: true,
        to: 'fixing',
        mode: 'commit-pending',
        journalReasonCode: 'park-escalated',
        journalDetail: 'commit-pending',
      });
    }
  });
});

describe('checkParkEscalation: resume-order guards stay first when escalationSeat is configured', () => {
  it('refuses seat escalation with stop-pending when a stop is active', () => {
    expect(check(seatInput({ stopMode: 'graceful' }))).toEqual({ ok: false, reason: 'stop-pending' });
    expect(check(seatInput({ stopMode: 'force' }))).toEqual({ ok: false, reason: 'stop-pending' });
    for (const reason of ['stop-unconfirmed', 'stop-refused'] as const) {
      expect(check(seatInput({ record: parkedRun({ ...PARKED, reason }) }))).toEqual({
        ok: false,
        reason: 'stop-pending',
      });
    }
  });

  it('refuses seat escalation with stale-revision when expectedRevision mismatches', () => {
    expect(check(seatInput({ expectedRevision: REVISION - 1 }))).toEqual({ ok: false, reason: 'stale-revision' });
    expect(check(seatInput({ expectedRevision: REVISION + 1 }))).toEqual({ ok: false, reason: 'stale-revision' });
  });

  it('refuses seat escalation with one-way-door at round 2', () => {
    expect(check(seatInput({ record: parkedRun({ ...PARKED, reason: 'one-way-door' }) }))).toEqual({
      ok: false,
      reason: 'one-way-door',
    });
  });

  it('refuses a stopped run and a run that is not parked before any seat decision', () => {
    expect(check(seatInput({ state: 'stopped' }))).toEqual({ ok: false, reason: 'run-stopped' });
    expect(check(seatInput({ state: 'gating', record: parkedRun(null) }))).toEqual({ ok: false, reason: 'not-parked' });
    expect(check(seatInput({ state: 'gating' }))).toEqual({ ok: false, reason: 'not-parked' });
  });

  it('refuses a second seat escalation when the history carries an escalation marker', () => {
    const conduct = laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'fixing', NOW, 'escalation-seat');
    const earlierCommitPending = laneRunConductEntry('01JB0000000000000000000002', RUN_ID, 'fixing', NOW, 'commit-pending');
    const result = laneRunResultEntry(
      '01JB0000000000000000000003',
      RUN_ID,
      'run-01JB0000000000000000000000/r2/park/s1',
      'completed',
      'park-escalated',
      NOW,
      'escalation-seat',
    );
    for (const marker of [conduct, earlierCommitPending, result]) {
      const history = [historyEntry(5), { ...marker }, historyEntry(6)];
      expect(check(seatInput({ history }))).toEqual({ ok: false, reason: 'already-escalated' });
    }
    expect(check(seatInput({ history: [historyEntry(5), historyEntry(6)] }))).toEqual(ESCALATED);
  });
});

describe('checkParkEscalation: hostile input is a typed refusal, never a throw', () => {
  it('refuses null and undefined input with typed malformed-input; decideSeatEscalation with malformed-parked-record', () => {
    expect(check(null)).toEqual({ ok: false, reason: 'malformed-input' });
    expect(check(undefined)).toEqual({ ok: false, reason: 'malformed-input' });
    expect(decide(null)).toEqual({ kind: 'stay-parked', reason: 'malformed-parked-record' });
    expect(decide(undefined)).toEqual({ kind: 'stay-parked', reason: 'malformed-parked-record' });
  });

  it('refuses a history that is not an array with typed malformed-history', () => {
    const arrayLike = { length: 1, 0: historyEntry() };
    for (const history of [arrayLike, 'abc', 7, null, undefined, {}, new Set([historyEntry()])]) {
      expect(check(seatInput({ history }))).toEqual({ ok: false, reason: 'malformed-history' });
    }
    expect(decide({ parked: PARKED, history: arrayLike, round: 2, escalationSeat: SEAT, reviewerModel: null })).toEqual({
      kind: 'stay-parked',
      reason: 'malformed-history',
    });
  });

  it('refuses an array hole with typed malformed-history (history) and malformed-parked-record (parked.findings)', () => {
    const withHole = <T>(items: T[]): T[] => {
      const copy = [...items];
      delete copy[1];
      return copy;
    };
    const sparseHistory = withHole([historyEntry(1), historyEntry(2), historyEntry(3)]);
    expect(1 in sparseHistory).toBe(false);
    expect(check(seatInput({ history: sparseHistory }))).toEqual({ ok: false, reason: 'malformed-history' });
    const sparseFindings = withHole([FINDING, FINDING, FINDING]);
    expect(check(seatInput({ record: parkedRun({ ...PARKED, findings: sparseFindings }) }))).toEqual({
      ok: false,
      reason: 'malformed-parked-record',
    });
    const holey = { parked: PARKED, history: sparseHistory, round: 2, escalationSeat: SEAT, reviewerModel: null };
    expect(decide(holey)).toEqual({ kind: 'stay-parked', reason: 'malformed-history' });
    expect(decide({ ...holey, history: [], parked: { ...PARKED, findings: sparseFindings } })).toEqual({
      kind: 'stay-parked',
      reason: 'malformed-parked-record',
    });
  });

  it('refuses a wrong primitive type with typed malformed-input or malformed-parked-record', () => {
    const wrongInput: Record<string, unknown>[] = [
      { escalationSeat: 7 },
      { escalationSeat: true },
      { reviewerModel: 7 },
      { state: 5 },
      { isProxy: 'yes' },
      { record: { ...parkedRun(), round: '2' } },
      { record: { ...parkedRun(), round: 2.5 } },
      { record: { ...parkedRun(), revision: '3' } },
      { escalationSeat: undefined },
      { reviewerModel: undefined },
    ];
    for (const overrides of wrongInput) {
      expect(check(seatInput(overrides))).toEqual({ ok: false, reason: 'malformed-input' });
    }
    const wrongParked: Record<string, unknown>[] = [
      { ...PARKED, reason: 7 },
      { ...PARKED, qualifier: 5 },
      { ...PARKED, parkedFrom: 5 },
      { ...PARKED, questionId: 5 },
      { ...PARKED, class: 'XYZZY' },
      { ...PARKED, findings: 'none' },
      { ...PARKED, extra: 1 },
    ];
    for (const parked of wrongParked) {
      expect(check(seatInput({ record: parkedRun(parked) }))).toEqual({ ok: false, reason: 'malformed-parked-record' });
    }
    expect(check(seatInput({ escalationSeat: '   ' }))).toEqual({ ok: false, reason: 'malformed-parked-record' });
    expect(decide({ parked: PARKED, history: [], round: '2', escalationSeat: SEAT })).toEqual({
      kind: 'stay-parked',
      reason: 'malformed-parked-record',
    });
  });

  it('never runs a throwing getter: typed malformed-input, malformed-parked-record or malformed-history', () => {
    const throwingParked = { ...PARKED } as Record<string, unknown>;
    const parkedGetter = getterThatThrows(throwingParked, 'qualifier');
    expect(check(seatInput({ record: parkedRun(throwingParked) }))).toEqual({
      ok: false,
      reason: 'malformed-parked-record',
    });
    const throwingReason = { ...PARKED } as Record<string, unknown>;
    const reasonGetter = getterThatThrows(throwingReason, 'reason');
    expect(check(seatInput({ record: parkedRun(throwingReason) }))).toEqual({
      ok: false,
      reason: 'malformed-parked-record',
    });

    const throwingEntry = historyEntry();
    const entryGetter = getterThatThrows(throwingEntry, 'detail');
    expect(check(seatInput({ history: [historyEntry(1), throwingEntry] }))).toEqual({
      ok: false,
      reason: 'malformed-history',
    });

    const throwingRecord = parkedRun();
    const roundGetter = getterThatThrows(throwingRecord, 'round');
    expect(check(seatInput({ record: throwingRecord }))).toEqual({ ok: false, reason: 'malformed-input' });

    const throwingInput = seatInput();
    const historyGetter = getterThatThrows(throwingInput, 'history');
    expect(check(throwingInput)).toEqual({ ok: false, reason: 'malformed-history' });
    const seatGetterInput = seatInput();
    const seatGetter = getterThatThrows(seatGetterInput, 'escalationSeat');
    expect(check(seatGetterInput)).toEqual({ ok: false, reason: 'malformed-input' });

    const decideInput = { parked: throwingParked, history: [], round: 2, escalationSeat: SEAT };
    expect(decide(decideInput)).toEqual({ kind: 'stay-parked', reason: 'malformed-parked-record' });
    const historyDecide = { parked: PARKED, history: [throwingEntry], round: 2, escalationSeat: SEAT };
    expect(decide(historyDecide)).toEqual({ kind: 'stay-parked', reason: 'malformed-history' });

    for (const getter of [parkedGetter, reasonGetter, entryGetter, roundGetter, historyGetter, seatGetter]) {
      expect(getter.reads()).toBe(0);
    }
  });

  it('refuses a Proxy record, parked or history with a typed result and runs no trap', () => {
    const parked = observedProxy({ ...PARKED });
    expect(check(seatInput({ record: parkedRun(parked.proxy) }))).toEqual({ ok: false, reason: 'malformed-parked-record' });
    expect(parked.traps).toEqual([]);

    const history = observedProxy([historyEntry()]);
    expect(check(seatInput({ history: history.proxy }))).toEqual({ ok: false, reason: 'malformed-history' });
    expect(history.traps).toEqual([]);

    const record = observedProxy(parkedRun());
    expect(check(seatInput({ record: record.proxy }))).toEqual({ ok: false, reason: 'malformed-input' });
    expect(record.traps).toEqual([]);

    const nestedEntry = observedProxy(historyEntry());
    expect(check(seatInput({ history: [nestedEntry.proxy] }))).toEqual({ ok: false, reason: 'malformed-history' });
    const nestedFinding = observedProxy({ ...FINDING });
    expect(check(seatInput({ record: parkedRun({ ...PARKED, findings: [nestedFinding.proxy] }) }))).toEqual({
      ok: false,
      reason: 'malformed-parked-record',
    });
    expect(nestedEntry.traps).toEqual([]);
    expect(nestedFinding.traps).toEqual([]);

    const decideParked = observedProxy({ ...PARKED });
    expect(decide({ parked: decideParked.proxy, history: [], round: 2, escalationSeat: SEAT })).toEqual({
      kind: 'stay-parked',
      reason: 'malformed-parked-record',
    });
    const decideHistory = observedProxy([historyEntry()]);
    expect(decide({ parked: PARKED, history: decideHistory.proxy, round: 2, escalationSeat: SEAT })).toEqual({
      kind: 'stay-parked',
      reason: 'malformed-history',
    });
    expect(decideParked.traps).toEqual([]);
    expect(decideHistory.traps).toEqual([]);
  });

  it('refuses a throwing Proxy detector with typed malformed-input instead of reading the record', () => {
    const throwing = (): boolean => {
      throw new Error('detector threw');
    };
    expect(check(seatInput({ isProxy: throwing }))).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('refuses a lying or enormous array length with typed malformed-history or history-too-long', () => {
    const lyingObject = { length: 2 ** 31, 0: historyEntry() };
    expect(check(seatInput({ history: lyingObject }))).toEqual({ ok: false, reason: 'malformed-history' });
    const enormousObject = { length: Number.MAX_SAFE_INTEGER };
    expect(check(seatInput({ history: enormousObject }))).toEqual({ ok: false, reason: 'malformed-history' });

    // Refused on `length` alone, before any element is enumerated.
    expect(check(seatInput({ history: new Array(2 ** 30) as unknown[] }))).toEqual({ ok: false, reason: 'history-too-long' });
    const overlong = Array.from({ length: PARK_ESCALATION_HISTORY_MAX + 1 }, (_unused, index) => historyEntry(index));
    expect(check(seatInput({ history: overlong }))).toEqual({ ok: false, reason: 'history-too-long' });
    expect(decide({ parked: PARKED, history: overlong, round: 2, escalationSeat: SEAT })).toEqual({
      kind: 'stay-parked',
      reason: 'history-too-long',
    });

    class SubclassedHistory extends Array {}
    const subclassed = new SubclassedHistory(1);
    subclassed[0] = historyEntry();
    expect(check(seatInput({ history: subclassed }))).toEqual({ ok: false, reason: 'malformed-history' });
    const extraKey = [historyEntry()] as unknown[] & { extra?: number };
    extraKey.extra = 1;
    expect(check(seatInput({ history: extraKey }))).toEqual({ ok: false, reason: 'malformed-history' });
  });

  it('accepts a history of exactly PARK_ESCALATION_HISTORY_MAX entries and refuses one more', () => {
    const atCap = Array.from({ length: PARK_ESCALATION_HISTORY_MAX }, (_unused, index) => historyEntry(index));
    expect(check(seatInput({ history: atCap }))).toEqual(ESCALATED);
    expect(check(seatInput({ history: [...atCap, historyEntry(1)] }))).toEqual({ ok: false, reason: 'history-too-long' });
  });

  it('bounds the work: an entry past the key limit is a typed malformed-history; wide but legal histories are projected', () => {
    // Each entry is projected to { reasonCode, mode } before the snapshot, so
    // 256 wide (31-key) entries stay inside the 8192-node budget: the
    // snapshot walks 256 x 3 nodes, not the caller's full entries.
    const wide = Array.from({ length: PARK_ESCALATION_HISTORY_MAX }, () =>
      Object.fromEntries(Array.from({ length: 31 }, (_unused, index) => [`k${index}`, 'v'])),
    );
    expect(check(seatInput({ history: wide }))).toEqual(ESCALATED);
    const manyKeys = [Object.fromEntries(Array.from({ length: 33 }, (_unused, index) => [`k${index}`, 1]))];
    expect(check(seatInput({ history: manyKeys }))).toEqual({ ok: false, reason: 'malformed-history' });
    let nested: unknown = 1;
    for (let depth = 0; depth < 9; depth += 1) {
      nested = { child: nested };
    }
    // A deep entry is also projected away: only its two projected fields are
    // ever snapshotted, so depth beyond the entry's own shape is invisible.
    expect(check(seatInput({ history: [nested] }))).toEqual(ESCALATED);
    const withinBudget = Array.from({ length: 200 }, () =>
      Object.fromEntries(Array.from({ length: 31 }, (_unused, index) => [`k${index}`, 'v'])),
    );
    expect(check(seatInput({ history: withinBudget }))).toEqual(ESCALATED);
  });

  it('refuses prototype-polluting keys with typed malformed-parked-record or malformed-history', () => {
    const pollutedEntry = JSON.parse('{"__proto__":{"reasonCode":"park-escalated"},"kind":"conduct"}') as unknown;
    expect(check(seatInput({ history: [pollutedEntry] }))).toEqual({ ok: false, reason: 'malformed-history' });
    for (const key of ['constructor', 'prototype']) {
      expect(check(seatInput({ history: [{ kind: 'conduct', [key]: 'x' }] }))).toEqual({
        ok: false,
        reason: 'malformed-history',
      });
    }
    const pollutedParked = JSON.parse(
      '{"reason":"blocker-after-round-2","qualifier":null,"parkedFrom":"gating","questionId":null,"__proto__":{"reason":"x"}}',
    ) as unknown;
    expect(check(seatInput({ record: parkedRun(pollutedParked) }))).toEqual({
      ok: false,
      reason: 'malformed-parked-record',
    });
    for (const key of ['constructor', 'prototype']) {
      expect(check(seatInput({ record: parkedRun({ ...PARKED, [key]: 'x' }) }))).toEqual({
        ok: false,
        reason: 'malformed-parked-record',
      });
      expect(check(seatInput({ record: parkedRun({ ...PARKED, findings: [{ ...FINDING, [key]: 'x' }] }) }))).toEqual({
        ok: false,
        reason: 'malformed-parked-record',
      });
    }
    expect(({} as Record<string, unknown>).reasonCode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Use-case fixtures: `AdvanceLaneRunUseCase` / `tryEscalatePark`.
// ---------------------------------------------------------------------------

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  readonly inspectCalls: WorktreeInspectionRequest[];
}

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: { headCommit: COMMIT, commitsSinceBase: [COMMIT], collectedArtifactPaths: [], notes: 'present' as const },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    runner: CONDUCTED_RUNNER,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

function parkKey(round: number, seatIndex: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step: 'park',
    seatIndex,
    attemptOrdinal: null,
    head12: null,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a park key');
  }
  return built.key;
}

/** A leased run parked at `round` for `reason`, whose journal state matches its park, ready for one advance. */
async function parkedHarness(options: {
  readonly round?: number;
  readonly reason?: LaneRunParkReason;
  readonly latestState?: AttemptRecord['state'];
  readonly firstAttempt?: Partial<AttemptRecord>;
} = {}): Promise<Harness> {
  const round = options.round ?? 2;
  const ids = Array.from({ length: round + 1 }, (_unused, index) => 'attempt-example-' + String(index + 1));
  const attempts = ids.map((id, index) => attemptFixture({
    id,
    kind: index === 0 ? 'initial' : 'fix',
    fixNumber: index,
    priorAttemptId: index === 0 ? null : ids[index - 1] ?? null,
    runner: index === ids.length - 1 ? CONDUCTED_RUNNER : null,
    seatSelection: { ...SEAT_SELECTION, role: index === 0 ? 'first-pass' : 'fix', seatId: index === 0 ? 'fp-1' : 'fx-1' },
    ...(index === ids.length - 1 && options.latestState !== undefined ? { state: options.latestState } : {}),
    ...(index === 0 ? options.firstAttempt ?? {} : {}),
  }));
  const record = createdRecord({
    round,
    attemptIds: ids,
    parkCount: 1,
    parked: {
      ...PARKED,
      reason: options.reason ?? 'blocker-after-round-2',
      qualifier: options.reason === 'stop-refused' ? 'runner-refused' : null,
    },
  });
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }
  const inspectCalls: WorktreeInspectionRequest[] = [];
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    artifactPort: {
      readBriefFile: async () => null,
      readBriefManifest: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }),
      readChangedPaths: async () => [],
    },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'refused', reason: 'unused' }) },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid: makeUlidMinter(),
    worktreeInspect: {
      inspectWorktree: async (request) => {
        inspectCalls.push(request);
        return { uncommittedPaths: ['src/a.ts'], untrackedPaths: [], checkedOutCommit: COMMIT } as never;
      },
    },
  };
  const harness: Harness = { runRepo, runJournal, attemptRepo, deps, inspectCalls };
  await conduct(harness, 'parked');
  return harness;
}

function withSeat(harness: Harness, overrides: Partial<AdvanceLaneRunDependencies> = {}): AdvanceLaneRunDependencies {
  return { ...harness.deps, escalationSeat: SEAT, reviewerModel: REVIEWER, isProxy, ...overrides };
}

function advance(deps: AdvanceLaneRunDependencies, overrides: Partial<AdvanceLaneRunRequest> = {}) {
  return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...overrides,
  });
}

async function conduct(harness: Harness, state: LaneRunStateValue, mode: 'escalation-seat' | 'commit-pending' | null = null): Promise<void> {
  const appended = await harness.runJournal.append(laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, NOW, mode));
  expect(appended.outcome).toBe('appended');
}

/**
 * The advance's first `listForRun` builds facts; the second is the escalation
 * history. `second` replaces that second read and may run a side effect first.
 */
function withSecondRead(
  deps: AdvanceLaneRunDependencies,
  second: (target: LaneRunJournalAdapter) => Promise<unknown>,
): AdvanceLaneRunDependencies {
  let reads = 0;
  const runJournal = new Proxy(deps.runJournal, {
    get(target, property, receiver) {
      if (property === 'listForRun') {
        return async (runId: string) => {
          reads += 1;
          if (reads > 1) {
            return await second(target as LaneRunJournalAdapter) as never;
          }
          return target.listForRun(runId);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...deps, runJournal };
}

/** Refuses every append that matches `refuse`; all others reach the real journal. */
function withRefusedAppend(
  deps: AdvanceLaneRunDependencies,
  refuse: (entry: { readonly kind: string; readonly mode: string | null }) => boolean,
): AdvanceLaneRunDependencies {
  const runJournal = new Proxy(deps.runJournal, {
    get(target, property, receiver) {
      if (property === 'append') {
        return async (entry: Parameters<LaneRunJournalAdapter['append']>[0], fence?: Parameters<LaneRunJournalAdapter['append']>[1]) =>
          refuse(entry)
            ? { outcome: 'refused' as const, reason: 'invalid-entry' as const, detail: null }
            : target.append(entry, fence);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...deps, runJournal };
}

async function journalOf(harness: Harness) {
  return harness.runJournal.listForRun(RUN_ID);
}

/** The journal without the refusal record (a park-label keyed intent and its `escalation-refused` result): a refused escalation writes nothing else. */
async function journalWithoutRefusalOf(harness: Harness) {
  return (await journalOf(harness)).filter((entry) => entry.key === null || !entry.key.includes('/park-label/'));
}

async function escalationResults(harness: Harness) {
  return (await journalOf(harness)).filter((entry) => entry.kind === 'result' && entry.reasonCode === 'park-escalated');
}

async function parkIntents(harness: Harness) {
  return (await journalOf(harness)).filter((entry) => entry.kind === 'intent' && entry.key !== null && entry.key.includes('/park/'));
}

async function fixingConducts(harness: Harness) {
  return (await journalOf(harness)).filter((entry) => entry.kind === 'conduct' && entry.state === 'fixing');
}

describe('AdvanceLaneRunUseCase: seat escalation', () => {
  it('preserves existing parked behaviour when escalationSeat is absent', async () => {
    for (const reason of SEAT_REASONS) {
      for (const off of [{}, { escalationSeat: null }]) {
        const harness = await parkedHarness({ round: 2, reason });
        const before = await harness.runRepo.get(RUN_ID);
        const deps = { ...harness.deps, reviewerModel: REVIEWER, isProxy, ...off };
        expect(await advance(deps)).toEqual({ outcome: 'waiting', reason: 'parked' });
        expect(await journalOf(harness)).toHaveLength(1);
        expect(await escalationResults(harness)).toEqual([]);
        expect(await parkIntents(harness)).toEqual([]);
        expect(harness.inspectCalls).toEqual([]);
        expect(await harness.runRepo.get(RUN_ID)).toEqual(before);
      }
    }
  });

  it.each(SEAT_REASONS)('escalates a %s park at round 2: conduct carries the mode, result carries the detail', async (reason) => {
    const harness = await parkedHarness({ round: 2, reason });
    const before = await harness.runRepo.get(RUN_ID);
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });

    const entries = await journalOf(harness);
    const key = parkKey(2, 1);
    const conducts = await fixingConducts(harness);
    expect(conducts).toEqual([expect.objectContaining({ kind: 'conduct', state: 'fixing', mode: 'escalation-seat' })]);
    expect(await escalationResults(harness)).toEqual([
      expect.objectContaining({ outcome: 'completed', reasonCode: 'park-escalated', detail: 'escalation-seat', key }),
    ]);
    expect(await parkIntents(harness)).toEqual([expect.objectContaining({ key })]);
    const intentAt = entries.findIndex((entry) => entry.kind === 'intent' && entry.key === key);
    const conductAt = entries.findIndex((entry) => entry.kind === 'conduct' && entry.mode === 'escalation-seat');
    const resultAt = entries.findIndex((entry) => entry.kind === 'result' && entry.key === key);
    expect(intentAt).toBeGreaterThan(-1);
    expect(conductAt).toBeGreaterThan(intentAt);
    expect(resultAt).toBeGreaterThan(conductAt);

    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toBeNull();
    expect(after?.revision).toBe((before?.revision ?? 0) + 1);
    expect(after?.round).toBe(2);
    expect(harness.inspectCalls).toEqual([]);
  });

  it('refuses a second seat escalation when conduct already carries escalation-seat', async () => {
    for (const mode of ['escalation-seat', 'commit-pending'] as const) {
      const harness = await parkedHarness({ round: 2 });
      // A crash after the conduct entry, before the result: the run parked again.
      await conduct(harness, 'fixing', mode);
      await conduct(harness, 'parked');
      const before = await journalOf(harness);
      expect(await advance(withSeat(harness))).toEqual({ outcome: 'waiting', reason: 'parked' });
      expect(await journalOf(harness)).toEqual(before);
      expect(await parkIntents(harness)).toEqual([]);
      expect(await escalationResults(harness)).toEqual([]);
      expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).toBe('blocker-after-round-2');
    }
  });

  it('refuses a second seat escalation after a completed one: the re-park stays final', async () => {
    const harness = await parkedHarness({ round: 2 });
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });
    const escalated = await harness.runRepo.get(RUN_ID);
    if (escalated === null) {
      throw new Error('escalated run missing');
    }
    const reparked = await harness.runRepo.save({
      ...escalated,
      parked: { ...PARKED, reason: 'fix-no-progress' },
      parkCount: escalated.parkCount + 1,
      revision: escalated.revision + 1,
    }, { holderId: HOLDER, fence: 1, nowIso: LATER });
    expect(reparked.outcome).toBe('saved');
    await conduct(harness, 'parked');
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await escalationResults(harness)).toHaveLength(1);
    expect(await parkIntents(harness)).toHaveLength(1);
    expect(await fixingConducts(harness)).toHaveLength(1);
  });

  it('refuses seat escalation with one-way-door and with a stop-shaped park', async () => {
    for (const reason of ['one-way-door', 'stop-unconfirmed', 'stop-refused'] as const) {
      const harness = await parkedHarness({ round: 2, reason });
      expect(await advance(withSeat(harness))).toEqual({ outcome: 'waiting', reason: 'parked' });
      expect(await journalOf(harness)).toHaveLength(1);
      expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).toBe(reason);
    }
  });

  it('refuses seat escalation when escalationSeat matches reviewerModel', async () => {
    const harness = await parkedHarness({ round: 2 });
    expect(await advance(withSeat(harness, { reviewerModel: 'ESCALATION' }))).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await journalWithoutRefusalOf(harness)).toHaveLength(1);
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    // Control: the same run escalates once the seat differs from the reviewer.
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('stays parked when the advance is halted', async () => {
    const harness = await parkedHarness({ round: 2 });
    expect(await advance(withSeat(harness), { halted: true })).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await journalOf(harness)).toHaveLength(1);
    // Control: the same run escalates when it is not halted.
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('stays parked when runJournal.listForRun throws', async () => {
    const thrown = await parkedHarness({ round: 2 });
    const throwing = withSecondRead(withSeat(thrown), async () => {
      throw new Error('journal unreachable');
    });
    expect(await advance(throwing)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await journalOf(thrown)).toHaveLength(1);
    expect((await thrown.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    // Control: the same run escalates once the journal read works.
    expect(await advance(withSeat(thrown))).toEqual({ outcome: 'entered', state: 'fixing' });

    const rejected = await parkedHarness({ round: 2 });
    const rejecting = withSecondRead(withSeat(rejected), () => Promise.reject(new Error('timed out')));
    expect(await advance(rejecting)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await journalOf(rejected)).toHaveLength(1);
  });

  it('stays parked on a hostile journal history (non-array, over-long, Proxy)', async () => {
    const hostile: Array<() => unknown> = [
      () => 'not-an-array',
      () => Array.from({ length: PARK_ESCALATION_HISTORY_MAX + 1 }, (_unused, index) => historyEntry(index)),
      () => observedProxy([historyEntry()]).proxy,
    ];
    for (const history of hostile) {
      const harness = await parkedHarness({ round: 2 });
      expect(await advance(withSecondRead(withSeat(harness), async () => history()))).toEqual({
        outcome: 'waiting',
        reason: 'parked',
      });
      expect(await journalOf(harness)).toHaveLength(1);
      expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
      // Control: the same run escalates once the history read is honest.
      expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });
    }
  });

  it('returns save-refused when runRepo.save refuses on stale revision, and the conduct marker survives the crash', async () => {
    const harness = await parkedHarness({ round: 2 });
    const stale = withSecondRead(withSeat(harness), async (journal) => {
      const current = await harness.runRepo.get(RUN_ID);
      if (current === null) {
        throw new Error('run missing');
      }
      const bumped = await harness.runRepo.save({ ...current, revision: current.revision + 1 }, {
        holderId: HOLDER,
        fence: 1,
        nowIso: LATER,
      });
      expect(bumped.outcome).toBe('saved');
      return journal.listForRun(RUN_ID);
    });
    expect(await advance(stale)).toEqual({ outcome: 'refused', reason: 'save-refused' });
    expect(await escalationResults(harness)).toEqual([]);
    expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).toBe('blocker-after-round-2');

    // The conduct entry was written before the refused save and carries the
    // marker by itself: the journal now refuses any further escalation.
    expect(await fixingConducts(harness)).toEqual([expect.objectContaining({ mode: 'escalation-seat' })]);
    const history = await journalOf(harness);
    const current = await harness.runRepo.get(RUN_ID);
    expect(check({
      record: current,
      state: 'parked',
      stopMode: null,
      expectedRevision: current?.revision,
      history,
      escalationSeat: SEAT,
      reviewerModel: REVIEWER,
      isProxy,
    })).toEqual({ ok: false, reason: 'already-escalated' });
  });

  it('returns refused when runRepo.save or the journal refuses during seat escalation', async () => {
    const journal = await parkedHarness({ round: 2 });
    (journal.deps as { newUlid: () => string }).newUlid = () => FIRST_ULID;
    expect(await advance(withSeat(journal))).toMatchObject({
      outcome: 'refused',
      reason: 'journal-refused',
      journalRefusal: 'duplicate-entry-id',
    });
    expect((await journal.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(await escalationResults(journal)).toEqual([]);

    const conduct = await parkedHarness({ round: 2 });
    const refusedConduct = withRefusedAppend(withSeat(conduct), (entry) => entry.kind === 'conduct' && entry.mode === 'escalation-seat');
    expect(await advance(refusedConduct)).toEqual({
      outcome: 'refused',
      reason: 'journal-refused',
      journalRefusal: 'invalid-entry',
      detail: null,
    });
    expect((await conduct.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect(await escalationResults(conduct)).toEqual([]);

    const result = await parkedHarness({ round: 2 });
    const refusedResult = withRefusedAppend(withSeat(result), (entry) => entry.kind === 'result');
    expect(await advance(refusedResult)).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    expect((await result.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(await escalationResults(result)).toEqual([]);
  });

  it('stays parked when an eligible park has an ended latest attempt', async () => {
    const harness = await parkedHarness({ round: 2, reason: 'seat-plan-exhausted', latestState: 'ended' });
    const before = await harness.runRepo.get(RUN_ID);
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await journalWithoutRefusalOf(harness)).toHaveLength(1);
    expect(await escalationResults(harness)).toEqual([]);
    expect(await fixingConducts(harness)).toEqual([]);
    expect(await harness.runRepo.get(RUN_ID)).toEqual(before);
    // Control: the same park whose latest attempt collected escalates.
    const collected = await parkedHarness({ round: 2, reason: 'seat-plan-exhausted' });
    expect(await advance(withSeat(collected))).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('stays parked when the frozen seat plan is missing or invalid', async () => {
    const invalidPlans: unknown[] = [null, { version: 1 }];
    for (const seatPlan of invalidPlans) {
      const harness = await parkedHarness({ round: 2, firstAttempt: { seatPlan: seatPlan as AttemptRecord['seatPlan'] } });
      const before = await harness.runRepo.get(RUN_ID);
      expect(await advance(withSeat(harness))).toEqual({ outcome: 'waiting', reason: 'parked' });
      expect(await journalWithoutRefusalOf(harness)).toHaveLength(1);
      expect(await escalationResults(harness)).toEqual([]);
      expect(await harness.runRepo.get(RUN_ID)).toEqual(before);
    }
    // Control: the same run with a valid frozen plan escalates.
    const valid = await parkedHarness({ round: 2 });
    expect(await advance(withSeat(valid))).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('stays parked when escalationSeat is absent from the frozen plan fix seats', async () => {
    const harness = await parkedHarness({ round: 2 });
    const before = await harness.runRepo.get(RUN_ID);
    expect(await advance(withSeat(harness, { escalationSeat: 'other-seat' }))).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await journalWithoutRefusalOf(harness)).toHaveLength(1);
    expect(await escalationResults(harness)).toEqual([]);
    expect(await harness.runRepo.get(RUN_ID)).toEqual(before);
    // Control: the configured seat, which the plan lists as a fix seat, escalates.
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('does not use the seat path below round 2: round 1 keeps the commit-pending dirty-worktree escalation', async () => {
    const harness = await parkedHarness({ round: 1, reason: 'fix-no-progress' });
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(harness.inspectCalls).toHaveLength(1);
    expect(await escalationResults(harness)).toEqual([
      expect.objectContaining({ outcome: 'completed', detail: 'commit-pending' }),
    ]);
    expect(await fixingConducts(harness)).toEqual([expect.objectContaining({ mode: null })]);
  });
});

describe('run journal: the escalation-seat conduct mode', () => {
  it('accepts escalation-seat only on a conduct into fixing', async () => {
    const harness = await parkedHarness({ round: 2 });
    const mint = harness.deps.newUlid;
    const accepted = await harness.runJournal.append(laneRunConductEntry(mint(), RUN_ID, 'fixing', NOW, 'escalation-seat'));
    expect(accepted.outcome).toBe('appended');
    const otherState = await harness.runJournal.append(laneRunConductEntry(mint(), RUN_ID, 'collecting', NOW, 'escalation-seat'));
    expect(otherState).toMatchObject({ outcome: 'refused', reason: 'invalid-entry' });
    const onIntent = await harness.runJournal.append({
      ...laneRunIntentEntry(mint(), RUN_ID, parkKey(2, 7), null, NOW),
      mode: 'escalation-seat',
    });
    expect(onIntent).toMatchObject({ outcome: 'refused', reason: 'invalid-entry' });
    const unknown = await harness.runJournal.append({
      ...laneRunConductEntry(mint(), RUN_ID, 'fixing', NOW),
      mode: 'escalation-other' as never,
    });
    expect(unknown).toMatchObject({ outcome: 'refused', reason: 'invalid-entry' });
  });

  it('projects an escalation-seat conduct through the board reads instead of failing closed with bad-mode', async () => {
    const harness = await parkedHarness({ round: 2 });
    expect(await advance(withSeat(harness))).toEqual({ outcome: 'entered', state: 'fixing' });
    const reads = new LaneRunBoardReads({
      runRepo: harness.runRepo,
      runJournal: harness.runJournal,
      halt: new ConductorHaltAdapter(),
      driverLease: new ConductorDriverLeaseAdapter(),
      attemptRepo: harness.attemptRepo,
      executionJournal: new ExecutionJournalAdapter(),
      workOrderRepo: new WorkOrderRepositoryAdapter(),
    });
    const result = await reads.readJournalForRun({ runId: RUN_ID });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      return;
    }
    expect(result.entries.filter((entry) => entry.kind === 'conduct' && entry.state === 'fixing')).toEqual([
      expect.objectContaining({ mode: 'escalation-seat' }),
    ]);
  });

  it('builds a conduct entry with the given mode and a null mode by default', () => {
    expect(laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'fixing', NOW).mode).toBeNull();
    expect(laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'fixing', NOW, 'escalation-seat').mode).toBe('escalation-seat');
    expect(laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'fixing', NOW, 'commit-pending').mode).toBe('commit-pending');
  });
});
