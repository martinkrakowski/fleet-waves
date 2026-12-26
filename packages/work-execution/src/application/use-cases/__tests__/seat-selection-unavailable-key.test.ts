/**
 * Seat keys and seat identity: a prepare key that already holds another
 * attempt's entries is refused, and unavailability is held per (id, tool,
 * model), so seats sharing an id do not collide. Every store is in-memory.
 */

import { describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, CapacityReservationRecord } from '../../../domain/execution-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import {
  coolingSeatIds,
  lookupSeatUnavailability,
  seatUnavailabilityKey,
  selectPreMergeSeat,
  selectReviewSeat,
  selectSeat,
  type SeatUnavailability,
} from '../../../domain/seat-selection.js';
import { SeatPlan, type SeatPlanSeat } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { keyRecordedSeat } from '../advance-lane-run/fix-seat-key.js';
import type { AdvanceStepContext } from '../advance-lane-run/step-context.js';
import { gatherSeatSelectionFacts, type GatherSeatSelectionDependencies } from '../gather-seat-selection-facts.js';
import { CommitSeatSelectionUseCase } from '../CommitSeatSelectionUseCase.use-case.js';
import type { CommitSeatSelectionDependencies } from '../CommitSeatSelectionUseCase.use-case.js';
import { PreviewSeatSelectionUseCase } from '../PreviewSeatSelectionUseCase.use-case.js';
import type { PreviewSeatSelectionDependencies } from '../PreviewSeatSelectionUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const RUN_ID = 'run-01JA0000000000000000000000';
const PROJECT = 'project-example-1';
const HEAD = 'b'.repeat(40);

const SHARED_A: SeatPlanSeat = { id: 's1', tool: 'opencode', model: 'alpha/model-a' };
const SHARED_B: SeatPlanSeat = { id: 's1', tool: 'agy', model: 'beta/model-b' };
const OTHER: SeatPlanSeat = { id: 's2', tool: 'opencode', model: 'gamma/model-c' };

function stepKey(step: 'prepare' | 'code-review', seatIndex: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: step === 'prepare' ? 1 : 0,
    step,
    seatIndex,
    attemptOrdinal: step === 'prepare' ? 2 : null,
    head12: step === 'prepare' ? null : HEAD.slice(0, 12),
    retry: null,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return built.key;
}

const SEAT_KEY = stepKey('prepare', 1);
const ATTEMPT_ID = 'attempt-example-2';

function intent(mintedId: string | null): LaneRunJournalEntryRecord {
  return laneRunIntentEntry('01JB0000000000000000000001', RUN_ID, SEAT_KEY, mintedId, NOW);
}

function result(outcome: LaneRunJournalOutcome): LaneRunJournalEntryRecord {
  return laneRunResultEntry('01JB0000000000000000000002', RUN_ID, SEAT_KEY, outcome, 'prepared', NOW);
}

async function keyOver(existing: readonly LaneRunJournalEntryRecord[]) {
  const append = vi.fn(async (_entry: LaneRunJournalEntryRecord) => ({ outcome: 'appended' as const }));
  const ctx = {
    deps: { runJournal: { listForKey: async () => existing, append }, newUlid: () => '01JB0000000000000000000009' },
  } as unknown as AdvanceStepContext;
  const attempt = { id: ATTEMPT_ID, seatSelection: { seatIndex: 1, ticket: 0 } } as unknown as AttemptRecord;
  const request = { runId: RUN_ID, nowIso: NOW, lease: null } as unknown as AdvanceLaneRunRequest;
  const refusal = await keyRecordedSeat(ctx, request, stepKey('prepare', 0), attempt);
  return { refusal, appended: append.mock.calls.map(([entry]) => entry.kind) };
}

describe('keying a fix attempt by its recorded seat', () => {
  it.each([['another attempt', 'attempt-example-9'], ['no attempt', null]])(
    'refuses with foreign-intent detail when the committed seat prepare key already holds a foreign intent (%s)',
    async (_name, mintedId) => {
      expect(await keyOver([intent(mintedId)])).toEqual({
        refusal: { reason: 'journal-refused', journalRefusal: 'duplicate-key', detail: 'foreign-intent' },
        appended: [],
      });
    },
  );

  it('refuses when the committed seat prepare key holds a stray result without an intent for the attempt', async () => {
    expect(await keyOver([result('completed')])).toEqual({
      refusal: { reason: 'journal-refused', journalRefusal: 'result-without-intent', detail: null },
      appended: [],
    });
  });

  it.each(['ambiguous', 'uncertain'] as const)(
    'finalizes a key that has the attempt intent and only an ambiguous result (%s)',
    async (outcome) => {
      expect(await keyOver([intent(ATTEMPT_ID), result(outcome)])).toEqual({ refusal: null, appended: ['result'] });
    },
  );

  it('skips appending when the key already has the attempt intent and a final completed result', async () => {
    expect(await keyOver([intent(ATTEMPT_ID), result('completed')])).toEqual({ refusal: null, appended: [] });
  });
});

