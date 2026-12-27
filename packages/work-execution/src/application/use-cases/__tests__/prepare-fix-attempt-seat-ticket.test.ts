/**
 * The first fix attempt of a work order takes its seat from the rotation commit when it is wired:
 * the commit comes after every other check and just before the save, the free seat bar is read
 * again after it, and every later or escalation round keeps the per-lane selection.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { CommitSeatSelectionRequest, CommitSeatSelectionResult } from '../../ports/in/CommitSeatSelectionPort.in-port.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import type { PrepareFixAttemptDependencies } from '../PrepareFixAttemptUseCase.use-case.js';

const WORK_ORDER_ID = 'wo-1';
const FIX_ID = 'attempt-fix';

const FIX_SEATS = [
  { id: 'fix-a', model: 'acme/model-a', tool: 'opencode' },
  { id: 'fix-b', model: 'acme/model-b', tool: 'opencode' },
];
const PLAN = { version: 1 as const, 'first-pass': [FIX_SEATS[0]!], fix: FIX_SEATS, review: [] };

const COMMITTED: CommitSeatSelectionResult = {
  outcome: 'selected',
  role: 'fix',
  seatIndex: 1,
  seat: FIX_SEATS[1]!,
  ticket: 7,
  availableCount: 2,
};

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
    seatPlan: PLAN,
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

interface Setup {
  readonly seed?: readonly AttemptRecord[];
  readonly answer?: () => Promise<CommitSeatSelectionResult>;
  readonly workOrder?: () => Promise<unknown>;
  readonly unwired?: 'commit' | 'workOrderRepo';
  readonly deps?: Partial<PrepareFixAttemptDependencies>;
}

function setup(options: Setup = {}) {
  const attempts = new Map((options.seed ?? [attempt()]).map((a) => [a.id, a]));
  const events: string[] = [];
  const commits: CommitSeatSelectionRequest[] = [];
  const attemptRepo = {
    async saveAttempt(record: AttemptRecord): Promise<void> {
      events.push('save');
      attempts.set(record.id, record);
    },
    async findAttemptById(id: string) {
      return attempts.get(id) ?? null;
    },
    async listAttemptsByWorkOrder() {
      return [...attempts.values()];
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
  const commitSeatSelection = {
    async commitSeatSelection(request: CommitSeatSelectionRequest) {
      events.push('commit');
      commits.push(request);
      return options.answer === undefined ? COMMITTED : options.answer();
    },
  };
  const workOrderRepo = {
    async findWorkOrderById() {
      const read = options.workOrder ?? (async () => ({ id: WORK_ORDER_ID, projectId: 'project-1' }));
      return (await read()) as never;
    },
  };
  const useCase = new PrepareFixAttemptUseCase({
    attemptRepo,
    ...(options.unwired === 'commit' ? {} : { commitSeatSelection }),
    ...(options.unwired === 'workOrderRepo' ? {} : { workOrderRepo }),
    ...options.deps,
  });
  return { useCase, attempts, events, commits };
}

function request(extra: Record<string, unknown> = {}) {
  return {
    fixAttemptId: FIX_ID,
    workOrderId: WORK_ORDER_ID,
    priorAttemptId: 'attempt-0',
    numberedFixes: ['fix the gate findings'],
    ...extra,
  };
}

/** A bar that answers `answers` in turn; an Error is thrown. */
function barOf(...answers: (readonly string[] | Error)[]) {
  let call = 0;
  return async () => {
    const next = answers[call++] ?? [];
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
}

function expectPerLaneSeat(harness: ReturnType<typeof setup>): void {
  const selection = harness.attempts.get(FIX_ID)?.seatSelection;
  expect(selection).toMatchObject({ role: 'fix', seatIndex: 0, seatId: 'fix-a' });
  expect(selection).not.toHaveProperty('ticket');
  expect(selection).not.toHaveProperty('availableCount');
}

describe('PrepareFixAttemptUseCase first fix seat ticket', () => {
  it('the first fix records the committed seat and ticket before saving', async () => {
    const harness = setup();

    const result = await harness.useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('prepared');
    expect(harness.events).toEqual(['commit', 'save']);
    expect(harness.commits).toEqual([
      { projectId: 'project-1', role: 'fix', workOrderId: WORK_ORDER_ID, attemptId: FIX_ID, seatPlan: PLAN },
    ]);
    expect(harness.attempts.get(FIX_ID)?.seatSelection).toMatchObject({
      role: 'fix',
      seatIndex: 1,
      seatId: 'fix-b',
      model: 'acme/model-b',
      ticket: 7,
      availableCount: 2,
    });
  });

  it('a first fix without a readable work order is refused before any ticket', async () => {
    const cases: Setup[] = [
      { unwired: 'workOrderRepo' },
      { workOrder: async () => null },
      { workOrder: async () => Promise.reject(new Error('unreadable')) },
    ];
    for (const options of cases) {
      const harness = setup(options);

      const result = await harness.useCase.prepareFixAttempt(request());

      expect(result.outcome).toBe('refused');
      expect(harness.events).toEqual([]);
    }
  });

  it('a refused or failed seat commit saves no attempt', async () => {
    const answers: (() => Promise<CommitSeatSelectionResult>)[] = [
      async () => ({ outcome: 'exhausted', role: 'fix', ticket: 1, availableCount: 0, reason: 'no seat' }),
      async () => ({ outcome: 'refused', code: 'ticket-conflict', reason: 'conflict' }),
      async () => Promise.reject(new Error('down')),
      async () => ({ ...COMMITTED, seatIndex: 0 }) as CommitSeatSelectionResult,
    ];
    for (const answer of answers) {
      const harness = setup({ answer });

      const result = await harness.useCase.prepareFixAttempt(request());

      expect(result.outcome).toBe('refused');
      expect(harness.events).toEqual(['commit']);
    }
  });

  it('an unhealthy committed seat falls back without a ticket', async () => {
    const harness = setup();

    const result = await harness.useCase.prepareFixAttempt(request({ unhealthySeatIds: ['fix-b'] }));

    expect(result.outcome).toBe('prepared');
    expect(harness.events).toEqual(['commit', 'save']);
    expectPerLaneSeat(harness);
  });

  it('a barred committed seat falls back without a ticket', async () => {
    const harness = setup({ deps: { freeSeatBar: barOf([], ['fix-b']) } });

    const result = await harness.useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('prepared');
    expectPerLaneSeat(harness);

    const empty = setup({ deps: { freeSeatBar: barOf([], ['fix-a', 'fix-b']) } });
    expect((await empty.useCase.prepareFixAttempt(request())).outcome).toBe('refused');
    expect(empty.events).toEqual(['commit']);
  });

  it('a seat bar that throws after the commit saves no attempt', async () => {
    const harness = setup({ deps: { freeSeatBar: barOf([], new Error('bar down')) } });

    const result = await harness.useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('refused');
    expect(harness.events).toEqual(['commit']);
  });

  it('a later refusal takes no ticket', async () => {
    const runRepo = {
      async list() {
        return [{ runId: 'run-1', workOrderId: WORK_ORDER_ID, attemptIds: ['attempt-0', 'attempt-x'] }] as never;
      },
    };
    const quietJournal = {
      async listForRun() {
        return [];
      },
    };
    const brokenJournal = {
      async listForRun(): Promise<never> {
        throw new Error('unreadable');
      },
    };
    const worktreeRecreate = {
      executionJournal: {
        async listJournalEntriesForAttempt(): Promise<never> {
          throw new Error('unreadable');
        },
        async appendJournalEntry(): Promise<void> {},
      },
      attemptRepo: {
        async findAttemptById() {
          return null;
        },
      },
      isProxy: () => false,
    };
    const badSibling = attempt({ id: 'attempt-x', fixNumber: -1, state: 'cancelled' });
    const cases: Setup[] = [
      { seed: [attempt(), badSibling], deps: { runRepo } },
      { deps: { runRepo, runJournal: brokenJournal, worktreeRecreate } },
      { deps: { runRepo, runJournal: quietJournal, worktreeRecreate } },
    ];
    for (const options of cases) {
      const harness = setup(options);

      const result = await harness.useCase.prepareFixAttempt(request());

      expect(result.outcome).toBe('refused');
      expect(harness.events).toEqual([]);
    }
  });

  it('later and escalation rounds take no ticket', async () => {
    const earlierFix = attempt({ id: 'attempt-1', kind: 'fix', fixNumber: 1, state: 'cancelled' });
    const cases: { options: Setup; extra?: Record<string, unknown> }[] = [
      { options: { seed: [attempt(), earlierFix] } },
      { options: { seed: [attempt({ fixNumber: 1 })] } },
      { options: {}, extra: { noOpSeatIndexes: [1] } },
      { options: { unwired: 'commit' } },
    ];
    for (const { options, extra } of cases) {
      const harness = setup(options);

      const result = await harness.useCase.prepareFixAttempt(request(extra));

      expect(result).toMatchObject({ outcome: 'prepared' });
      expect(harness.events).toEqual(['save']);
      expect(harness.attempts.get(FIX_ID)?.seatSelection).not.toHaveProperty('ticket');
    }
  });

  /** A commit with a real counter: the seat follows the ticket, and `rival` takes the first ticket under a check. */
  function rotating(tools: readonly string[], rival = false) {
    const seats = FIX_SEATS.map((seat, index) => ({ ...seat, tool: tools[index]! }));
    const state = { counter: 0, rival };
    const commitSeatSelection: NonNullable<PrepareFixAttemptDependencies['commitSeatSelection']> = {
      async commitSeatSelection(_request, beforeTicket) {
        for (;;) {
          const ticket = state.counter;
          const seatIndex = ticket % seats.length;
          const selected = {
            outcome: 'selected' as const, role: 'fix' as const, seatIndex, seat: seats[seatIndex]!, ticket, availableCount: 2,
          };
          if (beforeTicket !== undefined && !(await beforeTicket(selected))) {
            return { outcome: 'refused', code: 'seat-declined', reason: 'declined' };
          }
          if (state.rival) {
            state.rival = false;
            state.counter += 1;
          }
          if (state.counter === ticket) {
            state.counter += 1;
            return selected;
          }
        }
      },
    };
    const harness = setup({ seed: [attempt({ seatPlan: { ...PLAN, fix: seats } })], deps: { commitSeatSelection } });
    return { harness, state };
  }

  it('a refused or failed freeze takes no ticket, and the retry gets the same seat', async () => {
    const { harness, state } = rotating(['agy', 'opencode']);
    const asked: unknown[] = [];

    const refused = await harness.useCase.prepareFixAttempt(request(), async (tool) => {
      asked.push(tool);
      return { outcome: 'refused', reason: 'too long' };
    });

    expect(refused).toEqual({ outcome: 'refused', reason: 'too long' });
    await expect(
      harness.useCase.prepareFixAttempt(request(), async () => Promise.reject(new Error('down'))),
    ).rejects.toThrow('down');
    expect(state.counter).toBe(0);
    expect(harness.events).toEqual([]);

    const retried = await harness.useCase.prepareFixAttempt(request(), async (tool) => {
      asked.push(tool);
      return { outcome: 'frozen', briefDigest: 'digest-fix', briefPackagePath: '.lane/brief.md' };
    });

    expect(retried.outcome).toBe('prepared');
    expect(asked).toEqual(['agy', 'agy']);
    expect(state.counter).toBe(1);
    expect(harness.attempts.get(FIX_ID)).toMatchObject({
      briefDigest: 'digest-fix', seatSelection: { seatId: 'fix-a', ticket: 0 },
    });
  });

  it('a pass that loses its ticket to another one freezes again for the next seat when the tool differs', async () => {
    for (const [tools, expected] of [[['agy', 'opencode'], ['agy', 'opencode']], [['agy', 'agy'], ['agy']]] as const) {
      const { harness, state } = rotating(tools, true);
      const asked: unknown[] = [];

      const result = await harness.useCase.prepareFixAttempt(request(), async (tool) => {
        asked.push(tool);
        return { outcome: 'frozen', briefDigest: `digest-${tool}`, briefPackagePath: '.lane/brief.md' };
      });

      expect(result.outcome).toBe('prepared');
      expect(asked).toEqual(expected);
      expect(state.counter).toBe(2);
      expect(harness.attempts.get(FIX_ID)).toMatchObject({
        briefDigest: `digest-${tools[1]}`, seatSelection: { seatId: 'fix-b', ticket: 1 },
      });
    }
  });
});
