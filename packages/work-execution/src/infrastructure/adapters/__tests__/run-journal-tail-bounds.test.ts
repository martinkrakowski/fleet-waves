/**
 * The run journal tail's bounds: the header line's own bound, the schema its header is decoded
 * through, and the one line bound the writer and the reader share.
 *
 * The `.tail` file is parsed text: it holds no accessor and no trap, so no test here claims one.
 * Every refusal below is a typed error, never a silent empty read.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { StateFileUnreadableReadOnlyError, type VersionedRecordParseResult } from '../file-store.js';
import {
  LaneRunJournalAdapter,
  parseVersionedLaneRunJournalStateRecord,
  resetRunJournalReadCache,
} from '../LaneRunJournalAdapter.adapter.js';
import {
  appendRunJournalTailLine,
  parseRunJournalTailBytes,
  readRunJournalTail,
  RUN_JOURNAL_TAIL_MAX_BYTES,
  RUN_JOURNAL_TAIL_MAX_LINE_BYTES,
  type RunJournalTailRead,
} from '../run-journal-tail.js';

/** The path the pure calls report; nothing is ever opened under it. */
const TAIL_PATH = '/state/run-journal.json.tail';
/** A header the tail's own writer produces for an empty snapshot. */
const EMPTY_HEADER = '{"tailVersion":1,"baseCount":0,"baseLastEntryId":null}';
const RUN_ID = 'run-01JB0000000000000000000001';
const FIRST_ID = `01JB${'0'.repeat(22)}`;
const SECOND_ID = `01JB${'0'.repeat(21)}Z`;
const THIRD_ID = `01JB${'0'.repeat(21)}Y`;

/** One JSON line of exactly `totalBytes` bytes. */
function jsonLineOfBytes(totalBytes: number): string {
  const head = '{"kind":"pad","pad":"';
  const foot = '"}';
  const padding = totalBytes - Buffer.byteLength(head + foot, 'utf8');
  if (padding < 0) {
    throw new Error('the line cannot be that short');
  }
  return `${head}${'x'.repeat(padding)}${foot}`;
}

/** One conduct entry, the shape the journal stores. */
function conductEntry(entryId: string): LaneRunJournalEntryRecord {
  return {
    entryId,
    runId: RUN_ID,
    kind: 'conduct',
    state: 'running',
    version: 1,
    key: null,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    recordedAtIso: '2026-12-26T00:00:00.000Z',
    schemaVersion: 1,
  };
}

/**
 * The record parser the tail module takes as a parameter: any plain object is one record. The
 * bound under test is the line's size, not the record's shape.
 */
const acceptRecord = (raw: unknown): VersionedRecordParseResult<LaneRunJournalEntryRecord> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { status: 'invalid' };
  }
  return { status: 'ok', record: raw as unknown as LaneRunJournalEntryRecord, schemaVersion: 1 };
};

/** The refusal of one call; the label names the case when it did not refuse. */
function refusalOf(label: string, run: () => unknown): StateFileUnreadableReadOnlyError {
  let thrown: unknown;
  try {
    run();
  } catch (error: unknown) {
    thrown = error;
  }
  expect(thrown, label).toBeInstanceOf(StateFileUnreadableReadOnlyError);
  return thrown as StateFileUnreadableReadOnlyError;
}

/** The merged view the adapter persists against: the snapshot's entries, the tail, and their relation. */
interface MergedViewLike {
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly tail: RunJournalTailRead | null;
  readonly tailState: 'none' | 'applied' | 'consumed';
  readonly snapshotCount?: number;
}

/**
 * The adapter's own persist step, reached through its private seam. The journal bounds every entry
 * field far below the tail's line bound, so the branch under test is only reachable with a
 * fabricated entry; this calls the step that decides where the entry lands.
 */
function persistAppend(
  adapter: LaneRunJournalAdapter,
  target: string,
  view: MergedViewLike,
  stamped: LaneRunJournalEntryRecord,
): Promise<void> {
  const seam = adapter as unknown as {
    persistAppend(target: string, view: MergedViewLike, stamped: LaneRunJournalEntryRecord): Promise<void>;
  };
  return seam.persistAppend.call(adapter, target, view, stamped);
}

