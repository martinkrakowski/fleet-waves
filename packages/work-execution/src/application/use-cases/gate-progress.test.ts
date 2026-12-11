import { describe, expect, it } from 'vitest';
import { containsSecretShape } from '@fleet/shared';
import type { ActionJournalEntryRecord } from '../../domain/execution-records.js';
import { gatingViewOf, gateProgressEntryFor, readGateProgress } from './gate-progress.js';
import { firstNonPassingGatePredicateOf, nonPassingGatePredicatesOf } from './RequestAttemptAcceptanceUseCase.use-case.js';

const ATT = 'attempt-1';
const HEAD = 'a'.repeat(40);
const P0 = `${ATT}:accept:${HEAD}:`;
const P1 = `${ATT}:accept:${HEAD}/g1:`;
const NAMES = ['one', 'two', 'three', 'four', 'five'];

function entry(id: string, detail: string | null, extra: Partial<ActionJournalEntryRecord> = {}): ActionJournalEntryRecord {
  return {
    id,
    attemptId: ATT,
    workOrderId: 'wo',
    action: 'accept',
    baseCommit: 'b'.repeat(40),
    recordedAtIso: '2026-12-11T10:00:00.000Z',
    sessionId: null,
    status: 'intent-recorded',
    detail,
    ...extra,
  };
}

function progress(prefix: string, jobs: string[], names: readonly string[] = NAMES, at?: string): ActionJournalEntryRecord {
  const built = gateProgressEntryFor({ prefix, jobRefs: jobs, commandNames: names });
  expect(built).not.toBeNull();
  return entry(built!.id, built!.detail, at === undefined ? {} : { recordedAtIso: at });
}

function result(prefix: string, index: number, verdict: 'pass' | 'fail'): ActionJournalEntryRecord {
  return entry(
    `${prefix}${index}`,
    JSON.stringify({ predicate: `p${index}`, kind: 'command', verdict, exitCode: verdict === 'pass' ? 0 : 1, durationMs: 5, detail: 'x' }),
    { status: verdict === 'pass' ? 'completed' : 'refused' },
  );
}

describe('gate progress', () => {
  it('shows "command 4 of 5" when three of five commands are done', () => {
    const e = progress(P0, ['hash-c3'], NAMES, '2026-12-11T11:11:11.000Z');
    expect(e.id).toBe(`${P0}progress:3`);
    expect(e.detail).toBe('3 5 four');
    expect(readGateProgress([e], ATT, HEAD)).toEqual({
      commandNumber: 4,
      commandCount: 5,
      name: 'four',
      startedAtIso: '2026-12-11T11:11:11.000Z',
      state: 'pending',
      line: 'gating: command 4 of 5: four',
    });
    expect(readGateProgress([progress(P0, ['h-c0'])], ATT, HEAD)?.line).toBe('gating: command 1 of 5: one');
    expect(readGateProgress([progress(P0, ['h-c4'])], ATT, HEAD)?.line).toBe('gating: command 5 of 5: five');
  });

  it('uses the lowest running command index when several jobs run', () => {
    const e = progress(P0, ['h-c2', 'h-c1', 'h-c4']);
    expect(readGateProgress([e], ATT, HEAD)?.commandNumber).toBe(2);
  });

  it('picks the highest stored gate run', () => {
    const entries = [progress(P0, ['h-c1']), progress(P1, ['h-c2'])];
    expect(readGateProgress(entries, ATT, HEAD)?.line).toBe('gating: command 3 of 5: three');
  });

  it('keeps the highest progress index within one run', () => {
    const entries = [progress(P0, ['h-c3']), progress(P0, ['h-c1'])];
    expect(readGateProgress(entries, ATT, HEAD)?.commandNumber).toBe(4);
  });

  it('ignores progress stored under another head', () => {
    const other = progress(`${ATT}:accept:${'c'.repeat(40)}:`, ['h-c1']);
    expect(readGateProgress([other], ATT, HEAD)).toBeNull();
  });

  it('returns null once a predicate result entry is stored', () => {
    expect(readGateProgress([progress(P0, ['h-c1']), entry(`${P0}1`, 'anything')], ATT, HEAD)).toBeNull();
  });

  it('returns null when the journal read is not an array', () => {
    for (const bad of [null, 'text', { length: 1 }, undefined]) {
      expect(readGateProgress(bad, ATT, HEAD)).toBeNull();
    }
  });

  it('returns null for an empty journal', () => {
    expect(readGateProgress([], ATT, HEAD)).toBeNull();
    expect(readGateProgress([entry('other:accept:x:progress:1', '1 5 two', { attemptId: 'other' })], ATT, HEAD)).toBeNull();
  });

  it('skips null and throwing entries and still reads a valid one', () => {
    for (const key of ['id', 'detail', 'action', 'attemptId']) {
      const o = { ...entry(`${P0}progress:1`, '1 5 two') } as Record<string, unknown>;
      Object.defineProperty(o, key, { get: () => { throw new Error('boom'); } });
      expect(readGateProgress([o, null, 7, progress(P0, ['h-c2'])], ATT, HEAD)?.commandNumber).toBe(3);
    }
  });

  it('drops malformed progress records', () => {
    const bad = [
      entry(`${P0}progress:1`, '1 5'),
      entry(`${P0}progress:1`, '1 5 two extra'),
      entry(`${P0}progress:1`, '1 5 %E0%A4%A'),
      entry(`${P0}progress:1`, '1.5 5 two'),
      entry(`${P0}progress:1`, '-1 5 two'),
      entry(`${P0}progress:1`, '1 0 two'),
      entry(`${P0}progress:5`, '5 5 two'),
      entry(`${P0}progress:2`, '1 5 two'),
      entry(`${P0}progress:1`, null),
    ];
    expect(readGateProgress(bad, ATT, HEAD)).toBeNull();
    expect(readGateProgress([progress(P0, ['h-c0']), ...bad], ATT, HEAD)?.commandNumber).toBe(1);
  });

  it('withholds a secret-shaped command name', () => {
    const secret = 'AKIA' + 'ABCDEFGHIJKLMNOP';
    expect(containsSecretShape(secret)).toBe(true);
    const e = progress(P0, ['h-c0'], [`run ${secret}`, 'b']);
    expect(e.detail).not.toContain('AKIA');
    expect(readGateProgress([e], ATT, HEAD)?.name).toBe('name withheld');
  });

  it('cuts a long name to 200 characters and round-trips spaces', () => {
    const e = progress(P0, ['h-c0'], ['x'.repeat(500) + ' y']);
    expect(readGateProgress([e], ATT, HEAD)?.name).toBe('x'.repeat(200));
    expect(readGateProgress([progress(P0, ['h-c0'], ['npm run test'])], ATT, HEAD)?.name).toBe('npm run test');
  });

  it('builds no entry for empty or unparseable job refs', () => {
    expect(gateProgressEntryFor({ prefix: P0, jobRefs: [], commandNames: NAMES })).toBeNull();
    expect(gateProgressEntryFor({ prefix: P0, jobRefs: ['h-c1', 'bad'], commandNames: NAMES })).toBeNull();
    expect(gateProgressEntryFor({ prefix: P0, jobRefs: ['h-cx'], commandNames: NAMES })).toBeNull();
  });

  it('builds no entry when the index is beyond the command count', () => {
    expect(gateProgressEntryFor({ prefix: P0, jobRefs: ['h-c5'], commandNames: NAMES })).toBeNull();
  });

  it('builds no entry for a name that cannot be encoded', () => {
    expect(gateProgressEntryFor({ prefix: P0, jobRefs: ['h-c0'], commandNames: ['bad\ud800'] })).toBeNull();
  });
});

