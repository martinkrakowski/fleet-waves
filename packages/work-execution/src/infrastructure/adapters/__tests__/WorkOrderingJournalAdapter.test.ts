/**
 * Tests for the work-ordering journal: strict typed entries for five kinds, append-only JSONL at
 * mode 0600 with byte and line budgets, bounded reads that refuse a symlink, an oversized file and a
 * damaged row, and typed refusals for hostile, invalid and malformed input. An unreadable journal is
 * never an empty list.
 */

import { constants as fsConstants, existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkOrderingJournalEntry } from '../../../application/ports/out/WorkOrderingJournalPort.out-port.js';
import { WORK_ORDERING_JOURNAL_MAX_GENERATIONS, WorkOrderingJournalAdapter } from '../WorkOrderingJournalAdapter.adapter.js';

const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;
const SUGGESTION_ID = 'sugg-1';

const base = { recordId: 'rec-1', projectId: 'proj-a', recordedAtIso: '2026-12-02T12:00:00.000Z' };

function suggestion(over: Record<string, unknown> = {}): WorkOrderingJournalEntry {
  return {
    ...base,
    kind: 'suggestion',
    mode: 'shadow',
    inputDigest: '0123456789abcdef',
    policyRevision: 'policy-r1',
    pinsApplied: ['pin-1'],
    waves: [
      { workOrderId: 'WO-1', wave: 1, position: 1, reasonCodes: ['ready', 'unblocks-two'], numbers: [{ code: 'score', value: 0.5 }] },
      { workOrderId: 'WO-2', wave: 2, position: 1, reasonCodes: ['held-by-pin'], numbers: [] },
    ],
    ...over,
  } as WorkOrderingJournalEntry;
}

function comparison(over: Record<string, unknown> = {}): WorkOrderingJournalEntry {
  return {
    ...base,
    recordId: 'rec-2',
    kind: 'comparison',
    suggestionId: SUGGESTION_ID,
    startedWorkOrderIds: ['WO-1'],
    inWave1Count: 1,
    totalStartedCount: 1,
    idleSlotMinutes: 12.5,
    ...over,
  } as WorkOrderingJournalEntry;
}

function pinChange(over: Record<string, unknown> = {}): WorkOrderingJournalEntry {
  return {
    ...base,
    recordId: 'rec-3',
    kind: 'pin-change',
    pinId: 'pin-1',
    action: 'set',
    actor: 'owner-a',
    pinKind: 'pin-first',
    workOrderId: 'WO-1',
    ...over,
  } as WorkOrderingJournalEntry;
}

function modeChange(over: Record<string, unknown> = {}): WorkOrderingJournalEntry {
  return { ...base, recordId: 'rec-4', kind: 'mode-change', actor: 'owner-a', fromMode: 'off', toMode: 'shadow', ...over } as WorkOrderingJournalEntry;
}

function startAttribution(over: Record<string, unknown> = {}): WorkOrderingJournalEntry {
  return {
    ...base,
    recordId: 'rec-5',
    kind: 'start-attribution',
    workOrderId: 'WO-1',
    suggestionId: SUGGESTION_ID,
    basis: 'computed',
    reasonCodes: ['ready'],
    pinId: null,
    pinnedBy: null,
    pinnedAtIso: null,
    ...over,
  } as WorkOrderingJournalEntry;
}

const ALL_KINDS = (): WorkOrderingJournalEntry[] => [suggestion(), comparison(), pinChange(), modeChange(), startAttribution()];

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-ordering-'));
  file = join(dir, 'work-ordering', 'journal.jsonl');
});

