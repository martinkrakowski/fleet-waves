/**
 * FXN1: PrepareFixAttemptUseCase numbers a fix attempt as 1 + the highest valid fixNumber among the
 * attempts of the run that holds the prior attempt (the prior's own fixNumber is the floor), so
 * fixNumber is strictly increasing per run even when a normalized collect refusal makes round 2 chain
 * to the round-0 attempt.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';

const WORK_ORDER_ID = 'wo-1';

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-0',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-0',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

function makeAttemptRepo(seed: readonly AttemptRecord[]) {
  const attempts = new Map<string, AttemptRecord>(seed.map((a) => [a.id, a]));
  let saveCalls = 0;
  let listOverride: ((call: number) => unknown) | undefined;
  let listCalls = 0;
  return {
    attempts,
    saveCalls: () => saveCalls,
    setListOverride(override: (call: number) => unknown): void {
      listOverride = override;
    },
    async saveAttempt(record: AttemptRecord): Promise<void> {
      saveCalls += 1;
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
      listCalls += 1;
      if (listOverride !== undefined) {
        return listOverride(listCalls) as readonly AttemptRecord[];
      }
      return [...attempts.values()].filter((a) => a.workOrderId === workOrderId);
    },
    async listAllAttempts(): Promise<readonly AttemptRecord[]> {
      return [...attempts.values()];
    },
  };
}

function makeRunRepo(runs: unknown) {
  return {
    async list() {
      return runs as never;
    },
  };
}

function runWith(runId: string, attemptIds: unknown) {
  return { runId, workOrderId: WORK_ORDER_ID, attemptIds };
}

function request(fixAttemptId: string, priorAttemptId: string) {
  return {
    fixAttemptId,
    workOrderId: WORK_ORDER_ID,
    priorAttemptId,
    numberedFixes: ['fix the gate findings'],
  };
}

describe('PrepareFixAttemptUseCase fixNumber per run', () => {
  it('numbers round 2 as 2 after a round-1 attempt when chained to the round-0 attempt', async () => {
    const round0 = attempt({ id: 'attempt-0', fixNumber: 0, state: 'collected' });
    const round1 = attempt({
      id: 'attempt-1',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'attempt-0',
      state: 'cancelled',
      createdAtIso: '2026-10-15T09:00:00.000Z',
    });
    const attemptRepo = makeAttemptRepo([round0, round1]);
    const runRepo = makeRunRepo([runWith('run-1', ['attempt-0', 'attempt-1'])]);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo });

    const result = await useCase.prepareFixAttempt(request('attempt-2', 'attempt-0'));

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.attempts.get('attempt-2')).toMatchObject({ fixNumber: 2, priorAttemptId: 'attempt-0' });
  });

  it('numbers round 1 as 1 from the round-0 attempt alone', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const runRepo = makeRunRepo([runWith('run-1', ['attempt-0'])]);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo });

    const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.attempts.get('attempt-1')?.fixNumber).toBe(1);
  });

  it('isolates runs on the same work order: a higher fixNumber in another run is ignored', async () => {
    const round0 = attempt({ id: 'attempt-0', fixNumber: 0 });
    const otherRun = attempt({ id: 'other-attempt', kind: 'fix', fixNumber: 7, state: 'cancelled' });
    const attemptRepo = makeAttemptRepo([round0, otherRun]);
    const runRepo = makeRunRepo([runWith('run-other', ['other-attempt']), runWith('run-1', ['attempt-0'])]);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo });

    const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.attempts.get('attempt-1')?.fixNumber).toBe(1);
  });

  it('handles runs with non-array attemptIds without throwing and isolates across runs', async () => {
    const round0 = attempt({ id: 'attempt-0', fixNumber: 0 });
    const otherRun = attempt({ id: 'other-attempt', kind: 'fix', fixNumber: 9, state: 'cancelled' });
    const attemptRepo = makeAttemptRepo([round0, otherRun]);
    const runRepo = makeRunRepo([
      runWith('run-bad-1', undefined),
      runWith('run-bad-2', 'attempt-0'),
      runWith('run-other', ['other-attempt']),
      runWith('run-1', ['attempt-0']),
    ]);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo });

    const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.attempts.get('attempt-1')?.fixNumber).toBe(1);
  });

  it('falls back to prior.fixNumber + 1 when runRepo is omitted', async () => {
    const prior = attempt({ id: 'attempt-0', fixNumber: 3 });
    const attemptRepo = makeAttemptRepo([prior]);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo });

    const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.attempts.get('attempt-1')?.fixNumber).toBe(4);
  });

  it('falls back to prior.fixNumber + 1 when no run holds the prior attempt', async () => {
    const prior = attempt({ id: 'attempt-0', fixNumber: 2 });
    const attemptRepo = makeAttemptRepo([prior]);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo: makeRunRepo([]) });

    const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.attempts.get('attempt-1')?.fixNumber).toBe(3);
  });

  it('refuses when listAttemptsByWorkOrder returns a non-array in checkFixPriorSettled', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    attemptRepo.setListOverride(() => undefined);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo: makeRunRepo([runWith('run-1', ['attempt-0'])]) });

    const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

    expect(result).toEqual({ outcome: 'refused', reason: 'Failed to list attempts for work order' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('refuses when listAttemptsByWorkOrder returns a non-array during fixNumber calculation', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const all = [...attemptRepo.attempts.values()];
    attemptRepo.setListOverride((call) => (call === 1 ? all : null));
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo: makeRunRepo([runWith('run-1', ['attempt-0'])]) });

    const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

    expect(result).toEqual({ outcome: 'refused', reason: 'Failed to list attempts for work order' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('refuses when runRepo.list throws or returns a non-array', async () => {
    const throwing = makeAttemptRepo([attempt()]);
    const throwingRuns = {
      async list(): Promise<never> {
        throw new Error('run store unreadable');
      },
    };
    const thrown = await new PrepareFixAttemptUseCase({ attemptRepo: throwing, runRepo: throwingRuns }).prepareFixAttempt(
      request('attempt-1', 'attempt-0'),
    );
    expect(thrown).toEqual({ outcome: 'refused', reason: 'Failed to list lane runs' });
    expect(throwing.saveCalls()).toBe(0);

    const nonArray = makeAttemptRepo([attempt()]);
    const returned = await new PrepareFixAttemptUseCase({ attemptRepo: nonArray, runRepo: makeRunRepo(null) }).prepareFixAttempt(
      request('attempt-1', 'attempt-0'),
    );
    expect(returned).toEqual({ outcome: 'refused', reason: 'Failed to list lane runs' });
    expect(nonArray.saveCalls()).toBe(0);
  });

  it('refuses when an existing attempt in the run has a malformed fixNumber', async () => {
    const malformed: unknown[] = [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '2', null, undefined];
    for (const bad of malformed) {
      const asSibling = makeAttemptRepo([
        attempt({ id: 'attempt-0', fixNumber: 0 }),
        attempt({ id: 'attempt-1', kind: 'fix', fixNumber: bad as number, state: 'cancelled' }),
      ]);
      const siblingResult = await new PrepareFixAttemptUseCase({
        attemptRepo: asSibling,
        runRepo: makeRunRepo([runWith('run-1', ['attempt-0', 'attempt-1'])]),
      }).prepareFixAttempt(request('attempt-2', 'attempt-0'));
      expect(siblingResult).toEqual({ outcome: 'refused', reason: 'Malformed fixNumber on existing attempt' });
      expect(asSibling.saveCalls()).toBe(0);

      const asPrior = makeAttemptRepo([attempt({ id: 'attempt-0', fixNumber: bad as number })]);
      const priorResult = await new PrepareFixAttemptUseCase({ attemptRepo: asPrior }).prepareFixAttempt(
        request('attempt-1', 'attempt-0'),
      );
      expect(priorResult).toEqual({ outcome: 'refused', reason: 'Malformed fixNumber on existing attempt' });
      expect(asPrior.saveCalls()).toBe(0);
    }
  });

  it('refuses when reading fixNumber throws from a getter', async () => {
    const throwingGetter = (base: AttemptRecord): AttemptRecord =>
      Object.defineProperty({ ...base }, 'fixNumber', {
        get(): number {
          throw new Error('fixNumber unreadable');
        },
        enumerable: true,
      });

    const asSibling = makeAttemptRepo([
      attempt({ id: 'attempt-0', fixNumber: 0 }),
      throwingGetter(attempt({ id: 'attempt-1', kind: 'fix', state: 'cancelled' })),
    ]);
    const siblingResult = await new PrepareFixAttemptUseCase({
      attemptRepo: asSibling,
      runRepo: makeRunRepo([runWith('run-1', ['attempt-0', 'attempt-1'])]),
    }).prepareFixAttempt(request('attempt-2', 'attempt-0'));
    expect(siblingResult).toEqual({ outcome: 'refused', reason: 'Malformed fixNumber on existing attempt' });
    expect(asSibling.saveCalls()).toBe(0);

    const asPrior = makeAttemptRepo([throwingGetter(attempt({ id: 'attempt-0' }))]);
    const priorResult = await new PrepareFixAttemptUseCase({ attemptRepo: asPrior }).prepareFixAttempt(
      request('attempt-1', 'attempt-0'),
    );
    expect(priorResult).toEqual({ outcome: 'refused', reason: 'Malformed fixNumber on existing attempt' });
    expect(asPrior.saveCalls()).toBe(0);
  });

  it('refuses when computing next fixNumber overflows Number.MAX_SAFE_INTEGER', async () => {
    const withRun = makeAttemptRepo([attempt({ id: 'attempt-0', fixNumber: Number.MAX_SAFE_INTEGER })]);
    const withRunResult = await new PrepareFixAttemptUseCase({
      attemptRepo: withRun,
      runRepo: makeRunRepo([runWith('run-1', ['attempt-0'])]),
    }).prepareFixAttempt(request('attempt-1', 'attempt-0'));
    expect(withRunResult).toEqual({ outcome: 'refused', reason: 'Malformed fixNumber on existing attempt' });
    expect(withRun.saveCalls()).toBe(0);

    const withoutRun = makeAttemptRepo([attempt({ id: 'attempt-0', fixNumber: Number.MAX_SAFE_INTEGER })]);
    const withoutRunResult = await new PrepareFixAttemptUseCase({ attemptRepo: withoutRun }).prepareFixAttempt(
      request('attempt-1', 'attempt-0'),
    );
    expect(withoutRunResult).toEqual({ outcome: 'refused', reason: 'Malformed fixNumber on existing attempt' });
    expect(withoutRun.saveCalls()).toBe(0);
  });
});

describe('PrepareFixAttemptUseCase lane folder', () => {
  it('keeps the lane folder field of the prior attempt, and adds nothing when there is none', async () => {
    const own = { form: 'own', baseCommit: 'b'.repeat(40), receivedHead: 'c'.repeat(40) } as const;
    for (const laneFolder of [own, undefined]) {
      const attemptRepo = makeAttemptRepo([attempt(laneFolder === undefined ? {} : { laneFolder })]);
      const runRepo = makeRunRepo([runWith('run-1', ['attempt-0'])]);
      const useCase = new PrepareFixAttemptUseCase({ attemptRepo, runRepo });

      const result = await useCase.prepareFixAttempt(request('attempt-1', 'attempt-0'));

      expect(result.outcome).toBe('prepared');
      const fix = attemptRepo.attempts.get('attempt-1');
      expect(fix?.kind).toBe('fix');
      expect(fix?.laneFolder).toEqual(laneFolder);
      expect(Object.hasOwn(fix!, 'laneFolder')).toBe(laneFolder !== undefined);
    }
  });
});