describe('gating view of a run', () => {
  const attemptRepo = { findAttemptById: async () => ({ artifacts: { headCommit: HEAD } }) as never };
  const journalOf = (entries: unknown) => ({ listJournalEntriesForAttempt: async () => entries as never });
  const good = [progress(P0, ['h-c1'])];

  it('status view shows gating for a gating run', async () => {
    const view = await gatingViewOf({ attemptRepo, executionJournal: journalOf(good) }, 'gating', ATT);
    expect(view?.line).toBe('gating: command 2 of 5: two');
  });

  it('status view has no gating field when the run state is not gating', async () => {
    for (const state of ['running', null, undefined, 'bogus']) {
      const gating = await gatingViewOf({ attemptRepo, executionJournal: journalOf(good) }, state, ATT);
      expect(gating).toBeNull();
      const view = { runId: 'r', ...(gating !== null ? { gating } : {}) };
      expect('gating' in view).toBe(false);
    }
    expect(await gatingViewOf({ attemptRepo, executionJournal: journalOf(good) }, 'gating', null)).toBeNull();
    expect(await gatingViewOf({ attemptRepo, executionJournal: journalOf(good) }, 'gating', '')).toBeNull();
  });

  it('returns null when the attempt read throws', async () => {
    const repo = { findAttemptById: async () => { throw new Error('x'); } };
    expect(await gatingViewOf({ attemptRepo: repo, executionJournal: journalOf(good) }, 'gating', ATT)).toBeNull();
    expect(await gatingViewOf({ executionJournal: journalOf(good) }, 'gating', ATT)).toBeNull();
  });

  it('returns null when the attempt has no head', async () => {
    for (const attempt of [null, { artifacts: null }, { artifacts: { headCommit: '' } }]) {
      const repo = { findAttemptById: async () => attempt as never };
      expect(await gatingViewOf({ attemptRepo: repo, executionJournal: journalOf(good) }, 'gating', ATT)).toBeNull();
    }
  });

  it('returns null when the journal method is missing', async () => {
    expect(await gatingViewOf({ attemptRepo, executionJournal: {} }, 'gating', ATT)).toBeNull();
    expect(await gatingViewOf({ attemptRepo }, 'gating', ATT)).toBeNull();
  });

  it('returns null when the journal read throws', async () => {
    const journal = { listJournalEntriesForAttempt: async () => { throw new Error('x'); } };
    expect(await gatingViewOf({ attemptRepo, executionJournal: journal }, 'gating', ATT)).toBeNull();
  });
});

describe('verdict projections', () => {
  it('progress entries never count as predicate results', () => {
    const base = [result(P0, 1, 'pass'), result(P0, 2, 'fail')];
    const withProgress = [...base, progress(P0, ['h-c3'])];
    expect(nonPassingGatePredicatesOf(withProgress, ATT, HEAD)).toEqual(nonPassingGatePredicatesOf(base, ATT, HEAD));
    expect(firstNonPassingGatePredicateOf(withProgress, ATT, HEAD)).toEqual(firstNonPassingGatePredicateOf(base, ATT, HEAD));
    expect(nonPassingGatePredicatesOf(base, ATT, HEAD)).toHaveLength(1);
    expect(nonPassingGatePredicatesOf([progress(P0, ['h-c3'])], ATT, HEAD)).toEqual([]);
  });
});
