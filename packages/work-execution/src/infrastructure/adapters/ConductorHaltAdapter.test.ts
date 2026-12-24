import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isConductorHalted, readConductorHaltRecord } from '../../domain/conductor-halt.js';
import { ConductorHaltAdapter } from './ConductorHaltAdapter.adapter.js';
import { ReadOnlyStateStoreError } from './file-store.js';

const NOW = '2026-10-27T10:00:00.000Z';
const HALTED_RECORD = { version: 1, halted: true, changedAtIso: NOW };
/** A write over an existing record is stamped strictly later than it: here, one millisecond after NOW. */
const NOW_PLUS_1 = '2026-10-27T10:00:00.001Z';
const CLEAR_RECORD = { version: 1, halted: false, changedAtIso: NOW_PLUS_1 };

describe.each(['memory', 'file'] as const)('ConductorHaltAdapter (%s)', (mode) => {
  const isFile = mode === 'file';
  let tempDir: string;
  let adapter: ConductorHaltAdapter;

  beforeEach(async () => {
    if (isFile) {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-conductor-halt-test-'));
      adapter = new ConductorHaltAdapter({ stateDir: tempDir });
    } else {
      adapter = new ConductorHaltAdapter();
    }
  });

  afterEach(async () => {
    if (isFile) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('a fresh state directory reads clear with no record', async () => {
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
    expect(isConductorHalted(await adapter.read())).toBe(false);
  });

  it('halting is changed once and unchanged the second time; nothing is rewritten when unchanged', async () => {
    expect(await adapter.set({ halted: true, nowIso: NOW })).toEqual({
      outcome: 'changed',
      record: HALTED_RECORD,
    });
    expect(await adapter.read()).toEqual({ state: 'halted', record: HALTED_RECORD });
    expect(isConductorHalted(await adapter.read())).toBe(true);

    let before: { bytes: string; mtimeMs: number } | null = null;
    if (isFile) {
      const file = path.join(tempDir, 'conductor-halt.json');
      before = {
        bytes: await fs.readFile(file, 'utf8'),
        mtimeMs: (await fs.stat(file)).mtimeMs,
      };
    }

    expect(await adapter.set({ halted: true, nowIso: NOW })).toEqual({
      outcome: 'unchanged',
      record: HALTED_RECORD,
    });

    if (isFile && before !== null) {
      const file = path.join(tempDir, 'conductor-halt.json');
      expect(await fs.readFile(file, 'utf8')).toBe(before.bytes);
      expect((await fs.stat(file)).mtimeMs).toBe(before.mtimeMs);
    }
  });

  it('lifting a readable marker is changed and reads clear with the record', async () => {
    await adapter.set({ halted: true, nowIso: NOW });
    expect(await adapter.set({ halted: false, nowIso: NOW })).toEqual({
      outcome: 'changed',
      record: CLEAR_RECORD,
    });
    expect(await adapter.read()).toEqual({ state: 'clear', record: CLEAR_RECORD });
    expect(isConductorHalted(await adapter.read())).toBe(false);
  });

  it('halt, lift and halt at one fixed clock get strictly increasing stamps', async () => {
    const first = await adapter.set({ halted: true, nowIso: NOW });
    const lift = await adapter.set({ halted: false, nowIso: NOW });
    const second = await adapter.set({ halted: true, nowIso: NOW });
    const stamps = [first, lift, second].map((r) => (r.outcome === 'changed' ? r.record.changedAtIso : 'x'));
    expect(stamps).toEqual([NOW, NOW_PLUS_1, '2026-10-27T10:00:00.002Z']);
  });

  it('compare-and-lift lifts the caller\'s own halt', async () => {
    const set = await adapter.set({ halted: true, nowIso: NOW });
    expect(set.outcome).toBe('changed');
    expect(await adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: NOW })).toEqual({
      outcome: 'lifted',
      record: CLEAR_RECORD,
    });
    expect(await adapter.read()).toEqual({ state: 'clear', record: CLEAR_RECORD });
  });

  it('compare-and-lift matches the stamp as an instant in another zone offset', async () => {
    await adapter.set({ halted: true, nowIso: NOW });
    const result = await adapter.liftIfChangedAt({ expectedChangedAtIso: '2026-10-27T12:00:00+02:00', nowIso: NOW });
    expect(result.outcome).toBe('lifted');
  });

  it('compare-and-lift refuses a halt another caller re-set after a lift, and writes nothing', async () => {
    await adapter.set({ halted: true, nowIso: NOW });
    await adapter.set({ halted: false, nowIso: NOW });
    const theirs = await adapter.set({ halted: true, nowIso: NOW });
    expect(theirs.outcome).toBe('changed');
    const before = await adapter.read();
    const file = isFile ? path.join(tempDir, 'conductor-halt.json') : '';
    const bytesBefore = isFile ? await fs.readFile(file, 'utf8') : null;
    const mtimeBefore = isFile ? (await fs.stat(file)).mtimeMs : null;
    const result = await adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: NOW });
    expect(result.outcome).toBe('halt-not-ours');
    expect(await adapter.read()).toEqual(before);
    if (isFile) {
      expect(await fs.readFile(file, 'utf8')).toBe(bytesBefore);
      expect((await fs.stat(file)).mtimeMs).toBe(mtimeBefore);
    }
    expect(before.state).toBe('halted');
  });

  it('compare-and-lift on a clear marker is already-clear and writes nothing', async () => {
    expect(await adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: NOW })).toEqual({ outcome: 'already-clear' });
    await adapter.set({ halted: true, nowIso: NOW });
    await adapter.set({ halted: false, nowIso: NOW });
    expect(await adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: NOW })).toEqual({ outcome: 'already-clear' });
    expect(await adapter.read()).toEqual({ state: 'clear', record: CLEAR_RECORD });
  });

  it('a re-halt of an already-halted marker is unchanged, keeps the stamp, and the compare-and-lift still lifts', async () => {
    await adapter.set({ halted: true, nowIso: NOW });
    const again = await adapter.set({ halted: true, nowIso: '2026-10-27T11:00:00.000Z' });
    expect(again).toEqual({ outcome: 'unchanged', record: HALTED_RECORD });
    const result = await adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: '2026-10-27T11:00:00.000Z' });
    expect(result.outcome).toBe('lifted');
    expect((await adapter.read()).state).toBe('clear');
  });

  it.each([
    ['a non-string expected stamp', { expectedChangedAtIso: 5, nowIso: NOW }],
    ['an unzoned expected stamp', { expectedChangedAtIso: '2026-10-27T10:00:00', nowIso: NOW }],
    ['an extra key', { expectedChangedAtIso: NOW, nowIso: NOW, extra: 'x' }],
    ['a missing now', { expectedChangedAtIso: NOW }],
    ['null', null],
  ])('compare-and-lift refuses %s with invalid-request and writes nothing', async (_label, request) => {
    await adapter.set({ halted: true, nowIso: NOW });
    expect(
      await adapter.liftIfChangedAt(request as unknown as { expectedChangedAtIso: string; nowIso: string }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.read()).toEqual({ state: 'halted', record: HALTED_RECORD });
  });

  it('two parallel compare-and-lifts with the same stamp: exactly one lifts, the other finds it clear', async () => {
    await adapter.set({ halted: true, nowIso: NOW });
    const results = await Promise.all([
      adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: NOW }),
      adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: NOW }),
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['already-clear', 'lifted']);
  });

  it.each([
    ['a time without a zone', '2026-10-27T10:00:00'],
    ['an impossible calendar date', '2026-02-31T10:00:00Z'],
  ])('refuses %s with invalid-request and writes nothing', async (_label, nowIso) => {
    expect(await adapter.set({ halted: true, nowIso })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it('normalises a +02:00 time to Z in the stored record', async () => {
    const result = await adapter.set({ halted: true, nowIso: '2026-10-27T12:00:00+02:00' });
    expect(result.outcome === 'changed' && result.record.changedAtIso).toBe('2026-10-27T10:00:00.000Z');
  });

  it('refuses null, sparse array, extra fields, wrong types, and throwing getters on set without throwing', async () => {
    // null and primitives are not plain records.
    expect(await adapter.set(null as unknown as { halted: boolean; nowIso: string })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.set('halted' as unknown as { halted: boolean; nowIso: string })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    // A sparse array: length keys beyond the allowed two, holes included.
    const sparse = new Array(2);
    sparse[0] = true;
    expect(await adapter.set(sparse as unknown as { halted: boolean; nowIso: string })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    // An extra field is refused even with both required fields valid.
    expect(
      await adapter.set({ halted: true, nowIso: NOW, extra: 'x' } as unknown as { halted: boolean; nowIso: string }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    // A wrong halted type and an oversized nowIso are refused.
    expect(
      await adapter.set({ halted: 'yes', nowIso: NOW } as unknown as { halted: boolean; nowIso: string }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.set({ halted: true, nowIso: `2026-10-27T10:00:00.000Z${'0'.repeat(60)}` })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    // A throwing getter never runs: the snapshot refuses the record instead.
    const hostile = {
      get halted(): boolean {
        throw new Error('getter must never run');
      },
      nowIso: NOW,
    };
    expect(await adapter.set(hostile)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    // Nothing was written anywhere.
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });
});

describe('ConductorHaltAdapter file shape, unreadable marker and file names', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-conductor-halt-file-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('always writes exactly one record; a fresh adapter reads back what the first wrote', async () => {
    const writer = new ConductorHaltAdapter({ stateDir: tempDir });
    await writer.set({ halted: true, nowIso: NOW });

    const raw = JSON.parse(await fs.readFile(path.join(tempDir, 'conductor-halt.json'), 'utf8'));
    expect(Array.isArray(raw)).toBe(true);
    expect(raw).toHaveLength(1);
    expect(raw[0]).toEqual(HALTED_RECORD);

    const reader = new ConductorHaltAdapter({ stateDir: tempDir });
    expect(await reader.read()).toEqual({ state: 'halted', record: HALTED_RECORD });
  });

  it('an unreadable marker reads as halted, keeps a quarantine copy and refuses a lift; halting over it writes', async () => {
    const garbage = '{ not json';
    const file = path.join(tempDir, 'conductor-halt.json');
    await fs.writeFile(file, garbage, 'utf8');
    const adapter = new ConductorHaltAdapter({ stateDir: tempDir });

    const state = await adapter.read();
    expect(state).toEqual({ state: 'unreadable' });
    expect(isConductorHalted(state)).toBe(true);

    const quarantineDir = path.join(tempDir, 'quarantine');
    const entries = await fs.readdir(quarantineDir);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    for (const entry of entries) {
      const kept = await fs.readFile(path.join(quarantineDir, entry), 'utf8');
      expect(kept).toBe(garbage);
    }

    expect(await adapter.set({ halted: false, nowIso: NOW })).toEqual({
      outcome: 'refused',
      reason: 'marker-unreadable',
    });
    expect(await adapter.set({ halted: true, nowIso: NOW })).toEqual({
      outcome: 'changed',
      record: HALTED_RECORD,
    });
    expect(await adapter.read()).toEqual({ state: 'halted', record: HALTED_RECORD });
  });

  it('refuses file names that collide with another store or are unsafe at construction', () => {
    expect(() => new ConductorHaltAdapter({ stateDir: tempDir, fileName: 'lane-runs.json' })).toThrow(
      /collides with another store/,
    );

    expect(() => new ConductorHaltAdapter({ stateDir: tempDir, fileName: '../x' })).toThrow(
      /unsafe state file name/,
    );
  });
});

describe('readConductorHaltRecord', () => {
  it.each([
    [
      'a non-record',
      'no',
      'ConductorHalt must be a record with exactly version, halted and changedAtIso',
    ],
    ['a wrong version', { version: 2, halted: true, changedAtIso: NOW }, 'ConductorHalt version must be 1'],
    [
      'a non-boolean halted',
      { version: 1, halted: 'yes', changedAtIso: NOW },
      'ConductorHalt halted must be a boolean',
    ],
    [
      'a time without a zone',
      { version: 1, halted: true, changedAtIso: '2026-10-27T10:00:00' },
      'ConductorHalt changedAtIso must be an ISO-8601 time with a zone',
    ],
  ])('refuses %s with the fixed message and no echoed value', (_label, input, message) => {
    const result = readConductorHaltRecord(input);
    expect(result).toEqual({ ok: false, error: message });
    expect(result.ok === false && result.error.includes('XYZZY')).toBe(false);
  });

  it('reads a valid record and never echoes a distinctive input', () => {
    expect(readConductorHaltRecord({ version: 1, halted: false, changedAtIso: NOW })).toEqual({
      ok: true,
      record: { version: 1, halted: false, changedAtIso: NOW },
    });
    const bad = readConductorHaltRecord({ version: 1, halted: true, changedAtIso: 'XYZZY' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).not.toContain('XYZZY');
    }
  });
});

describe('ConductorHaltAdapter read-only mode', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-conductor-halt-readonly-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('read-only leaves a malformed marker untouched while the default quarantines it', async () => {
    const garbage = '{ not json CANARY-bytes';
    const file = path.join(tempDir, 'conductor-halt.json');
    await fs.writeFile(file, garbage, 'utf8');

    const readonlyAdapter = new ConductorHaltAdapter({ stateDir: tempDir, readOnly: true });
    expect(await readonlyAdapter.read()).toEqual({ state: 'unreadable' });
    expect(await fs.readFile(file, 'utf8')).toBe(garbage);
    await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const defaultAdapter = new ConductorHaltAdapter({ stateDir: tempDir });
    expect(await defaultAdapter.read()).toEqual({ state: 'unreadable' });
    const entries = await fs.readdir(path.join(tempDir, 'quarantine'));
    expect(entries).toHaveLength(1);
    expect(await fs.readFile(path.join(tempDir, 'quarantine', entries[0]), 'utf8')).toBe(garbage);

    await expect(
      readonlyAdapter.set({ halted: true, nowIso: NOW }),
    ).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
  });
  it('read-only: a dangling symlink or a directory at the marker path reads unreadable, never clear', async () => {
    const file = path.join(tempDir, 'conductor-halt.json');
    const readonlyAdapter = new ConductorHaltAdapter({ stateDir: tempDir, readOnly: true });
    await fs.symlink(path.join(tempDir, 'does-not-exist'), file);
    expect(await readonlyAdapter.read()).toEqual({ state: 'unreadable' });
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    await fs.unlink(file);
    await fs.mkdir(file);
    expect(await readonlyAdapter.read()).toEqual({ state: 'unreadable' });
    await fs.rmdir(file);
    expect(await readonlyAdapter.read()).toEqual({ state: 'clear', record: null });
  });

});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * Pauses `first` at its read of the marker, then starts `second`, which must find the lock held and must
 * not have read the marker: the whole of `first` runs before `second` decides anything.
 */
async function inLockOrder<A, B>(marker: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const openFile = fs.open.bind(fs);
  const readFile = fs.readFile.bind(fs);
  const reading = gate();
  const release = gate();
  const contended = gate();
  let markerReads = 0;
  vi.spyOn(fs, 'readFile').mockImplementation((async (file: string) => {
    if (file === marker && (markerReads += 1) === 1) {
      reading.open();
      await release.opened;
    }
    return readFile(file);
  }) as unknown as typeof fs.readFile);
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    try {
      return await openFile(file, flags, mode);
    } catch (error: unknown) {
      if (file === `${marker}.lock`) contended.open();
      throw error;
    }
  });
  try {
    const one = first();
    await reading.opened;
    const two = second();
    const secondIs = await Promise.race([contended.opened.then(() => 'waiting'), two.then(() => 'finished')]);
    expect(secondIs).toBe('waiting');
    expect(markerReads).toBe(1);
    release.open();
    return await Promise.all([one, two]);
  } finally {
    release.open();
    vi.restoreAllMocks();
  }
}

describe('ConductorHaltAdapter compare-and-lift over one state directory', () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-conductor-halt-cas-'));
  });
  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('refuses an unreadable marker and leaves its bytes alone', async () => {
    const file = path.join(tempDir, 'conductor-halt.json');
    await fs.writeFile(file, 'not json at all');
    const adapter = new ConductorHaltAdapter({ stateDir: tempDir });
    expect(await adapter.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: NOW })).toEqual({
      outcome: 'refused',
      reason: 'marker-unreadable',
    });
    expect(await fs.readFile(file, 'utf8')).toBe('not json at all');
  });

  /** Our own halt, and a re-halt and a compare-and-lift of it from two adapters, not yet started. */
  async function haltThenContenders() {
    const a = new ConductorHaltAdapter({ stateDir: tempDir });
    const b = new ConductorHaltAdapter({ stateDir: tempDir });
    await a.set({ halted: true, nowIso: NOW });
    const later = '2026-10-27T10:30:00.000Z';
    return {
      marker: path.join(tempDir, 'conductor-halt.json'),
      reHalt: () => b.set({ halted: true, nowIso: later }),
      lift: () => a.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: later }),
      read: () => a.read(),
    };
  }

  it('a re-halt that holds the lock first writes nothing, and the waiting lift lifts the halt', async () => {
    const { marker, reHalt, lift, read } = await haltThenContenders();
    const [halted, lifted] = await inLockOrder(marker, reHalt, lift);
    expect(halted).toEqual({ outcome: 'unchanged', record: HALTED_RECORD });
    expect(lifted.outcome).toBe('lifted');
    expect((await read()).state).toBe('clear');
  });

  it('a lift that holds the lock first lifts, and the waiting re-halt is a new halt that stays', async () => {
    const { marker, reHalt, lift, read } = await haltThenContenders();
    const [lifted, halted] = await inLockOrder(marker, lift, reHalt);
    expect(lifted.outcome).toBe('lifted');
    expect(halted.outcome).toBe('changed');
    expect((await read()).state).toBe('halted');
  });

  it('a concurrent re-halt (unchanged, no write) never leaves a halted marker the caller lifted over a newer halt', async () => {
    // Unsteered rounds: whichever call wins the lock. The two tests above pin each order.
    for (let round = 0; round < 5; round += 1) {
      await fs.rm(path.join(tempDir, 'conductor-halt.json'), { force: true });
      const contenders = await haltThenContenders();
      const [halt, lift] = await Promise.all([contenders.reHalt(), contenders.lift()]);
      const final = await contenders.read();
      if (halt.outcome === 'unchanged') {
        // The re-halt ran first: nothing was written, so the stamp is ours and the lift succeeds.
        expect(lift.outcome).toBe('lifted');
        expect(final.state).toBe('clear');
      } else {
        // The lift ran first, then the halt landed on a clear marker: a new halt stays.
        expect(lift.outcome).toBe('lifted');
        expect(halt.outcome).toBe('changed');
        expect(final.state).toBe('halted');
      }
    }
  });
});
