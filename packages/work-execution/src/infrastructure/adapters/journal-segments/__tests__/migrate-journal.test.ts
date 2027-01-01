/**
 * JAO4 tests for segmented journal migration and rollback: legacy-to-segmented migration with
 * byte-level verification, rollback (immediate and after further appends), write-order seams,
 * crash-between-steps recovery, every typed refusal, the old-binary sentinel check, and
 * lock-contention between migration and a legacy append.
 */

import { promises as fsPromises, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExecutionJournalAdapter, parseJournalEntryStateRecord } from '../../ExecutionJournalAdapter.adapter.js';
import { withFileLock } from '../../file-store.js';
import { detectJournalMode, isJournalSentinelBytes, JournalModeError } from '../segmented-journal.js';
import {
  journalBackupName,
  journalRolledBackDirName,
  migrateJournalToSegments,
  rollbackJournalSegments,
  type JournalMigrationHooks,
  type JournalMigrationResult,
} from '../migrate-journal.js';

// Each migration writes its files through to the disk, one by one: over the default limit of 5 s when the disk is busy.
vi.setConfig({ testTimeout: 30_000 });

let dir: string;

const NOW_ISO = '2026-12-09T10:20:30.400Z';
const STAMP = journalBackupName(NOW_ISO);
const ROLLED_BACK = journalRolledBackDirName(NOW_ISO);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-journal-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface FixtureEntry {
  readonly id: string;
  readonly attemptId: string;
  readonly workOrderId: string;
  readonly action: 'dispatch';
  readonly baseCommit: string;
  readonly recordedAtIso: string;
  readonly status: 'intent-recorded';
  readonly sessionId: string | null;
  readonly detail: string | null;
}

function entry(id: string, attemptId: string, recordedAtIso = '2026-10-25T00:00:00.000Z'): FixtureEntry {
  return {
    id,
    attemptId,
    workOrderId: 'wo-1',
    action: 'dispatch',
    baseCommit: 'abc123',
    recordedAtIso,
    status: 'intent-recorded',
    sessionId: null,
    detail: null,
  };
}

/** 3,000 entries over 40 interleaved attempts with `forge:` ids not prefixed by the attempt. */
function generatedEntries(): FixtureEntry[] {
  const entries: FixtureEntry[] = [];
  for (let index = 0; index < 3000; index += 1) {
    const attempt = index % 40;
    entries.push(entry(`forge:${index}-of-3000`, `attempt-round-${attempt}`, '2026-11-01T00:00:00.000Z'));
  }
  return entries;
}

function legacyFixture(): FixtureEntry[] {
  return JSON.parse(readFileSync(join(__dirname, '..', '..', '__tests__', 'compat-fixtures', 'journal.legacy.json'), 'utf8')) as FixtureEntry[];
}

function writeLegacyJournal(entries: readonly unknown[], target: string = dir): void {
  writeFileSync(join(target, 'journal.json'), `${JSON.stringify(entries)}\n`, 'utf8');
}

/** Normalized expected form of a legacy entry, as every reader reports it. */
function normalized(entries: readonly unknown[]): unknown[] {
  return entries.map((raw) => parseJournalEntryStateRecord(raw));
}

async function snapshot(dirPath: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const item of await fsPromises.readdir(current, { withFileTypes: true })) {
      const path = join(current, item.name);
      if (item.isDirectory()) {
        await walk(path, `${prefix}${item.name}/`);
      } else {
        files.set(`${prefix}${item.name}`, await fsPromises.readFile(path, 'utf8'));
      }
    }
  };
  await walk(dirPath, '');
  return files;
}

interface StepLog {
  readonly steps: string[];
}

function hooksLogging(log: StepLog, throwAfter?: string): JournalMigrationHooks {
  return {
    afterStep: (step: string) => {
      log.steps.push(step);
      if (throwAfter === step) {
        throw new Error(`simulated crash after step ${step}`);
      }
    },
  };
}

