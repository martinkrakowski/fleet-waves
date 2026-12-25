import { execFileSync } from 'node:child_process';
import { appendFileSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { StatusEventRecord } from '../../../domain/status-projection.js';
import { STATUS_REDUCE_MAX_EVENTS_PER_CHUNK } from '../../../domain/status-projection.js';
import {
  STATUS_REBUILD_MAX_ELEMENT_BYTES,
  STATUS_REBUILD_MAX_SOURCE_BYTES,
  StatusRebuildAbort,
  StatusRebuildAccumulator,
  streamJsonArrayElements,
} from '../StatusRebuildSource.helper.js';

const CHUNK = 64 * 1024;
const NOW = 1_760_000_000_000;

function runId(index: number): string {
  return `run-0${String(index).padStart(25, '0')}`;
}

function validRun(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: runId(1),
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-example-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
    ...overrides,
  };
}

function entry(overrides: Partial<LaneRunJournalEntryRecord> = {}): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: `0${'1'.padStart(25, '0')}`,
    kind: 'conduct',
    key: null,
    runId: runId(1),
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

const stop = (mode: 'graceful' | 'force'): LaneRunJournalEntryRecord =>
  entry({ kind: 'intent', mode, state: null });

let directory: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'status-rebuild-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

async function write(text: string, name = 'source.json'): Promise<string> {
  const filePath = path.join(directory, name);
  await fs.writeFile(filePath, text, 'utf8');
  return filePath;
}

async function scan(
  filePath: string,
  maxSourceBytes = STATUS_REBUILD_MAX_SOURCE_BYTES,
  maxElementBytes = STATUS_REBUILD_MAX_ELEMENT_BYTES,
) {
  const elements: unknown[] = [];
  const result = await streamJsonArrayElements(
    filePath,
    maxSourceBytes,
    maxElementBytes,
    (element) => {
      elements.push(element);
    },
  );
  return { result, elements };
}

/** Records every handle the reader opens, after `change` had a look at it. */
function watchOpen(change: (handle: fs.FileHandle) => void = () => undefined) {
  const open = fs.open.bind(fs);
  const handles: fs.FileHandle[] = [];
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    change(handle);
    handles.push(handle);
    return handle;
  });
  return handles;
}

