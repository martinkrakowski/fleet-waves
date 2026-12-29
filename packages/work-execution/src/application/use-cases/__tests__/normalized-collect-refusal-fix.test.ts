/**
 * CDR1b1: a round-1 `collect` that refused with a normalized worktree refusal leaves its attempt `ended`
 * (never collected or cancelled). The next fix attempt, prepared and dispatched from the collected round-0
 * attempt, excuses that ended sibling only when the run journal proves the normalized refusal, and every
 * other path (absent ports, unreadable reads, other reason codes, other states) keeps refusing.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import {
  laneRunAttemptCollectRefusalNormalized,
  laneRunIntentEntry,
  laneRunResultEntry,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const NORMALIZED_CODES = ['edit-only-diff-findings', 'edits-outside-owned-paths', 'staged-content-findings'] as const;

function stepKey(
  round: number,
  step: 'dispatch' | 'prepare' | 'collect',
  attemptOrdinal: number | null,
  seatIndex = 0,
): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step,
    seatIndex,
    attemptOrdinal,
    head12: null,
    retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

let entryCounter = 0;
function entryId(): string {
  entryCounter += 1;
  return '01JB000000000000000000' + String(entryCounter).padStart(4, '0');
}

function intent(key: string, mintedId: string | null): LaneRunJournalEntryRecord {
  return laneRunIntentEntry(entryId(), RUN_ID, key, mintedId, NOW);
}

function result(
  key: string,
  outcome: 'completed' | 'refused',
  reasonCode: LaneRunResultReasonCode,
): LaneRunJournalEntryRecord {
  return laneRunResultEntry(entryId(), RUN_ID, key, outcome, reasonCode, NOW);
}

/** Round 0 dispatched and collected attempt-1; round 1 dispatched attempt-2 whose collect refused with `code`. */
function roundOneRefusal(code: LaneRunResultReasonCode, outcome: 'completed' | 'refused' = 'refused'): LaneRunJournalEntryRecord[] {
  return [
    intent(stepKey(0, 'dispatch', 1), 'attempt-1'),
    result(stepKey(0, 'dispatch', 1), 'completed', 'dispatch-started'),
    intent(stepKey(0, 'collect', 1), null),
    result(stepKey(0, 'collect', 1), 'completed', 'collected'),
    intent(stepKey(1, 'dispatch', 2), 'attempt-2'),
    result(stepKey(1, 'dispatch', 2), 'completed', 'dispatch-started'),
    intent(stepKey(1, 'collect', 2), null),
    result(stepKey(1, 'collect', 2), outcome, code),
  ];
}

/** The round-2 prepare, journalled after the refusal: it is then the run's latest step-key result. */
function roundTwoPrepare(): LaneRunJournalEntryRecord[] {
  return [
    intent(stepKey(2, 'prepare', 3), 'attempt-3'),
    result(stepKey(2, 'prepare', 3), 'completed', 'prepared'),
  ];
}

