import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_LIFECYCLE_OPERATIONS,
  type LifecycleOperationRecord,
} from '../../domain/lifecycle-operation.js';
import { STORE_FILE_MAX_BYTES } from './file-store.js';
import {
  LIFECYCLE_OPERATIONS_FILE,
  LifecycleOperationRepositoryAdapter,
} from './LifecycleOperationRepositoryAdapter.adapter.js';

const domainReaderCalls = vi.hoisted(() => ({ count: 0 }));

// Keep the real validator, but count its calls so the record-budget test can
// prove that records beyond the budget are not handed to it.
vi.mock('../../domain/lifecycle-operation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../domain/lifecycle-operation.js')>();
  return {
    ...actual,
    readLifecycleOperationRecord: (
      ...args: Parameters<typeof actual.readLifecycleOperationRecord>
    ) => {
      domainReaderCalls.count += 1;
      return actual.readLifecycleOperationRecord(...args);
    },
  };
});

beforeEach(() => {
  domainReaderCalls.count = 0;
});

const ID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ID_B = '01ARZ3NDEKTSV4RRFFQ69G5FAB';
const AT = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:00:01.000Z';

function makeRecord(operationId: string = ID_A): LifecycleOperationRecord {
  return {
    version: 1,
    operationId,
    kind: 'drain',
    scope: 'train',
    reason: 'scheduled drain',
    startedAtIso: AT,
    steps: [{ name: 'pause', intentAtIso: LATER, result: { outcome: 'ok', recordedAtIso: LATER } }],
    status: 'started',
  };
}

/** A distinct, valid 26-character Crockford ULID for the budget test. */
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function idAt(n: number): string {
  let tail = '';
  let value = n;
  for (let position = 0; position < 25; position += 1) {
    tail = ULID_ALPHABET[value % ULID_ALPHABET.length] + tail;
    value = Math.floor(value / ULID_ALPHABET.length);
  }
  return `0${tail}`;
}

/** Test-only view used to mutate records that the port declares readonly. */
type EditableRecord = {
  reason: string;
  steps: { name: string; intentAtIso: string; result?: { outcome: string; recordedAtIso: string } }[];
};
const editable = (record: LifecycleOperationRecord): EditableRecord => record as unknown as EditableRecord;