describe('streamJsonArrayElements', () => {
  it('hands over every element in order from a file larger than one chunk', async () => {
    const source = Array.from({ length: 3000 }, (_, i) => ({ i, pad: 'x'.repeat(50), list: [i, []] }));
    const text = JSON.stringify(source, null, 2);
    expect(text.length).toBeGreaterThan(3 * CHUNK);
    const seen: unknown[] = [];
    let waiting = false;
    const result = await streamJsonArrayElements(
      await write(text),
      STATUS_REBUILD_MAX_SOURCE_BYTES,
      STATUS_REBUILD_MAX_ELEMENT_BYTES,
      async (element) => {
        expect(waiting).toBe(false);
        waiting = true;
        await Promise.resolve();
        seen.push(element);
        waiting = false;
      },
    );
    expect(result).toEqual({ ok: true });
    expect(seen).toEqual(source);
  });

  it('keeps a string with brackets, commas, escaped quotes and multi-byte text whole across a chunk boundary', async () => {
    // One quote only: ending the string at it would leave the brackets outside.
    const tricky = 'a"]},{[, é€😀 \\';
    // Each shift puts the chunk boundary on another byte of the tricky text.
    for (let shift = 0; shift < Buffer.byteLength(JSON.stringify(tricky)); shift += 1) {
      const source = [{ text: `${'p'.repeat(CHUNK - 12 - shift)}${tricky}` }, tricky, 2];
      const { result, elements } = await scan(await write(JSON.stringify(source)));
      expect(result).toEqual({ ok: true });
      expect(elements).toEqual(source);
    }
  });

  it('reads a missing file and an empty array as no elements', async () => {
    const none = { result: { ok: true }, elements: [] };
    expect(await scan(path.join(directory, 'absent.json'))).toEqual(none);
    expect(await scan(await write('[]'))).toEqual(none);
    expect(await scan(await write(' \n[ \t\r\n ]\n'))).toEqual(none);
  });

  it('hands an element with a reserved key over unchanged', async () => {
    const text = '{"__proto__":{"a":1},"constructor":2,"prototype":3}';
    const { result, elements } = await scan(await write(`[${text},{}]`));
    expect(result).toEqual({ ok: true });
    expect(elements).toHaveLength(2);
    expect(Object.keys(elements[0] as object)).toEqual(['__proto__', 'constructor', 'prototype']);
    expect(JSON.stringify(elements[0])).toBe(text);
  });

  it('answers store-unreadable for a symlink and a directory', async () => {
    const link = path.join(directory, 'link.json');
    await fs.symlink(await write('[1]'), link);
    const refused = { result: { ok: false, reason: 'store-unreadable' }, elements: [] };
    expect(await scan(link)).toEqual(refused);
    expect(await scan(directory)).toEqual(refused);
  });

  it('answers store-unreadable for a named pipe without waiting for a writer', async () => {
    const pipe = path.join(directory, 'pipe.json');
    execFileSync('mkfifo', [pipe]);
    expect((await scan(pipe)).result).toEqual({ ok: false, reason: 'store-unreadable' });
  }, 5_000);

  it('answers store-unreadable when the file cannot be opened or a read fails', async () => {
    const filePath = await write('[1]');
    const refused = { result: { ok: false, reason: 'store-unreadable' }, elements: [] };
    const failure = () => Promise.reject(Object.assign(new Error('failed'), { code: 'EIO' }));

    vi.spyOn(fs, 'open').mockImplementationOnce(failure);
    expect(await scan(filePath)).toEqual(refused);
    vi.restoreAllMocks();

    for (const method of ['stat', 'read'] as const) {
      const handles = watchOpen((handle) => {
        vi.spyOn(handle, method).mockImplementation(failure);
      });
      expect(await scan(filePath)).toEqual(refused);
      expect(handles.map((handle) => handle.fd)).toEqual([-1]);
      vi.restoreAllMocks();
    }
  });

  it('answers too-large for a file and for an element over its limit', async () => {
    const filePath = await write('[1,"abcdefgh"]');
    const size = 14;
    expect((await scan(filePath, size, 10)).result).toEqual({ ok: true });

    const file = await scan(filePath, size - 1, 10);
    expect(file).toEqual({ result: { ok: false, reason: 'too-large' }, elements: [] });

    const element = await scan(filePath, size, 9);
    expect(element).toEqual({ result: { ok: false, reason: 'too-large' }, elements: [1] });

    // Over the element limit and not parseable: the limit is judged first.
    const broken = await scan(await write('[abcdefghijk]'), 100, 10);
    expect(broken.result).toEqual({ ok: false, reason: 'too-large' });
  });

  it('answers too-large for a file that grows past its limit while it is read', async () => {
    const source = Array.from({ length: 400 }, () => 'x'.repeat(1000));
    const filePath = await write(JSON.stringify(source));
    const { size } = await fs.stat(filePath);
    expect(size).toBeGreaterThan(3 * CHUNK);
    const handles = watchOpen();
    let count = 0;
    const result = await streamJsonArrayElements(
      filePath,
      size + 10,
      STATUS_REBUILD_MAX_ELEMENT_BYTES,
      () => {
        if (count === 0) {
          appendFileSync(filePath, ' '.repeat(size));
        }
        count += 1;
      },
    );
    expect(result).toEqual({ ok: false, reason: 'too-large' });
    expect(count).toBeGreaterThan(0);
    expect(handles.map((handle) => handle.fd)).toEqual([-1]);
  });

  it('answers malformed for a truncated array, a trailing comma, trailing content and a top level that is no array', async () => {
    const texts = [
      '', '[', '[1', '[1,', '[{"a":1}', '["a]', '[[1]',
      '[1,]', '[,1]', '[1,,2]', '[,]',
      '[1]]', '[1] 2', '[][]',
      'null', '1', '"[]"', '{"0":1,"length":1}',
      '[}', '[1}]', '[nope]', '[1 2]', '[{]}', '[\u00a0]',
    ];
    for (const text of texts) {
      const { result } = await scan(await write(text));
      expect({ text, result }).toEqual({ text, result: { ok: false, reason: 'malformed' } });
    }
  });

  it('passes an error of the element callback on and closes the file', async () => {
    const filePath = await write('[1,2,3]');
    const handles = watchOpen();
    const failure = Object.assign(new Error('callback'), { code: 'EIO' });
    const seen: unknown[] = [];
    await expect(
      streamJsonArrayElements(filePath, 100, 10, (element) => {
        seen.push(element);
        return Promise.reject(failure);
      }),
    ).rejects.toBe(failure);
    expect(seen).toEqual([1]);
    expect(handles.map((handle) => handle.fd)).toEqual([-1]);
  });

  it('ignores an error of closing the file', async () => {
    const filePath = await write('[1]');
    watchOpen((handle) => {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close();
        throw new Error('close failed');
      });
    });
    expect(await scan(filePath)).toEqual({ result: { ok: true }, elements: [1] });
  });
});