function reservation(hostName: string): CapacityReservationRecord {
  return { hostName, held: true } as unknown as CapacityReservationRecord;
}

function attemptOf(overrides: Record<string, unknown> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    stopReason: 'rate-limited',
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 's1', model: SHARED_A.model, tool: 'opencode' },
    artifacts: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  } as unknown as AttemptRecord;
}

const AGY_ONLY: SeatPlanSeat = { id: 's3', tool: 'agy', model: 'beta/model-b' };

const PLAN = {
  version: 1 as const,
  'first-pass': [SHARED_A, OTHER],
  fix: [{ id: 'fx-1', tool: 'opencode', model: 'alpha/model-a' }],
  review: [{ id: 'rv-1', tool: 'review-cli', model: 'delta/review' }],
};

function catalogOf(plan: unknown) {
  const seats = [SHARED_A, OTHER, AGY_ONLY, ...PLAN.fix, ...PLAN.review].map((seat) => ({
    ...seat,
    health: 'healthy',
  }));
  return {
    readSeatCatalog: () => ({ outcome: 'ok', catalog: { seats } }),
    readSeatPlan: () => ({ plan }),
  };
}

/** Deps with the agy host full, so only the agy seat is busy. */
function depsOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const order = { id: 'wo-example-1', projectId: PROJECT };
  return {
    seatCatalog: catalogOf(PLAN),
    workOrderRepo: {
      findWorkOrderById: async () => order,
      listWorkOrdersByProject: async () => [order],
    },
    attemptRepo: { listAttemptsByWorkOrder: async () => [], listAllAttempts: async () => [] },
    seatTicketRepo: { findSeatTicket: async () => null, saveSeatTicket: async () => 'saved' },
    seatObservationRepo: { listSeatObservations: async () => [] },
    executionJournal: { listActiveReservations: async () => [reservation('agy-1')] },
    hosts: [
      { name: 'agy-1', kind: 'agy', maxLanes: 1 },
      { name: 'oc-1', kind: 'opencode', maxLanes: 4 },
    ],
    nowIso: () => NOW,
    ...overrides,
  };
}

async function gather(overrides: Record<string, unknown> = {}) {
  const gathered = await gatherSeatSelectionFacts(depsOf(overrides) as unknown as GatherSeatSelectionDependencies, {
    projectId: PROJECT,
    role: 'first-pass',
    nowIso: NOW,
    requestSeats: [SHARED_B, SHARED_A],
  });
  if (gathered.outcome !== 'ok') {
    throw new Error(gathered.reason);
  }
  return gathered.facts;
}

/** A budget port that answers `verdict` for one provider and allows every other. */
function budgetPort(refused: string, verdict: () => unknown) {
  return {
    checkProvider: async ({ provider }: { provider: string }) => (provider === refused ? verdict() : { allowed: true }),
  };
}