describe('LifecycleOperationRepositoryAdapter (memory mode)', () => {
  let adapter: LifecycleOperationRepositoryAdapter;

  beforeEach(() => {
    adapter = new LifecycleOperationRepositoryAdapter();
  });

  it('a fresh store lists no operations and a lookup is missing', async () => {
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [] });
    expect(await adapter.get(ID_A)).toEqual({ status: 'missing' });
  });

  it('create persists a validated record and list and get return it', async () => {
    expect(await adapter.create(makeRecord())).toEqual({ outcome: 'created', operation: makeRecord() });
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [makeRecord()] });
    expect(await adapter.get(ID_A)).toEqual({ status: 'found', operation: makeRecord() });
  });

  it('save replaces the record with the same operation id', async () => {
    await adapter.create(makeRecord());
    const updated = { ...makeRecord(), reason: 'updated drain' };
    expect(await adapter.save(updated)).toEqual({ outcome: 'saved', operation: updated });
    const listed = await adapter.list();
    expect(listed.status === 'ok' && listed.operations).toEqual([updated]);
    expect(await adapter.get(ID_A)).toEqual({ status: 'found', operation: updated });
  });

  it('refuses a create of an operation id that is already stored', async () => {
    await adapter.create(makeRecord());
    expect(await adapter.create(makeRecord())).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [makeRecord()] });
  });

  it('memory mode clones records on write and read so caller mutations do not alter stored state', async () => {
    const input = makeRecord();
    const written = await adapter.create(input);
    if (written.outcome === 'refused') {
      throw new Error('expected a created record');
    }

    // Mutating the caller's input after create changes nothing stored.
    const inputEditable = editable(input);
    inputEditable.reason = 'mutated input';
    inputEditable.steps[0].name = 'mutated-step';
    inputEditable.steps[0].result!.outcome = 'failed';
    inputEditable.steps.push({ name: 'injected', intentAtIso: LATER });
    expect(await adapter.get(ID_A)).toEqual({ status: 'found', operation: makeRecord() });

    // Mutating the record returned by create changes nothing stored either.
    const writtenEditable = editable(written.operation);
    writtenEditable.reason = 'mutated result';
    writtenEditable.steps[0].result!.outcome = 'failed';
    writtenEditable.steps.pop();
    expect(await adapter.get(ID_A)).toEqual({ status: 'found', operation: makeRecord() });

    // list() returns a fresh array of fresh records, not the backing array.
    const listed = await adapter.list();
    if (listed.status !== 'ok') {
      throw new Error('expected a readable store');
    }
    const listedEditable = listed.operations as unknown as EditableRecord[];
    listedEditable.push(makeRecord(ID_B) as unknown as EditableRecord);
    listedEditable[0].reason = 'mutated list';
    listedEditable[0].steps[0].result!.outcome = 'failed';
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [makeRecord()] });

    // get() returns a fresh record too.
    const got = await adapter.get(ID_A);
    if (got.status !== 'found') {
      throw new Error('expected a found record');
    }
    const gotEditable = editable(got.operation);
    gotEditable.reason = 'mutated get';
    gotEditable.steps[0].result!.outcome = 'failed';
    expect(await adapter.get(ID_A)).toEqual({ status: 'found', operation: makeRecord() });

    // The same isolation holds for save, on both the input and the result.
    const saveInput = makeRecord(ID_B);
    const saved = await adapter.save(saveInput);
    if (saved.outcome === 'refused') {
      throw new Error('expected a saved record');
    }
    editable(saveInput).reason = 'mutated save input';
    editable(saved.operation).steps[0].name = 'mutated save result';
    expect(await adapter.get(ID_B)).toEqual({ status: 'found', operation: makeRecord(ID_B) });
  });

  it('refuses create past MAX_LIFECYCLE_OPERATIONS', async () => {
    for (let index = 0; index < MAX_LIFECYCLE_OPERATIONS; index += 1) {
      expect(await adapter.create(makeRecord(idAt(index)))).toEqual({
        outcome: 'created',
        operation: makeRecord(idAt(index)),
      });
    }
    const listed = await adapter.list();
    expect(listed.status === 'ok' && listed.operations.length).toBe(MAX_LIFECYCLE_OPERATIONS);
    expect(await adapter.create(makeRecord(idAt(MAX_LIFECYCLE_OPERATIONS)))).toEqual({
      outcome: 'refused',
      reason: 'store-budget-exceeded',
    });
  });

  it('refuses a transparent Proxy record on create and save without running a trap', async () => {
    let traps = 0;
    const proxy = new Proxy(makeRecord(), {
      get(target, property, receiver) {
        traps += 1;
        return Reflect.get(target, property, receiver);
      },
      ownKeys(target) {
        traps += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, property) {
        traps += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    expect(await adapter.create(proxy)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.save(proxy)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(traps).toBe(0);
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [] });
  });

  it('never invokes a throwing getter on a record field', async () => {
    let getterCalls = 0;
    const input = { ...makeRecord() };
    Object.defineProperty(input, 'operationId', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('the getter must never run');
      },
    });
    expect(await adapter.create(input as unknown as LifecycleOperationRecord)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(getterCalls).toBe(0);
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [] });
  });

  it('refuses a Proxy step element without running a trap', async () => {
    let traps = 0;
    const step = new Proxy(
      { name: 'pause', intentAtIso: LATER, result: { outcome: 'ok', recordedAtIso: LATER } },
      {
        get(target, property, receiver) {
          traps += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const input = { ...makeRecord(), steps: [step] };
    expect(await adapter.create(input as unknown as LifecycleOperationRecord)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(traps).toBe(0);
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [] });
  });

  const hostile: readonly (readonly [string, unknown])[] = [
    ['null', null],
    ['undefined', undefined],
    ['a string primitive', 'drain'],
    ['a number primitive', 5],
    ['a symbol primitive', Symbol('operation')],
    ['an array-like object', { 0: 'a', length: 1 }],
    [
      'a sparse array',
      (() => {
        const array: unknown[] = new Array(2);
        array[0] = makeRecord();
        return array;
      })(),
    ],
    ['a wrong version', { ...makeRecord(), version: 2 }],
    ['an invalid operation id', { ...makeRecord(), operationId: 'bad' }],
    ['an unknown kind', { ...makeRecord(), kind: 'pause' }],
    ['an invalid scope', { ...makeRecord(), scope: 'other' }],
    ['an unzoned timestamp', { ...makeRecord(), startedAtIso: '2026-10-27T10:00:00' }],
    ['a calendar-impossible timestamp', { ...makeRecord(), startedAtIso: '2026-02-31T10:00:00Z' }],
    ['a blank reason', { ...makeRecord(), reason: '' }],
    ['a control-char reason', { ...makeRecord(), reason: 'bad\nreason' }],
    ['an extra key', { ...makeRecord(), extra: 'x' }],
    [
      'a missing key',
      (() => {
        const candidate = { ...makeRecord() } as Record<string, unknown>;
        delete candidate.status;
        return candidate;
      })(),
    ],
    [
      'a duplicate step name',
      {
        ...makeRecord(),
        steps: [
          { name: 'pause', intentAtIso: LATER },
          { name: 'pause', intentAtIso: LATER },
        ],
      },
    ],
    ['an enormous steps array', { ...makeRecord(), steps: new Array(2000) }],
    [
      'a completed record with a pending step',
      { ...makeRecord(), status: 'completed', steps: [{ name: 'pause', intentAtIso: LATER }] },
    ],
    [
      'a prototype-polluting key',
      Object.defineProperty({ ...makeRecord() }, '__proto__', {
        value: 'polluted',
        enumerable: true,
        writable: true,
        configurable: true,
      }),
    ],
  ];

  it.each(hostile)('refuses %s with invalid-request and never throws', async (_label, input) => {
    const candidate = input as LifecycleOperationRecord;
    expect(await adapter.create(candidate)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.save(candidate)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.list()).toEqual({ status: 'ok', operations: [] });
  });

  it('a malformed get key is a missing record and never touches a Proxy trap', async () => {
    let traps = 0;
    const key = new Proxy(
      {},
      {
        get(target, property, receiver) {
          traps += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    ) as unknown as string;
    expect(await adapter.get(key)).toEqual({ status: 'missing' });
    expect(traps).toBe(0);
    expect(await adapter.get('bad')).toEqual({ status: 'missing' });
  });
});

describe('LifecycleOperationRepositoryAdapter (file mode)', () => {
  let tempDir: string;
  let adapter: LifecycleOperationRepositoryAdapter;
  let file: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lifecycle-operations-test-'));
    file = path.join(tempDir, LIFECYCLE_OPERATIONS_FILE);
    adapter = new LifecycleOperationRepositoryAdapter({ stateDir: tempDir });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('persists to lifecycle-operations.json and a second adapter reloads the record', async () => {
    expect(await adapter.create(makeRecord())).toEqual({ outcome: 'created', operation: makeRecord() });
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    expect(raw).toEqual([makeRecord()]);

    const reader = new LifecycleOperationRepositoryAdapter({ stateDir: tempDir });
    expect(await reader.list()).toEqual({ status: 'ok', operations: [makeRecord()] });
    expect(await reader.get(ID_A)).toEqual({ status: 'found', operation: makeRecord() });
    expect(await reader.get(ID_B)).toEqual({ status: 'missing' });
  });

  it('save writes the replacement under the same operation id', async () => {
    await adapter.create(makeRecord());
    const updated = { ...makeRecord(), reason: 'updated drain' };
    expect(await adapter.save(updated)).toEqual({ outcome: 'saved', operation: updated });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual([updated]);
  });

  it('an atomic write I/O failure refuses create and save without exposing filesystem details', async () => {
    const noSpace = Object.assign(new Error(`no space at ${file}`), { code: 'ENOSPC' });
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValue(noSpace);
    try {
      expect(await adapter.create(makeRecord())).toEqual({
        outcome: 'refused',
        reason: 'store-unavailable',
      });
      expect(await adapter.save(makeRecord())).toEqual({
        outcome: 'refused',
        reason: 'store-unavailable',
      });
      expect(renameSpy).toHaveBeenCalledTimes(2);
      await expect(fs.readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('unreadable store reads as unknown and refuses writes', async () => {
    const garbage = '{ not json';
    await fs.writeFile(file, garbage, 'utf8');

    expect(await adapter.list()).toEqual({ status: 'unknown' });
    expect(await adapter.get(ID_A)).toEqual({ status: 'unknown' });
    expect(await adapter.create(makeRecord())).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    expect(await adapter.save(makeRecord())).toEqual({ outcome: 'refused', reason: 'store-unreadable' });

    // The original bytes are kept intact; a quarantine copy preserves them.
    expect(await fs.readFile(file, 'utf8')).toBe(garbage);
    const quarantine = path.join(tempDir, 'quarantine');
    const copies = await fs.readdir(quarantine);
    expect(copies.length).toBeGreaterThanOrEqual(1);
    for (const copy of copies) {
      expect(await fs.readFile(path.join(quarantine, copy), 'utf8')).toBe(garbage);
    }
  });

  it.each(['{}', '"str"'])('a non-array JSON root (%s) reads as unknown', async (bytes) => {
    await fs.writeFile(file, bytes, 'utf8');
    expect(await adapter.list()).toEqual({ status: 'unknown' });
    expect(await adapter.get(ID_A)).toEqual({ status: 'unknown' });
    expect(await adapter.create(makeRecord())).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
  });

  it('a malformed record on disk makes the store unreadable', async () => {
    await fs.writeFile(file, JSON.stringify([{ ...makeRecord(), operationId: 'bad' }]), 'utf8');
    expect(await adapter.list()).toEqual({ status: 'unknown' });
    expect(await adapter.get(ID_A)).toEqual({ status: 'unknown' });
  });

  it('duplicate operation ids on disk make the store unreadable', async () => {
    await fs.writeFile(file, JSON.stringify([makeRecord(), makeRecord()]), 'utf8');
    expect(await adapter.list()).toEqual({ status: 'unknown' });
  });

  it('an I/O read failure makes list and get unknown without exposing filesystem details', async () => {
    await fs.writeFile(file, JSON.stringify([makeRecord()]), 'utf8');
    const denied = Object.assign(new Error(`denied ${file}`), { code: 'EACCES' });
    const openSpy = vi.spyOn(fs, 'open').mockRejectedValue(denied);
    try {
      expect(await adapter.list()).toEqual({ status: 'unknown' });
      expect(await adapter.get(ID_A)).toEqual({ status: 'unknown' });
      expect(openSpy).toHaveBeenCalledTimes(2);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('refuses an oversized store without reading or quarantining its bytes', async () => {
    await fs.writeFile(file, '', 'utf8');
    await fs.truncate(file, STORE_FILE_MAX_BYTES + 1);
    const readFileSpy = vi.spyOn(fs, 'readFile');
    try {
      expect(await adapter.list()).toEqual({ status: 'unknown' });
      expect(await adapter.get(ID_A)).toEqual({ status: 'unknown' });
      expect(await adapter.create(makeRecord())).toEqual({
        outcome: 'refused',
        reason: 'store-unreadable',
      });
      expect(readFileSpy).not.toHaveBeenCalledWith(file);
      await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      readFileSpy.mockRestore();
    }
  });

  it('stops validating records at the 1000-operation limit', async () => {
    const records = Array.from({ length: MAX_LIFECYCLE_OPERATIONS + 1 }, (_, index) =>
      makeRecord(idAt(index)),
    );
    await fs.writeFile(file, JSON.stringify(records), 'utf8');

    expect(await adapter.list()).toEqual({ status: 'unknown' });
    expect(domainReaderCalls.count).toBe(MAX_LIFECYCLE_OPERATIONS);
  });

  it('read-only mode reads stores but refuses writes and never quarantines', async () => {
    await fs.writeFile(file, JSON.stringify([makeRecord()]), 'utf8');
    const readOnly = new LifecycleOperationRepositoryAdapter({ stateDir: tempDir, readOnly: true });
    expect(await readOnly.list()).toEqual({ status: 'ok', operations: [makeRecord()] });
    expect(await readOnly.get(ID_A)).toEqual({ status: 'found', operation: makeRecord() });
    expect(await readOnly.create(makeRecord(ID_B))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await readOnly.save(makeRecord(ID_B))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await fs.readFile(file, 'utf8')).toBe(JSON.stringify([makeRecord()]));

    await fs.writeFile(file, '{ bad', 'utf8');
    expect(await readOnly.list()).toEqual({ status: 'unknown' });
    expect(await readOnly.get(ID_A)).toEqual({ status: 'unknown' });
    await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lock timeout refuses with store-unavailable and does not expose the lock path', async () => {
    const lockFile = `${file}.lock`;
    const host = os.hostname().replace(/[^A-Za-z0-9.]/g, '_').slice(0, 64) || 'host';
    let bootId: string;
    try {
      bootId = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    } catch {
      bootId = 'test-boot-id';
    }
    // A lock held by a live process on this host is never taken over.
    await fs.writeFile(
      lockFile,
      JSON.stringify({ pid: process.pid, host, bootId, time: Date.now() }),
      'utf8',
    );
    const contended = new LifecycleOperationRepositoryAdapter({ stateDir: tempDir, lockTimeoutMs: 80 });
    expect(await contended.create(makeRecord())).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    expect(await contended.save(makeRecord())).toEqual({
      outcome: 'refused',
      reason: 'store-unavailable',
    });
    await expect(fs.readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses every root-level store filename that would otherwise target another store', () => {
    for (const name of [
      'brief-reads.json',
      'lane-declarations.json',
      'pull-request-links.json',
      'link-conflicts.json',
    ]) {
      expect(
        () => new LifecycleOperationRepositoryAdapter({ stateDir: tempDir, fileName: name }),
        name,
      ).toThrow(/collides with another store/);
      expect(
        () => new LifecycleOperationRepositoryAdapter({ stateDir: tempDir, fileName: `${name}.lock` }),
        name,
      ).toThrow(/collides with another store/);
    }
  });

  it('refuses file names that collide with another store or its lock at construction', () => {
    expect(
      () => new LifecycleOperationRepositoryAdapter({ stateDir: tempDir, fileName: 'conductor-halt.json' }),
    ).toThrow(/collides with another store/);
    for (const name of [
      'seat-tickets.json',
      'seat-observations.json',
      'lane-plans.json',
      'telemetry-dispositions.json',
      'conductor-passes.json',
      'merge-queue.json',
      'merge-records.json',
      'start-incomplete.json',
      'cutover.json',
      'cutover-journal.json',
      'cutover-shadow.json',
      'relaunch-plans.json',
      'killall-drill.json',
      'drain-marker.json',
      'killall-halt.json',
      'killall-train-pause.json',
      'held-work-orders.json',
      'assessments.json',
      'work-orders.json.lock',
      'seat-tickets.json.lock',
      'lifecycle-operations.json.lock',
      'run-journal.json.tail',
      '../x',
      '.',
      '..',
    ]) {
      expect(
        () => new LifecycleOperationRepositoryAdapter({ stateDir: tempDir, fileName: name }),
        name,
      ).toThrow();
    }
    for (const name of ['lifecycle-operations-alt.json', 'custom.json']) {
      expect(
        () => new LifecycleOperationRepositoryAdapter({ stateDir: tempDir, fileName: name }),
      ).not.toThrow();
    }
  });
});
