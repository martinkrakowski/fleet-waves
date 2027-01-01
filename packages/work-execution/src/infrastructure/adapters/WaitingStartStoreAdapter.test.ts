import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WaitingStartRecord } from '../../application/ports/out/WaitingStartStorePort.out-port.js';
import type * as FileStore from './file-store.js';
import { WaitingStartStoreAdapter } from './WaitingStartStoreAdapter.adapter.js';

/** Steps a test runs inside the store's own file calls; each is off unless set. */
const hooks = vi.hoisted(() => ({
  beforeListWrite: undefined as (() => Promise<void>) | undefined,
  afterNextRead: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('./file-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof FileStore>();
  return {
    ...actual,
    writeJsonAtomically: async (filePath: string, data: unknown) => {
      await hooks.beforeListWrite?.();
      await actual.writeJsonAtomically(filePath, data);
    },
    readBoundedStoreBytes: async (filePath: string, maxBytes?: number) => {
      const read = await actual.readBoundedStoreBytes(filePath, maxBytes);
      const step = hooks.afterNextRead;
      hooks.afterNextRead = undefined;
      await step?.();
      return read;
    },
  };
});

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';
const PAYLOAD = JSON.stringify({ workOrderId: 'wo-1', note: 'example' });

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const ulid = (n: number): string => `0${String(n).padStart(25, '0')}`;

const RUN = `run-${ulid(1)}`;

function makeRecord(n: number, overrides: Partial<WaitingStartRecord> = {}): WaitingStartRecord {
  return {
    workOrderId: `wo-${n}`,
    projectId: 'project-a',
    tier: 2,
    runId: `run-${ulid(n)}`,
    attemptId: `attempt-${ulid(n)}`,
    holdCode: null,
    releasedAtIso: T0,
    payloadSha256: sha(PAYLOAD),
    status: 'waiting',
    lastCode: null,
    lastCheckedAtIso: null,
    startCalledAtIso: null,
    settledAtIso: null,
    noticedAtIso: null,
    ...overrides,
  };
}

const without = (record: WaitingStartRecord, key: keyof WaitingStartRecord): object =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

let stateDir: string;
let store: WaitingStartStoreAdapter;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'waiting-starts-'));
  store = new WaitingStartStoreAdapter({ stateDir });
});

afterEach(async () => {
  hooks.beforeListWrite = undefined;
  hooks.afterNextRead = undefined;
  vi.restoreAllMocks();
  await fs.rm(stateDir, { recursive: true, force: true });
});

/** Leaves out every flush to the disk until the test ends; files are still written, renamed and locked for real. */
async function leaveOutDiskFlush(): Promise<void> {
  const handle = await fs.open(path.join(stateDir, 'flush-probe'), 'w');
  const methods = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  vi.spyOn(methods, 'sync').mockResolvedValue(undefined);
}

const listFile = (): string => path.join(stateDir, 'waiting-starts.json');
const payloadName = (id: string, text: string = PAYLOAD): string => `${id}.${sha(text)}.request.json`;
const payloadFile = (id: string, text: string = PAYLOAD): string =>
  path.join(stateDir, 'waiting-starts', payloadName(id, text));
const payloadNames = async (): Promise<string[]> => (await fs.readdir(path.join(stateDir, 'waiting-starts'))).sort();

async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const names = await fs.readdir(stateDir, { recursive: true, withFileTypes: true });
  for (const entry of names) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(stateDir, file)] = await fs.readFile(file, 'utf8');
  }
  return out;
}

async function recordsOnDisk(): Promise<WaitingStartRecord[]> {
  return JSON.parse(await fs.readFile(listFile(), 'utf8')) as WaitingStartRecord[];
}

