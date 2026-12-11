import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord } from '../../domain/execution-records.js';
import { ExecutionJournalAdapter } from './ExecutionJournalAdapter.adapter.js';
import { JOURNAL_SENTINEL_SCHEMA_VERSION, MANIFEST_FILE_NAME, writeManifest } from './journal-segments/index.js';

function entry(id: string, attemptId: string): ActionJournalEntryRecord {
  return {
    id,
    attemptId,
    workOrderId: 'wo-1',
    action: 'accept',
    baseCommit: 'b'.repeat(40),
    recordedAtIso: '2026-12-03T10:00:00.000Z',
    sessionId: 'session-1',
    status: 'intent-recorded',
    detail: `entry ${id}`,
  };
}

describe('ExecutionJournalAdapter listAllJournalEntries', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-journal-list-all-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('in-memory adapter lists every entry across attempts in append order', async () => {
    const adapter = new ExecutionJournalAdapter();
    await adapter.appendJournalEntry(entry('a1:1', 'a1'));
    await adapter.appendJournalEntry(entry('a2:1', 'a2'));
    await adapter.appendJournalEntry(entry('a1:2', 'a1'));
    const result = await adapter.listAllJournalEntries();
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.entries.map((e) => e.id)).toEqual(['a1:1', 'a2:1', 'a1:2']);
  });

  it('file-backed legacy adapter lists every entry across attempts after one append per attempt', async () => {
    const adapter = new ExecutionJournalAdapter({ stateDir: tempDir });
    await adapter.appendJournalEntry(entry('a1:1', 'a1'));
    await adapter.appendJournalEntry(entry('a2:1', 'a2'));
    const result = await adapter.listAllJournalEntries();
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') return;
    expect(result.entries).toHaveLength(2);
    expect(result.entries.map((e) => e.id).sort()).toEqual(['a1:1', 'a2:1']);
  });

  it('file-backed adapter rejects when journal.json is corrupt instead of returning an empty list', async () => {
    await fs.writeFile(path.join(tempDir, 'journal.json'), Buffer.from('\u0000not json{{{', 'utf8'));
    const adapter = new ExecutionJournalAdapter({ stateDir: tempDir });
    await expect(adapter.listAllJournalEntries()).rejects.toBeDefined();
  });

  it('segmented adapter answers per-attempt-only instead of listing', async () => {
    const journalDir = path.join(tempDir, 'journal');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(path.join(journalDir, 'active-1.jsonl'), '');
    await writeManifest(path.join(journalDir, MANIFEST_FILE_NAME), {
      schemaVersion: 1,
      generation: 1,
      active: 'active-1.jsonl',
      sealed: [],
    });
    await fs.writeFile(
      path.join(tempDir, 'journal.json'),
      JSON.stringify([{ schemaVersion: JOURNAL_SENTINEL_SCHEMA_VERSION }]),
    );
    const adapter = new ExecutionJournalAdapter({ stateDir: tempDir });
    await expect(adapter.listAllJournalEntries()).resolves.toEqual({ outcome: 'per-attempt-only' });
  });
});
