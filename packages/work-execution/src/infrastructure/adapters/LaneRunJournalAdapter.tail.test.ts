import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { StateFileUnreadableReadOnlyError, withFileLock, writeJsonAtomically, type StateFileDescriptor } from './file-store.js';
import { WORK_EXECUTION_STATE_FILES } from './state-files.js';
import { LaneRunJournalAdapter, resetRunJournalReadCache } from './LaneRunJournalAdapter.adapter.js';
import { PassPhaseRecorder } from './PassPhaseRecorder.adapter.js';
import { appendRunJournalTailLine, RUN_JOURNAL_TAIL_COMPACT_ENTRIES } from './run-journal-tail.js';

let counter = 0;

function entry(runId: string): LaneRunJournalEntryRecord {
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
  };
}

const RUN_A = 'run-01JB0000000000000000000001';
const LATER = (): number => Date.now() + 60_000;

describe('LaneRunJournalAdapter tail (CB4)', () => {
  let dir: string;
  let file: string;
  let tail: string;

  beforeEach(async () => {
    resetRunJournalReadCache();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-run-journal-tail-'));
    file = path.join(dir, 'run-journal.json');
    tail = `${file}.tail`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRunJournalReadCache();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const writer = (tailAppend = true): LaneRunJournalAdapter =>
    new LaneRunJournalAdapter({ stateDir: dir, nowMs: LATER, tailAppend });
  const reader = (): LaneRunJournalAdapter =>
    new LaneRunJournalAdapter({ stateDir: dir, nowMs: LATER, readOnly: true, readCache: false });
  const ids = async (adapter: LaneRunJournalAdapter): Promise<string[]> =>
    (await adapter.listAll()).map((record) => record.entryId);

  async function seed(count: number): Promise<LaneRunJournalEntryRecord[]> {
    const entries = Array.from({ length: count }, () => entry(RUN_A));
    await writeJsonAtomically(file, entries);
    return entries;
  }

  it('appends one line to the tail and leaves the snapshot file untouched', async () => {
    const seeded = await seed(10_000);
    const before = await fs.stat(file);
    const bytesBefore = await fs.readFile(file);
    const added: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const result = await writer().append(entry(RUN_A));
      expect(result.outcome).toBe('appended');
      added.push((result as { entry: LaneRunJournalEntryRecord }).entry.entryId);
    }
    const after = await fs.stat(file);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect((await fs.readFile(file)).equals(bytesBefore)).toBe(true);
    const lines = (await fs.readFile(tail, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(6); // header + 5
    expect(await ids(reader())).toEqual([...seeded.map((e) => e.entryId), ...added]);
  });

  it('parses the snapshot at most once across many appends from one process', async () => {
    await seed(2000);
    const adapter = writer();
    const recorder = new PassPhaseRecorder();
    const { timing } = await recorder.measure(async () => {
      for (let i = 0; i < 8; i += 1) {
        await adapter.append(entry(RUN_A));
      }
    });
    const reads = timing?.stateReads?.find((read) => read.file === 'run-journal')?.count ?? 0;
    expect(reads).toBeLessThanOrEqual(2);
  });

  it('a cold process appending reads the snapshot once and still decides over the whole history', async () => {
    const seeded = await seed(50);
    const first = entry(RUN_A);
    await writer().append(first);
    resetRunJournalReadCache();
    const duplicate = { ...first };
    const refused = await writer().append(duplicate);
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'duplicate-entry-id' });
    const duplicateOfSeed = await writer().append({ ...seeded[3] as LaneRunJournalEntryRecord });
    expect(duplicateOfSeed).toMatchObject({ outcome: 'refused', reason: 'duplicate-entry-id' });
  });

  it('ignores one torn trailing line and the next append cuts it back', async () => {
    await seed(3);
    const ok = await writer().append(entry(RUN_A));
    const acknowledged = await ids(reader());
    await fs.appendFile(tail, '{"version":1,"entryId":"0000');
    expect(await ids(reader())).toEqual(acknowledged);
    expect((ok as { outcome: string }).outcome).toBe('appended');
    await writer().append(entry(RUN_A));
    const text = await fs.readFile(tail, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    for (const line of text.trimEnd().split('\n')) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect((await ids(reader())).length).toBe(acknowledged.length + 1);
  });

  it('a creation torn before its header completed reads as no tail and is replaced', async () => {
    await seed(2);
    await fs.writeFile(tail, '{"tailVersion":1,"baseC');
    expect((await reader().listAll()).length).toBe(2);
    await writer().append(entry(RUN_A));
    expect((await reader().listAll()).length).toBe(3);
  });

  it('garbage before the last line is unreadable and a read-only read writes nothing', async () => {
    await seed(2);
    await writer().append(entry(RUN_A));
    await writer().append(entry(RUN_A));
    const lines = (await fs.readFile(tail, 'utf8')).split('\n');
    lines[1] = '{ not json';
    await fs.writeFile(tail, lines.join('\n'));
    const bytes = await fs.readFile(tail);
    const names = await fs.readdir(dir);
    await expect(reader().listAll()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect((await fs.readFile(tail)).equals(bytes)).toBe(true);
    expect(await fs.readdir(dir)).toEqual(names);
  });

  it('refuses a symlinked tail', async () => {
    await seed(1);
    await fs.writeFile(path.join(dir, 'elsewhere'), 'x\n');
    await fs.symlink(path.join(dir, 'elsewhere'), tail);
    await expect(reader().listAll()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
  });

  it('an old-writer append after a tail exists is refused, not guessed', async () => {
    await seed(2);
    await writer().append(entry(RUN_A));
    // An older build knows only the snapshot: it appends there and never sees the tail.
    const snapshot = JSON.parse(await fs.readFile(file, 'utf8')) as LaneRunJournalEntryRecord[];
    await writeJsonAtomically(file, [...snapshot, entry(RUN_A)]);
    await expect(reader().listAll()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(writer().append(entry(RUN_A))).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
  });

  it('compacts at the threshold after the ack and removes the tail', async () => {
    const seeded = await seed(5);
    const added: string[] = [];
    const adapter = writer();
    for (let i = 0; i < RUN_JOURNAL_TAIL_COMPACT_ENTRIES; i += 1) {
      const result = await adapter.append(entry(RUN_A));
      added.push((result as { entry: LaneRunJournalEntryRecord }).entry.entryId);
    }
    await expect(fs.stat(tail)).rejects.toMatchObject({ code: 'ENOENT' });
    const snapshot = JSON.parse(await fs.readFile(file, 'utf8')) as LaneRunJournalEntryRecord[];
    expect(snapshot.map((e) => e.entryId)).toEqual([...seeded.map((e) => e.entryId), ...added]);
    await adapter.append(entry(RUN_A));
    expect((await fs.readFile(tail, 'utf8')).trimEnd().split('\n')).toHaveLength(2);
  }, 60_000);

  it('a compaction failure after the ack leaves the result appended and the data readable', async () => {
    await seed(2);
    const adapter = writer();
    for (let i = 0; i < RUN_JOURNAL_TAIL_COMPACT_ENTRIES - 1; i += 1) {
      await adapter.append(entry(RUN_A));
    }
    const original = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (String(target).endsWith('.tail')) {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return original(target);
    });
    const last = entry(RUN_A);
    const result = await adapter.append(last);
    expect(result.outcome).toBe('appended');
    vi.restoreAllMocks();
    const all = await ids(reader());
    expect(all).toHaveLength(2 + RUN_JOURNAL_TAIL_COMPACT_ENTRIES);
    expect(all[all.length - 1]).toBe(last.entryId);
    // The folded tail is still on disk; the next append finishes the job without duplicates.
    await adapter.append(entry(RUN_A));
    expect((await ids(reader())).length).toBe(3 + RUN_JOURNAL_TAIL_COMPACT_ENTRIES);
  }, 60_000);

  it('a crash between the snapshot rename and the tail removal reads once and heals on the next append', async () => {
    await seed(2);
    await writer().append(entry(RUN_A));
    await writer().append(entry(RUN_A));
    const merged = await reader().listAll();
    await writeJsonAtomically(file, merged); // compaction's rename landed; the unlink did not
    expect(await ids(reader())).toEqual(merged.map((e) => e.entryId));
    await writer().append(entry(RUN_A));
    expect((await reader().listAll()).length).toBe(merged.length + 1);
    const header = JSON.parse((await fs.readFile(tail, 'utf8')).split('\n')[0] as string) as { baseCount: number };
    expect(header.baseCount).toBe(merged.length);
  });

  it('a compaction that fails before the rename loses nothing', async () => {
    await seed(2);
    await writer().append(entry(RUN_A));
    const before = await ids(reader());
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk'));
    await expect(writer().compactTail()).rejects.toThrow();
    vi.restoreAllMocks();
    expect(await ids(reader())).toEqual(before);
  });

  it('compactTail folds into the layout older builds read: one JSON array, one entry per line', async () => {
    await seed(3);
    await writer().append(entry(RUN_A));
    await writer().append(entry(RUN_A));
    const merged = await reader().listAll();
    expect(await writer().compactTail()).toEqual({ outcome: 'compacted', folded: 2 });
    await expect(fs.stat(tail)).rejects.toMatchObject({ code: 'ENOENT' });
    const text = await fs.readFile(file, 'utf8');
    expect(JSON.parse(text)).toEqual(merged);
    expect(text).toBe(`[\n${merged.map((record) => JSON.stringify(record)).join(',\n')}\n]\n`);
    expect(await writer().compactTail()).toEqual({ outcome: 'none', folded: 0 });
  });

  it('with the switch off a tail is folded by the next append and the layout stays single-file', async () => {
    await seed(2);
    await writer(true).append(entry(RUN_A));
    await writer(false).append(entry(RUN_A));
    await expect(fs.stat(tail)).rejects.toMatchObject({ code: 'ENOENT' });
    const text = await fs.readFile(file, 'utf8');
    expect(JSON.parse(text)).toHaveLength(4);
    expect(text.split('\n')).toHaveLength(7); // brackets, one line per entry, the final newline
  });

  it('is off unless switched on', async () => {
    await seed(1);
    await new LaneRunJournalAdapter({ stateDir: dir }).append(entry(RUN_A));
    await expect(fs.stat(tail)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a reader racing appends and compaction only ever sees a consistent prefix', async () => {
    const seeded = await seed(4);
    const adapter = writer();
    const expected = seeded.map((e) => e.entryId);
    const planned = Array.from({ length: RUN_JOURNAL_TAIL_COMPACT_ENTRIES + 20 }, () => entry(RUN_A));
    expected.push(...planned.map((e) => e.entryId));
    let done = false;
    const failures: string[] = [];
    const readers = [0, 1].map(async () => {
      let last = 0;
      while (!done) {
        const seen = await ids(reader());
        if (seen.length < last || seen.some((id, index) => id !== expected[index])) {
          failures.push(`inconsistent view of ${seen.length} entries after ${last}`);
        }
        last = seen.length;
      }
    });
    for (const planned1 of planned) {
      await adapter.append(planned1);
    }
    done = true;
    await Promise.all(readers);
    expect(failures).toEqual([]);
    expect(await ids(reader())).toEqual(expected);
  }, 120_000);

  it('compactTail with no tail never reads, validates or quarantines the snapshot', async () => {
    await fs.writeFile(file, '{ corrupt');
    const before = await fs.readFile(file);
    expect(await writer().compactTail()).toEqual({ outcome: 'none', folded: 0 });
    expect((await fs.readFile(file)).equals(before)).toBe(true);
    expect((await fs.readdir(dir)).sort()).toEqual(['run-journal.json']);
  });

  it('compactTail answers "no tail" under the lock: a tail created while it waits is folded, not missed', async () => {
    const seeded = await seed(2);
    let compaction: Promise<unknown> = Promise.resolve();
    await withFileLock(`${file}.lock`, async () => {
      compaction = writer().compactTail();
      // Give compactTail time to look; it must be waiting on the lock, not already answered.
      await new Promise((resolve) => setTimeout(resolve, 150));
      await appendRunJournalTailLine(file, null, seeded, JSON.stringify(entry(RUN_A)));
    });
    expect(await compaction).toEqual({ outcome: 'compacted', folded: 1 });
    await expect(fs.stat(tail)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toHaveLength(3);
  });

  it('withTailFolded holds the lock across the work: an append waits and lands after, never between', async () => {
    await seed(2);
    await writer().append(entry(RUN_A));
    const order: string[] = [];
    let racing: Promise<unknown> = Promise.resolve();
    const folded = await writer().withTailFolded(async () => {
      order.push('work-start');
      racing = writer().append(entry(RUN_A)).then(() => order.push('append-done'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      // Mid-work the journal is the single-file layout: the racing append has not created a tail.
      order.push(`tail-exists=${await fs.stat(tail).then(() => true, () => false)}`);
      return 'done';
    });
    expect(folded).toEqual({ ok: true, value: 'done' });
    // The append lands once the lock is released; wait for it itself, not for a fixed time. The wait is bounded, so
    // a lock that is never released fails the test instead of hanging it.
    let bound: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      racing.then(() => 'landed' as const),
      new Promise<'never-released'>((resolve) => {
        bound = setTimeout(() => resolve('never-released'), 20_000);
      }),
    ]);
    clearTimeout(bound);
    expect(outcome).toBe('landed');
    expect(order).toEqual(['work-start', 'tail-exists=false', 'append-done']);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toHaveLength(3);
  }, 30_000);

  it('withTailFolded reports a failed fold and does not run the work', async () => {
    await seed(1);
    await writer().append(entry(RUN_A));
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk'));
    let ran = false;
    const result = await writer().withTailFolded(async () => {
      ran = true;
      return 1;
    });
    vi.restoreAllMocks();
    expect(result).toEqual({ ok: false });
    expect(ran).toBe(false);
  });

  it('withTailFolded reports {ok:false} when the lock cannot be acquired, and does not run the work', async () => {
    await seed(1);
    let ran = false;
    let result: unknown;
    await withFileLock(`${file}.lock`, async () => {
      result = await writer().withTailFolded(async () => {
        ran = true;
        return 1;
      }, { lockTimeoutMs: 100 });
    });
    expect(result).toEqual({ ok: false });
    expect(ran).toBe(false);
  });

  it('a torn, header-less tail is removed under the lock so restore is not refused forever', async () => {
    await seed(2);
    await fs.writeFile(tail, '{"tailVersion":1,"baseC');
    expect(await writer(false).compactTail()).toEqual({ outcome: 'compacted', folded: 0 });
    await expect(fs.stat(tail)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await reader().listAll()).length).toBe(2);
  });

  it('a base mismatch names the recovery and changes nothing', async () => {
    await seed(2);
    await writer().append(entry(RUN_A));
    const snapshot = JSON.parse(await fs.readFile(file, 'utf8')) as LaneRunJournalEntryRecord[];
    await writeJsonAtomically(file, [...snapshot, entry(RUN_A)]);
    const bytes = await fs.readFile(tail);
    await expect(reader().listAll()).rejects.toThrow(/recovery: .*run-journal\.json\.tail\.orphan/);
    expect((await fs.readFile(tail)).equals(bytes)).toBe(true);
  });

  it('a short write is continued, not mistaken for success', async () => {
    await seed(1);
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (!String(args[0]).endsWith('.tail')) {
        return handle;
      }
      const realWrite = handle.write.bind(handle) as (...a: unknown[]) => Promise<{ bytesWritten: number }>;
      (handle as unknown as { write: unknown }).write = (buffer: Buffer, offset: number, length: number) =>
        realWrite(buffer, offset, Math.min(length, 7));
      return handle;
    }) as typeof fs.open);
    const result = await writer().append(entry(RUN_A));
    vi.restoreAllMocks();
    expect(result.outcome).toBe('appended');
    expect((await reader().listAll()).length).toBe(2);
  });

  it('a write that makes no progress fails the append and leaves no partial line', async () => {
    await seed(1);
    await writer().append(entry(RUN_A));
    const before = await fs.readFile(tail);
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (String(args[0]).endsWith('.tail')) {
        (handle as unknown as { write: unknown }).write = async () => ({ bytesWritten: 0 });
      }
      return handle;
    }) as typeof fs.open);
    await expect(writer().append(entry(RUN_A))).rejects.toThrow(/short write/);
    vi.restoreAllMocks();
    expect((await fs.readFile(tail)).equals(before)).toBe(true);
    expect((await reader().listAll()).length).toBe(2);
  });

  it('a fenced append takes the same tail path and the same refusals', async () => {
    await seed(1);
    const fenced = new LaneRunJournalAdapter({
      stateDir: dir,
      nowMs: LATER,
      tailAppend: true,
      verifyFence: async (token) => (token.fence >= 2 ? null : 'stale-fence'),
    });
    const ok = await fenced.append(entry(RUN_A), { holderId: 'h', fence: 3 });
    expect(ok.outcome).toBe('appended');
    const stale = await fenced.append(entry(RUN_A), { holderId: 'h', fence: 1 });
    expect(stale).toMatchObject({ outcome: 'refused', reason: 'stale-fence' });
    expect((await fs.readFile(tail, 'utf8')).trimEnd().split('\n')).toHaveLength(2);
    expect((await reader().listAll()).length).toBe(2);
  });
});