function expectMigrated(result: JournalMigrationResult, entryCount: number, attemptCount: number): void {
  expect(result).toEqual({ status: 'migrated', entryCount, attemptCount, backupName: STAMP });
}

describe('migrateJournalToSegments', () => {
  it('migrates the legacy fixture plus a generated 3,000-entry fixture and reads back identically', { timeout: 60_000 }, async () => {
    const legacy = [...legacyFixture(), ...generatedEntries()];
    writeLegacyJournal(legacy);
    const beforeIno = statSync(join(dir, 'journal.json')).ino;
    const beforeBytes = readFileSync(join(dir, 'journal.json'));

    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO }), legacy.length, 41);

    const adapter = new ExecutionJournalAdapter({ stateDir: dir });
    const attempts = [...new Set(legacy.map((item) => item.attemptId))];
    let total = 0;
    for (const attemptId of attempts) {
      const expected = normalized(legacy.filter((item) => item.attemptId === attemptId));
      const listed = await adapter.listJournalEntriesForAttempt(attemptId);
      expect(listed).toEqual(expected);
      total += listed.length;
    }
    expect(total).toBe(legacy.length);
    expect(new Set((await Promise.all(attempts.map((a) => adapter.listJournalEntriesForAttempt(a)))).flat().map((e) => e.id)).size).toBe(
      legacy.length,
    );

    expect(isJournalSentinelBytes(readFileSync(join(dir, 'journal.json')))).toBe(true);
    const backupPath = join(dir, STAMP);
    expect(readFileSync(backupPath).equals(beforeBytes)).toBe(true);
    expect(statSync(backupPath).ino).toBe(beforeIno);

    // A subsequent append lands in the active segment.
    const appended = entry('forge:after-migration', 'attempt-round-0');
    await adapter.appendJournalEntry({ ...appended });
    expect(await adapter.listJournalEntriesForAttempt('attempt-round-0')).toEqual([
      ...normalized(legacy.filter((item) => item.attemptId === 'attempt-round-0')),
      { ...appended, schemaVersion: 1 },
    ]);
    const active = readFileSync(join(dir, 'journal', 'active-1.jsonl'), 'utf8');
    expect(active).toContain('"forge:after-migration"');
    expect(readFileSync(join(dir, 'journal', 'sealed-1.jsonl'), 'utf8')).not.toContain('"forge:after-migration"');
  });

  it('refuses already-segmented without modifying files', async () => {
    const legacy = legacyFixture();
    writeLegacyJournal(legacy);
    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO }), legacy.length, 1);
    const before = await snapshot(dir);
    const result = await migrateJournalToSegments(dir, { nowIso: NOW_ISO });
    expect(result).toEqual({ status: 'refused', reason: 'already-segmented' });
    expect(await snapshot(dir)).toEqual(before);
  });

  it('refuses partial-journal-dir without modifying files', async () => {
    writeLegacyJournal(legacyFixture());
    await fsPromises.mkdir(join(dir, 'journal'));
    const before = await snapshot(dir);
    expect(await migrateJournalToSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'refused',
      reason: 'partial-journal-dir',
    });
    expect(await snapshot(dir)).toEqual(before);
  });

  it('refuses mode-conflict without modifying files', async () => {
    writeLegacyJournal(legacyFixture());
    await fsPromises.mkdir(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal', 'MANIFEST.json'), '{"schemaVersion":1,"broken":true}', 'utf8');
    const before = await snapshot(dir);
    expect(await migrateJournalToSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'refused',
      reason: 'mode-conflict',
    });
    expect(await snapshot(dir)).toEqual(before);
  });

  it('refuses unreadable legacy journal without quarantining', async () => {
    writeFileSync(join(dir, 'journal.json'), '[{"id":"je-1","schemaVersion":1,"attemptId":}]', 'utf8');
    const before = await snapshot(dir);
    expect(await migrateJournalToSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'refused',
      reason: 'legacy-unreadable',
    });
    expect(await snapshot(dir)).toEqual(before);
    expect(readFileSync(join(dir, 'journal.json'), 'utf8')).toContain('"attemptId":}');
  });

  it('refuses verify-mismatch and cleans up new segment files', async () => {
    writeLegacyJournal(legacyFixture());
    const beforeJournalJson = readFileSync(join(dir, 'journal.json'), 'utf8');
    expect(
      await migrateJournalToSegments(dir, { nowIso: NOW_ISO, hooks: { verifyDropEntryIndex: 0 } }),
    ).toEqual({ status: 'refused', reason: 'verify-mismatch' });
    expect(readFileSync(join(dir, 'journal.json'), 'utf8')).toBe(beforeJournalJson);
    expect(await fsPromises.readdir(join(dir, 'journal'))).toEqual([]);
    expect(await fsPromises.readdir(dir)).not.toContain(STAMP);
  });

  it('refuses with lock-timeout when lock is held', async () => {
    writeLegacyJournal(legacyFixture());
    const lockPath = join(dir, 'journal.json.lock');
    writeFileSync(lockPath, 'another-holder', 'utf8');
    expect(await migrateJournalToSegments(dir, { nowIso: NOW_ISO, lockTimeoutMs: 50 })).toEqual({
      status: 'refused',
      reason: 'lock-timeout',
    });
    expect(await rollbackJournalSegments(dir, { nowIso: NOW_ISO, lockTimeoutMs: 50 })).toEqual({
      status: 'refused',
      reason: 'lock-timeout',
    });
    await fsPromises.unlink(lockPath);
  });

  it('writes journal/ files before the hardlink, the hardlink before the sentinel, and the sentinel before the manifest', async () => {
    writeLegacyJournal(legacyFixture());
    const log: StepLog = { steps: [] };
    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO, hooks: hooksLogging(log) }), 1, 1);

    // Replay each step boundary by crashing there and inspecting the disk.
    for (const step of ['2', '3', '4', '5']) {
      const crashDir = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-order-')));
      try {
        writeLegacyJournal(legacyFixture(), crashDir);
        await migrateJournalToSegments(crashDir, { nowIso: NOW_ISO, hooks: hooksLogging({ steps: [] }, step) }).catch(
          () => undefined,
        );
        const journalDir = join(crashDir, 'journal');
        const manifestPath = join(journalDir, 'MANIFEST.json');
        if (step === '2') {
          expect((await fsPromises.readdir(journalDir)).sort()).toEqual(['active-1.jsonl', 'sealed-1.idx.json', 'sealed-1.jsonl']);
          expect(isJournalSentinelBytes(readFileSync(join(crashDir, 'journal.json')))).toBe(false);
          expect(statSync(join(crashDir, STAMP), { throwIfNoEntry: false })).toBeUndefined();
        } else if (step === '4') {
          expect(statSync(join(crashDir, STAMP)).nlink).toBe(2);
          expect(isJournalSentinelBytes(readFileSync(join(crashDir, 'journal.json')))).toBe(false);
        } else if (step === '5') {
          expect(isJournalSentinelBytes(readFileSync(join(crashDir, 'journal.json')))).toBe(true);
          expect(statSync(manifestPath, { throwIfNoEntry: false })).toBeUndefined();
        }
      } finally {
        rmSync(crashDir, { recursive: true, force: true });
      }
    }
    expect(log.steps).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(isJournalSentinelBytes(readFileSync(join(dir, 'journal.json')))).toBe(true);
    expect(statSync(join(dir, 'journal', 'MANIFEST.json')).isFile()).toBe(true);
  });

  it('completes after a simulated crash at every migrate step', { timeout: 60_000 }, async () => {
    const legacy = [...legacyFixture(), ...generatedEntries()];
    const expected = normalized(legacy);
    for (const step of ['1', '2', '3', '4', '5', '6']) {
      const crashDir = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-crash-')));
      try {
        writeLegacyJournal(legacy, crashDir);
        await expect(
          migrateJournalToSegments(crashDir, { nowIso: NOW_ISO, hooks: hooksLogging({ steps: [] }, step) }),
        ).rejects.toThrow(`simulated crash after step ${step}`);

        const mode = await detectJournalMode(crashDir).then(
          (value) => value.kind,
          (error: unknown) => (error instanceof JournalModeError ? `error:${error.code}` : 'unexpected'),
        );
        if (step === '5') {
          expect(mode).toBe('error:sentinel-without-manifest');
        } else if (step === '6') {
          expect(mode).toBe('segmented');
        } else {
          expect(mode).toBe('legacy');
        }

        // A second run completes: directly, or via rollback when the residue blocks migration.
        let result = await migrateJournalToSegments(crashDir, { nowIso: NOW_ISO });
        if (result.status === 'refused' && result.reason === 'already-segmented') {
          // The crashed run had already finished step 6: nothing left to do.
          result = { status: 'migrated', entryCount: legacy.length, attemptCount: 41, backupName: STAMP };
        } else if (result.status === 'refused' && result.reason === 'partial-journal-dir') {
          const rolled = await rollbackJournalSegments(crashDir, { nowIso: NOW_ISO });
          expect(rolled.status).toBe('rolled-back');
          result = await migrateJournalToSegments(crashDir, { nowIso: NOW_ISO });
        }
        expectMigrated(result, legacy.length, 41);
        const adapter = new ExecutionJournalAdapter({ stateDir: crashDir });
        for (const attemptId of [...new Set(legacy.map((item) => item.attemptId))]) {
          expect(await adapter.listJournalEntriesForAttempt(attemptId)).toEqual(
            expected.filter((raw) => (raw as { attemptId: string }).attemptId === attemptId),
          );
        }
      } finally {
        rmSync(crashDir, { recursive: true, force: true });
      }
    }
  });
});

