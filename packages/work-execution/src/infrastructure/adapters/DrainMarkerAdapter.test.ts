import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isDrainActive, type DrainMarkerRecord } from '../../domain/drain-marker.js';
import { DrainMarkerAdapter } from './DrainMarkerAdapter.adapter.js';
import {
  ReadOnlyStateStoreError,
  StateFileUnreadableError,
  STORE_FILE_MAX_BYTES,
} from './file-store.js';

const NOW = '2026-10-27T10:00:00.000Z';
const OPERATION_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const REQUEST = {
  scope: 'conductor',
  operationId: OPERATION_ID,
  nowIso: NOW,
  reason: 'owner requested drain',
} as const;
const MARKER: DrainMarkerRecord = {
  version: 1,
  scope: 'conductor',
  operationId: OPERATION_ID,
  writtenAtIso: NOW,
  reason: 'owner requested drain',
};

describe.each(['memory', 'file'] as const)('DrainMarkerAdapter (%s)', (mode) => {
  const isFile = mode === 'file';
  let tempDir: string;
  let adapter: DrainMarkerAdapter;

  beforeEach(async () => {
    if (isFile) {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-drain-marker-test-'));
      adapter = new DrainMarkerAdapter({ stateDir: tempDir });
    } else {
      adapter = new DrainMarkerAdapter();
    }
  });

  afterEach(async () => {
    if (isFile) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('a fresh store reads clear with no record and no active drain', async () => {
    const state = await adapter.read();
    expect(state).toEqual({ state: 'clear', record: null });
    expect(isDrainActive(state)).toBe(false);
  });

  it('set writes one marker that reads back as draining and is active', async () => {
    expect(await adapter.set(REQUEST)).toEqual({ outcome: 'changed', record: MARKER });
    const state = await adapter.read();
    expect(state).toEqual({ state: 'draining', record: MARKER });
    expect(isDrainActive(state)).toBe(true);
  });

  it('read and set results are defensive copies of the stored record', async () => {
    const result = await adapter.set(REQUEST);
    expect(result.outcome).toBe('changed');
    if (result.outcome === 'changed') {
      (result.record as { reason: string }).reason = 'mutated result';
    }
    const first = await adapter.read();
    if (first.state !== 'draining') throw new Error('expected draining');
    (first.record as { reason: string }).reason = 'mutated read';
    (first.record as { scope: string }).scope = 'installation';
    expect(await adapter.read()).toEqual({ state: 'draining', record: MARKER });
  });

  it('clear removes a draining marker once and is unchanged when already clear', async () => {
    await adapter.set(REQUEST);
    expect(await adapter.clear()).toEqual({ outcome: 'changed' });
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
    expect(await adapter.clear()).toEqual({ outcome: 'unchanged' });
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it('set after clear writes a new draining marker', async () => {
    await adapter.set(REQUEST);
    await adapter.clear();
    expect(await adapter.set(REQUEST)).toEqual({ outcome: 'changed', record: MARKER });
    expect(await adapter.read()).toEqual({ state: 'draining', record: MARKER });
  });

  it('refuses null and undefined on set without throwing or writing', async () => {
    expect(await adapter.set(null as unknown as typeof REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.set(undefined as unknown as typeof REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it.each([
    ['a wrong primitive number', 42],
    ['a wrong primitive boolean', true],
    ['a wrong primitive string', 'drain'],
    ['a non-iterable symbol', Symbol('drain')],
    ['an array', [REQUEST.scope, REQUEST.operationId, REQUEST.nowIso, REQUEST.reason]],
    ['a sparse array hole', new Array(4)],
    ['an array-like object', { 0: REQUEST.scope, 1: REQUEST.operationId, 2: REQUEST.nowIso, 3: REQUEST.reason, length: 4 }],
    ['an enormous length array-like', { 0: REQUEST.scope, length: Number.MAX_SAFE_INTEGER }],
  ])('refuses %s on set with invalid-request and writes nothing', async (_label, hostile) => {
    expect(await adapter.set(hostile as unknown as typeof REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it('refuses a missing key and an extra key on set', async () => {
    expect(
      await adapter.set({ scope: REQUEST.scope, operationId: REQUEST.operationId, nowIso: REQUEST.nowIso } as unknown as typeof REQUEST),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(
      await adapter.set({ ...REQUEST, extra: 'x' } as unknown as typeof REQUEST),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it('refuses a disallowed own __proto__ key without polluting a prototype', async () => {
    const hostile = JSON.parse(
      `{"scope":"conductor","operationId":"${OPERATION_ID}","nowIso":"${NOW}","reason":"drain","__proto__":{"polluted":true}}`,
    ) as unknown;
    expect(await adapter.set(hostile as typeof REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it.each([
    ['an invalid scope', { ...REQUEST, scope: 'planet' }],
    ['an invalid ULID operationId', { ...REQUEST, operationId: 'not-a-ulid' }],
    ['an operationId with a disallowed Crockford letter', { ...REQUEST, operationId: '01ARZ3NDEKTSV4RRFFQ69G5FAI' }],
    ['a non-zoned nowIso', { ...REQUEST, nowIso: '2026-10-27T10:00:00' }],
    ['a calendar-impossible nowIso', { ...REQUEST, nowIso: '2026-02-31T10:00:00Z' }],
    ['a blank reason', { ...REQUEST, reason: '   ' }],
    ['a reason with a control character', { ...REQUEST, reason: 'drain\u0007now' }],
    ['a wrong primitive scope', { ...REQUEST, scope: 5 }],
  ])('refuses %s on set with invalid-request and writes nothing', async (_label, request) => {
    expect(await adapter.set(request as unknown as typeof REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it('never invokes a throwing getter on any set field', async () => {
    const fields = ['scope', 'operationId', 'nowIso', 'reason'] as const;
    for (const field of fields) {
      let getterCalls = 0;
      const hostile: Record<string, unknown> = { ...REQUEST };
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          getterCalls++;
          throw new Error('getter must never run');
        },
      });
      expect(await adapter.set(hostile as unknown as typeof REQUEST)).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
      expect(getterCalls).toBe(0);
    }
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it('refuses a nested Proxy field on set with invalid-request', async () => {
    let trapCalls = 0;
    const hostile = {
      ...REQUEST,
      scope: new Proxy(
        { name: 'conductor' },
        {
          get() {
            trapCalls++;
            return 'conductor';
          },
        },
      ),
    };
    expect(await adapter.set(hostile as unknown as typeof REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(trapCalls).toBe(0);
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });

  it('refuses a transparent Proxy request on set without running a trap', async () => {
    let trapCalls = 0;
    const target = { ...REQUEST };
    const handler: ProxyHandler<typeof target> = {
      get(obj, property, receiver) {
        trapCalls++;
        return Reflect.get(obj, property, receiver);
      },
      has(obj, property) {
        trapCalls++;
        return Reflect.has(obj, property);
      },
      ownKeys(obj) {
        trapCalls++;
        return Reflect.ownKeys(obj);
      },
      getOwnPropertyDescriptor(obj, property) {
        trapCalls++;
        return Reflect.getOwnPropertyDescriptor(obj, property);
      },
      getPrototypeOf(obj) {
        trapCalls++;
        return Reflect.getPrototypeOf(obj);
      },
      isExtensible(obj) {
        trapCalls++;
        return Reflect.isExtensible(obj);
      },
    };
    const proxy = new Proxy(target, handler);
    expect(await adapter.set(proxy)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(trapCalls).toBe(0);
    expect(await adapter.read()).toEqual({ state: 'clear', record: null });
  });
});

describe('DrainMarkerAdapter file shape, unreadable marker and file names', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-drain-marker-file-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('always writes exactly one record to drain-marker.json; a fresh adapter reads it back', async () => {
    const writer = new DrainMarkerAdapter({ stateDir: tempDir });
    await writer.set(REQUEST);
    const raw = JSON.parse(await fs.readFile(path.join(tempDir, 'drain-marker.json'), 'utf8'));
    expect(Array.isArray(raw)).toBe(true);
    expect(raw).toHaveLength(1);
    expect(raw[0]).toEqual(MARKER);

    const reader = new DrainMarkerAdapter({ stateDir: tempDir });
    expect(await reader.read()).toEqual({ state: 'draining', record: MARKER });
  });

  it('writes an empty list when clearing and reads clear through a fresh adapter', async () => {
    const writer = new DrainMarkerAdapter({ stateDir: tempDir });
    await writer.set(REQUEST);
    expect(await writer.clear()).toEqual({ outcome: 'changed' });
    expect(JSON.parse(await fs.readFile(path.join(tempDir, 'drain-marker.json'), 'utf8'))).toEqual([]);
    expect(await new DrainMarkerAdapter({ stateDir: tempDir }).read()).toEqual({ state: 'clear', record: null });
  });

  it('returns unknown when inspecting the marker fails with a filesystem permission error', async () => {
    const permissionError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const lstat = vi.spyOn(fs, 'lstat').mockRejectedValue(permissionError);
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });

    try {
      const state = await adapter.read();
      expect(state).toEqual({ state: 'unknown' });
      expect(isDrainActive(state)).toBe(true);
    } finally {
      lstat.mockRestore();
    }
  });

  it('unreadable marker reads as unknown and refuses clear', async () => {
    const garbage = '{ not json';
    const file = path.join(tempDir, 'drain-marker.json');
    await fs.writeFile(file, garbage, 'utf8');
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });

    const state = await adapter.read();
    expect(state).toEqual({ state: 'unknown' });
    expect(isDrainActive(state)).toBe(true);

    const quarantineDir = path.join(tempDir, 'quarantine');
    const entries = await fs.readdir(quarantineDir);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    for (const entry of entries) {
      expect(await fs.readFile(path.join(quarantineDir, entry), 'utf8')).toBe(garbage);
    }

    expect(await adapter.clear()).toEqual({ outcome: 'refused', reason: 'marker-unreadable' });
    expect(await adapter.read()).toEqual({ state: 'unknown' });
  });

  it('set over an unreadable marker quarantines its bytes and replaces it with a draining record', async () => {
    const garbage = '{"version":2}';
    const file = path.join(tempDir, 'drain-marker.json');
    await fs.writeFile(file, garbage, 'utf8');
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });

    expect(await adapter.set(REQUEST)).toEqual({ outcome: 'changed', record: MARKER });
    expect(await adapter.read()).toEqual({ state: 'draining', record: MARKER });
    const entries = await fs.readdir(path.join(tempDir, 'quarantine'));
    expect(entries.length).toBeGreaterThanOrEqual(1);
    for (const entry of entries) {
      expect(await fs.readFile(path.join(tempDir, 'quarantine', entry), 'utf8')).toBe(garbage);
    }
  });

  it.each([
    ['corrupt JSON', '{ not json'],
    ['a non-array object root', '{}'],
    ['a non-array string root', '"str"'],
    ['a wrong version record', `[{"version":2,"scope":"conductor","operationId":"${OPERATION_ID}","writtenAtIso":"${NOW}","reason":"drain"}]`],
    ['a malformed record missing a key', `[{"version":1,"scope":"conductor","operationId":"${OPERATION_ID}","writtenAtIso":"${NOW}"}]`],
    ['a malformed record with an extra key', `[{"version":1,"scope":"conductor","operationId":"${OPERATION_ID}","writtenAtIso":"${NOW}","reason":"drain","extra":1}]`],
    ['a malformed record with an invalid scope', `[{"version":1,"scope":"planet","operationId":"${OPERATION_ID}","writtenAtIso":"${NOW}","reason":"drain"}]`],
    ['a malformed record with an invalid operationId', `[{"version":1,"scope":"conductor","operationId":"bad","writtenAtIso":"${NOW}","reason":"drain"}]`],
    ['a malformed record with an impossible timestamp', `[{"version":1,"scope":"conductor","operationId":"${OPERATION_ID}","writtenAtIso":"2026-02-31T10:00:00Z","reason":"drain"}]`],
    ['a malformed record with a blank reason', `[{"version":1,"scope":"conductor","operationId":"${OPERATION_ID}","writtenAtIso":"${NOW}","reason":"  "}]`],
  ])('treats %s as an unreadable marker: read is unknown and clear refuses', async (_label, payload) => {
    await fs.writeFile(path.join(tempDir, 'drain-marker.json'), payload, 'utf8');
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });
    const state = await adapter.read();
    expect(state).toEqual({ state: 'unknown' });
    expect(isDrainActive(state)).toBe(true);
    expect(await adapter.clear()).toEqual({ outcome: 'refused', reason: 'marker-unreadable' });
  });

  it('treats records for multiple scopes as an unreadable marker instead of returning only the last record', async () => {
    const payload = JSON.stringify([
      MARKER,
      { ...MARKER, scope: 'installation', reason: 'installation drain' },
    ]);
    const file = path.join(tempDir, 'drain-marker.json');
    await fs.writeFile(file, payload, 'utf8');
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });

    const state = await adapter.read();
    expect(state).toEqual({ state: 'unknown' });
    expect(isDrainActive(state)).toBe(true);
    expect(await adapter.clear()).toEqual({ outcome: 'refused', reason: 'marker-unreadable' });

    const quarantineDir = path.join(tempDir, 'quarantine');
    const entries = await fs.readdir(quarantineDir);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    for (const entry of entries) {
      expect(await fs.readFile(path.join(quarantineDir, entry), 'utf8')).toBe(payload);
    }
  });

  it('an oversized marker reads as unknown without being read whole and refuses clear', async () => {
    const file = path.join(tempDir, 'drain-marker.json');
    const oversized = Buffer.alloc(STORE_FILE_MAX_BYTES + 1, 0x20);
    await fs.writeFile(file, oversized);
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });

    const state = await adapter.read();
    expect(state).toEqual({ state: 'unknown' });
    expect(isDrainActive(state)).toBe(true);
    expect(await adapter.clear()).toEqual({ outcome: 'refused', reason: 'marker-unreadable' });
    expect((await fs.stat(file)).size).toBe(STORE_FILE_MAX_BYTES + 1);
    await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toThrow();
  });

  it('set refuses to replace an oversized marker when no quarantine copy exists', async () => {
    const file = path.join(tempDir, 'drain-marker.json');
    const oversized = Buffer.alloc(STORE_FILE_MAX_BYTES + 1, 0x20);
    await fs.writeFile(file, oversized);
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });

    await expect(adapter.set(REQUEST)).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(Buffer.compare(await fs.readFile(file), oversized)).toBe(0);
    expect(await adapter.read()).toEqual({ state: 'unknown' });
    await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toThrow();
  });

  it('read-only mode leaves unreadable marker untouched and refuses set', async () => {
    const garbage = '{ not json';
    const file = path.join(tempDir, 'drain-marker.json');
    await fs.writeFile(file, garbage, 'utf8');
    const before = await fs.stat(file);
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir, readOnly: true });

    expect(await adapter.read()).toEqual({ state: 'unknown' });
    expect(isDrainActive(await adapter.read())).toBe(true);
    await expect(adapter.set(REQUEST)).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
    await expect(adapter.clear()).rejects.toBeInstanceOf(ReadOnlyStateStoreError);

    expect(await fs.readFile(file, 'utf8')).toBe(garbage);
    const after = await fs.stat(file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toThrow();
  });

  it.each(['symlink', 'directory'] as const)(
    'read-only mode treats a %s marker as unreadable, leaves it untouched and refuses set',
    async (kind) => {
      const file = path.join(tempDir, 'drain-marker.json');
      let target = '';
      if (kind === 'symlink') {
        target = path.join(tempDir, 'marker-target.json');
        await fs.writeFile(target, JSON.stringify([MARKER]), 'utf8');
        await fs.symlink(target, file);
      } else {
        await fs.mkdir(file);
      }
      const adapter = new DrainMarkerAdapter({ stateDir: tempDir, readOnly: true });

      expect(await adapter.read()).toEqual({ state: 'unknown' });
      await expect(adapter.set(REQUEST)).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
      await expect(adapter.clear()).rejects.toBeInstanceOf(ReadOnlyStateStoreError);

      const info = await fs.lstat(file);
      if (kind === 'symlink') {
        expect(info.isSymbolicLink()).toBe(true);
        expect(await fs.readFile(target, 'utf8')).toBe(JSON.stringify([MARKER]));
      } else {
        expect(info.isDirectory()).toBe(true);
      }
      await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toThrow();
    },
  );

  it('read-only mode reads a readable marker and refuses every mutation without writing', async () => {
    const writer = new DrainMarkerAdapter({ stateDir: tempDir });
    await writer.set(REQUEST);
    const file = path.join(tempDir, 'drain-marker.json');
    const bytesBefore = await fs.readFile(file, 'utf8');
    const reader = new DrainMarkerAdapter({ stateDir: tempDir, readOnly: true });

    expect(await reader.read()).toEqual({ state: 'draining', record: MARKER });
    await expect(reader.set(REQUEST)).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
    await expect(reader.clear()).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
    expect(await fs.readFile(file, 'utf8')).toBe(bytesBefore);
  });

  it('refuses file names that collide with another store or are unsafe at construction', () => {
    for (const fileName of [
      'lifecycle-operations.json',
      'conductor-halt.json',
      'killall-halt.json',
      'killall-train-pause.json',
      'lane-runs.json',
      'brief-reads.json',
      'lane-declarations.json',
      'pull-request-links.json',
      'link-conflicts.json',
      'seat-tickets.json',
      'work-orders.json',
      'journal.json',
      'run-journal.json.tail',
      'ticks.lock',
      'land-adoptions',
      'quarantine',
    ]) {
      expect(() => new DrainMarkerAdapter({ stateDir: tempDir, fileName })).toThrow(
        /collides with another store/,
      );
    }
    expect(() => new DrainMarkerAdapter({ stateDir: tempDir, fileName: '../x' })).toThrow(
      /unsafe state file name/,
    );
    expect(() => new DrainMarkerAdapter({ stateDir: tempDir, fileName: '.' })).toThrow(
      /unsafe state file name/,
    );
    expect(() => new DrainMarkerAdapter({ stateDir: tempDir, fileName: 'a/b' })).toThrow(
      /unsafe state file name/,
    );
  });

  it.each(['lane-runs.json.lock', 'seat-tickets.json.lock', 'anything.lock'])(
    'refuses the %s lock file name without touching or quarantining its file',
    async (fileName) => {
      const lockFile = path.join(tempDir, fileName);
      const contents = '{"pid":1}';
      await fs.writeFile(lockFile, contents, 'utf8');
      const before = await fs.stat(lockFile);

      expect(() => new DrainMarkerAdapter({ stateDir: tempDir, fileName })).toThrow(
        /collides with another store/,
      );

      expect(await fs.readFile(lockFile, 'utf8')).toBe(contents);
      const after = await fs.stat(lockFile);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toThrow();
    },
  );

  it('refuses the brief-reads.json store name without touching or quarantining its file', async () => {
    const otherStore = path.join(tempDir, 'brief-reads.json');
    const contents = '{"version":1,"brief":"not a drain marker"}';
    await fs.writeFile(otherStore, contents, 'utf8');
    const before = await fs.stat(otherStore);

    expect(() => new DrainMarkerAdapter({ stateDir: tempDir, fileName: 'brief-reads.json' })).toThrow(
      /collides with another store/,
    );

    expect(await fs.readFile(otherStore, 'utf8')).toBe(contents);
    const after = await fs.stat(otherStore);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toThrow();
  });

  it('uses a configured safe fileName and treats a blank stateDir as memory mode', async () => {
    const custom = new DrainMarkerAdapter({ stateDir: tempDir, fileName: 'custom-marker.json' });
    await custom.set(REQUEST);
    expect(JSON.parse(await fs.readFile(path.join(tempDir, 'custom-marker.json'), 'utf8'))).toEqual([MARKER]);

    const memory = new DrainMarkerAdapter({ stateDir: '   ' });
    await memory.set(REQUEST);
    expect(await memory.read()).toEqual({ state: 'draining', record: MARKER });
  });

  it('a set over a directory marker fails rather than reporting success', async () => {
    const file = path.join(tempDir, 'drain-marker.json');
    await fs.mkdir(file);
    const adapter = new DrainMarkerAdapter({ stateDir: tempDir });
    await expect(adapter.set(REQUEST)).rejects.toThrow();
  });
});
