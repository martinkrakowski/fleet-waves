import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ForgeObservation,
  FORGE_OBSERVATION_SCHEMA_VERSION,
  type ForgeObservationRecord,
} from '../../domain/entities/ForgeObservation.js';
import type { ChangeSignal, ChangeSignalPort } from '../../application/ports/out/ChangeSignalPort.out-port.js';
import {
  ForgeObservationStoreError,
  type ForgeObservationSaveRequest,
  type ForgeObservationStoreErrorReason,
} from '../../application/ports/out/ForgeObservationRepositoryPort.out-port.js';
import {
  ForgeObservationRepositoryAdapter,
  FORGE_OBSERVATION_STORE_VERSION_POLICY,
} from './ForgeObservationRepositoryAdapter.adapter.js';
import { FileLockTimeoutError, STORE_FILE_MAX_BYTES } from './file-store.js';

const READ_AT_1 = '2026-12-01T10:00:00.000Z';
const READ_AT_2 = '2026-12-01T11:00:00.000Z';
const READ_AT_3 = '2026-12-01T12:00:00.000Z';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

class RecordingChangeSignalPort implements ChangeSignalPort {
  readonly signals: ChangeSignal[] = [];

  emit(signal: ChangeSignal): void {
    this.signals.push(signal);
  }
}

function record(overrides: Partial<ForgeObservationRecord> = {}): ForgeObservationRecord {
  return {
    schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
    projectId: 'fleet-v2',
    repository: 'acme/app',
    readAtIso: READ_AT_1,
    outcome: 'read',
    pullRequests: [
      {
        number: 7,
        state: 'open',
        headSha: HEAD_A,
        headRef: 'feature/one',
        baseRef: 'main',
        title: 'One',
        mergedAtIso: null,
        closedAtIso: null,
        ciState: 'passed',
      },
    ],
    ...overrides,
  };
}

function observation(overrides: Partial<ForgeObservationRecord> = {}): ForgeObservation {
  const created = ForgeObservation.create(record(overrides), types.isProxy);
  if (!created.success) {
    throw created.error;
  }
  return created.value;
}

function asRequest(value: unknown): ForgeObservationSaveRequest {
  return value as ForgeObservationSaveRequest;
}

/**
 * The port's typed store failure: one named error with a fixed reason. The
 * message carries neither a store path nor store content.
 */
async function storeErrorOf(
  operation: Promise<unknown>,
  reason: ForgeObservationStoreErrorReason,
  storePath: string,
): Promise<ForgeObservationStoreError> {
  let caught: unknown;
  try {
    await operation;
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeObservationStoreError);
  const error = caught as ForgeObservationStoreError;
  expect(error.reason).toBe(reason);
  expect(error.message).not.toContain(storePath);
  expect(error.message).not.toContain('forge-observations.json');
  return error;
}

/** A caller writing into a record it received: a frozen record refuses the write. */
function mutateObservation(record: ForgeObservationRecord): void {
  Reflect.set(record, 'readAtIso', READ_AT_3);
  const entry = record.pullRequests[0];
  if (entry !== undefined) {
    Reflect.set(entry, 'headSha', HEAD_B);
  }
}