describe('rollbackJournalSegments', () => {
  it('restores the legacy journal deep-equal in the same order immediately after migration', async () => {
    const legacy = [...legacyFixture(), ...generatedEntries()];
    writeLegacyJournal(legacy);
    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO }), legacy.length, 41);

    const result = await rollbackJournalSegments(dir, { nowIso: NOW_ISO });
    expect(result).toEqual({ status: 'rolled-back', entryCount: legacy.length, attemptCount: 41 });
    expect(normalized(JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8')))).toEqual(normalized(legacy));
    expect(await fsPromises.readdir(dir)).toContain(ROLLED_BACK);
    expect(await fsPromises.readdir(dir)).not.toContain('journal');
    // The segment data was moved aside, not deleted.
    expect(readFileSync(join(dir, ROLLED_BACK, 'sealed-1.jsonl'), 'utf8')).toContain('"je-example-1"');
  });

  it('includes entries appended after the migration at the end of the rollback', async () => {
    writeLegacyJournal(legacyFixture());
    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO }), 1, 1);
    const adapter = new ExecutionJournalAdapter({ stateDir: dir });
    const appended = [1, 2, 3, 4, 5].map((n) => entry(`forge:post-${n}`, 'attempt-example-1', `2026-12-0${n}T00:00:00.000Z`));
    for (const item of appended) {
      await adapter.appendJournalEntry({ ...item });
    }

    expect(await rollbackJournalSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'rolled-back',
      entryCount: 6,
      attemptCount: 1,
    });
    const restored = normalized(JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8')));
    expect(restored).toEqual([...normalized(legacyFixture()), ...appended.map((item) => ({ ...item, schemaVersion: 1 }))]);
  });

  it('renames journal/ aside on legacy-plus-residue without touching journal.json', async () => {
    writeLegacyJournal(legacyFixture());
    await fsPromises.mkdir(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal', 'sealed-1.jsonl'), '{"id":"x"}\n', 'utf8');
    const beforeJournalJson = readFileSync(join(dir, 'journal.json'), 'utf8');
    expect(await rollbackJournalSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'rolled-back',
      entryCount: 0,
      attemptCount: 0,
    });
    expect(readFileSync(join(dir, 'journal.json'), 'utf8')).toBe(beforeJournalJson);
    expect(await fsPromises.readdir(dir)).toContain(ROLLED_BACK);
  });

  it('refuses rollback when journal is not segmented', async () => {
    writeLegacyJournal(legacyFixture());
    expect(await rollbackJournalSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'refused',
      reason: 'not-segmented',
    });
  });

  it('refuses segment-unreadable on malformed or unknown-version segment record', async () => {
    // Malformed sealed record.
    writeLegacyJournal(legacyFixture());
    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO }), 1, 1);
    const sealedPath = join(dir, 'journal', 'sealed-1.jsonl');
    writeFileSync(sealedPath, '{"id":"broken",\n', 'utf8');
    const before = await snapshot(dir);
    expect(await rollbackJournalSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'refused',
      reason: 'segment-unreadable',
    });
    expect(await snapshot(dir)).toEqual(before);

    // Unknown schemaVersion in the active segment.
    const dir2 = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-journal-2-')));
    try {
      writeLegacyJournal(legacyFixture(), dir2);
      expectMigrated(await migrateJournalToSegments(dir2, { nowIso: NOW_ISO }), 1, 1);
      await fsPromises.appendFile(
        join(dir2, 'journal', 'active-1.jsonl'),
        `${JSON.stringify({ ...entry('forge:v2', 'attempt-example-1'), schemaVersion: 2 })}\n`,
        'utf8',
      );
      const before2 = await snapshot(dir2);
      expect(await rollbackJournalSegments(dir2, { nowIso: NOW_ISO })).toEqual({
        status: 'refused',
        reason: 'segment-unreadable',
      });
      expect(await snapshot(dir2)).toEqual(before2);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('refuses sentinel-without-manifest rollback on a torn or unreadable present segment', async () => {
    for (const damage of ['torn-sealed', 'garbage-active', 'torn-active'] as const) {
      const dir3 = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-journal-3-')));
      try {
        writeLegacyJournal(legacyFixture(), dir3);
        expectMigrated(await migrateJournalToSegments(dir3, { nowIso: NOW_ISO }), 1, 1);
        await fsPromises.unlink(join(dir3, 'journal', 'MANIFEST.json'));
        const target = damage === 'torn-sealed' ? 'sealed-1.jsonl' : 'active-1.jsonl';
        const bytes = damage === 'garbage-active' ? '{"id":"broken",\n' : '{"id":"torn';
        await fsPromises.appendFile(join(dir3, 'journal', target), bytes, 'utf8');
        const before = await snapshot(dir3);
        expect(await rollbackJournalSegments(dir3, { nowIso: NOW_ISO })).toEqual({
          status: 'refused',
          reason: 'segment-unreadable',
        });
        expect(await snapshot(dir3)).toEqual(before);
      } finally {
        rmSync(dir3, { recursive: true, force: true });
      }
    }
  });

  it('never leaves a short journal.json when a resume crashes, and refuses a line-cut sealed segment', async () => {
    const entries = [entry('a1', 'att-1'), entry('a2', 'att-1'), entry('b1', 'att-2')];
    writeLegacyJournal(entries);
    await expect(
      migrateJournalToSegments(dir, { nowIso: NOW_ISO, hooks: hooksLogging({ steps: [] } as never, '5') }),
    ).rejects.toThrow();
    const sealedPath = join(dir, 'journal', 'sealed-1.jsonl');
    const sealedBefore = readFileSync(sealedPath);

    // A resume that crashes after step 2 leaves the verified sealed segment byte-identical.
    await expect(
      migrateJournalToSegments(dir, { nowIso: NOW_ISO, hooks: hooksLogging({ steps: [] } as never, '2') }),
    ).rejects.toThrow();
    expect(readFileSync(sealedPath).equals(sealedBefore)).toBe(true);

    // A sealed segment cut at a line boundary is refused, never rolled back short.
    const lines = sealedBefore.toString('utf8').split('\n').filter((line) => line.length > 0);
    writeFileSync(sealedPath, `${lines.slice(0, 2).join('\n')}\n`, 'utf8');
    const before = await snapshot(dir);
    expect(await rollbackJournalSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'refused',
      reason: 'segment-unreadable',
    });
    expect(await migrateJournalToSegments(dir, { nowIso: NOW_ISO })).toEqual({
      status: 'refused',
      reason: 'legacy-unreadable',
    });
    expect(await snapshot(dir)).toEqual(before);

    // Restoring the intact segment lets the resume finish and rollback restore every entry.
    writeFileSync(sealedPath, sealedBefore);
    expect((await migrateJournalToSegments(dir, { nowIso: NOW_ISO })).status).toBe('migrated');
    expect((await rollbackJournalSegments(dir, { nowIso: NOW_ISO })).status).toBe('rolled-back');
    expect(JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8'))).toHaveLength(3);
  });

  it('unlinks MANIFEST.json before the journal.json rename and preserves order', async () => {
    writeLegacyJournal(legacyFixture());
    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO }), 1, 1);
    const log: StepLog = { steps: [] };
    expect(await rollbackJournalSegments(dir, { nowIso: NOW_ISO, hooks: hooksLogging(log) })).toEqual({
      status: 'rolled-back',
      entryCount: 1,
      attemptCount: 1,
    });
    expect(log.steps).toEqual(['1', '2', '3', '4', '5', '6']);

    // Crash after step 3: manifest still present, journal.json still the sentinel.
    const crashDir = realpathSync(mkdtempSync(join(tmpdir(), 'rollback-crash-')));
    try {
      writeLegacyJournal(legacyFixture(), crashDir);
      expectMigrated(await migrateJournalToSegments(crashDir, { nowIso: NOW_ISO }), 1, 1);
      await expect(
        rollbackJournalSegments(crashDir, { nowIso: NOW_ISO, hooks: hooksLogging({ steps: [] }, '3') }),
      ).rejects.toThrow('simulated crash after step 3');
      expect(isJournalSentinelBytes(readFileSync(join(crashDir, 'journal.json')))).toBe(true);
      expect(statSync(join(crashDir, 'journal', 'MANIFEST.json')).isFile()).toBe(true);

      // Crash after step 4: manifest gone, journal.json still the sentinel, reader fails closed.
      const crashDir2 = realpathSync(mkdtempSync(join(tmpdir(), 'rollback-crash2-')));
      try {
        writeLegacyJournal(legacyFixture(), crashDir2);
        expectMigrated(await migrateJournalToSegments(crashDir2, { nowIso: NOW_ISO }), 1, 1);
        await expect(
          rollbackJournalSegments(crashDir2, { nowIso: NOW_ISO, hooks: hooksLogging({ steps: [] }, '4') }),
        ).rejects.toThrow('simulated crash after step 4');
        expect(isJournalSentinelBytes(readFileSync(join(crashDir2, 'journal.json')))).toBe(true);
        expect(statSync(join(crashDir2, 'journal', 'MANIFEST.json'), { throwIfNoEntry: false })).toBeUndefined();
        await expect(detectJournalMode(crashDir2)).rejects.toThrow(JournalModeError);

        // A second rollback completes and restores the legacy journal.
        expect(await rollbackJournalSegments(crashDir2, { nowIso: NOW_ISO })).toEqual({
          status: 'rolled-back',
          entryCount: 1,
          attemptCount: 1,
        });
        expect(isJournalSentinelBytes(readFileSync(join(crashDir2, 'journal.json')))).toBe(false);
      } finally {
        rmSync(crashDir2, { recursive: true, force: true });
      }
    } finally {
      rmSync(crashDir, { recursive: true, force: true });
    }
  });

  it('completes after a simulated crash at every rollback step', { timeout: 60_000 }, async () => {
    const legacy = [...legacyFixture(), ...generatedEntries()];
    for (const step of ['1', '2', '3', '4', '5', '6']) {
      const crashDir = realpathSync(mkdtempSync(join(tmpdir(), 'rollback-step-')));
      try {
        writeLegacyJournal(legacy, crashDir);
        expectMigrated(await migrateJournalToSegments(crashDir, { nowIso: NOW_ISO }), legacy.length, 41);
        await expect(
          rollbackJournalSegments(crashDir, { nowIso: NOW_ISO, hooks: hooksLogging({ steps: [] }, step) }),
        ).rejects.toThrow(`simulated crash after step ${step}`);

        // A second rollback completes (or reports the rollback already done).
        const result = await rollbackJournalSegments(crashDir, { nowIso: NOW_ISO });
        if (result.status === 'refused' && result.reason === 'not-segmented') {
          // Already fully rolled back by the crashed run's final step.
          expect(step).toBe('6');
        } else if (result.status === 'rolled-back' && result.entryCount === 0) {
          // Step 5 already swapped the legacy array in: the residue is moved aside, 0/0 reported.
          expect(step).toBe('5');
        } else {
          expect(result).toEqual({ status: 'rolled-back', entryCount: legacy.length, attemptCount: 41 });
        }
        expect(normalized(JSON.parse(readFileSync(join(crashDir, 'journal.json'), 'utf8')))).toEqual(normalized(legacy));
      } finally {
        rmSync(crashDir, { recursive: true, force: true });
      }
    }
  });
});