describe('laneRunAttemptCollectRefusalNormalized', () => {
  it.each(NORMALIZED_CODES)('is true for a %s collect refusal, also after the round-2 prepare completed', (code) => {
    const entries = roundOneRefusal(code);
    expect(laneRunAttemptCollectRefusalNormalized(entries, RUN_ID, 'attempt-2')).toBe(true);
    expect(laneRunAttemptCollectRefusalNormalized([...entries, ...roundTwoPrepare()], RUN_ID, 'attempt-2')).toBe(true);
  });

  it('is false for the collected round-0 attempt and for an attempt the run never placed', () => {
    const entries = roundOneRefusal('edit-only-diff-findings');
    expect(laneRunAttemptCollectRefusalNormalized(entries, RUN_ID, 'attempt-1')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized(entries, RUN_ID, 'attempt-9')).toBe(false);
  });

  it('is false for other reason codes, a missing collect result, or a later collect that completed', () => {
    for (const code of ['collect-refused', 'edit-only-refused', 'no-completion-receipt'] as const) {
      expect(laneRunAttemptCollectRefusalNormalized(roundOneRefusal(code), RUN_ID, 'attempt-2')).toBe(false);
    }
    expect(laneRunAttemptCollectRefusalNormalized(roundOneRefusal('edit-only-diff-findings').slice(0, 6), RUN_ID, 'attempt-2')).toBe(false);
    const retried = [...roundOneRefusal('edit-only-diff-findings'), result(stepKey(1, 'collect', 2), 'completed', 'collected')];
    expect(laneRunAttemptCollectRefusalNormalized(retried, RUN_ID, 'attempt-2')).toBe(false);
  });

  it('ignores a collect result of another ordinal, round or seat', () => {
    const entries = [
      ...roundOneRefusal('collect-refused'),
      result(stepKey(1, 'collect', 3), 'refused', 'edit-only-diff-findings'),
      result(stepKey(2, 'collect', 2), 'refused', 'edit-only-diff-findings'),
      result(stepKey(1, 'collect', 2, 1), 'refused', 'edit-only-diff-findings'),
    ];
    expect(laneRunAttemptCollectRefusalNormalized(entries, RUN_ID, 'attempt-2')).toBe(false);
  });

  it('returns false on null, non-array, invalid ids, or throwing getter', () => {
    const entries = roundOneRefusal('edit-only-diff-findings');
    expect(laneRunAttemptCollectRefusalNormalized(null as never, RUN_ID, 'attempt-2')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized(undefined as never, RUN_ID, 'attempt-2')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized({} as never, RUN_ID, 'attempt-2')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized(entries, 'run-not-valid', 'attempt-2')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized(entries, undefined as never, 'attempt-2')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized(entries, RUN_ID, '')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized(entries, RUN_ID, 7 as never)).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized([null as never, ...entries], RUN_ID, 'attempt-2')).toBe(false);
    const throwing = {
      get kind(): string {
        throw new Error('getter must not escape');
      },
    } as unknown as LaneRunJournalEntryRecord;
    expect(laneRunAttemptCollectRefusalNormalized([...entries, throwing], RUN_ID, 'attempt-2')).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized([throwing, ...entries], RUN_ID, 'attempt-2')).toBe(false);
  });
});

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: { headCommit: 'b'.repeat(40), commitsSinceBase: ['b'.repeat(40)], collectedArtifactPaths: [], notes: 'present' },
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

function makeAttemptRepo(attempts: readonly AttemptRecord[]) {
  const byId = new Map(attempts.map((a) => [a.id, a]));
  return {
    async saveAttempt(record: AttemptRecord): Promise<void> {
      byId.set(record.id, record);
    },
    async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
      return byId.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
      return [...byId.values()].filter((a) => a.workOrderId === workOrderId);
    },
    async listAllAttempts(): Promise<readonly AttemptRecord[]> {
      return [...byId.values()];
    },
  };
}

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  return { runId: RUN_ID, workOrderId: 'wo-1', attemptIds: ['attempt-1', 'attempt-2'], ...overrides } as unknown as LaneRunRecord;
}

interface Ports {
  readonly runRepo: { list(): Promise<readonly LaneRunRecord[]> };
  readonly runJournal: { listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]> };
}

function ports(
  entries: readonly LaneRunJournalEntryRecord[],
  options: { runs?: () => Promise<unknown>; journal?: () => Promise<unknown> } = {},
): Ports {
  return {
    runRepo: { list: (options.runs ?? (async () => [runRecord()])) as Ports['runRepo']['list'] },
    runJournal: { listForRun: (options.journal ?? (async () => entries)) as Ports['runJournal']['listForRun'] },
  };
}

const THROWS = (): Promise<unknown> => Promise.reject(new Error('store unreadable'));
const ENDED_REFUSAL =
  'Attempt attempt-2 on the same work order is ended; a fix attempt starts only after it is collected or cancelled';

const PREPARE_REQUEST = {
  fixAttemptId: 'attempt-3',
  workOrderId: 'wo-1',
  priorAttemptId: 'attempt-1',
  numberedFixes: ['1. example fix'],
  nowIso: NOW,
};

const DISPATCH_REQUEST = {
  attemptId: 'attempt-3',
  workOrderId: 'wo-1',
  worktreePath: '/lanes/attempt-1',
  briefPackagePath: '.lane/brief.md',
  briefDigest: 'digest-example',
  baseCommit: 'abc123',
  stepLimit: 40,
  timeLimitSeconds: 3600,
  nowIso: NOW,
};