afterEach(() => {
  // Every mock is restored even when an assertion failed first: a leaked `fsPromises.open` spy
  // would otherwise make the tests after it fail for the wrong reason.
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('WorkOrderingJournalAdapter', () => {
  it('round-trips all five entry kinds in memory', async () => {
    const log = new WorkOrderingJournalAdapter();
    for (const entry of ALL_KINDS()) {
      expect(await log.append(entry)).toEqual({ outcome: 'appended' });
    }
    const listed = await log.listRecent({ projectId: 'proj-a' });
    expect(listed).toEqual({ outcome: 'listed', entries: ALL_KINDS() });
  });

  it('round-trips all five entry kinds through the file and creates the journal at mode 0600', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    for (const entry of ALL_KINDS()) {
      expect(await log.append(entry)).toEqual({ outcome: 'appended' });
    }
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(5);
    const reopened = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await reopened.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'listed', entries: ALL_KINDS() });
  });

  it('keeps mode 0600 on an existing journal regardless of its earlier mode', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    writeFileSync(file, '', { mode: 0o644 });
    await new WorkOrderingJournalAdapter({ stateDir: dir }).append(modeChange());
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('treats a blank state directory as in memory', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: '   ' });
    expect(await log.append(modeChange())).toEqual({ outcome: 'appended' });
    expect(existsSync(join(dir, 'work-ordering'))).toBe(false);
  });

  it('filters listRecent by projectId, kind, sinceIso and max, oldest first', async () => {
    const log = new WorkOrderingJournalAdapter();
    await log.append(suggestion({ recordId: 'a-1', recordedAtIso: '2026-12-02T10:00:00.000Z' }));
    await log.append(suggestion({ recordId: 'a-2', projectId: 'proj-b', recordedAtIso: '2026-12-02T11:00:00.000Z' }));
    await log.append(modeChange({ recordId: 'a-3', recordedAtIso: '2026-12-02T12:00:00.000Z' }));
    await log.append(suggestion({ recordId: 'a-4', recordedAtIso: '2026-12-02T13:00:00.000Z' }));
    const ids = async (query: Parameters<WorkOrderingJournalAdapter['listRecent']>[0]) => {
      const result = await log.listRecent(query);
      return result.outcome === 'listed' ? result.entries.map((entry) => entry.recordId) : result;
    };
    expect(await ids({ projectId: 'proj-a' })).toEqual(['a-1', 'a-3', 'a-4']);
    expect(await ids({ projectId: 'proj-a', kind: 'suggestion' })).toEqual(['a-1', 'a-4']);
    expect(await ids({ projectId: 'proj-a', sinceIso: '2026-12-02T11:30:00.000Z' })).toEqual(['a-3', 'a-4']);
    expect(await ids({ projectId: 'proj-a', max: 2 })).toEqual(['a-3', 'a-4']);
    expect(await ids({ projectId: 'proj-b' })).toEqual(['a-2']);
  });

  it('readLatestSuggestion returns the most recently appended suggestion for the project', async () => {
    const log = new WorkOrderingJournalAdapter();
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'not-found' });
    await log.append(suggestion({ recordId: 'old', recordedAtIso: '2026-12-02T12:00:00.000Z' }));
    await log.append(suggestion({ recordId: 'other', projectId: 'proj-b', recordedAtIso: '2026-12-02T13:00:00.000Z' }));
    await log.append(comparison({ recordId: 'cmp' }));
    await log.append(suggestion({ recordId: 'new', recordedAtIso: '2026-12-02T12:30:00.000Z' }));
    const latest = await log.readLatestSuggestion('proj-a');
    expect(latest.outcome === 'found' && latest.entry.recordId).toBe('new');
    expect(await log.readLatestSuggestion('proj-c')).toEqual({ outcome: 'not-found' });
  });

  it('keeps recent entries across .1 rotation', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxLines: 2 });
    for (let index = 1; index <= 5; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(`${file}.1`, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);
    const listed = await log.listRecent({ projectId: 'proj-a' });
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => entry.recordId)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5']);
    const latest = await log.readLatestSuggestion('proj-a');
    expect(latest).toEqual({ outcome: 'not-found' });
  });

  it('rotates through numbered generations up to the generation cap without overwriting .1', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxLines: 1 });
    const total = WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 3;
    for (let index = 1; index <= total; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    const recordIds = (path: string): string[] =>
      readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { recordId: string }).recordId);
    expect(recordIds(file)).toEqual([`m-${total}`]);
    for (let generation = 1; generation <= WORK_ORDERING_JOURNAL_MAX_GENERATIONS; generation += 1) {
      expect(recordIds(`${file}.${generation}`)).toEqual([`m-${total - generation}`]);
      expect(statSync(`${file}.${generation}`).mode & 0o777).toBe(0o600);
    }
    expect(existsSync(`${file}.${WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 1}`)).toBe(false);
    const listed = await log.listRecent({ projectId: 'proj-a' });
    const keptFirst = total - WORK_ORDERING_JOURNAL_MAX_GENERATIONS;
    const expected = Array.from({ length: WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 1 }, (_, index) => `m-${keptFirst + index}`);
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => entry.recordId)).toEqual(expected);
  });

  it('keeps the same bounded generation history in memory mode', async () => {
    const log = new WorkOrderingJournalAdapter({ maxLines: 1 });
    const total = WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 3;
    for (let index = 1; index <= total; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    // The same history the file keeps: the cap generations plus the current journal.
    const kept = WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 1;
    const keptFirst = total - kept + 1;
    const listed = await log.listRecent({ projectId: 'proj-a' });
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => entry.recordId)).toEqual(
      Array.from({ length: kept }, (_, index) => `m-${keptFirst + index}`),
    );
  });

  it('honours a configured generation cap and evicts the generation beyond it', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxLines: 1, maxGenerations: 2 });
    for (let index = 1; index <= 6; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(existsSync(`${file}.2`)).toBe(true);
    expect(existsSync(`${file}.3`)).toBe(false);
    const listed = await log.listRecent({ projectId: 'proj-a' });
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => entry.recordId)).toEqual(['m-4', 'm-5', 'm-6']);
  });

  it('bounds listRecent to the newest entries within the allowed max', async () => {
    const log = new WorkOrderingJournalAdapter();
    for (let index = 1; index <= 120; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    const defaulted = await log.listRecent({ projectId: 'proj-a' });
    expect(defaulted.outcome === 'listed' && defaulted.entries).toHaveLength(100);
    expect(defaulted.outcome === 'listed' && defaulted.entries[0].recordId).toBe('m-21');
    const widest = await log.listRecent({ projectId: 'proj-a', max: 500 });
    expect(widest.outcome === 'listed' && widest.entries).toHaveLength(120);
  });

  it('reports store-too-large when a kept generation exceeds maxFileBytes', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    writeFileSync(file, `${JSON.stringify(modeChange())}\n`);
    writeFileSync(`${file}.1`, 'x'.repeat(300));
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxFileBytes: 200 });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'unreadable', reasonCode: 'store-too-large' });
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'unreadable', reasonCode: 'store-too-large' });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(readFileSync(`${file}.1`, 'utf8')).toBe('x'.repeat(300));
  });

  it('returns lock-timeout on listRecent and readLatestSuggestion when the journal lock is held', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    writeFileSync(`${file}.lock`, 'held');
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, lockTimeoutMs: 50 });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'unreadable', reasonCode: 'lock-timeout' });
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'unreadable', reasonCode: 'lock-timeout' });
  });

  it('serializes concurrent reads with append rotation so no generation is missed', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxLines: 1, lockTimeoutMs: 10_000 });
    const total = 30;
    const reads: ReturnType<WorkOrderingJournalAdapter['listRecent']>[] = [];
    const appended = [];
    for (let index = 1; index <= total; index += 1) {
      for (let read = 0; read < 3; read += 1) {
        reads.push(log.listRecent({ projectId: 'proj-a' }));
      }
      appended.push(await log.append(modeChange({ recordId: `c-${index}` })));
    }
    expect(appended).toEqual(Array.from({ length: total }, () => ({ outcome: 'appended' })));
    for (const result of await Promise.all(reads)) {
      expect(result.outcome).toBe('listed');
      if (result.outcome !== 'listed') {
        continue;
      }
      const numbers = result.entries.map((entry) => Number(entry.recordId.slice('c-'.length)));
      numbers.forEach((value, index) => {
        if (index > 0) {
          expect(value).toBe(numbers[index - 1] + 1);
        }
      });
    }
    const settled = await log.listRecent({ projectId: 'proj-a' });
    const kept = WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 1;
    const keptFirst = total - kept + 1;
    expect(settled.outcome === 'listed' && settled.entries.map((entry) => entry.recordId)).toEqual(
      Array.from({ length: kept }, (_, index) => `c-${keptFirst + index}`),
    );
  }, 20_000);

  it('returns empty list and not-found when the journal file does not exist', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'listed', entries: [] });
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'not-found' });
  });

  it('reports unreadable when the journal path is a symlink', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    const real = join(dir, 'real.jsonl');
    writeFileSync(real, '');
    symlinkSync(real, file);
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'unreadable', reasonCode: 'store-unreadable' });
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'unreadable', reasonCode: 'store-unreadable' });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
  });

  it('reports store-too-large when the journal exceeds maxFileBytes', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    writeFileSync(file, 'x'.repeat(300));
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxFileBytes: 200 });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'unreadable', reasonCode: 'store-too-large' });
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'unreadable', reasonCode: 'store-too-large' });
  });

  it('refuses append over an oversized journal without rotating or modifying it', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    const oversized = 'x'.repeat(300);
    writeFileSync(file, oversized);
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxFileBytes: 200 });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(readFileSync(file, 'utf8')).toBe(oversized);
    expect(existsSync(`${file}.1`)).toBe(false);
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'unreadable', reasonCode: 'store-too-large' });
  });

  it('writes every byte of an entry even when the first write is partial', async () => {
    const realOpen = fsPromises.open;
    let partialised = false;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const realWrite = handle.write.bind(handle);
      handle.write = (async (buffer: Buffer, offset?: number, length?: number, position?: number | null) => {
        if (!partialised && length !== undefined && length > 1) {
          partialised = true;
          return realWrite(buffer, offset, Math.floor(length / 2), position);
        }
        return realWrite(buffer, offset, length, position);
      }) as typeof handle.write;
      return handle;
    });
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.append(modeChange())).toEqual({ outcome: 'appended' });
    expect(partialised).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(`${JSON.stringify(modeChange())}\n`);
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'listed', entries: [modeChange()] });
    vi.restoreAllMocks();
  });

  it('removes a written row when sync fails so a refused append is not left behind', async () => {
    const realOpen = fsPromises.open;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      handle.sync = (async () => {
        throw new Error('sync failed');
      }) as typeof handle.sync;
      return handle;
    });
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    vi.restoreAllMocks();
    // The journal file did not exist before the refused append, so it is left absent entirely.
    expect(existsSync(file)).toBe(false);
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'listed', entries: [] });
    expect(await log.append(modeChange())).toEqual({ outcome: 'appended' });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'listed', entries: [modeChange()] });
  });

  it('restores the exact previous rows when sync fails so no partial row is left behind', async () => {
    const realOpen = fsPromises.open;
    const kept = [modeChange({ recordId: 'kept-1' }), modeChange({ recordId: 'kept-2' })];
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    for (const entry of kept) {
      expect(await log.append(entry)).toEqual({ outcome: 'appended' });
    }
    const before = readFileSync(file, 'utf8');
    let refusedHandles = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const [, flags] = args as [string, number | undefined];
      // Only the append handle opens with O_APPEND; the restore rewrite that follows behaves normally.
      if (flags !== undefined && (flags & fsConstants.O_APPEND) !== 0) {
        refusedHandles += 1;
        handle.sync = (async () => {
          throw new Error('sync failed');
        }) as typeof handle.sync;
      }
      return handle;
    });
    expect(await log.append(modeChange({ recordId: 'fresh' }))).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    vi.restoreAllMocks();
    expect(refusedHandles).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'listed', entries: kept });
    expect(await log.append(modeChange({ recordId: 'fresh-2' }))).toEqual({ outcome: 'appended' });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({
      outcome: 'listed',
      entries: [...kept, modeChange({ recordId: 'fresh-2' })],
    });
  });

  it('leaves the journal and every generation untouched when the staged rotated journal cannot be written', async () => {
    const realOpen = fsPromises.open;
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxLines: 1 });
    const total = WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 1;
    for (let index = 1; index <= total; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    const before = (path: string): string => readFileSync(path, 'utf8');
    const snapshots = new Map([[file, before(file)]]);
    for (let generation = 1; generation <= WORK_ORDERING_JOURNAL_MAX_GENERATIONS; generation += 1) {
      snapshots.set(`${file}.${generation}`, before(`${file}.${generation}`));
    }
    let stagedAttempts = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const [path] = args as [string, ...unknown[]];
      if (path === `${file}.next`) {
        stagedAttempts += 1;
        if (stagedAttempts === 1) {
          // Creating the fresh journal fails.
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        }
        // The fresh journal is created but syncing it fails.
        const handle = await realOpen(...args);
        handle.sync = (async () => {
          throw new Error('sync failed');
        }) as typeof handle.sync;
        return handle;
      }
      return realOpen(...args);
    });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      expect(await log.append(modeChange({ recordId: `m-fresh-${attempt}` }))).toEqual({
        outcome: 'refused',
        reasonCode: 'store-unreadable',
      });
    }
    vi.restoreAllMocks();
    expect(stagedAttempts).toBe(2);
    for (const [path, bytes] of snapshots) {
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    }
    expect(existsSync(`${file}.next`)).toBe(false);
    expect(existsSync(`${file}.6`)).toBe(false);
    expect(await log.append(modeChange({ recordId: 'm-fresh-3' }))).toEqual({ outcome: 'appended' });
  });

  it('rolls a rotation back when the staged journal cannot be renamed into place', async () => {
    const realRename = fsPromises.rename;
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxLines: 1 });
    const total = WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 1;
    for (let index = 1; index <= total; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    const snapshots = new Map<string, string>([[file, readFileSync(file, 'utf8')]]);
    for (let generation = 1; generation <= WORK_ORDERING_JOURNAL_MAX_GENERATIONS; generation += 1) {
      snapshots.set(`${file}.${generation}`, readFileSync(`${file}.${generation}`, 'utf8'));
    }
    vi.spyOn(fsPromises, 'rename').mockImplementation(async (...args: Parameters<typeof realRename>) => {
      const [from, to] = args as [string, string];
      if (from === `${file}.next` && to === file) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return realRename(...args);
    });
    expect(await log.append(modeChange({ recordId: 'm-fresh' }))).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    vi.restoreAllMocks();
    for (const [path, bytes] of snapshots) {
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    }
    expect(existsSync(`${file}.next`)).toBe(false);
    expect(existsSync(`${file}.6`)).toBe(false);
    expect(await log.append(modeChange({ recordId: 'm-fresh-2' }))).toEqual({ outcome: 'appended' });
  });

  it('returns journal-restore-failed when the write fails and the restore also fails', async () => {
    const realOpen = fsPromises.open;
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.append(modeChange({ recordId: 'kept' }))).toEqual({ outcome: 'appended' });
    let restoreOpens = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const [, flags] = args as [string, number | undefined];
      // Only the restore rewrite opens with O_TRUNC here; it is refused.
      if (flags !== undefined && (flags & fsConstants.O_TRUNC) !== 0) {
        restoreOpens += 1;
        throw Object.assign(new Error('no access'), { code: 'EACCES' });
      }
      const handle = await realOpen(...args);
      if (flags !== undefined && (flags & fsConstants.O_APPEND) !== 0) {
        handle.sync = (async () => {
          throw new Error('sync failed');
        }) as typeof handle.sync;
      }
      return handle;
    });
    expect(await log.append(modeChange({ recordId: 'fresh' }))).toEqual({ outcome: 'refused', reasonCode: 'journal-restore-failed' });
    vi.restoreAllMocks();
    expect(restoreOpens).toBe(1);
  });

  it('reports appended and leaves one row when closing the handle fails after a synced write', async () => {
    const realOpen = fsPromises.open;
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const [, flags] = args as [string, number | undefined];
      const handle = await realOpen(...args);
      if (flags !== undefined && (flags & fsConstants.O_APPEND) !== 0) {
        const realClose = handle.close.bind(handle);
        handle.close = (async () => {
          await realClose();
          throw new Error('close failed');
        }) as typeof handle.close;
      }
      return handle;
    });
    expect(await log.append(modeChange({ recordId: 'close-fail' }))).toEqual({ outcome: 'appended' });
    vi.restoreAllMocks();
    const listed = await log.listRecent({ projectId: 'proj-a' });
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => entry.recordId)).toEqual(['close-fail']);
  });

  it('returns journal-restore-failed when a rotation rollback rename fails', async () => {
    const realRename = fsPromises.rename;
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxLines: 1 });
    const total = WORK_ORDERING_JOURNAL_MAX_GENERATIONS + 1;
    for (let index = 1; index <= total; index += 1) {
      expect(await log.append(modeChange({ recordId: `m-${index}` }))).toEqual({ outcome: 'appended' });
    }
    vi.spyOn(fsPromises, 'rename').mockImplementation(async (...args: Parameters<typeof realRename>) => {
      const [from, to] = args as [string, string];
      // The staged journal cannot move into place, and the full journal cannot move back.
      if ((from === `${file}.next` && to === file) || (from === `${file}.1` && to === file)) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return realRename(...args);
    });
    expect(await log.append(modeChange({ recordId: 'm-fresh' }))).toEqual({ outcome: 'refused', reasonCode: 'journal-restore-failed' });
    vi.restoreAllMocks();
    // The rows that were in the journal are still readable from the generation they moved to.
    const listed = await log.listRecent({ projectId: 'proj-a' });
    expect(listed.outcome === 'listed' && listed.entries.at(-1)?.recordId).toBe(`m-${total}`);
  });

  it('reports malformed-row on an interior blank line in the journal or a generation', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    const good = `${JSON.stringify(modeChange())}\n`;
    writeFileSync(file, `${good}\n${good}`);
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'unreadable', reasonCode: 'malformed-row' });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(readFileSync(file, 'utf8')).toBe(`${good}\n${good}`);
    writeFileSync(file, good);
    writeFileSync(`${file}.1`, `${good}\n`);
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'unreadable', reasonCode: 'malformed-row' });
  });

  it('reports malformed-row on a damaged line and refuses append over a damaged journal', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    const good = `${JSON.stringify(modeChange())}\n`;
    writeFileSync(file, `${good}not json\n`);
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.listRecent({ projectId: 'proj-a' })).toEqual({ outcome: 'unreadable', reasonCode: 'malformed-row' });
    expect(await log.readLatestSuggestion('proj-a')).toEqual({ outcome: 'unreadable', reasonCode: 'malformed-row' });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(readFileSync(file, 'utf8')).toBe(`${good}not json\n`);
    expect(existsSync(`${file}.1`)).toBe(false);
    writeFileSync(file, `${JSON.stringify({ ...modeChange(), extra: 1 })}\n`);
    expect(await log.listRecent({ projectId: 'proj-a' })).toMatchObject({ outcome: 'unreadable', reasonCode: 'malformed-row' });
    writeFileSync(file, good);
    writeFileSync(`${file}.1`, 'not json\n');
    expect(await log.listRecent({ projectId: 'proj-a' })).toMatchObject({ outcome: 'unreadable', reasonCode: 'malformed-row' });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(readFileSync(file, 'utf8')).toBe(good);
  });

  it('returns lock-timeout when the journal lock is held past timeout', async () => {
    mkdirSync(join(dir, 'work-ordering'));
    writeFileSync(`${file}.lock`, 'held');
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, lockTimeoutMs: 50 });
    expect(await log.append(modeChange())).toEqual({ outcome: 'refused', reasonCode: 'lock-timeout' });
  });

  it('returns log-budget-exhausted when one entry exceeds maxFileBytes', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir, maxFileBytes: 120 });
    expect(await log.append(suggestion())).toEqual({ outcome: 'refused', reasonCode: 'log-budget-exhausted' });
    expect(existsSync(file)).toBe(false);
    const memory = new WorkOrderingJournalAdapter({ maxFileBytes: 120 });
    expect(await memory.append(suggestion())).toEqual({ outcome: 'refused', reasonCode: 'log-budget-exhausted' });
  });

  it('refuses a Proxy and a throwing getter on append and read', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    const getter: Record<string, unknown> = { ...modeChange() };
    Object.defineProperty(getter, 'actor', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const proxy = new Proxy({ ...modeChange() }, {});
    expect(await log.append(proxy as never)).toEqual({ outcome: 'refused', reasonCode: 'hostile-input' });
    expect(await log.append(getter as never)).toEqual({ outcome: 'refused', reasonCode: 'hostile-input' });
    expect(await log.listRecent(new Proxy({ projectId: 'proj-a' }, {}) as never)).toEqual({ outcome: 'unreadable', reasonCode: 'hostile-input' });
    const sinceGetter: Record<string, unknown> = { projectId: 'proj-a' };
    Object.defineProperty(sinceGetter, 'sinceIso', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(await log.listRecent(sinceGetter as never)).toEqual({ outcome: 'unreadable', reasonCode: 'hostile-input' });
    expect(await log.readLatestSuggestion(new Proxy({}, {}) as never)).toEqual({ outcome: 'unreadable', reasonCode: 'hostile-input' });
    expect(() => statSync(file)).toThrow();
  });

  it('refuses null, undefined and invalid query parameters', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    expect(await log.append(null as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
    expect(await log.append(undefined as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
    expect(await log.append('entry' as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
    expect(await log.listRecent(null as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    expect(await log.listRecent(undefined as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    const badQueries: unknown[] = [
      {},
      { projectId: '' },
      { projectId: 'proj-a', max: 0 },
      { projectId: 'proj-a', max: 501 },
      { projectId: 'proj-a', max: 1.5 },
      { projectId: 'proj-a', max: null },
      { projectId: 'proj-a', kind: 'bogus' },
      { projectId: 'proj-a', sinceIso: 'noon' },
      { projectId: 'proj-a', unknown: true },
      { projectId: `x${'a'.repeat(200)}` },
    ];
    for (const query of badQueries) {
      expect(await log.listRecent(query as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    }
    expect(await log.readLatestSuggestion(null as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    expect(await log.readLatestSuggestion(42 as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    expect(await log.readLatestSuggestion('' as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    expect(() => statSync(file)).toThrow();
  });

  it('refuses malformed entries, secret-shaped strings and non-zoned timestamps', async () => {
    const log = new WorkOrderingJournalAdapter({ stateDir: dir });
    const withoutKind: Record<string, unknown> = { ...modeChange() };
    delete withoutKind.kind;
    const bad: unknown[] = [
      withoutKind,
      { ...modeChange(), extra: 1 },
      { ...modeChange(), kind: 'bogus' },
      suggestion({ mode: 'auto' }),
      suggestion({ inputDigest: 'NOT-HEX' }),
      pinChange({ action: 'toggle' }),
      pinChange({ pinKind: 'pin-middle' }),
      startAttribution({ basis: 'guessed' }),
      suggestion({ waves: [{ workOrderId: 'WO-1', wave: -1, position: 1, reasonCodes: [], numbers: [] }] }),
      suggestion({ waves: [{ workOrderId: 'WO-1', wave: 1, position: Infinity, reasonCodes: [], numbers: [] }] }),
      comparison({ idleSlotMinutes: -3 }),
      comparison({ idleSlotMinutes: Number.NaN }),
      comparison({ inWave1Count: 1.5 }),
      suggestion({ waves: [{ workOrderId: 'WO-1', wave: 1, position: 1, reasonCodes: ['ready'], numbers: [{ code: 'score', value: Infinity }] }] }),
      suggestion({ policyRevision: `policy-${FAKE_KEY}` }),
      modeChange({ actor: `owner ${FAKE_KEY}` }),
      startAttribution({ reasonCodes: ['has space'] }),
      modeChange({ actor: 'owner/../../etc' }),
      modeChange({ recordedAtIso: '2026-12-02T12:00:00' }),
      modeChange({ recordedAtIso: 'noon' }),
      suggestion({ recordedAtIso: '2026-02-30T12:00:00Z' }),
    ];
    for (const entry of bad) {
      expect(await log.append(entry as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-entry' });
    }
    expect(() => statSync(file)).toThrow();
  });
});