function accumulator() {
  const events: StatusEventRecord[] = [];
  const rebuild = new StatusRebuildAccumulator(
    () => false,
    NOW,
    (event) => {
      events.push(event);
      return Promise.resolve();
    },
  );
  return { rebuild, events };
}

describe('StatusRebuildAccumulator', () => {
  it('folds more events than one chunk holds into one index and hands each to the sink in order', async () => {
    const { rebuild, events } = accumulator();
    const total = STATUS_REDUCE_MAX_EVENTS_PER_CHUNK * 2 + 5;
    for (let i = 1; i <= total; i += 1) {
      await rebuild.addRun(validRun({ runId: runId(i), round: 1 }));
    }
    const index = rebuild.finish();
    const ids = Array.from({ length: total }, (_, i) => runId(i + 1));
    expect(events.map((event) => event.runId)).toEqual(ids);
    expect(rebuild.events).toBe(total);
    expect(Object.keys(index.runs)).toEqual(ids);
    expect(index.indexRevision).toBe(total);
    expect(index.runs[runId(1)]).toEqual({
      runId: runId(1),
      revision: 1,
      updatedAtMs: NOW,
      state: 'ready',
      round: 1,
      tier: 2,
      baseBranch: 'main',
      stopMode: null,
      prNumber: null,
    });
  });

  it('adds a pull request event after a run that has one', async () => {
    const { rebuild, events } = accumulator();
    await rebuild.addRun(validRun({ prNumber: 7 }));
    await rebuild.addJournalEntry(entry());
    expect(events.map((event) => [event.kind, event.revision])).toEqual([
      ['run-created', 1],
      ['pr-updated', 2],
      ['state-changed', 3],
    ]);
    expect(rebuild.finish().runs[runId(1)]).toMatchObject({
      prNumber: 7,
      state: 'running',
      revision: 3,
    });
  });

  it('refuses a run id that comes twice before it emits an event for it', async () => {
    const { rebuild, events } = accumulator();
    await rebuild.addRun(validRun());
    const before = [...events];
    await expect(rebuild.addRun(validRun({ round: 1, prNumber: 7 }))).rejects.toEqual(
      expect.objectContaining({ name: 'StatusRebuildAbort', reason: 'malformed' }),
    );
    expect(before.map((event) => event.kind)).toEqual(['run-created']);
    expect(events).toEqual(before);
    expect(rebuild.events).toBe(1);
  });

  it('ignores journal entries of an unknown run and a graceful stop after a forced one', async () => {
    const { rebuild, events } = accumulator();
    await rebuild.addRun(validRun());
    await rebuild.addJournalEntry(entry({ runId: runId(2) }));
    await rebuild.addJournalEntry({ ...stop('force'), runId: runId(2) });
    await rebuild.addJournalEntry(entry({ runId: null }));
    await rebuild.addJournalEntry(entry({ state: null }));
    await rebuild.addJournalEntry(entry({ kind: 'intent', state: null }));
    await rebuild.addJournalEntry(entry({ kind: 'result', mode: 'force', state: null }));
    await rebuild.addJournalEntry(stop('graceful'));
    await rebuild.addJournalEntry(stop('force'));
    await rebuild.addJournalEntry(stop('graceful'));
    expect(events.map((event) => [event.kind, event.revision, event.stopMode])).toEqual([
      ['run-created', 1, null],
      ['stop-requested', 2, 'graceful'],
      ['stop-requested', 3, 'force'],
    ]);
    expect(rebuild.finish().runs[runId(1)]?.stopMode).toBe('force');
  });

  it('gives an empty index when there is no event', () => {
    const { rebuild, events } = accumulator();
    expect(rebuild.finish()).toEqual({
      version: 1,
      indexRevision: 0,
      updatedAtMs: 0,
      runs: {},
      removedRevisions: {},
    });
    expect(rebuild.events).toBe(0);
    expect(events).toEqual([]);
  });

  it("aborts with the domain's reason when a chunk of events is refused", async () => {
    const refusal = expect.objectContaining({ name: 'StatusRebuildAbort', reason: 'malformed' });

    const last = accumulator().rebuild;
    await last.addRun(validRun({ round: -1 }));
    expect(() => last.finish()).toThrow(StatusRebuildAbort);
    expect(() => last.finish()).toThrow(refusal);

    const full = accumulator().rebuild;
    await full.addRun(validRun({ round: -1 }));
    for (let i = 2; i < STATUS_REDUCE_MAX_EVENTS_PER_CHUNK; i += 1) {
      await full.addRun(validRun({ runId: runId(i) }));
    }
    await expect(
      full.addRun(validRun({ runId: runId(STATUS_REDUCE_MAX_EVENTS_PER_CHUNK) })),
    ).rejects.toEqual(refusal);
  });
});