describe('unavailability per seat id, tool and model', () => {
  const unknownVerdict = (): never => {
    throw new Error('unreadable');
  };

  it.each([
    ['busy', {}, SHARED_B, SHARED_A],
    [
      'budget-exhausted',
      { hosts: [], spendBudget: budgetPort('alpha', () => ({ allowed: false, reason: 'budget-exhausted' })) },
      SHARED_A,
      SHARED_B,
    ],
    ['budget-unknown', { hosts: [], spendBudget: budgetPort('beta', unknownVerdict) }, SHARED_B, SHARED_A],
  ])(
    'keys busy and budget unavailability by seat id, tool, and model without colliding across seats sharing an id (%s)',
    async (reason, overrides, blocked, free) => {
      const facts = await gather(overrides);
      expect(lookupSeatUnavailability(facts.unavailable, blocked)).toEqual({ reason });
      expect(lookupSeatUnavailability(facts.unavailable, free)).toBeUndefined();
      expect(facts.skipped).toEqual([{ id: 's1', reason }]);
    },
  );

  it('preserves id-keyed cooling reason and until when a cooling seat is also busy', async () => {
    const attemptRepo = {
      listAttemptsByWorkOrder: async () => [],
      listAllAttempts: async () => [attemptOf()],
    };
    const facts = await gather({ attemptRepo, spendBudget: budgetPort('beta', unknownVerdict) });
    const cooling = { reason: 'cooling', until: '2026-10-27T11:00:00.000Z' };
    expect(lookupSeatUnavailability(facts.unavailable, SHARED_B)).toEqual(cooling);
    expect([...facts.unavailable.keys()]).toEqual(['s1']);
    // The id-keyed entry covers each requested seat of that id.
    const skippedSeat = { id: 's1', ...cooling };
    expect(facts.skipped).toEqual([skippedSeat, skippedSeat]);
  });

  it('marks a busy seat from requestSeats unavailable during CommitSeatSelectionUseCase', async () => {
    const deps = depsOf({ sameModelFamily: () => false }) as unknown as CommitSeatSelectionDependencies;
    const committed = await new CommitSeatSelectionUseCase(deps).commitSeatSelection({
      projectId: PROJECT,
      role: 'first-pass',
      seatPlan: { ...PLAN, 'first-pass': [AGY_ONLY, OTHER] },
    });
    expect(committed).toMatchObject({ outcome: 'selected', seatIndex: 1, availableCount: 1 });
  });

  it('marks a busy pinned review seat unavailable in PreviewSeatSelectionUseCase', async () => {
    const key = stepKey('code-review', 0);
    const journal = [
      laneRunIntentEntry('01JB0000000000000000000003', RUN_ID, key, null, NOW),
      laneRunResultEntry('01JB0000000000000000000004', RUN_ID, key, 'completed', 'review-failed', NOW),
    ];
    const deps = depsOf({
      attemptRepo: {
        listAttemptsByWorkOrder: async () => [attemptOf({ stopReason: 'none', artifacts: { headCommit: HEAD } })],
        listAllAttempts: async () => [],
      },
      laneRunJournal: { listForRun: async () => journal },
      runId: RUN_ID,
      sameModelFamily: () => false,
      hosts: [{ name: 'oc-1', kind: 'review-cli', maxLanes: 1 }],
      executionJournal: { listActiveReservations: async () => [reservation('oc-1')] },
    }) as unknown as PreviewSeatSelectionDependencies;
    const preview = await new PreviewSeatSelectionUseCase(deps).execute({
      projectId: PROJECT,
      role: 'review',
      kind: 'code-review',
      workOrderId: 'wo-example-1',
      nowIso: NOW,
    });
    expect(preview).toMatchObject({ outcome: 'exhausted', reason: 'pinned-seat-unavailable' });
  });

  it.each([undefined, 0])('selectors block only the matching seat (rotation start %s)', (rotationStart) => {
    const seats = [SHARED_A, OTHER];
    const plan = SeatPlan.create({ ...PLAN, 'first-pass': seats, review: seats }).value!;
    const unavailable = new Map<string, SeatUnavailability>([[seatUnavailabilityKey(SHARED_A), { reason: 'busy' }]]);
    const common = { unavailable, ...(rotationStart === undefined ? {} : { rotationStart }) };
    const review = { ...common, sameFamily: () => false };
    expect(selectSeat({ ...common, plan, role: 'first-pass', history: [] })).toMatchObject({ seatIndex: 1 });
    expect(selectReviewSeat({ ...review, plan, round: 0, implementerModels: [] })).toMatchObject({ seatIndex: 1 });
    expect(selectPreMergeSeat({ ...review, seats, attempts: [] })).toMatchObject({ seatIndex: 1 });
  });
});

describe('cooling after a refusal', () => {
  function cooled(overrides: Record<string, unknown>): boolean {
    return coolingSeatIds({
      attempts: [attemptOf(overrides)],
      observations: [],
      nowIso: NOW,
      cooldownMinutes: 60,
      observationCooldownMinutes: 0,
    }).has('s1');
  }

  it('does not cool the overridden seat id when a refusal came from a different override model', () => {
    const other = { model: OTHER.model };
    const same = { model: ` ${SHARED_A.model} ` };
    expect(cooled({ seatOverride: other })).toBe(false);
    expect(cooled({ runner: other })).toBe(false);
    expect(cooled({ seatOverride: same })).toBe(true);
    // The override's model is read before the runner's.
    expect(cooled({ seatOverride: same, runner: other })).toBe(true);
    // A blank override model is absent: the runner's model decides, either way.
    expect(cooled({ seatOverride: { model: '' }, runner: other })).toBe(false);
    expect(cooled({ seatOverride: { model: '  ' }, runner: other })).toBe(false);
    expect(cooled({ seatOverride: { model: '' }, runner: same })).toBe(true);
    expect(cooled({ seatOverride: { model: '  ' }, runner: same })).toBe(true);
  });
});