/** What dispatch answers once it is past the prior-settled check: the reservation step is next. */
const DISPATCH_PAST_PRIOR = { outcome: 'refused', reason: 'No active capacity reservation for attempt' };

function siblingAttempts(overrides: Partial<AttemptRecord> = {}): AttemptRecord[] {
  return [
    attempt(),
    attempt({ id: 'attempt-2', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-1', state: 'ended', artifacts: null, ...overrides }),
  ];
}

async function prepare(attempts: readonly AttemptRecord[], laneRun: Partial<Ports> | undefined) {
  const attemptRepo = makeAttemptRepo(attempts);
  const useCase = new PrepareFixAttemptUseCase({
    attemptRepo: attemptRepo as unknown as AttemptRepositoryPort,
    ...(laneRun?.runRepo === undefined ? {} : { runRepo: laneRun.runRepo }),
    ...(laneRun?.runJournal === undefined ? {} : { runJournal: laneRun.runJournal }),
  });
  return useCase.prepareFixAttempt(PREPARE_REQUEST);
}

async function dispatch(attempts: readonly AttemptRecord[], laneRun: Partial<Ports> | undefined) {
  const attemptRepo = makeAttemptRepo([
    ...attempts,
    attempt({ id: 'attempt-3', kind: 'fix', fixNumber: 2, priorAttemptId: 'attempt-1', state: 'intent-recorded', artifacts: null }),
  ]);
  let reservationReads = 0;
  const journal = {
    async listActiveReservations() {
      reservationReads += 1;
      return [];
    },
  };
  const unreachable = new Proxy({}, { get: () => () => Promise.reject(new Error('must not be called')) });
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo: {
      async findWorkOrderById() {
        return {
          id: 'wo-1', projectId: 'proj-1', taskId: 'task-1', laneId: 'lane-1',
          repository: 'git@example.org:acme/app.git', baseCommit: 'abc123', ownedPaths: ['packages/app-a/**'],
          policyRevision: 'policy-7', prerequisiteWorkOrderIds: [], state: 'implementing', revision: 1,
          createdAtIso: NOW, updatedAtIso: NOW,
        };
      },
      async saveWorkOrder() {},
      async listWorkOrdersByProject() {
        return [];
      },
    } as unknown as WorkOrderRepositoryPort,
    attemptRepo: attemptRepo as unknown as AttemptRepositoryPort,
    journal: journal as unknown as ExecutionJournalPort,
    workspace: unreachable as unknown as WorkspacePort,
    runner: unreachable as unknown as ExecutionRunnerPort,
    ...(laneRun?.runRepo === undefined ? {} : { runRepo: laneRun.runRepo }),
    ...(laneRun?.runJournal === undefined ? {} : { runJournal: laneRun.runJournal }),
  });
  const answer = await useCase.dispatchAttempt(DISPATCH_REQUEST as Parameters<DispatchAttemptUseCase['dispatchAttempt']>[0]);
  return { answer, reservationReads: () => reservationReads };
}

async function expectBothRefuse(
  attempts: readonly AttemptRecord[],
  laneRun: Partial<Ports> | undefined,
  reason: string,
): Promise<void> {
  expect(await prepare(attempts, laneRun)).toEqual({ outcome: 'refused', reason });
  const dispatched = await dispatch(attempts, laneRun);
  expect(dispatched.answer).toEqual({ outcome: 'refused', reason });
  expect(dispatched.reservationReads()).toBe(0);
}