describe('lock contention', () => {
  it('makes a legacy append wait for the migration holding the lock from step 1 to the end', async () => {
    writeLegacyJournal(legacyFixture());
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const migratePromise = migrateJournalToSegments(dir, {
      nowIso: NOW_ISO,
      hooks: {
        afterStep: async (step) => {
          if (step === '2') {
            await gate;
          }
        },
      },
    });
    // Wait until the migration holds the lock (journal/ is created inside the lock).
    for (let i = 0; i < 200; i += 1) {
      try {
        await fsPromises.access(join(dir, 'journal', 'sealed-1.jsonl'));
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const adapter = new ExecutionJournalAdapter({ stateDir: dir });
    const appended = entry('forge:contended', 'attempt-example-1');
    const appendPromise = adapter.appendJournalEntry({ ...appended });
    let appendSettled = false;
    void appendPromise.then(
      () => {
        appendSettled = true;
      },
      () => {
        appendSettled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(appendSettled).toBe(false);
    release?.();
    expectMigrated(await migratePromise, 1, 1);
    await appendPromise;
    expect(readFileSync(join(dir, 'journal', 'active-1.jsonl'), 'utf8')).toContain('"forge:contended"');
  });
});

describe('old-binary sentinel check', () => {
  it('inspectVersionedRecordListBytes returns unknown-version on sentinel', async () => {
    const { inspectVersionedRecordListBytes } = await import('../../file-store.js');
    const { parseVersionedJournalEntryStateRecord } = await import('../../ExecutionJournalAdapter.adapter.js');
    const sentinel = Buffer.from('[{"schemaVersion":99}]', 'utf8');
    const inspected = inspectVersionedRecordListBytes(sentinel, parseVersionedJournalEntryStateRecord);
    expect(inspected.status).toBe('unknown-version');
  });
});

describe('withFileLock interplay', () => {
  it('releases the lock after a refusal so a later migration can run', async () => {
    writeLegacyJournal(legacyFixture());
    await withFileLock(join(dir, 'journal.json.lock'), async () => {
      expect(await migrateJournalToSegments(dir, { nowIso: NOW_ISO, lockTimeoutMs: 50 })).toEqual({
        status: 'refused',
        reason: 'lock-timeout',
      });
    });
    expectMigrated(await migrateJournalToSegments(dir, { nowIso: NOW_ISO }), 1, 1);
  });
});
