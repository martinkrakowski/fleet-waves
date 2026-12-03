import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionJournalEntryRecord } from '../../domain/execution-records.js';
import { DuplicateJournalEntryError } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import { ExecutionJournalAdapter, JOURNAL_APPEND_LOCK_TIMEOUT_MS } from './ExecutionJournalAdapter.adapter.js';
import * as fileStore from './file-store.js';

vi.mock('./file-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-store.js')>();
  return { ...actual, withFileLock: vi.fn(actual.withFileLock) };
});

const ENTRY: ActionJournalEntryRecord = {
  id: 'entry-1',
  attemptId: 'att-1',
  workOrderId: 'wo-1',
  action: 'accept',
  baseCommit: 'b'.repeat(40),
  recordedAtIso: '2026-12-03T10:00:00.000Z',
  sessionId: 'session-1',
  status: 'intent-recorded',
  detail: 'first entry',
};

describe('ExecutionJournalAdapter append lock wait', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-journal-lock-'));
    vi.mocked(fileStore.withFileLock).mockClear();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('passes the longer journal lock timeout to withFileLock when appending', async () => {
    const adapter = new ExecutionJournalAdapter({ stateDir: tempDir });
    await adapter.appendJournalEntry(ENTRY);

    const calls = vi.mocked(fileStore.withFileLock).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe(path.join(tempDir, 'journal.json.lock'));
    expect(calls[0]?.[2]).toEqual({ timeoutMs: JOURNAL_APPEND_LOCK_TIMEOUT_MS });
    expect(JOURNAL_APPEND_LOCK_TIMEOUT_MS).toBe(120_000);
  });

  it('refuses a duplicate id with the typed duplicate error', async () => {
    const adapter = new ExecutionJournalAdapter({ stateDir: tempDir });
    await adapter.appendJournalEntry(ENTRY);
    await expect(adapter.appendJournalEntry(ENTRY)).rejects.toBeInstanceOf(DuplicateJournalEntryError);
  });

  it('lowers the lock wait to a caller-supplied budget but never raises it above the cap', async () => {
    const adapter = new ExecutionJournalAdapter({ stateDir: tempDir });
    await adapter.appendJournalEntry(ENTRY, { lockTimeoutMs: 5_000 });
    await adapter.appendJournalEntry({ ...ENTRY, id: 'entry-2' }, { lockTimeoutMs: 999_999 });

    const calls = vi.mocked(fileStore.withFileLock).mock.calls;
    expect(calls[0]?.[2]).toEqual({ timeoutMs: 5_000 });
    expect(calls[1]?.[2]).toEqual({ timeoutMs: JOURNAL_APPEND_LOCK_TIMEOUT_MS });
  });
});