describe('ForgeObservationRepositoryAdapter', () => {
  let tempDir: string;
  let target: string;
  let lockPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-forge-observation-test-'));
    target = path.join(tempDir, 'forge-observations.json');
    lockPath = `${target}.lock`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  async function readBytes(): Promise<string> {
    return fs.readFile(target, 'utf8');
  }

  async function diskEntries(): Promise<Array<Record<string, unknown>>> {
    return JSON.parse(await readBytes()) as Array<Record<string, unknown>>;
  }

  /** A corrupt store is the port's typed error and never moves the file when read-only. */
  async function expectCorruptDiskRefusal(bytes: string | Buffer): Promise<void> {
    const writableDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-observation-corrupt-'));
    const readOnlyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-observation-readonly-'));
    try {
      const writableTarget = path.join(writableDir, 'forge-observations.json');
      await fs.writeFile(writableTarget, bytes);
      const writable = new ForgeObservationRepositoryAdapter({ stateDir: writableDir });
      await storeErrorOf(writable.listObservations(), 'unreadable', writableTarget);
      await storeErrorOf(writable.findObservation('fleet-v2', 'acme/app'), 'unreadable', writableTarget);

      const readOnlyTarget = path.join(readOnlyDir, 'forge-observations.json');
      await fs.writeFile(readOnlyTarget, bytes);
      const readOnly = new ForgeObservationRepositoryAdapter({ stateDir: readOnlyDir, readOnly: true });
      await storeErrorOf(readOnly.listObservations(), 'unreadable', readOnlyTarget);
      await storeErrorOf(readOnly.findObservation('fleet-v2', 'acme/app'), 'unreadable', readOnlyTarget);
      expect(await readOnly.saveObservation({ observation: observation() })).toEqual({
        outcome: 'refused',
        code: 'read-only',
      });
      const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
      expect(hash(await fs.readFile(readOnlyTarget))).toBe(hash(bytes));
      expect(await fs.readdir(readOnlyDir)).toEqual(['forge-observations.json']);
    } finally {
      await fs.rm(writableDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(readOnlyDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  it('stores one observation per project and repository and signals each written save', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });

    const first = observation();
    const second = observation({ repository: 'acme/other' });
    const third = observation({ projectId: 'other-project', repository: 'acme/app' });
    expect(await store.saveObservation({ observation: first })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    expect(await store.saveObservation({ observation: second })).toEqual({
      outcome: 'saved',
      observation: second.toRecord(),
    });
    expect(await store.saveObservation({ observation: third })).toEqual({
      outcome: 'saved',
      observation: third.toRecord(),
    });
    expect(port.signals.map((sig) => ({ kind: sig.kind, id: sig.id }))).toEqual([
      { kind: 'forge-observation', id: 'fleet-v2:acme/app' },
      { kind: 'forge-observation', id: 'fleet-v2:acme/other' },
      { kind: 'forge-observation', id: 'other-project:acme/app' },
    ]);
    for (const sig of port.signals) {
      expect(sig.stateFile).toBe(path.resolve(target));
      expect(sig.written).not.toBeNull();
    }
    expect(port.signals[0]!.before).toBeNull();
    expect(port.signals.slice(1).every((sig) => sig.before !== null)).toBe(true);

    // A newer observation for the same key replaces only that key.
    const newer = observation({ readAtIso: READ_AT_2 });
    expect(await store.saveObservation({ observation: newer })).toEqual({
      outcome: 'saved',
      observation: newer.toRecord(),
    });
    expect(port.signals).toHaveLength(4);
    expect(port.signals[3]!.id).toBe('fleet-v2:acme/app');
    expect(port.signals[3]!.before).not.toBeNull();

    const fresh = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    expect(await fresh.findObservation('fleet-v2', 'acme/app')).toEqual(newer.toRecord());
    expect(await fresh.findObservation('FLEET-V2', 'ACME/OTHER')).toBeNull();
    expect(await fresh.findObservation('fleet-v2', 'ACME/OTHER')).toEqual(second.toRecord());
    expect(await fresh.findObservation('other-project', 'acme/app')).toEqual(third.toRecord());
    expect(await fresh.findObservation('fleet-v2', 'acme/missing')).toBeNull();
    expect(await diskEntries()).toHaveLength(3);
    for (const entry of await diskEntries()) {
      expect(entry.schemaVersion).toBe(FORGE_OBSERVATION_STORE_VERSION_POLICY.writerVersion);
    }

    const memoryPort = new RecordingChangeSignalPort();
    const memory = new ForgeObservationRepositoryAdapter({ changeSignal: memoryPort });
    expect(await memory.saveObservation({ observation: first })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    expect(memoryPort.signals).toEqual([
      { kind: 'forge-observation', id: 'fleet-v2:acme/app', stateFile: null, before: null, written: null },
    ]);
    expect(await memory.findObservation('fleet-v2', 'ACME/APP')).toEqual(first.toRecord());
  });

  it('lists every observation or those of one project', async () => {
    const first = observation();
    const second = observation({ repository: 'acme/other' });
    const third = observation({ projectId: 'other-project', repository: 'acme/app' });
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    for (const item of [first, second, third]) {
      expect((await store.saveObservation({ observation: item })).outcome).toBe('saved');
    }

    expect(await store.listObservations()).toEqual([first.toRecord(), second.toRecord(), third.toRecord()]);
    expect(await store.listObservations('fleet-v2')).toEqual([first.toRecord(), second.toRecord()]);
    expect(await store.listObservations('other-project')).toEqual([third.toRecord()]);
    expect(await store.listObservations('no-such-project')).toEqual([]);

    const fresh = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    expect(await fresh.listObservations('other-project')).toEqual([third.toRecord()]);
    expect(await fresh.listObservations()).toEqual([first.toRecord(), second.toRecord(), third.toRecord()]);

    const memory = new ForgeObservationRepositoryAdapter();
    await memory.saveObservation({ observation: first });
    await memory.saveObservation({ observation: third });
    expect(await memory.listObservations()).toEqual([first.toRecord(), third.toRecord()]);
    expect(await memory.listObservations('other-project')).toEqual([third.toRecord()]);
  });

  it('keeps the in-memory observation unchanged when a caller mutates the record it got back', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ changeSignal: port });
    const first = observation();

    const saved = await store.saveObservation({ observation: first });
    if (saved.outcome !== 'saved') {
      throw new Error('the first observation was not stored');
    }
    mutateObservation(saved.observation);
    // The stored observation is unchanged: both reads show the original record.
    expect(await store.findObservation('fleet-v2', 'acme/app')).toEqual(first.toRecord());
    expect(await store.listObservations()).toEqual([first.toRecord()]);
    // The caller's own write signalled nothing.
    expect(port.signals).toHaveLength(1);
    // The compare-and-set still sees the original read time, so the next
    // observation is stored instead of conflicting with a changed state.
    expect(
      await store.saveObservation({
        observation: observation({ readAtIso: READ_AT_2 }),
        expectedReadAtIso: READ_AT_1,
      }),
    ).toEqual({ outcome: 'saved', observation: observation({ readAtIso: READ_AT_2 }).toRecord() });
    expect(port.signals).toHaveLength(2);

    // A record read back from the store is no handle on the stored state either.
    const found = await store.findObservation('fleet-v2', 'acme/app');
    expect(found).not.toBeNull();
    mutateObservation(found!);
    mutateObservation((await store.listObservations())[0]!);
    expect(await store.findObservation('fleet-v2', 'acme/app')).toEqual(
      observation({ readAtIso: READ_AT_2 }).toRecord(),
    );
    expect(port.signals).toHaveLength(2);
  });

  it('keeps the stored file unchanged when a caller mutates the record it got back', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });
    const first = observation();

    const saved = await store.saveObservation({ observation: first });
    if (saved.outcome !== 'saved') {
      throw new Error('the first observation was not stored');
    }
    mutateObservation(saved.observation);
    // The stored observation and the file behind it are unchanged.
    expect(await store.findObservation('fleet-v2', 'acme/app')).toEqual(first.toRecord());
    expect(await store.listObservations()).toEqual([first.toRecord()]);
    expect(await diskEntries()).toEqual([first.toRecord()]);
    // The caller's own write signalled nothing.
    expect(port.signals).toHaveLength(1);
    // The compare-and-set still sees the original read time.
    expect(
      await store.saveObservation({
        observation: observation({ readAtIso: READ_AT_2 }),
        expectedReadAtIso: READ_AT_1,
      }),
    ).toEqual({ outcome: 'saved', observation: observation({ readAtIso: READ_AT_2 }).toRecord() });
    expect(port.signals).toHaveLength(2);
  });

  it('refuses a corrupt, oversized or duplicate-key file and leaves it in place when read-only', async () => {
    const first = record();
    await expectCorruptDiskRefusal('{ not json');
    await expectCorruptDiskRefusal(JSON.stringify({ not: 'an array' }));
    await expectCorruptDiskRefusal(JSON.stringify([first, first]));
    // Oversized bytes are refused as well: the store cannot be read at all.
    const oversized = Buffer.alloc(STORE_FILE_MAX_BYTES + 1, 0x20);
    await expectCorruptDiskRefusal(oversized);
  });

  it('refuses a stored file over STORE_FILE_MAX_BYTES before parsing it', async () => {
    // The bytes are valid JSON: the reader must refuse them on their size,
    // before it parses what they hold.
    const oversized = `${JSON.stringify([record()])}${' '.repeat(STORE_FILE_MAX_BYTES)}`;
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(STORE_FILE_MAX_BYTES);
    await fs.writeFile(target, oversized, 'utf8');
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    await storeErrorOf(store.listObservations(), 'unreadable', target);
    // The bytes are untouched and no copy was kept: the file was never read.
    expect(await readBytes()).toBe(oversized);
    expect(await fs.readdir(tempDir)).toEqual(['forge-observations.json']);
  });

  it('reports an unknown schema version without moving the file', async () => {
    const bytes = JSON.stringify([{ ...record(), schemaVersion: 2 }]);
    await fs.writeFile(target, bytes);
    const writable = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    const readOnly = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, readOnly: true });

    for (const store of [writable, readOnly]) {
      await storeErrorOf(store.listObservations(), 'unknown-version', target);
      await storeErrorOf(store.findObservation('fleet-v2', 'acme/app'), 'unknown-version', target);
    }
    await storeErrorOf(
      writable.saveObservation({ observation: observation({ readAtIso: READ_AT_2 }) }),
      'unknown-version',
      target,
    );
    expect(await readOnly.saveObservation({ observation: observation({ readAtIso: READ_AT_2 }) })).toEqual({
      outcome: 'refused',
      code: 'read-only',
    });
    expect(await readBytes()).toBe(bytes);
    expect(await fs.readdir(tempDir)).toEqual(['forge-observations.json']);
  });

  it('refuses a save on a read-only store without touching the disk', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, readOnly: true, changeSignal: port });
    expect(await store.saveObservation({ observation: observation() })).toEqual({
      outcome: 'refused',
      code: 'read-only',
    });
    expect(await store.saveObservation(asRequest({ observation: { notAnObservation: true } }))).toEqual({
      outcome: 'refused',
      code: 'read-only',
    });
    expect(port.signals).toEqual([]);
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('answers conflict for a stale or older observation and writes nothing', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });
    const newer = observation({ readAtIso: READ_AT_2 });
    expect(await store.saveObservation({ observation: newer })).toEqual({
      outcome: 'saved',
      observation: newer.toRecord(),
    });
    const before = await readBytes();
    const statBefore = await fs.stat(target);

    // An older observation never replaces a newer stored one.
    expect(await store.saveObservation({ observation: observation(), expectedReadAtIso: READ_AT_1 })).toEqual({
      outcome: 'conflict',
      currentReadAtIso: READ_AT_2,
    });
    // A stale expectation on a newer observation does not write either.
    expect(await store.saveObservation({ observation: observation({ readAtIso: READ_AT_3 }), expectedReadAtIso: READ_AT_1 })).toEqual({
      outcome: 'conflict',
      currentReadAtIso: READ_AT_2,
    });
    expect(await store.saveObservation({ observation: observation({ readAtIso: READ_AT_3 }), expectedReadAtIso: null })).toEqual({
      outcome: 'conflict',
      currentReadAtIso: READ_AT_2,
    });
    expect(port.signals).toHaveLength(1);
    expect(await readBytes()).toBe(before);
    expect((await fs.stat(target)).ino).toBe(statBefore.ino);

    // An expectation on an absent key conflicts with currentReadAtIso: null and writes nothing.
    const absent = observation({ repository: 'acme/absent', readAtIso: READ_AT_2 });
    expect(await store.saveObservation({ observation: absent, expectedReadAtIso: READ_AT_1 })).toEqual({
      outcome: 'conflict',
      currentReadAtIso: null,
    });
    expect(await readBytes()).toBe(before);
    expect(port.signals).toHaveLength(1);

    const memory = new ForgeObservationRepositoryAdapter();
    await memory.saveObservation({ observation: newer });
    expect(await memory.saveObservation({ observation: observation() })).toEqual({
      outcome: 'conflict',
      currentReadAtIso: READ_AT_2,
    });
    expect(await memory.listObservations()).toEqual([newer.toRecord()]);
  });

  it('treats an identical observation as saved without a write and a different one of the same time as a conflict', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });
    const first = observation();
    expect(await store.saveObservation({ observation: first })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    const before = await readBytes();
    const statBefore = await fs.stat(target);
    const renameSpy = vi.spyOn(fs, 'rename');

    // The idempotent exception holds whatever the expectation is.
    expect(await store.saveObservation({ observation: observation(), expectedReadAtIso: null })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    expect(await store.saveObservation({ observation: observation(), expectedReadAtIso: READ_AT_2 })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    expect(renameSpy).not.toHaveBeenCalled();
    expect(await readBytes()).toBe(before);
    expect((await fs.stat(target)).ino).toBe(statBefore.ino);
    expect(port.signals).toHaveLength(1);

    // Same read time, different content: a conflict, never an overwrite.
    const different = observation({
      pullRequests: [{ ...record().pullRequests[0]!, headSha: HEAD_B }],
    });
    expect(await store.saveObservation({ observation: different, expectedReadAtIso: READ_AT_1 })).toEqual({
      outcome: 'conflict',
      currentReadAtIso: READ_AT_1,
    });
    expect(renameSpy).not.toHaveBeenCalled();
    expect(await readBytes()).toBe(before);
    expect(port.signals).toHaveLength(1);

    const memoryPort = new RecordingChangeSignalPort();
    const memory = new ForgeObservationRepositoryAdapter({ changeSignal: memoryPort });
    await memory.saveObservation({ observation: first });
    expect(await memory.saveObservation({ observation: observation(), expectedReadAtIso: null })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    expect(await memory.saveObservation({ observation: different, expectedReadAtIso: READ_AT_1 })).toEqual({
      outcome: 'conflict',
      currentReadAtIso: READ_AT_1,
    });
    expect(memoryPort.signals).toHaveLength(1);
  });

  it('keeps the save when the change signal throws', async () => {
    const store = new ForgeObservationRepositoryAdapter({
      stateDir: tempDir,
      changeSignal: {
        emit() {
          throw new Error('observer down');
        },
      },
    });
    const first = observation();
    expect(await store.saveObservation({ observation: first })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    expect(store.signalEmitFailures).toBe(1);
    expect(await store.listObservations()).toEqual([first.toRecord()]);
  });

  it('refuses a save that would push the store over STORE_FILE_MAX_BYTES and keeps it readable', async () => {
    const bigRecord = (repository: string): ForgeObservationRecord =>
      record({
        repository,
        pullRequests: Array.from({ length: 500 }, (_, index) => ({
          number: index + 1,
          state: 'open' as const,
          headSha: HEAD_A,
          headRef: 'r'.repeat(256),
          baseRef: 'r'.repeat(256),
          title: 't'.repeat(200),
          mergedAtIso: null,
          closedAtIso: null,
          ciState: 'passed' as const,
        })),
      });
    const rows: ForgeObservationRecord[] = [];
    let overflow: ForgeObservationRecord | null = null;
    for (let index = 0; overflow === null; index += 1) {
      const candidate = bigRecord(`acme/big-${index}`);
      const bytes = Buffer.byteLength(`${JSON.stringify([...rows, candidate], null, 2)}\n`, 'utf8');
      if (rows.length > 0 && bytes > STORE_FILE_MAX_BYTES) {
        overflow = candidate;
        break;
      }
      rows.push(candidate);
    }
    const stored = `${JSON.stringify(rows, null, 2)}\n`;
    expect(Buffer.byteLength(stored, 'utf8')).toBeLessThanOrEqual(STORE_FILE_MAX_BYTES);
    await fs.writeFile(target, stored, 'utf8');
    const loaded = ForgeObservation.create(overflow, types.isProxy);
    if (!loaded.success) {
      throw loaded.error;
    }
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });

    expect(await store.saveObservation({ observation: loaded.value })).toEqual({
      outcome: 'refused',
      code: 'invalid',
    });
    expect(port.signals).toEqual([]);
    expect(await readBytes()).toBe(stored);
    const listed = await store.listObservations();
    expect(listed).toHaveLength(rows.length);
    expect(await store.findObservation(overflow.projectId, overflow.repository)).toBeNull();
  });

  it('fails a save when the lock cannot be taken', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({
      stateDir: tempDir,
      changeSignal: port,
      lockTimeoutMs: 150,
    });
    await fs.writeFile(lockPath, 'other-holder-token');

    await expect(store.saveObservation({ observation: observation() })).rejects.toBeInstanceOf(
      FileLockTimeoutError,
    );
    expect(port.signals).toEqual([]);
    await expect(fs.stat(target)).rejects.toThrow();

    await fs.unlink(lockPath);
    expect((await store.saveObservation({ observation: observation() })).outcome).toBe('saved');
    expect(port.signals).toHaveLength(1);
  });

  describe('boundary decoding of the stored file', () => {
    it('refuses stored text that does not parse', async () => {
      await expectCorruptDiskRefusal('[not valid json');
    });

    it('refuses a stored record with a missing field', async () => {
      for (const field of ['projectId', 'repository', 'readAtIso', 'outcome', 'pullRequests', 'schemaVersion']) {
        const broken: Record<string, unknown> = { ...record() };
        delete broken[field];
        await expectCorruptDiskRefusal(JSON.stringify([broken]));
      }
    });

    it('refuses a stored null record', async () => {
      await expectCorruptDiskRefusal(JSON.stringify([null]));
    });

    it('refuses a stored record with a wrong-typed field', async () => {
      for (const [field, value] of [
        ['projectId', 7],
        ['repository', null],
        ['readAtIso', 1_796_169_600_000],
        ['outcome', 'ok'],
        ['pullRequests', 'none'],
      ] as const) {
        await expectCorruptDiskRefusal(JSON.stringify([{ ...record(), [field]: value }]));
      }
    });

    it('refuses a stored record with an unknown key', async () => {
      await expectCorruptDiskRefusal(JSON.stringify([{ ...record(), extra: 'unexpected' }]));
    });

    it('refuses a stored record with a reserved key', async () => {
      const json = JSON.stringify(record());
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        await expectCorruptDiskRefusal(`[${json.slice(0, -1)},"${key}":{}]`);
      }
    });

    it('refuses an array-like object where an array is declared', async () => {
      const withArrayLike = {
        ...record(),
        pullRequests: { 0: record().pullRequests[0], length: 1 },
      };
      await expectCorruptDiskRefusal(JSON.stringify([withArrayLike]));
    });

    it('refuses an invalid save request without writing or signalling', async () => {
      const port = new RecordingChangeSignalPort();
      const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });
      for (const input of [
        { observation: record() },
        { observation: observation(), expectedReadAtIso: 7 },
        { observation: observation(), expectedReadAtIso: 'not-an-iso' },
      ]) {
        expect(await store.saveObservation(asRequest(input))).toEqual({ outcome: 'refused', code: 'invalid' });
      }
      expect(port.signals).toEqual([]);
      await expect(fs.stat(target)).rejects.toThrow();
      await expect(fs.stat(lockPath)).rejects.toThrow();
    });
  });
});
