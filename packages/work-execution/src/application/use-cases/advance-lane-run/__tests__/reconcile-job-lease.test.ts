/**
 * The pull-runner lease intent is recorded under the `job-lease` action, which
 * is never a dispatch. A run whose journal holds only `job-lease` entries is
 * not treated as dispatched by reconcile, and a real non-refused `dispatch`
 * entry still is, even beside `job-lease` entries. Every store is in-memory.
 */

import { describe, expect, it } from 'vitest';

import { readActionJournalEntryRecord } from '../../../../domain/execution-record-readers.js';
import type { ActionJournalEntryRecord } from '../../../../domain/execution-records.js';
import { dispatchEverJournalled } from '../reconcile.js';
import type { AdvanceStepContext } from '../step-context.js';

const base = {
  schemaVersion: 1,
  id: 'jrn_1',
  attemptId: 'att_1',
  workOrderId: 'wo_1',
  action: 'job-lease',
  baseCommit: 'deadbeef',
  recordedAtIso: '2026-11-01T00:00:00.000Z',
  status: 'intent-recorded',
  sessionId: null,
  detail: null,
};

const entry = (overrides: Record<string, unknown>): ActionJournalEntryRecord => {
  const read = readActionJournalEntryRecord({ ...base, ...overrides });
  if (!read.ok) {
    throw new Error('fixture journal entry was refused');
  }
  return read.record;
};

const contextWith = (entries: readonly ActionJournalEntryRecord[]): AdvanceStepContext =>
  ({
    deps: { executionJournal: { listJournalEntriesForAttempt: async () => entries } },
  }) as unknown as AdvanceStepContext;

describe('reconcile: job-lease journal entries', () => {
  it('a run whose journal holds only job-lease entries is not treated as dispatched by reconcile', async () => {
    const entries = [
      entry({ id: 'jrn_1', status: 'intent-recorded' }),
      entry({ id: 'jrn_2', status: 'completed' }),
      entry({ id: 'jrn_3', status: 'refused' }),
    ];
    expect(await dispatchEverJournalled(contextWith(entries), 'att_1')).toBe(false);
  });

  it('a dispatch entry still marks the run as dispatched when job-lease entries sit beside it', async () => {
    const lease = entry({ id: 'jrn_1', status: 'completed' });
    const completedDispatch = entry({ id: 'jrn_2', action: 'dispatch', status: 'completed' });
    expect(await dispatchEverJournalled(contextWith([lease, completedDispatch]), 'att_1')).toBe(true);
    const refusedDispatch = entry({ id: 'jrn_3', action: 'dispatch', status: 'refused' });
    expect(await dispatchEverJournalled(contextWith([lease, refusedDispatch]), 'att_1')).toBe(false);
  });

  it('an empty journal is not treated as dispatched', async () => {
    expect(await dispatchEverJournalled(contextWith([]), 'att_1')).toBe(false);
  });
});