describe('fix prepare and dispatch after a normalized collect refusal', () => {
  it.each(NORMALIZED_CODES)(
    'prepares and dispatches round-2 fix attempt after round-1 normalized collect refusal (%s)',
    async (code) => {
      const entries = [...roundOneRefusal(code), ...roundTwoPrepare()];
      const prepared = await prepare(siblingAttempts(), ports(entries));
      expect(prepared.outcome).toBe('prepared');
      const dispatched = await dispatch(siblingAttempts(), ports(entries));
      expect(dispatched.answer).toEqual(DISPATCH_PAST_PRIOR);
      expect(dispatched.reservationReads()).toBe(1);
    },
  );

  it('also passes before the round-2 prepare was journalled', async () => {
    const entries = roundOneRefusal('edit-only-diff-findings');
    expect((await prepare(siblingAttempts(), ports(entries))).outcome).toBe('prepared');
    expect((await dispatch(siblingAttempts(), ports(entries))).answer).toEqual(DISPATCH_PAST_PRIOR);
  });

  it('PrepareFixAttemptUseCase refuses an ended sibling when laneRun ports are omitted', async () => {
    expect(await prepare(siblingAttempts(), undefined)).toEqual({ outcome: 'refused', reason: ENDED_REFUSAL });
    const entries = roundOneRefusal('edit-only-diff-findings');
    const { runRepo, runJournal } = ports(entries);
    expect(await prepare(siblingAttempts(), { runRepo })).toEqual({ outcome: 'refused', reason: ENDED_REFUSAL });
    expect(await prepare(siblingAttempts(), { runJournal })).toEqual({ outcome: 'refused', reason: ENDED_REFUSAL });
  });

  it('DispatchAttemptUseCase refuses an ended sibling when laneRun ports are omitted', async () => {
    const entries = roundOneRefusal('edit-only-diff-findings');
    const { runRepo, runJournal } = ports(entries);
    for (const laneRun of [undefined, { runRepo }, { runJournal }]) {
      const dispatched = await dispatch(siblingAttempts(), laneRun);
      expect(dispatched.answer).toEqual({ outcome: 'refused', reason: ENDED_REFUSAL });
      expect(dispatched.reservationReads()).toBe(0);
    }
  });

  it('refuses an ended sibling when runRepo.list throws or returns non-array', async () => {
    const entries = roundOneRefusal('edit-only-diff-findings');
    for (const runs of [THROWS, async () => null, async () => ({ not: 'an array' }), async () => [runRecord({ attemptIds: null })], async () => [runRecord({ workOrderId: 'wo-2' })], async () => []]) {
      await expectBothRefuse(siblingAttempts(), ports(entries, { runs }), ENDED_REFUSAL);
    }
    const throwingIds = runRecord();
    Object.defineProperty(throwingIds, 'attemptIds', {
      get() {
        throw new Error('getter must not escape');
      },
    });
    await expectBothRefuse(siblingAttempts(), ports(entries, { runs: async () => [throwingIds] }), ENDED_REFUSAL);
  });

  it('refuses an ended sibling when runJournal.listForRun throws or returns non-array', async () => {
    for (const journal of [THROWS, async () => null, async () => undefined, async () => ({ not: 'an array' })]) {
      await expectBothRefuse(siblingAttempts(), ports([], { journal }), ENDED_REFUSAL);
    }
  });

  it('refuses an ended sibling whose collect refusal was not normalized or was later collected', async () => {
    const cases: LaneRunJournalEntryRecord[][] = [
      roundOneRefusal('collect-refused'),
      roundOneRefusal('edit-only-refused'),
      roundOneRefusal('no-completion-receipt'),
      roundOneRefusal('edit-only-diff-findings').slice(0, 6),
      [...roundOneRefusal('edit-only-diff-findings'), result(stepKey(1, 'collect', 2), 'completed', 'collected')],
    ];
    for (const entries of cases) {
      await expectBothRefuse(siblingAttempts(), ports(entries), ENDED_REFUSAL);
    }
  });

  it('never excuses a running, dispatching, reconciling, or blocked sibling', async () => {
    const entries = [...roundOneRefusal('edit-only-diff-findings'), ...roundTwoPrepare()];
    for (const state of ['running', 'dispatching', 'reconciling', 'blocked'] as const) {
      await expectBothRefuse(
        siblingAttempts({ state }),
        ports(entries),
        `Attempt attempt-2 on the same work order is ${state}; a fix attempt starts only after it is collected or cancelled`,
      );
    }
  });

  it('refuses when priorAttemptId itself is ended even with normalized collect refusal', async () => {
    const entries = roundOneRefusal('edit-only-diff-findings');
    const attempts = [
      attempt({ id: 'attempt-1', state: 'ended' }),
      attempt({ id: 'attempt-2', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-1', state: 'ended', artifacts: null }),
    ];
    await expectBothRefuse(
      attempts,
      ports(entries, { runs: async () => [runRecord({ attemptIds: ['attempt-1', 'attempt-2'] })] }),
      'Prior attempt attempt-1 is ended; a fix attempt starts only after it is collected or cancelled',
    );
  });
});