describe('run-journal.json state descriptor with a pending tail (CB4)', () => {
  let dir: string;

  beforeEach(async () => {
    resetRunJournalReadCache();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-run-journal-state-'));
  });

  afterEach(async () => {
    resetRunJournalReadCache();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const descriptor = (): StateFileDescriptor => {
    const found = WORK_EXECUTION_STATE_FILES.find((d) => d.basename === 'run-journal.json');
    return found as StateFileDescriptor;
  };

  it('check reports ok for a related tail and unreadable for an orphaned one', async () => {
    await writeJsonAtomically(path.join(dir, 'run-journal.json'), [entry(RUN_A)]);
    await new LaneRunJournalAdapter({ stateDir: dir, tailAppend: true }).append(entry(RUN_A));
    expect((await descriptor().check(dir)).result.status).toBe('ok');
    const snapshot = JSON.parse(await fs.readFile(path.join(dir, 'run-journal.json'), 'utf8')) as unknown[];
    await writeJsonAtomically(path.join(dir, 'run-journal.json'), [...snapshot, entry(RUN_A)]);
    const checked = await descriptor().check(dir);
    expect(checked.result.status).toBe('unreadable');
  });

  it('restore refuses while a tail exists and writes nothing', async () => {
    await writeJsonAtomically(path.join(dir, 'run-journal.json'), [entry(RUN_A)]);
    await new LaneRunJournalAdapter({ stateDir: dir, tailAppend: true }).append(entry(RUN_A));
    const before = await fs.readFile(path.join(dir, 'run-journal.json'));
    const outcome = await descriptor().restore({
      stateDir: dir,
      candidate: Buffer.from('[]\n'),
      expectedCurrentSha256: null,
    });
    expect(outcome.status).toBe('refused');
    expect((await fs.readFile(path.join(dir, 'run-journal.json'))).equals(before)).toBe(true);
  });
});
