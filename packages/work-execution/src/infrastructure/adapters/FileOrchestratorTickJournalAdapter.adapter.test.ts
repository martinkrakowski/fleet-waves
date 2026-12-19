import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  OrchestratorTickActionRecord,
  OrchestratorTickRecord,
} from '../../application/ports/out/OrchestratorTickJournalPort.out-port.js';
import {
  FileOrchestratorTickJournalAdapter,
  ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES,
  ORCHESTRATOR_TICK_RECORD_MAX_BYTES,
} from './FileOrchestratorTickJournalAdapter.adapter.js';

const JOURNAL_DIRECTORY = 'orchestrator-ticks';
const DAY_FILE = 'ticks-2026-12-18.jsonl';
const NEXT_DAY_FILE = 'ticks-2026-12-19.jsonl';

const tempDirectories: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'fleet-orchestrator-ticks-'));
  tempDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function tickId(last = 'A'): string {
  return `tick-${'A'.repeat(25)}${last}`;
}

function tick(
  overrides: Partial<OrchestratorTickRecord> = {},
): OrchestratorTickRecord {
  return {
    tickId: tickId(),
    startedAt: '2026-12-18T10:00:00.000Z',
    modeConfigured: 'shadow',
    modeApplied: 'shadow',
    snapshotHash: 'a'.repeat(64),
    snapshotBytes: 1_024,
    seatId: 'seat-a',
    outcome: 'no-op',
    reasoning: 'The snapshot needs no change.',
    proposals: [],
    verdicts: [],
    actions: [],
    usage: null,
    appliedFor: null,
    ...overrides,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe('FileOrchestratorTickJournalAdapter', () => {
  it('appends one line per tick and reads it back newest first', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const older = tick({
      tickId: tickId('A'),
      startedAt: '2026-12-18T09:00:00.000Z',
    });
    const newer = tick({
      tickId: tickId('B'),
      startedAt: '2026-12-18T11:00:00.000Z',
    });
    const nextDay = tick({
      tickId: tickId('C'),
      startedAt: '2026-12-19T00:30:00.000Z',
    });

    expect(await adapter.append(older)).toEqual({ ok: true });
    expect(await adapter.append(newer)).toEqual({ ok: true });
    expect(await adapter.append(nextDay)).toEqual({ ok: true });

    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    const dayFile = join(journalDirectory, DAY_FILE);
    const nextDayFile = join(journalDirectory, NEXT_DAY_FILE);
    const contents = await readFile(dayFile, 'utf8');
    expect(contents.endsWith('\n')).toBe(true);
    expect(contents.split('\n').filter((line) => line.length > 0)).toHaveLength(
      2,
    );
    expect((await readFile(nextDayFile, 'utf8')).split('\n')).toHaveLength(2);
    expect((await stat(journalDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(dayFile)).mode & 0o777).toBe(0o600);
    expect((await stat(nextDayFile)).mode & 0o777).toBe(0o600);

    expect(await adapter.list({ limit: 10 })).toEqual([nextDay, newer, older]);
    expect(await adapter.list({ since: newer.startedAt, limit: 10 })).toEqual([
      nextDay,
      newer,
    ]);
    expect(await adapter.list({ limit: 1 })).toEqual([nextDay]);
    expect(await adapter.get(nextDay.tickId)).toEqual(nextDay);
    expect(await adapter.get(newer.tickId)).toEqual(newer);
    expect(await adapter.get(older.tickId)).toEqual(older);
  });

  it('caps a listing at 500 records', async () => {
    const adapter = new FileOrchestratorTickJournalAdapter();
    const record = tick();
    for (let index = 0; index < 501; index += 1) {
      expect(await adapter.append(record)).toEqual({ ok: true });
    }
    expect(await adapter.list({ limit: 501 })).toHaveLength(500);
  });

  it('bounds the aggregate bytes retained by the in-memory store', async () => {
    const adapter = new FileOrchestratorTickJournalAdapter();
    const largeRecord = tick({
      proposals: Array.from({ length: 50 }, () => ({
        kind: 'dispatch',
        lane: 'l'.repeat(65_535),
        reason: 'r'.repeat(65_535),
      })),
    });
    expect(await adapter.append(largeRecord)).toEqual({ ok: true });
    expect(await adapter.append(largeRecord)).toEqual({ ok: true });
    expect(await adapter.append(largeRecord)).toEqual({
      ok: false,
      reason: 'io',
    });
  });

  it('refuses an append that would exceed the day file byte budget', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    expect(await adapter.append(tick())).toEqual({ ok: true });
    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    await truncate(dayFile, ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES);

    expect(await adapter.append(tick({ tickId: tickId('B') }))).toEqual({
      ok: false,
      reason: 'io',
    });
  });

  it('skips a torn last line and counts it', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const record = tick();
    expect(await adapter.append(record)).toEqual({ ok: true });

    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    await appendFile(dayFile, '{"torn":', 'utf8');

    const torn = await adapter.listWithDiagnostics({ limit: 10 });
    expect(torn.records).toEqual([record]);
    expect(torn.skippedMalformedLines).toBe(1);

    const later = tick({
      tickId: tickId('B'),
      startedAt: '2026-12-18T11:00:00.000Z',
    });
    expect(await adapter.append(later)).toEqual({ ok: true });
    const recovered = await adapter.listWithDiagnostics({ limit: 10 });
    expect(recovered.records).toEqual([later, record]);
    expect(recovered.skippedMalformedLines).toBe(1);
    expect(await adapter.list({ limit: 10 })).toEqual([later, record]);
  });

  it('skips a complete record left without its newline and counts it', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const record = tick();
    expect(await adapter.append(record)).toEqual({ ok: true });

    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    const torn = tick({
      tickId: tickId('B'),
      startedAt: '2026-12-18T11:00:00.000Z',
    });
    await appendFile(dayFile, JSON.stringify(torn), 'utf8');

    const tornRead = await adapter.listWithDiagnostics({ limit: 10 });
    expect(tornRead.records).toEqual([record]);
    expect(tornRead.skippedMalformedLines).toBe(1);
    expect(await adapter.get(torn.tickId)).toBeNull();

    const later = tick({
      tickId: tickId('C'),
      startedAt: '2026-12-18T12:00:00.000Z',
    });
    expect(await adapter.append(later)).toEqual({ ok: true });
    const recovered = await adapter.listWithDiagnostics({ limit: 10 });
    expect(recovered.records).toEqual([later, record]);
    expect(recovered.skippedMalformedLines).toBe(1);
    expect(await adapter.get(torn.tickId)).toBeNull();
  });

  it('skips an overlong malformed line without buffering the whole line', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    expect(await adapter.append(tick())).toEqual({ ok: true });
    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    await writeFile(dayFile, '', 'utf8');
    await truncate(dayFile, ORCHESTRATOR_TICK_RECORD_MAX_BYTES + 1_048_576);

    const listed = await adapter.listWithDiagnostics({ limit: 10 });
    expect(listed.records).toEqual([]);
    expect(listed.skippedMalformedLines).toBe(1);
  });

  it('refuses a symlinked journal directory or day file', async () => {
    const linkedState = await tempDirectory();
    const outsideDirectory = await tempDirectory();
    await symlink(
      outsideDirectory,
      join(linkedState, JOURNAL_DIRECTORY),
      'dir',
    );
    const linkedDirectoryAdapter = new FileOrchestratorTickJournalAdapter({
      stateDir: linkedState,
    });

    expect(await linkedDirectoryAdapter.append(tick())).toEqual({
      ok: false,
      reason: 'io',
    });
    await expect(linkedDirectoryAdapter.list({ limit: 10 })).rejects.toThrow(
      'unreadable',
    );
    expect(await readdir(outsideDirectory)).toEqual([]);

    const stateDir = await tempDirectory();
    const outsideFileState = await tempDirectory();
    const outsideFile = join(outsideFileState, 'outside.jsonl');
    await writeFile(outsideFile, 'outside\n', 'utf8');
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    await symlink(outsideFile, join(journalDirectory, DAY_FILE), 'file');
    const linkedFileAdapter = new FileOrchestratorTickJournalAdapter({
      stateDir,
    });

    expect(await linkedFileAdapter.append(tick())).toEqual({
      ok: false,
      reason: 'io',
    });
    expect(await readFile(outsideFile, 'utf8')).toBe('outside\n');

    await symlink(
      outsideFile,
      join(journalDirectory, 'ticks-2026-12-10.jsonl'),
      'file',
    );
    await expect(
      linkedFileAdapter.prune('2026-12-18T00:00:00.000Z', 7),
    ).rejects.toThrow('unreadable');
    expect(await readFile(outsideFile, 'utf8')).toBe('outside\n');
  });

  it('prunes only expired day files named by the exact pattern', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const expired = join(journalDirectory, 'ticks-2026-12-10.jsonl');
    const boundary = join(journalDirectory, 'ticks-2026-12-11.jsonl');
    const current = join(journalDirectory, DAY_FILE);
    const foreign = join(journalDirectory, 'notes.txt');
    const nearMatch = join(journalDirectory, 'ticks-2026-12-09.jsonl.bak');
    await Promise.all(
      [expired, boundary, current, foreign, nearMatch].map((path) =>
        writeFile(path, '', 'utf8'),
      ),
    );

    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    expect(await adapter.prune('0099-12-18T00:00:00.000Z', 0)).toBe(0);
    expect(
      await adapter.prune('2026-12-18T00:00:00.000Z', Number.MAX_SAFE_INTEGER),
    ).toBe(0);
    expect(await adapter.prune('2026-12-18T00:00:00.000Z')).toBe(1);
    expect(await exists(expired)).toBe(false);
    expect(await exists(boundary)).toBe(true);
    expect(await exists(current)).toBe(true);
    expect(await exists(foreign)).toBe(true);
    expect(await exists(nearMatch)).toBe(true);
  });

  it('returns null for a tick id that does not match the pattern', async () => {
    const stateDir = await tempDirectory();
    const outside = join(stateDir, 'outside.jsonl');
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });

    expect(await adapter.get('../../outside')).toBeNull();
    expect(await adapter.get('tick-short')).toBeNull();
    expect(await adapter.get(tickId('B'))).toBeNull();
    expect(await exists(outside)).toBe(false);
    expect(await readdir(stateDir)).toEqual([]);
  });

  it('refuses an invalid record and one holding a credential-shaped string', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const withExtraKey = {
      ...tick(),
      extra: 'not-allowed',
    } as unknown as OrchestratorTickRecord;
    const oversizedReasoning = tick({ reasoning: 'x'.repeat(65_537) });
    const tooManyProposals = tick({
      proposals: Array.from({ length: 51 }, () => ({
        kind: 'dispatch',
        lane: 'lane-a',
        reason: 'bounded',
      })),
    });
    const tooManyVerdicts = tick({
      verdicts: Array.from({ length: 51 }, (_, index) => ({
        index,
        accepted: false,
        code: 'bounded',
      })),
    });
    const tooManyActions = tick({
      actions: Array.from({ length: 51 }, (_, index) => ({
        index,
        kind: 'dispatch',
        ref: 'lane-a',
        result: 'queued',
        entryId: null,
      })),
    });
    const credentialShapedReasoning = tick({
      reasoning: `${'ghp'}_${'a'.repeat(30)}`,
    });
    const utcYearOverflow = tick({
      startedAt: '9999-12-31T23:30:00-14:00',
    });
    const unsupportedYear = tick({
      startedAt: '0099-12-18T00:00:00.000Z',
    });
    const malformedAction = {
      index: 0,
      kind: 'dispatch',
      ref: 'lane-a',
      result: 'queued',
      entryId: null,
      extra: true,
    } as unknown as OrchestratorTickActionRecord;

    expect(await adapter.append(withExtraKey)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(oversizedReasoning)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tooManyProposals)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tooManyVerdicts)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tooManyActions)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(credentialShapedReasoning)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(utcYearOverflow)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(unsupportedYear)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tick({ actions: [malformedAction] }))).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await readdir(stateDir)).toEqual([]);
  });
});