describe('WaitingStartStoreAdapter', () => {
  it('records a released unit once and keeps the first ids', async () => {
    expect(await store.release(makeRecord(1), PAYLOAD)).toEqual({ outcome: 'released', record: makeRecord(1) });
    const before = await snapshot();

    const again = makeRecord(1, { runId: `run-${ulid(9)}`, attemptId: `attempt-${ulid(9)}`, releasedAtIso: T1 });
    expect(await store.release(again, PAYLOAD)).toEqual({ outcome: 'unchanged', record: makeRecord(1) });

    expect(await snapshot()).toEqual(before);
    expect(await recordsOnDisk()).toEqual([makeRecord(1)]);
    expect(await fs.readFile(payloadFile('wo-1'), 'utf8')).toBe(PAYLOAD);
    expect(await store.list()).toEqual({ outcome: 'ok', records: [makeRecord(1)] });
    expect(await store.readPayload('wo-1')).toEqual({ outcome: 'ok', payload: JSON.parse(PAYLOAD) });
  });

  it('refuses a conflicting second release', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    const before = await snapshot();
    const other = JSON.stringify({ workOrderId: 'wo-1', note: 'changed' });

    const variants: [WaitingStartRecord, string][] = [
      [makeRecord(1, { payloadSha256: sha(other) }), other],
      [makeRecord(1, { tier: 1 }), PAYLOAD],
      [makeRecord(1, { holdCode: 'held' }), PAYLOAD],
    ];
    for (const [record, payload] of variants) {
      expect(await store.release(record, payload)).toEqual({ outcome: 'conflict' });
      expect(await snapshot()).toEqual(before);
    }
  });

  it('refuses a release over an unsettled drop', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.markStartCalled('wo-1', RUN, T0);
    await store.drop('wo-1', RUN, 'stopped', T1);
    const before = await snapshot();

    expect(await store.release(makeRecord(1), PAYLOAD)).toEqual({ outcome: 'drop-pending' });

    expect(await snapshot()).toEqual(before);
    expect((await recordsOnDisk())[0]).toMatchObject({ status: 'dropped', settledAtIso: null });
  });

  it('replaces a settled dropped record with new ids', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.drop('wo-1', RUN, 'stopped', T0);
    const next = JSON.stringify({ workOrderId: 'wo-1', note: 'second' });
    const record = makeRecord(1, {
      runId: `run-${ulid(7)}`,
      attemptId: `attempt-${ulid(7)}`,
      payloadSha256: sha(next),
      releasedAtIso: T1,
    });

    expect(await store.release(record, next)).toEqual({ outcome: 'replaced', record });

    expect(await recordsOnDisk()).toEqual([record]);
    expect(await fs.readFile(payloadFile('wo-1', next), 'utf8')).toBe(next);
    expect(await payloadNames()).toEqual([payloadName('wo-1', next)]);
  });

  it('settles a drop at once when no start was called', async () => {
    await store.release(makeRecord(1), PAYLOAD);

    const dropped = makeRecord(1, { status: 'dropped', lastCode: 'stopped', settledAtIso: T1 });
    expect(await store.drop('wo-1', RUN, 'stopped', T1)).toEqual({ outcome: 'updated', record: dropped });
    expect(await recordsOnDisk()).toEqual([dropped]);

    const before = await snapshot();
    expect(await store.drop('wo-1', RUN, 'other', T0)).toEqual({ outcome: 'unchanged', record: dropped });
    expect(await snapshot()).toEqual(before);
  });

  it('leaves a drop unsettled after a start was called, until it is settled and noticed once', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.markStartCalled('wo-1', RUN, T0);
    await store.markStartCalled('wo-1', RUN, T1);
    await store.drop('wo-1', RUN, 'stopped', T1);
    expect((await recordsOnDisk())[0]).toMatchObject({ startCalledAtIso: T0, settledAtIso: null });

    await store.settle('wo-1', RUN, T1);
    await store.markNoticed('wo-1', RUN, T1);
    expect((await store.settle('wo-1', RUN, T0)).outcome).toBe('unchanged');
    expect((await store.markNoticed('wo-1', RUN, T0)).outcome).toBe('unchanged');
    expect((await recordsOnDisk())[0]).toMatchObject({ settledAtIso: T1, noticedAtIso: T1 });
  });

  it('notes the last check on a waiting record', async () => {
    await store.release(makeRecord(1), PAYLOAD);

    await store.note('wo-1', RUN, 'no-capacity', T1);

    expect(await recordsOnDisk()).toEqual([makeRecord(1, { lastCode: 'no-capacity', lastCheckedAtIso: T1 })]);
  });

  it('refuses a note on a dropped record and keeps the drop reason', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.drop('wo-1', RUN, 'operator', T0);
    const before = await snapshot();

    expect(await store.note('wo-1', RUN, 'no-capacity', T1)).toEqual({ outcome: 'not-waiting' });

    expect(await snapshot()).toEqual(before);
    expect((await recordsOnDisk())[0]?.lastCode).toBe('operator');
  });

  it('refuses to mark a start on a held record', async () => {
    await store.release(makeRecord(1, { holdCode: 'held-by-operator' }), PAYLOAD);
    const before = await snapshot();

    expect(await store.markStartCalled('wo-1', RUN, T1)).toEqual({ outcome: 'held' });

    expect(await snapshot()).toEqual(before);
  });

  it('clears a hold on a second release and keeps the first ids', async () => {
    await store.release(makeRecord(1, { holdCode: 'held-by-operator' }), PAYLOAD);
    const again = makeRecord(1, { runId: `run-${ulid(9)}`, attemptId: `attempt-${ulid(9)}`, releasedAtIso: T1 });

    expect(await store.release(again, PAYLOAD)).toEqual({ outcome: 'hold-cleared', record: makeRecord(1) });
    expect(await store.release(again, PAYLOAD)).toEqual({ outcome: 'unchanged', record: makeRecord(1) });

    expect(await recordsOnDisk()).toEqual([makeRecord(1)]);
  });

  it('refuses writes that name the run of an earlier release', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.drop('wo-1', RUN, 'stopped', T0);
    const second = makeRecord(1, { runId: `run-${ulid(7)}`, attemptId: `attempt-${ulid(7)}` });
    await store.release(second, PAYLOAD);
    const before = await snapshot();
    const stale = { outcome: 'run-mismatch' };

    expect(await store.note('wo-1', RUN, 'code', T1)).toEqual(stale);
    expect(await store.markStartCalled('wo-1', RUN, T1)).toEqual(stale);
    expect(await store.drop('wo-1', RUN, 'code', T1)).toEqual(stale);
    expect(await store.settle('wo-1', RUN, T1)).toEqual(stale);
    expect(await store.markNoticed('wo-1', RUN, T1)).toEqual(stale);
    expect(await store.remove('wo-1', RUN)).toEqual(stale);

    expect(await snapshot()).toEqual(before);
    expect(await recordsOnDisk()).toEqual([second]);
  });

  it('refuses to settle or notice a waiting record', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    const before = await snapshot();

    expect(await store.settle('wo-1', RUN, T1)).toEqual({ outcome: 'not-dropped' });
    expect(await store.markNoticed('wo-1', RUN, T1)).toEqual({ outcome: 'not-dropped' });
    expect(await snapshot()).toEqual(before);
  });

  it('removes a record together with its payload', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.release(makeRecord(2), PAYLOAD);

    expect(await store.remove('wo-1', RUN)).toEqual({ outcome: 'removed', status: 'waiting', reason: null });

    expect(Object.keys(await snapshot()).sort()).toEqual([
      'waiting-starts.json',
      `waiting-starts/${payloadName('wo-2')}`,
    ]);
    expect(await recordsOnDisk()).toEqual([makeRecord(2)]);
  });

  it('answers the status and reason of a removed record', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.release(makeRecord(2), PAYLOAD);
    await store.markStartCalled('wo-2', `run-${ulid(2)}`, T0);
    await store.drop('wo-2', `run-${ulid(2)}`, 'operator', T1);

    expect(await store.remove('wo-1', RUN)).toEqual({ outcome: 'removed', status: 'waiting', reason: null });
    expect(await store.remove('wo-2', `run-${ulid(2)}`)).toEqual({
      outcome: 'removed',
      status: 'dropped',
      reason: 'operator',
    });
    expect(await recordsOnDisk()).toEqual([]);
  });

  it('answers not-found for an unknown id and writes nothing', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    const before = await snapshot();
    const notFound = { outcome: 'not-found' };

    expect(await store.readPayload('nope')).toEqual(notFound);
    expect(await store.note('nope', RUN, 'code', T0)).toEqual(notFound);
    expect(await store.markStartCalled('nope', RUN, T0)).toEqual(notFound);
    expect(await store.drop('nope', RUN, 'code', T0)).toEqual(notFound);
    expect(await store.settle('nope', RUN, T0)).toEqual(notFound);
    expect(await store.markNoticed('nope', RUN, T0)).toEqual(notFound);
    expect(await store.remove('nope', RUN)).toEqual(notFound);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a work order id that is not a safe file name', async () => {
    for (const workOrderId of ['.', '..', '../escape', 'a/b', 'a\\b', '', 'x'.repeat(129)]) {
      expect(await store.release(makeRecord(1, { workOrderId }), PAYLOAD)).toEqual({ outcome: 'invalid-record' });
    }
    expect(await snapshot()).toEqual({});
  });

  it('refuses a record with a missing, extra or wrongly typed field', async () => {
    const missing = without(makeRecord(1), 'holdCode');
    const bad: unknown[] = [
      null,
      missing,
      { ...makeRecord(1), extra: 1 },
      { ...makeRecord(1), tier: 3 },
      { ...makeRecord(1), runId: 'run-1' },
      { ...makeRecord(1), attemptId: 'attempt-1' },
      { ...makeRecord(1), status: 'dropped' },
    ];
    for (const record of bad) {
      expect(await store.release(record as WaitingStartRecord, PAYLOAD)).toEqual({ outcome: 'invalid-record' });
    }
    expect(await snapshot()).toEqual({});
  });

  it('refuses a payload that does not match the record or is not usable', async () => {
    const reserved = '{"a":{"__proto__":1}}';
    const big = JSON.stringify('x'.repeat(384 * 1024));

    expect(await store.release(makeRecord(1), `${PAYLOAD} `)).toEqual({ outcome: 'payload-mismatch' });
    for (const [text, outcome] of [
      ['not json', 'invalid-payload'],
      [reserved, 'invalid-payload'],
      ['{"constructor":1}', 'invalid-payload'],
      ['{"prototype":1}', 'invalid-payload'],
      [big, 'payload-too-large'],
    ]) {
      expect(await store.release(makeRecord(1, { payloadSha256: sha(text) }), text)).toEqual({ outcome });
    }
    expect(await snapshot()).toEqual({});
  });

  it('never treats an unreadable store as empty', async () => {
    const one = makeRecord(1);
    const missing = without(one, 'tier');
    const contents = [
      'not json',
      'null',
      '{"0":{},"length":1}',
      JSON.stringify([missing]),
      JSON.stringify([{ ...one, tier: '2' }]),
      // A reserved key in place of a field, so the key count is right.
      JSON.stringify([{ ...without(one, 'noticedAtIso'), constructor: null }]),
      JSON.stringify([{ ...without(one, 'noticedAtIso'), prototype: null }]),
      `[${JSON.stringify(without(one, 'noticedAtIso')).slice(0, -1)},"__proto__":null}]`,
      JSON.stringify([one, one]),
      JSON.stringify(Array.from({ length: 501 }, (_, i) => makeRecord(i))),
      `[]${' '.repeat(8 * 1024 * 1024)}`,
    ];
    const unreadable = { outcome: 'unreadable' };
    for (const content of contents) {
      await fs.writeFile(listFile(), content);
      expect(await store.list()).toEqual(unreadable);
      expect(await store.release(makeRecord(2), PAYLOAD)).toEqual(unreadable);
      expect(await store.readPayload('wo-1')).toEqual(unreadable);
      expect(await store.drop('wo-1', RUN, 'code', T0)).toEqual(unreadable);
      expect(await store.remove('wo-1', RUN)).toEqual(unreadable);
      expect((await snapshot())['waiting-starts.json'] === content).toBe(true);
      expect(Object.keys(await snapshot())).toEqual(['waiting-starts.json']);
    }
  });

  it('refuses a payload whose digest changed', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    for (const [content, outcome] of [
      [`${PAYLOAD} `, 'payload-mismatch'],
      ['x'.repeat(384 * 1024 + 1), 'payload-too-large'],
    ]) {
      await fs.writeFile(payloadFile('wo-1'), content);
      const before = await snapshot();
      expect(await store.readPayload('wo-1')).toEqual({ outcome });
      expect(await snapshot()).toEqual(before);
    }
    await fs.rm(payloadFile('wo-1'));
    expect(await store.readPayload('wo-1')).toEqual({ outcome: 'payload-missing' });
  });

  it('refuses a new record when the store is full', async () => {
    const records = Array.from({ length: 500 }, (_, i) => makeRecord(i));
    records[3] = makeRecord(3, { status: 'dropped' });
    await fs.writeFile(listFile(), JSON.stringify(records));
    const before = await snapshot();

    expect(await store.release(makeRecord(900), PAYLOAD)).toEqual({ outcome: 'store-full' });

    expect(await snapshot()).toEqual(before);
  });

  it('prunes the oldest settled dropped record and its payload when full', async () => {
    const records = Array.from({ length: 500 }, (_, i) => makeRecord(i));
    records[3] = makeRecord(3, { status: 'dropped', settledAtIso: T1, releasedAtIso: T1 });
    records[4] = makeRecord(4, { status: 'dropped', settledAtIso: T1, releasedAtIso: T0 });
    await fs.writeFile(listFile(), JSON.stringify(records));
    await fs.mkdir(path.join(stateDir, 'waiting-starts'));
    await fs.writeFile(payloadFile('wo-4'), PAYLOAD);

    expect((await store.release(makeRecord(900), PAYLOAD)).outcome).toBe('released');

    const ids = (await recordsOnDisk()).map((record) => record.workOrderId);
    expect(ids).toHaveLength(500);
    expect(ids).not.toContain('wo-4');
    expect(ids).toContain('wo-3');
    await expect(fs.stat(payloadFile('wo-4'))).rejects.toThrow();
  });

  it('refuses to mark a start on a dropped record', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.drop('wo-1', RUN, 'stopped', T0);
    const before = await snapshot();

    expect(await store.markStartCalled('wo-1', RUN, T1)).toEqual({ outcome: 'not-waiting' });

    expect(await snapshot()).toEqual(before);
  });

  it('refuses a code or time that the store could not read back', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    const before = await snapshot();
    const invalid = { outcome: 'invalid-input' };

    expect(await store.note('wo-1', RUN, 'x'.repeat(257), T0)).toEqual(invalid);
    expect(await store.drop('wo-1', RUN, '', T0)).toEqual(invalid);
    expect(await store.markStartCalled('wo-1', RUN, 5 as unknown as string)).toEqual(invalid);
    expect(await snapshot()).toEqual(before);
  });

  const nextPayload = JSON.stringify({ workOrderId: 'wo-1', note: 'second' });
  const nextRecord = makeRecord(1, { runId: `run-${ulid(7)}`, payloadSha256: sha(nextPayload) });

  /** A settled drop of `wo-1`: the next release of the order replaces it. */
  async function releaseAndDrop(): Promise<void> {
    await store.release(makeRecord(1), PAYLOAD);
    await store.drop('wo-1', RUN, 'stopped', T0);
  }

  it('writes the payload before the list names it', async () => {
    let seen: string | undefined;
    hooks.beforeListWrite = async () => {
      seen = await fs.readFile(payloadFile('wo-1'), 'utf8');
    };

    expect((await store.release(makeRecord(1), PAYLOAD)).outcome).toBe('released');

    expect(seen).toBe(PAYLOAD);
  });

  it('keeps the old record readable when the list write of a replacement fails', async () => {
    await releaseAndDrop();
    const list = await fs.readFile(listFile(), 'utf8');
    hooks.beforeListWrite = async () => {
      throw new Error('injected');
    };

    expect(await store.release(nextRecord, nextPayload)).toEqual({ outcome: 'unavailable' });

    expect(await fs.readFile(listFile(), 'utf8')).toBe(list);
    expect(await store.readPayload('wo-1')).toEqual({ outcome: 'ok', payload: JSON.parse(PAYLOAD) });
  });

  it('answers success when an old payload cannot be deleted, and deletes it at a later write', async () => {
    await releaseAndDrop();
    const rm = vi.spyOn(fs, 'rm').mockRejectedValue(new Error('injected'));

    expect(await store.release(nextRecord, nextPayload)).toEqual({ outcome: 'replaced', record: nextRecord });
    expect(await recordsOnDisk()).toEqual([nextRecord]);
    expect(await payloadNames()).toEqual([payloadName('wo-1'), payloadName('wo-1', nextPayload)].sort());

    rm.mockRestore();
    await store.release(makeRecord(2), PAYLOAD);
    expect(await payloadNames()).toEqual([payloadName('wo-1', nextPayload), payloadName('wo-2')].sort());
  });

  it('answers removed when the payload cannot be deleted', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    vi.spyOn(fs, 'rm').mockRejectedValue(new Error('injected'));

    expect(await store.remove('wo-1', RUN)).toEqual({ outcome: 'removed', status: 'waiting', reason: null });

    expect(await recordsOnDisk()).toEqual([]);
  });

  it('deletes only unreferenced files that have a payload name', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    const others = ['notes.txt', 'wo-9.request.json', `${payloadName('wo-9')}.1-ab.tmp`];
    for (const name of [...others, payloadName('wo-9')]) {
      await fs.writeFile(path.join(stateDir, 'waiting-starts', name), PAYLOAD);
    }

    await store.release(makeRecord(2), PAYLOAD);

    expect(await payloadNames()).toEqual([...others, payloadName('wo-1'), payloadName('wo-2')].sort());
  });

  it('reads the new payload when a replacement lands between the two reads', async () => {
    await releaseAndDrop();
    hooks.afterNextRead = async () => {
      await store.release(nextRecord, nextPayload);
    };

    expect(await store.readPayload('wo-1')).toEqual({ outcome: 'ok', payload: JSON.parse(nextPayload) });
  });

  it('refuses a second release under another project', async () => {
    await store.release(makeRecord(1), PAYLOAD);
    await store.release(makeRecord(2, { holdCode: 'held-by-operator' }), PAYLOAD);
    const before = await snapshot();

    for (const n of [1, 2]) {
      const other = makeRecord(n, { projectId: 'project-b' });
      expect(await store.release(other, PAYLOAD)).toEqual({ outcome: 'conflict' });
    }

    expect(await snapshot()).toEqual(before);
  });

  it('keeps every record when releases race', async () => {
    // Each release flushes four times while it holds the lock, and the others wait at most ten seconds for it.
    // On a stalled disk the last one rightly answers `unavailable`, so the race must not depend on the disk.
    await leaveOutDiskFlush();

    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => store.release(makeRecord(n), PAYLOAD)));

    expect(results.map((result) => result.outcome)).toEqual(Array(5).fill('released'));
    expect(await recordsOnDisk()).toHaveLength(5);
  });

  it('answers unavailable when the state directory cannot be written', async () => {
    const file = path.join(stateDir, 'plain-file');
    await fs.writeFile(file, '');
    const broken = new WaitingStartStoreAdapter({ stateDir: file });

    expect(await broken.release(makeRecord(1), PAYLOAD)).toEqual({ outcome: 'unavailable' });
  });
});
