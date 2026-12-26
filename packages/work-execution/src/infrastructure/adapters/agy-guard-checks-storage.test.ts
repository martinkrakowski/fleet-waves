import { describe, expect, it } from 'vitest';

import type { AgyGuardCheckRecord } from '../../domain/agy-guard-check.js';
import { readActionJournalEntryRecord, readStoredAgyRunFields } from '../../domain/execution-record-readers.js';
import type { ActionJournalEntryRecord, AttemptRecord } from '../../domain/execution-records.js';
import { parseJournalEntryStateRecord } from './ExecutionJournalAdapter.adapter.js';

const CHECK: AgyGuardCheckRecord = {
  callPoint: 'before-run',
  outcome: 'failed',
  hostName: 'example-host',
  checkedAtIso: '2026-12-26T10:00:00.000Z',
  durationMs: 900,
  exitCode: 1,
  checks: ['process-left'],
};
const MALFORMED = [{ ...CHECK, checks: ['/a/path'] }];

const ENTRY: ActionJournalEntryRecord = {
  schemaVersion: 1,
  id: 'entry-1',
  attemptId: 'att-1',
  workOrderId: 'wo-1',
  action: 'dispatch',
  baseCommit: 'a'.repeat(40),
  status: 'refused',
  sessionId: null,
  detail: 'no',
  recordedAtIso: '2026-12-26T10:00:01.000Z',
};

describe('stored agy guard checks', () => {
  it('a journal entry keeps its guard checks and stays readable without malformed ones', () => {
    const readers = [
      parseJournalEntryStateRecord,
      (raw: unknown) => {
        const read = readActionJournalEntryRecord(raw);
        return read.ok ? read.record : undefined;
      },
    ];
    for (const read of readers) {
      expect(read({ ...ENTRY, agyGuardChecks: [CHECK] })).toMatchObject({ id: 'entry-1', agyGuardChecks: [CHECK] });
      const without = read({ ...ENTRY, agyGuardChecks: MALFORMED });
      expect(without).toMatchObject({ id: 'entry-1' });
      expect(without).not.toHaveProperty('agyGuardChecks');
    }
  });

  it('a stored attempt keeps its guard checks and loses only malformed ones', () => {
    const attempt = { id: 'att-1', usage: null, agyGuardChecks: [CHECK] } as unknown as AttemptRecord;
    expect(readStoredAgyRunFields(attempt)).toEqual(attempt);
    expect(readStoredAgyRunFields({ ...attempt, agyGuardChecks: MALFORMED as never })).toEqual({ id: 'att-1', usage: null });
  });
});
