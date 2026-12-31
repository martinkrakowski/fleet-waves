import { constants as fsConstants, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { writeBytesAtomically, writeJsonAtomically } from './file-store.js';
import { StateFileUnknownVersionError, StateFileUnreadableError, StateFileUnreadableReadOnlyError } from './file-store.js';
import {
  LaneRunJournalAdapter,
  resetRunJournalReadCache,
  setRunJournalReadCacheTotalBytesForTest,
} from './LaneRunJournalAdapter.adapter.js';
import { PassPhaseRecorder } from './PassPhaseRecorder.adapter.js';

let counter = 0;

function entry(runId: string, overrides: Partial<LaneRunJournalEntryRecord> = {}): LaneRunJournalEntryRecord {
  counter += 1;
  return {
    version: 1,
    entryId: `0${String(counter).padStart(25, '0')}`,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: '2026-10-27T00:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'running',
    schemaVersion: 1,
    ...overrides,
  };
}

const RUN_A = 'run-01JB0000000000000000000001';
const RUN_B = 'run-01JB0000000000000000000002';
/** A clock far enough ahead that every file written by a test is outside the racy window. */
const LATER = (): number => Date.now() + 60_000;

describe('LaneRunJournalAdapter read cache (STATUSCOST1b)', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    resetRunJournalReadCache();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-run-journal-cache-'));
    file = path.join(dir, 'run-journal.json');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRunJournalReadCache();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  function cached(extra: { readOnly?: boolean; nowMs?: () => number } = {}): LaneRunJournalAdapter {
    return new LaneRunJournalAdapter({ stateDir: dir, nowMs: LATER, ...extra });
  }

  async function diskReads(run: () => Promise<unknown>): Promise<number> {
    const recorder = new PassPhaseRecorder();
    const { timing } = await recorder.measure(run);
    return timing?.stateReads?.find((read) => read.file === 'run-journal')?.count ?? 0;
  }

  async function seed(...entries: LaneRunJournalEntryRecord[]): Promise<void> {
    await writeJsonAtomically(file, entries);
  }

  it('retains a journal above 64 MiB under the default limits', async () => {
    const body = JSON.stringify([entry(RUN_A), entry(RUN_B)]);
    // Trailing whitespace is valid JSON, so the size is real and the content stays small.
    await writeBytesAtomically(file, Buffer.concat([Buffer.from(body), Buffer.alloc(65 * 1024 * 1024, ' ')]));
    const adapter = cached();
    const reads = await diskReads(async () => {
      expect(await adapter.listForRun(RUN_A)).toHaveLength(1);
      expect(await adapter.listForRun(RUN_B)).toHaveLength(1);
    });
    expect(reads).toBe(1);
  }, 30_000);

  // RED against main: three reads there, one here.
  it('serves repeated reads of an unchanged file from one disk read', async () => {
    await seed(entry(RUN_A), entry(RUN_B));
    const adapter = cached();
    const reads = await diskReads(async () => {
      await adapter.listForRun(RUN_A);
      await adapter.listForRun(RUN_B);
      await adapter.listAll();
      await cached().listForKey('none');
    });
    expect(reads).toBe(1);
  });

  // RED against main: concurrent callers each read there.
  it('shares one in-flight read between concurrent callers', async () => {
    await seed(entry(RUN_A), entry(RUN_B));
    const reads = await diskReads(() =>
      Promise.all([cached().listForRun(RUN_A), cached().listForRun(RUN_B), cached().listAll()]),
    );
    expect(reads).toBe(1);
  });

  // Green-before guard: stale data is never served after another writer replaces the file.
  it('sees a file replaced by another writer, including an equal-size replacement', async () => {
    const first = entry(RUN_A, { recordedAtIso: '2026-10-27T00:00:01.000Z' });
    await seed(first);
    const adapter = cached();
    expect((await adapter.listAll()).map((e) => e.entryId)).toEqual([first.entryId]);
    const second = { ...first, entryId: `0${String(counter + 100).padStart(25, '0')}`, recordedAtIso: '2026-10-27T00:00:02.000Z' };
    await seed(second);
    expect((await adapter.listAll()).map((e) => e.entryId)).toEqual([second.entryId]);
  });

  // Green-before guard: same size, mtime forced back; only inode and ctime differ.
  it('sees an equal-size replacement whose mtime is forced back', async () => {
    const first = entry(RUN_A, { recordedAtIso: '2026-10-27T00:00:01.000Z' });
    await seed(first);
    const before = await fs.stat(file);
    const adapter = cached();
    await adapter.listAll();
    const second = { ...first, recordedAtIso: '2026-10-27T00:00:02.000Z' };
    await seed(second);
    await fs.utimes(file, before.atime, before.mtime);
    expect(((await fs.stat(file)).size)).toBe(before.size);
    expect((await adapter.listAll())[0]?.recordedAtIso).toBe('2026-10-27T00:00:02.000Z');
  });

  // Green-before guard: an in-place overwrite (same inode, same size, mtime forced back) moves ctime.
  it('sees an in-place same-size overwrite with mtime forced back', async () => {
    const first = entry(RUN_A, { recordedAtIso: '2026-10-27T00:00:01.000Z' });
    await seed(first);
    const before = await fs.stat(file);
    const adapter = cached();
    await adapter.listAll();
    const bytes = Buffer.from(`${JSON.stringify([{ ...first, recordedAtIso: '2026-10-27T00:00:02.000Z' }], null, 2)}\n`, 'utf8');
    expect(bytes.length).toBe(before.size);
    const handle = await fs.open(file, 'r+');
    await handle.write(bytes, 0, bytes.length, 0);
    await handle.close();
    await fs.utimes(file, before.atime, before.mtime);
    expect((await adapter.listAll())[0]?.recordedAtIso).toBe('2026-10-27T00:00:02.000Z');
  });

  // Green-before guard (amendment 6): a state restore replaces the file without the adapter.
  it('sees a file replaced by a restore-style atomic byte write', async () => {
    await seed(entry(RUN_A));
    const adapter = cached();
    await adapter.listAll();
    const replacement = entry(RUN_B);
    await writeBytesAtomically(file, Buffer.from(`${JSON.stringify([replacement], null, 2)}\n`, 'utf8'));
    expect((await adapter.listAll()).map((e) => e.entryId)).toEqual([replacement.entryId]);
  });

  // Green-before guard: appends through either adapter are visible to every reader.
  it('shows an append made by this or another adapter on the next read', async () => {
    const a = cached();
    const b = cached();
    await a.append(entry(RUN_A));
    expect(await a.listForRun(RUN_A)).toHaveLength(1);
    await b.append(entry(RUN_A));
    expect(await a.listForRun(RUN_A)).toHaveLength(2);
    await a.append(entry(RUN_A));
    expect(await b.listForRun(RUN_A)).toHaveLength(3);
  });

  it('serves the same results with the cache on and off', async () => {
    const entries = Array.from({ length: 40 }, (_unused, index) => entry(index % 2 === 0 ? RUN_A : RUN_B));
    await seed(...entries);
    const on = cached();
    const off = new LaneRunJournalAdapter({ stateDir: dir, readCache: false });
    for (const run of [RUN_A, RUN_B]) {
      expect(await on.listForRun(run)).toEqual(await off.listForRun(run));
    }
    expect(await on.listAll()).toEqual(await off.listAll());
    expect(await on.listForRuns([RUN_A, RUN_B])).toEqual(await off.listForRuns([RUN_A, RUN_B]));
    expect(await on.listForKeyPrefix('merge/')).toEqual(await off.listForKeyPrefix('merge/'));
  });

  it('hands out copies: mutating a result never reaches the cache, and the retained list is frozen', async () => {
    await seed(entry(RUN_A, { recordedAtIso: '2026-10-27T00:00:03.000Z' }));
    const adapter = cached();
    const first = (await adapter.listAll()) as LaneRunJournalEntryRecord[];
    (first[0] as { recordedAtIso: string }).recordedAtIso = 'changed';
    first.push(entry(RUN_B));
    const second = await adapter.listAll();
    expect(second).toHaveLength(1);
    expect(second[0]?.recordedAtIso).toBe('2026-10-27T00:00:03.000Z');
    const forRun = await adapter.listForRun(RUN_A);
    (forRun[0] as { recordedAtIso: string }).recordedAtIso = 'changed again';
    expect((await adapter.listForRun(RUN_A))[0]?.recordedAtIso).toBe('2026-10-27T00:00:03.000Z');
  });

  it('never caches a failed read, and recovers once the file is repaired', async () => {
    await fs.writeFile(file, 'not json', { mode: 0o600 });
    const adapter = cached();
    await expect(adapter.listAll()).rejects.toBeInstanceOf(StateFileUnreadableError);
    await seed(entry(RUN_A));
    expect(await adapter.listAll()).toHaveLength(1);
    await fs.rm(file);
    expect(await adapter.listAll()).toEqual([]);
    await seed(entry(RUN_A), entry(RUN_B));
    expect(await adapter.listAll()).toHaveLength(2);
  });

  it('does not retain a recently written file (racy window), or one ahead of the clock', async () => {
    await seed(entry(RUN_A));
    const written = Math.max((await fs.stat(file)).mtimeMs, (await fs.stat(file)).ctimeMs);
    for (const nowMs of [() => written + 10, () => written - 3_600_000]) {
      resetRunJournalReadCache();
      const adapter = cached({ nowMs });
      const reads = await diskReads(async () => {
        await adapter.listAll();
        await adapter.listAll();
      });
      expect(reads).toBe(2);
    }
  });

  it('refuses a symlinked run journal without reading or quarantining in cached, uncached, writable, and read-only modes', async () => {
    const real = path.join(dir, 'real.json');
    const first = entry(RUN_A);
    await writeJsonAtomically(real, [first]);
    const untouched = await fs.readFile(real, 'utf8');
    await fs.symlink(real, file);
    // A pending tail exercises the combined-size check's snapshot stat as well.
    await fs.writeFile(
      `${file}.tail`,
      `${JSON.stringify({ tailVersion: 1, baseCount: 1, baseLastEntryId: first.entryId })}\n`,
    );
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const statSpy = vi.spyOn(fs, 'stat');
    const openSpy = vi.spyOn(fs, 'open');
    try {
      for (const readCache of [true, false]) {
        for (const readOnly of [false, true]) {
          const adapter = cached({ readOnly, ...(readCache ? {} : { readCache: false }) });
          await expect(adapter.listAll()).rejects.toBeInstanceOf(
            readOnly ? StateFileUnreadableReadOnlyError : StateFileUnreadableError,
          );
          await expect(adapter.listAll()).rejects.toMatchObject({ detail: 'not a regular file' });
          if (!readOnly) {
            await expect(adapter.append(entry(RUN_B))).rejects.toMatchObject({
              quarantinePath: null,
              detail: 'not a regular file',
            });
          }
        }
      }
      expect(readFileSpy.mock.calls.filter(([target]) => String(target) === file || String(target) === real)).toEqual([]);
      expect(statSpy.mock.calls.filter(([target]) => String(target) === file)).toEqual([]);
      expect(
        openSpy.mock.calls.every(([target, flags]) =>
          String(target) !== file || (Number(flags) & fsConstants.O_NOFOLLOW) !== 0,
        ),
      ).toBe(true);
    } finally {
      readFileSpy.mockRestore();
      statSpy.mockRestore();
      openSpy.mockRestore();
    }
    expect((await fs.readdir(dir)).includes('quarantine')).toBe(false);
    expect(await fs.readFile(real, 'utf8')).toBe(untouched);
  });

  it('refuses a dangling symlink and a directory at the run journal path without treating them as empty', async () => {
    await fs.symlink(path.join(dir, 'missing.json'), file);
    for (const readOnly of [false, true]) {
      const adapter = cached({ readOnly });
      await expect(adapter.listAll()).rejects.toBeInstanceOf(
        readOnly ? StateFileUnreadableReadOnlyError : StateFileUnreadableError,
      );
      await expect(adapter.listAll()).rejects.toMatchObject({ detail: 'not a regular file' });
    }
    expect((await fs.readdir(dir)).includes('quarantine')).toBe(false);

    await fs.rm(file);
    await fs.mkdir(file);
    for (const readCache of [true, false]) {
      for (const readOnly of [false, true]) {
        const adapter = cached({ readOnly, ...(readCache ? {} : { readCache: false }) });
        await expect(adapter.listAll()).rejects.toBeInstanceOf(
          readOnly ? StateFileUnreadableReadOnlyError : StateFileUnreadableError,
        );
        await expect(adapter.listAll()).rejects.toMatchObject({ detail: 'not a regular file' });
      }
    }
    expect((await fs.readdir(dir)).includes('quarantine')).toBe(false);
  });

  it('reads an oversized regular run journal uncached from its opened handle without following a symlink', async () => {
    const body = `${JSON.stringify([entry(RUN_A)])}\n`;
    await writeBytesAtomically(file, Buffer.concat([Buffer.from(body), Buffer.alloc(64, ' ')]));
    const adapter = new LaneRunJournalAdapter({ stateDir: dir, nowMs: LATER, maxFileBytes: body.length });
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const openSpy = vi.spyOn(fs, 'open');
    try {
      const reads = await diskReads(async () => {
        expect(await adapter.listAll()).toHaveLength(1);
        expect(await adapter.listAll()).toHaveLength(1);
      });
      expect(reads).toBe(2);
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(
        openSpy.mock.calls.every(([target, flags]) =>
          String(target) !== file || (Number(flags) & fsConstants.O_NOFOLLOW) !== 0,
        ),
      ).toBe(true);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('keeps at most four snapshots', async () => {
    const dirs: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const d = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-run-journal-cache-n-'));
      dirs.push(d);
      await writeJsonAtomically(path.join(d, 'run-journal.json'), [entry(RUN_A)]);
      await new LaneRunJournalAdapter({ stateDir: d, nowMs: LATER }).listAll();
    }
    // The first directory's snapshot was evicted: reading it again is a disk read.
    const reads = await diskReads(async () => {
      await new LaneRunJournalAdapter({ stateDir: dirs[0] as string, nowMs: LATER }).listAll();
    });
    const warm = await diskReads(async () => {
      await new LaneRunJournalAdapter({ stateDir: dirs[4] as string, nowMs: LATER }).listAll();
    });
    expect([reads, warm]).toEqual([1, 0]);
    await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  it('is switched off by the option and by the environment variable', async () => {
    await seed(entry(RUN_A));
    const off = new LaneRunJournalAdapter({ stateDir: dir, nowMs: LATER, readCache: false });
    expect(await diskReads(async () => { await off.listAll(); await off.listAll(); })).toBe(2);
    process.env['FLEET_RUN_JOURNAL_READ_CACHE'] = '0';
    try {
      const viaEnv = cached();
      expect(await diskReads(async () => { await viaEnv.listAll(); await viaEnv.listAll(); })).toBe(2);
    } finally {
      delete process.env['FLEET_RUN_JOURNAL_READ_CACHE'];
    }
  });

  it('a read-only adapter shares the snapshot and still refuses to write', async () => {
    await seed(entry(RUN_A));
    await cached().listAll();
    const readOnly = cached({ readOnly: true });
    expect(await diskReads(() => readOnly.listAll())).toBe(0);
    await expect(readOnly.append(entry(RUN_A))).rejects.toThrow();
  });

  // Aged 3000-entry file: a pass-like sequence of mixed reads is one disk read with the cache and one per call without.
  it('turns a pass-like sequence of mixed reads over an aged file into one disk read, with equal results', async () => {
    await seed(...Array.from({ length: 3000 }, (_unused, index) => entry(index % 2 === 0 ? RUN_A : RUN_B)));
    const on = cached();
    const off = new LaneRunJournalAdapter({ stateDir: dir, readCache: false });
    const sequence = async (adapter: LaneRunJournalAdapter): Promise<unknown[]> => {
      const out: unknown[] = [];
      for (let i = 0; i < 20; i += 1) {
        out.push((await adapter.listForRun(i % 2 === 0 ? RUN_A : RUN_B)).length, (await adapter.listForKey('none')).length);
      }
      return out;
    };
    let resultOn: unknown[] = [];
    let resultOff: unknown[] = [];
    const readsOn = await diskReads(async () => { resultOn = await sequence(on); });
    const readsOff = await diskReads(async () => { resultOff = await sequence(off); });
    expect([readsOn, readsOff]).toEqual([1, 40]);
    expect(resultOn).toEqual(resultOff);
  });

  it('evicts the oldest snapshot when the total source-byte bound is exceeded', async () => {
    const paths: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const d = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-run-journal-cache-big-'));
      paths.push(d);
      await writeJsonAtomically(path.join(d, 'run-journal.json'), [entry(RUN_A), entry(RUN_B)]);
    }
    try {
      const size = (await fs.stat(path.join(paths[0] as string, 'run-journal.json'))).size;
      setRunJournalReadCacheTotalBytesForTest(size * 2 + 1);
      for (const d of paths) {
        await new LaneRunJournalAdapter({ stateDir: d, nowMs: LATER }).listAll();
      }
      const first = await diskReads(async () => { await new LaneRunJournalAdapter({ stateDir: paths[0] as string, nowMs: LATER }).listAll(); });
      const last = await diskReads(async () => { await new LaneRunJournalAdapter({ stateDir: paths[2] as string, nowMs: LATER }).listAll(); });
      expect([first, last]).toEqual([1, 0]);
    } finally {
      await Promise.all(paths.map((d) => fs.rm(d, { recursive: true, force: true })));
    }
  });

  it('does not cache an unknown-version file, and recovers when it is replaced', async () => {
    await fs.writeFile(file, JSON.stringify([{ ...entry(RUN_A), schemaVersion: 99 }]), { mode: 0o600 });
    const adapter = cached();
    await expect(adapter.listAll()).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    await expect(adapter.listAll()).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    await seed(entry(RUN_A));
    expect(await adapter.listAll()).toHaveLength(1);
  });

  it('does not cache an unreadable file for a read-only adapter', async () => {
    await fs.writeFile(file, 'not json', { mode: 0o600 });
    const readOnly = cached({ readOnly: true });
    await expect(readOnly.listAll()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(readOnly.listAll()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await seed(entry(RUN_A));
    expect(await readOnly.listAll()).toHaveLength(1);
  });
  /** Makes the first positional read of the run journal see a longer file, as a concurrent writer would produce. */
  function growDuringFirstRead(grown: LaneRunJournalEntryRecord[]): void {
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (String(args[0]) !== file) {
        return handle;
      }
      const realRead = handle.read.bind(handle) as (...a: unknown[]) => Promise<unknown>;
      let grewOnce = false;
      (handle as unknown as { read: unknown }).read = async (...a: unknown[]) => {
        if (!grewOnce) {
          grewOnce = true;
          // Rewritten in place (same inode), longer than the size the stat saw.
          await fs.writeFile(file, JSON.stringify(grown));
        }
        return realRead(...a);
      };
      return handle;
    });
  }

  it('does not retain a file that grew during the read, and returns the grown content', async () => {
    await seed(entry(RUN_A));
    growDuringFirstRead([entry(RUN_A), entry(RUN_B), entry(RUN_B)]);
    const adapter = cached();
    expect(await adapter.listAll()).toHaveLength(3);
    vi.restoreAllMocks();
    // Not cached: the next read goes to disk again.
    expect(await diskReads(async () => { await adapter.listAll(); })).toBe(1);
  });

  it('refuses a file that grew past the per-file bound during the read, as unreadable and without quarantine', async () => {
    await seed(entry(RUN_A));
    const size = (await fs.stat(file)).size;
    growDuringFirstRead([entry(RUN_A), entry(RUN_B), entry(RUN_B)]);
    const adapter = new LaneRunJournalAdapter({ stateDir: dir, nowMs: LATER, maxFileBytes: size + 16 });
    await expect(adapter.listAll()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    vi.restoreAllMocks();
    expect(await fs.readdir(dir)).toEqual(['run-journal.json']);
  });
});
