import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';

const PRIOR: AttemptRecord = {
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
  artifacts: null,
  createdAtIso: '2026-10-15T08:00:00.000Z',
  updatedAtIso: '2026-10-15T08:00:00.000Z',
};

function makeSetup() {
  const attempts = new Map<string, AttemptRecord>([[PRIOR.id, PRIOR]]);
  const reads: string[] = [];
  const saves: AttemptRecord[] = [];
  const useCase = new PrepareFixAttemptUseCase({
    attemptRepo: {
      async saveAttempt(record) {
        saves.push(record);
        attempts.set(record.id, record);
      },
      async findAttemptById(attemptId) {
        reads.push('findAttemptById');
        return attempts.get(attemptId) ?? null;
      },
      async listAttemptsByWorkOrder() {
        reads.push('listAttemptsByWorkOrder');
        return [...attempts.values()];
      },
      async listAllAttempts() {
        reads.push('listAllAttempts');
        return [...attempts.values()];
      },
    },
  });
  return { useCase, reads, saves };
}

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fixAttemptId: 'attempt-fix-1',
    workOrderId: 'wo-1',
    priorAttemptId: 'attempt-1',
    numberedFixes: ['1. Address the finding'],
    nowIso: '2026-10-15T10:00:00.000Z',
    ...overrides,
  };
}

async function expectRefusedUnread(overrides: Record<string, unknown>, reason: string): Promise<void> {
  const setup = makeSetup();
  const result = await setup.useCase.execute(body(overrides));
  expect(result).toEqual({ outcome: 'refused', reason });
  expect(setup.reads).toEqual([]);
  expect(setup.saves).toEqual([]);
}

describe('PrepareFixAttemptUseCase request values', () => {
  it.each([
    ['empty text', ''],
    ['plain words', 'yesterday'],
    ['a date only', '2026-10-15'],
    ['a time without a zone', '2026-10-15T10:00:00.000'],
    ['a day that does not exist', '2026-02-30T10:00:00.000Z'],
    ['null', null],
    ['a number', 1760522400000],
    ['an array holding a valid time', ['2026-10-15T10:00:00.000Z']],
  ])('refuses a fix request with an unusable time: %s', async (_name, nowIso) => {
    await expectRefusedUnread({ nowIso }, 'nowIso must be a zoned ISO time');
  });

  it.each([
    ['slash', 'attempt/fix'],
    ['backslash', 'attempt\\fix'],
    ['space', 'attempt fix'],
    ['newline', 'attempt\nfix'],
    ['trailing newline', 'attempt-fix\n'],
    ['NUL', 'attempt\u0000fix'],
    ['129 characters', 'a'.repeat(129)],
    ['one dot', '.'],
    ['two dots', '..'],
  ])('refuses a fix request with an unusable attempt id: %s', async (_name, fixAttemptId) => {
    await expectRefusedUnread({ fixAttemptId }, 'fixAttemptId must be a plain id');
  });

  it.each([
    ['empty text', ''],
    ['null', null],
    ['a number', 7],
    ['an array holding a valid id', ['attempt-fix-1']],
  ])('refuses a fix request with an unusable attempt id of no text: %s', async (_name, fixAttemptId) => {
    await expectRefusedUnread({ fixAttemptId }, 'Missing required fix attempt fields: fixAttemptId');
  });

  it('names no path when the worktree of a fix request does not match', async () => {
    const setup = makeSetup();
    const result = await setup.useCase.execute(body({ worktreePath: '/lanes/other' }));
    expect(result).toEqual({ outcome: 'refused', reason: 'worktreePath does not match prior attempt' });
    expect(setup.saves).toEqual([]);
  });

  it.each([
    ['a conductor id', 'attempt-01K7M3Q9ZD8V5R2T6W4X1Y0ABC', '2026-10-15T10:00:00.000Z'],
    ['a feedback fix id', 'pr-feedback-2645-0123456789ab', '2026-10-15T12:00:00+02:00'],
    ['128 characters', 'A._-'.repeat(32), '2026-10-15T10:00:00Z'],
  ])('prepares a fix with the ids that the code mints and a zoned time: %s', async (_name, fixAttemptId, nowIso) => {
    const setup = makeSetup();
    const result = await setup.useCase.execute(body({ fixAttemptId, nowIso }));
    expect(result).toMatchObject({ outcome: 'prepared' });
    expect(setup.saves).toEqual([
      expect.objectContaining({ id: fixAttemptId, createdAtIso: nowIso, updatedAtIso: nowIso }),
    ]);
  });

  it('stamps the current time when a fix request carries none', async () => {
    const setup = makeSetup();
    const before = Date.now();
    await setup.useCase.execute(body({ nowIso: undefined }));
    const stamped = Date.parse(setup.saves[0]?.createdAtIso ?? '');
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });
});