describe('the run journal tail bounds', () => {
  let dir: string;
  let target: string;

  beforeEach(async () => {
    resetRunJournalReadCache();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-tail-bounds-'));
    target = path.join(dir, 'run-journal.json');
  });

  afterEach(async () => {
    vi.doUnmock('../run-journal-tail.js');
    vi.resetModules();
    resetRunJournalReadCache();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('throws StateFileUnreadableReadOnlyError when the tail header line exceeds 64 KiB', () => {
    // Not valid JSON either: the bound is checked before the line is parsed, so the refusal names
    // the bound and not the parse.
    const overBound = `{${'x'.repeat(RUN_JOURNAL_TAIL_MAX_LINE_BYTES + 1)}`;
    const bytes = Buffer.from(`${overBound}\n`, 'utf8');
    const refusal = refusalOf('the header line', () => parseRunJournalTailBytes(TAIL_PATH, bytes, acceptRecord));
    expect(refusal.detail).toBe('the tail header is over the line bound');
  });

  it('throws StateFileUnreadableReadOnlyError on malformed, unknown-key or reserved-key tail headers', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['text that does not parse', '{'],
      ['a missing field', '{"tailVersion":1,"baseCount":0}'],
      ['a null field', '{"tailVersion":null,"baseCount":0,"baseLastEntryId":null}'],
      ['a wrong type', '{"tailVersion":1,"baseCount":"0","baseLastEntryId":null}'],
      ['an unknown version', '{"tailVersion":2,"baseCount":0,"baseLastEntryId":null}'],
      ['a negative count', '{"tailVersion":1,"baseCount":-1,"baseLastEntryId":null}'],
      ['a count without its last id', '{"tailVersion":1,"baseCount":1,"baseLastEntryId":null}'],
      ['an empty last id', '{"tailVersion":1,"baseCount":0,"baseLastEntryId":""}'],
      ['an unknown key', '{"tailVersion":1,"baseCount":0,"baseLastEntryId":null,"extra":true}'],
      ['a reserved key', '{"tailVersion":1,"baseCount":0,"baseLastEntryId":null,"__proto__":{"x":1}}'],
      ['a reserved key', '{"tailVersion":1,"baseCount":0,"baseLastEntryId":null,"constructor":"x"}'],
      ['a reserved key', '{"tailVersion":1,"baseCount":0,"baseLastEntryId":null,"prototype":"x"}'],
      ['an array where a record is declared', '[{"tailVersion":1,"baseCount":0,"baseLastEntryId":null}]'],
      ['an array-like object where a record is declared', '{"length":1,"0":{"tailVersion":1}}'],
    ];
    for (const [label, header] of cases) {
      const bytes = Buffer.from(`${header}\n`, 'utf8');
      const refusal = refusalOf(label, () => parseRunJournalTailBytes(TAIL_PATH, bytes, acceptRecord));
      expect(refusal.detail, label).toBe('the tail header is not valid');
    }
  });

  it('throws StateFileUnreadableReadOnlyError when a tail entry line exceeds 64 KiB', () => {
    // Not valid JSON either: the bound is checked before the line is parsed.
    const overBound = `{${'x'.repeat(RUN_JOURNAL_TAIL_MAX_LINE_BYTES + 1)}`;
    const bytes = Buffer.from(`${EMPTY_HEADER}\n${overBound}\n`, 'utf8');
    const refusal = refusalOf('the entry line', () => parseRunJournalTailBytes(TAIL_PATH, bytes, acceptRecord));
    expect(refusal.detail).toBe('tail line 1 is over the line bound');
  });

  it('throws StateFileUnreadableReadOnlyError when a tail record is an array', () => {
    const bytes = Buffer.from(`${EMPTY_HEADER}\n[1,2,3]\n`, 'utf8');
    const refusal = refusalOf('the array record', () =>
      parseRunJournalTailBytes(TAIL_PATH, bytes, parseVersionedLaneRunJournalStateRecord),
    );
    expect(refusal.detail).toBe('tail line 1 failed validation');
  });

  it('throws StateFileUnreadableReadOnlyError when the tail file is over the size bound', async () => {
    const overBound = Buffer.alloc(RUN_JOURNAL_TAIL_MAX_BYTES + 1);
    const refusal = refusalOf('the parsed bytes', () => parseRunJournalTailBytes(TAIL_PATH, overBound, acceptRecord));
    expect(refusal.detail).toBe('the tail is over the size bound');
    // The same bound on the file on disk: a sparse file over it is refused before it is read.
    await fs.writeFile(`${target}.tail`, '', 'utf8');
    await fs.truncate(`${target}.tail`, RUN_JOURNAL_TAIL_MAX_BYTES + 1);
    const read = await readRunJournalTail(target, acceptRecord).then(
      () => null,
      (error: unknown) => error,
    );
    expect(read).toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect((read as StateFileUnreadableReadOnlyError).detail).toBe('the tail is over the size bound');
  });

  it('enforces the exact 64 KiB line bound identically on write and read', async () => {
    const exact = jsonLineOfBytes(RUN_JOURNAL_TAIL_MAX_LINE_BYTES);
    expect(Buffer.byteLength(exact, 'utf8')).toBe(RUN_JOURNAL_TAIL_MAX_LINE_BYTES);
    await appendRunJournalTailLine(target, null, [], exact);
    const written = await fs.readFile(`${target}.tail`, 'utf8');
    // The header line, the exact-bound entry line, and the file's final newline.
    expect(written.split('\n')).toHaveLength(3);
    const read = parseRunJournalTailBytes(`${target}.tail`, Buffer.from(written, 'utf8'), acceptRecord);
    expect(read).not.toBeNull();
    expect(read?.records).toHaveLength(1);
    expect(JSON.stringify(read?.records[0])).toBe(exact);
    // One byte more is refused, and the refusal writes nothing.
    const before = await fs.readFile(`${target}.tail`);
    const overBound = jsonLineOfBytes(RUN_JOURNAL_TAIL_MAX_LINE_BYTES + 1);
    await expect(appendRunJournalTailLine(target, null, [], overBound)).rejects.toThrow(
      'run journal entry is over the tail line bound',
    );
    expect((await fs.readFile(`${target}.tail`)).equals(before)).toBe(true);
  });

  it('falls back to snapshot rewrite when a tail-enabled entry exceeds 64 KiB', async () => {
    const first = conductEntry(FIRST_ID);
    const second = conductEntry(SECOND_ID);
    await fs.writeFile(target, `${JSON.stringify([first])}\n`, 'utf8');
    const adapter = new LaneRunJournalAdapter({ stateDir: dir, tailAppend: true });
    const appended = await adapter.append(second);
    expect(appended.outcome).toBe('appended');
    const tail = await readRunJournalTail(target, parseVersionedLaneRunJournalStateRecord);
    expect(tail).not.toBeNull();
    // The entry the tail's line bound refuses. Every journal field is bounded far below 64 KiB, so
    // this branch is defensive; it is driven here with an entry of that size.
    const oversized: LaneRunJournalEntryRecord = {
      ...second,
      entryId: THIRD_ID,
      detail: 'x'.repeat(RUN_JOURNAL_TAIL_MAX_LINE_BYTES),
    };
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(RUN_JOURNAL_TAIL_MAX_LINE_BYTES);
    const view: MergedViewLike = { entries: [first, second], tail, tailState: 'applied', snapshotCount: 1 };
    // The append lands instead of failing: the entry goes to the snapshot and the tail is folded away.
    await expect(persistAppend(adapter, target, view, oversized)).resolves.toBeUndefined();
    await expect(fs.stat(`${target}.tail`)).rejects.toMatchObject({ code: 'ENOENT' });
    const snapshot = JSON.parse(await fs.readFile(target, 'utf8')) as LaneRunJournalEntryRecord[];
    expect(snapshot.map((entry) => entry.entryId)).toEqual([FIRST_ID, SECOND_ID, THIRD_ID]);
    expect(Buffer.byteLength(JSON.stringify(snapshot[2]), 'utf8')).toBeGreaterThan(RUN_JOURNAL_TAIL_MAX_LINE_BYTES);
  });

  it('appends an entry that does not fit the tail line bound through the snapshot', async () => {
    // The journal bounds every entry field far below 64 KiB, so the branch that refuses a line is
    // reached here with the bound lowered: a valid entry then does not fit it.
    vi.resetModules();
    vi.doMock('../run-journal-tail.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../run-journal-tail.js')>();
      return { ...actual, RUN_JOURNAL_TAIL_MAX_LINE_BYTES: 64 };
    });
    const fresh = await import('../LaneRunJournalAdapter.adapter.js');
    const writer = new LaneRunJournalAdapter({ stateDir: dir, tailAppend: true });
    const first = await writer.append(conductEntry(FIRST_ID));
    expect(first.outcome).toBe('appended');
    // The first entry fits the real bound, so it waits in the tail.
    await expect(fs.stat(`${target}.tail`)).resolves.toBeDefined();
    const bounded = new fresh.LaneRunJournalAdapter({ stateDir: dir, tailAppend: true });
    const second = await bounded.append(conductEntry(SECOND_ID));
    expect(second.outcome).toBe('appended');
    // The entry that does not fit goes to the snapshot, the tail is folded away, and the journal
    // reads back cleanly.
    await expect(fs.stat(`${target}.tail`)).rejects.toMatchObject({ code: 'ENOENT' });
    const snapshot = JSON.parse(await fs.readFile(target, 'utf8')) as LaneRunJournalEntryRecord[];
    expect(snapshot.map((entry) => entry.entryId)).toEqual([FIRST_ID, SECOND_ID]);
    expect((await bounded.listAll()).map((entry) => entry.entryId)).toEqual([FIRST_ID, SECOND_ID]);
  });
});
