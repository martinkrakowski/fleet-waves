import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inspect, types } from 'node:util';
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
import { withoutDiskFlushes } from './__tests__/without-disk-flushes.js';

withoutDiskFlushes();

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

/**
 * An observation close to the entity's own limits, about 1.2 MB once stored. Every text is made of
 * characters of three bytes: fewer records reach the byte cap, and each of them is validated.
 */
function bigRecord(repository: string): ForgeObservationRecord {
  return record({
    repository,
    pullRequests: Array.from({ length: 500 }, (_, index) => ({
      number: index + 1,
      state: 'open' as const,
      headSha: HEAD_A,
      headRef: '\u6f22'.repeat(256),
      baseRef: '\u6f22'.repeat(256),
      title: '\u6f22'.repeat(200),
      mergedAtIso: null,
      closedAtIso: null,
      ciState: 'passed' as const,
    })),
  });
}

/**
 * The most big records whose stored bytes still fit, and the first one that no longer does. Each
 * record is serialised once, as it stands in the stored array, and the lengths are added up.
 */
function fillToTheCap(): { rows: ForgeObservationRecord[]; stored: string; overflow: ForgeObservationRecord } {
  const rows: ForgeObservationRecord[] = [];
  const texts: string[] = [];
  let bytes = Buffer.byteLength('[\n\n]\n', 'utf8');
  for (let index = 0; ; index += 1) {
    const candidate = bigRecord(`acme/big-${index}`);
    const text = JSON.stringify([candidate], null, 2).slice('[\n'.length, -'\n]'.length);
    bytes += Buffer.byteLength(index === 0 ? text : `,\n${text}`, 'utf8');
    if (bytes > STORE_FILE_MAX_BYTES) {
      return { rows, stored: `[\n${texts.join(',\n')}\n]\n`, overflow: candidate };
    }
    rows.push(candidate);
    texts.push(text);
  }
}

function errno(code: string, failedPath: string): Error {
  return Object.assign(new Error(`${code}: operation failed, '${failedPath}'`), { code, path: failedPath });
}

async function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('the operation did not reject');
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
  const caught = await rejectionOf(operation);
  expect(caught).toBeInstanceOf(ForgeObservationStoreError);
  const error = caught as ForgeObservationStoreError;
  expect(error.reason).toBe(reason);
  expect(error.message).not.toContain(storePath);
  expect(error.message).not.toContain('forge-observations.json');
  // Nothing printed with the error (its stack, properties or cause) names the state directory.
  expect(inspect(error)).not.toContain(path.dirname(storePath));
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

function expectDeepFrozen(value: ForgeObservationRecord): void {
  expect(value.pullRequests.length).toBeGreaterThan(0);
  for (const part of [value, value.pullRequests, ...value.pullRequests]) {
    expect(Object.isFrozen(part)).toBe(true);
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

  /**
   * A corrupt store is the port's typed error for reads and saves. The writable
   * store leaves the file in place and keeps one exact copy (none of a file too
   * large to read); the read-only store leaves the file and writes nothing.
   */
  async function expectCorruptDiskRefusal(bytes: string | Buffer, copies = 1): Promise<void> {
    const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
    const writableDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-observation-corrupt-'));
    const readOnlyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-observation-readonly-'));
    try {
      const writableTarget = path.join(writableDir, 'forge-observations.json');
      await fs.writeFile(writableTarget, bytes);
      const port = new RecordingChangeSignalPort();
      const writable = new ForgeObservationRepositoryAdapter({ stateDir: writableDir, changeSignal: port });
      const save = writable.saveObservation({ observation: observation({ readAtIso: READ_AT_2 }) });
      await storeErrorOf(save, 'unreadable', writableTarget);
      await storeErrorOf(writable.listObservations(), 'unreadable', writableTarget);
      await storeErrorOf(writable.findObservation('fleet-v2', 'acme/app'), 'unreadable', writableTarget);
      expect(port.signals).toEqual([]);
      expect(hash(await fs.readFile(writableTarget))).toBe(hash(bytes));
      const quarantineDir = path.join(writableDir, 'quarantine');
      const kept = copies === 0 ? [] : await fs.readdir(quarantineDir);
      expect(kept).toHaveLength(copies);
      for (const name of kept) {
        expect(hash(await fs.readFile(path.join(quarantineDir, name)))).toBe(hash(bytes));
      }
      expect((await fs.readdir(writableDir)).sort()).toEqual(
        copies === 0 ? ['forge-observations.json'] : ['forge-observations.json', 'quarantine'],
      );

      const readOnlyTarget = path.join(readOnlyDir, 'forge-observations.json');
      await fs.writeFile(readOnlyTarget, bytes);
      const readOnly = new ForgeObservationRepositoryAdapter({ stateDir: readOnlyDir, readOnly: true });
      await storeErrorOf(readOnly.listObservations(), 'unreadable', readOnlyTarget);
      await storeErrorOf(readOnly.findObservation('fleet-v2', 'acme/app'), 'unreadable', readOnlyTarget);
      expect(await readOnly.saveObservation({ observation: observation() })).toEqual({
        outcome: 'refused',
        code: 'read-only',
      });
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

  it('hands out frozen records of the stored file, so a caller cannot change what it got back', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });
    const first = observation();

    const saved = await store.saveObservation({ observation: first });
    if (saved.outcome !== 'saved') {
      throw new Error('the first observation was not stored');
    }
    expectDeepFrozen(saved.observation);
    const again = await store.saveObservation({ observation: first });
    expectDeepFrozen((again as typeof saved).observation);
    expectDeepFrozen((await store.findObservation('fleet-v2', 'acme/app'))!);
    const listed = await store.listObservations();
    expect(Object.isFrozen(listed)).toBe(true);
    expectDeepFrozen(listed[0]!);
    mutateObservation(saved.observation);
    expect(saved.observation).toEqual(first.toRecord());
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
    // The key ignores letter case, so these two are one key as well.
    await expectCorruptDiskRefusal(JSON.stringify([first, record({ repository: 'ACME/App' })]));
    // Valid JSON of one valid record, refused on its size alone; no copy is kept of it.
    await expectCorruptDiskRefusal(`${JSON.stringify([first])}${' '.repeat(STORE_FILE_MAX_BYTES)}`, 0);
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

  it('refuses a symlink as the store file and leaves the link and its target alone', async () => {
    const elsewhere = path.join(tempDir, 'elsewhere.json');
    const bytes = JSON.stringify([record()]);
    await fs.writeFile(elsewhere, bytes);
    await fs.symlink(elsewhere, target);
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    await storeErrorOf(store.listObservations(), 'unreadable', target);
    await storeErrorOf(
      store.saveObservation({ observation: observation({ readAtIso: READ_AT_2 }) }),
      'unreadable',
      target,
    );
    expect(await fs.readlink(target)).toBe(elsewhere);
    expect(await fs.readFile(elsewhere, 'utf8')).toBe(bytes);
    expect((await fs.readdir(tempDir)).sort()).toEqual(['elsewhere.json', 'forge-observations.json']);
  });

  it('reports an unknown schema version without moving the file', async () => {
    // One valid record beside it does not make the file readable in part.
    const bytes = JSON.stringify([record({ repository: 'acme/other' }), { ...record(), schemaVersion: 2 }]);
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
    const calls = [vi.spyOn(fs, 'mkdir'), vi.spyOn(fs, 'open'), vi.spyOn(fs, 'lstat')];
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
    for (const call of calls) {
      expect(call).not.toHaveBeenCalled();
    }
    expect(port.signals).toEqual([]);
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('refuses a save on a read-only in-memory store', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ readOnly: true, changeSignal: port });
    expect(await store.saveObservation({ observation: observation() })).toEqual({
      outcome: 'refused',
      code: 'read-only',
    });
    expect(await store.listObservations()).toEqual([]);
    expect(port.signals).toEqual([]);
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

    // An older observation never replaces a newer stored one, not even when the expectation matches.
    for (const older of [
      { observation: observation() },
      { observation: observation(), expectedReadAtIso: READ_AT_2 },
    ]) {
      expect(await store.saveObservation(older)).toEqual({ outcome: 'conflict', currentReadAtIso: READ_AT_2 });
    }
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

  it('answers conflict when any one field differs at the same read time', async () => {
    const entry = record().pullRequests[0]!;
    const merged = { ...entry, state: 'merged' as const, mergedAtIso: READ_AT_1, closedAtIso: READ_AT_1 };
    const withEntry = (value: typeof entry | typeof merged): Partial<ForgeObservationRecord> => ({
      pullRequests: [value],
    });
    const unavailable = { outcome: 'unavailable' as const, reason: 'rate limited', pullRequests: [] };
    const pairs: Array<[Partial<ForgeObservationRecord>, Partial<ForgeObservationRecord>]> = [
      [{}, { repository: 'Acme/App' }],
      [{}, { pullRequests: [] }],
      [{}, withEntry({ ...entry, number: 8 })],
      [{}, withEntry({ ...entry, state: 'closed' })],
      [{}, withEntry({ ...entry, headRef: 'feature/two' })],
      [{}, withEntry({ ...entry, baseRef: 'next' })],
      [{}, withEntry({ ...entry, title: 'Two' })],
      [{}, withEntry({ ...entry, title: null })],
      [{}, withEntry({ ...entry, closedAtIso: READ_AT_1 })],
      [{}, withEntry({ ...entry, ciState: 'failed' })],
      [withEntry(merged), withEntry({ ...merged, mergedAtIso: READ_AT_2 })],
      [unavailable, { ...unavailable, reason: 'timed out' }],
      [{}, unavailable],
    ];
    for (const [stored, offered] of pairs) {
      const store = new ForgeObservationRepositoryAdapter();
      const first = observation(stored);
      expect((await store.saveObservation({ observation: first })).outcome).toBe('saved');
      expect(await store.saveObservation({ observation: observation(offered) }), JSON.stringify(offered)).toEqual({
        outcome: 'conflict',
        currentReadAtIso: READ_AT_1,
      });
      expect(await store.listObservations()).toEqual([first.toRecord()]);
    }
  });

  it('stores an unavailable observation with its reason and reads it back', async () => {
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    const unavailable = observation({ outcome: 'unavailable', reason: 'rate limited', pullRequests: [] });
    expect((await store.saveObservation({ observation: unavailable })).outcome).toBe('saved');

    const fresh = new ForgeObservationRepositoryAdapter({ stateDir: tempDir });
    const found = await fresh.findObservation('fleet-v2', 'acme/app');
    expect(found).toEqual(unavailable.toRecord());
    expect(found?.reason).toBe('rate limited');
  });

  it('keeps the save when the change signal throws', async () => {
    const changeSignal: ChangeSignalPort = {
      emit() {
        throw new Error('observer down');
      },
    };
    for (const options of [{ stateDir: tempDir, changeSignal }, { changeSignal }]) {
      const store = new ForgeObservationRepositoryAdapter(options);
      const first = observation();
      expect(await store.saveObservation({ observation: first })).toEqual({
        outcome: 'saved',
        observation: first.toRecord(),
      });
      expect(store.signalEmitFailures).toBe(1);
      expect(await store.listObservations()).toEqual([first.toRecord()]);
    }
  });

  it('refuses a save that would push the store over STORE_FILE_MAX_BYTES and keeps it readable', async () => {
    const { rows, stored, overflow } = fillToTheCap();
    await fs.writeFile(target, stored, 'utf8');
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });

    expect(await store.saveObservation({ observation: observation(overflow) })).toEqual({
      outcome: 'refused',
      code: 'invalid',
    });
    expect(port.signals).toEqual([]);
    expect(await readBytes()).toBe(stored);
    // One read answers both: the store is readable, and it holds what it held.
    expect((await store.listObservations()).map((row) => row.repository)).toEqual(rows.map((row) => row.repository));
  });

  it('refuses the same oversized save in memory and keeps what it held', async () => {
    const { rows, overflow } = fillToTheCap();
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ changeSignal: port });
    for (const row of rows) {
      expect((await store.saveObservation({ observation: observation(row) })).outcome).toBe('saved');
    }

    expect(await store.saveObservation({ observation: observation(overflow) })).toEqual({
      outcome: 'refused',
      code: 'invalid',
    });
    expect(port.signals).toHaveLength(rows.length);
    expect(await store.listObservations()).toHaveLength(rows.length);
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

    const error = await rejectionOf(store.saveObservation({ observation: observation() }));
    expect(error).toBeInstanceOf(FileLockTimeoutError);
    // The lock is named by its bare file name: no part of the error shows the state directory.
    expect((error as FileLockTimeoutError).lockPath).toBe('forge-observations.json.lock');
    expect(inspect(error)).not.toContain(tempDir);
    expect(port.signals).toEqual([]);
    await expect(fs.stat(target)).rejects.toThrow();

    await fs.unlink(lockPath);
    expect((await store.saveObservation({ observation: observation() })).outcome).toBe('saved');
    expect(port.signals).toHaveLength(1);
  });

  it('reports a state directory that cannot be created as the typed store error', async () => {
    const file = path.join(tempDir, 'plain-file');
    await fs.writeFile(file, '');
    const stateDir = path.join(file, 'state');
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir, changeSignal: port });
    await storeErrorOf(
      store.saveObservation({ observation: observation() }),
      'unreadable',
      path.join(stateDir, 'forge-observations.json'),
    );
    expect(port.signals).toEqual([]);
  });

  it('reports a failed write or rename as the typed store error and keeps the file', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });
    await store.saveObservation({ observation: observation() });
    const before = await readBytes();
    const newer = { observation: observation({ readAtIso: READ_AT_2 }) };

    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(errno('EIO', target));
    await storeErrorOf(store.saveObservation(newer), 'unreadable', target);
    expect(rename).toHaveBeenCalledTimes(1);

    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, 'open').mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith('.tmp')) {
        throw errno('ENOSPC', String(file));
      }
      return realOpen(file, ...rest);
    });
    await storeErrorOf(store.saveObservation(newer), 'unreadable', target);
    open.mockRestore();
    expect(rename).toHaveBeenCalledTimes(1);

    expect(await readBytes()).toBe(before);
    // Neither a temporary file nor the lock is left behind.
    expect(await fs.readdir(tempDir)).toEqual(['forge-observations.json']);
    // Each attempted write is signalled as a possible change, with the file as it now is.
    expect(port.signals).toHaveLength(3);
    for (const sig of port.signals.slice(1)) {
      expect(sig.before).not.toBeNull();
      expect(sig.written).toEqual(sig.before);
    }
    // Once the disk works again the same save goes through.
    expect((await store.saveObservation(newer)).outcome).toBe('saved');
    expect(port.signals).toHaveLength(4);
  });

  it('signals once when the directory sync fails after the rename, and still reports the error', async () => {
    const port = new RecordingChangeSignalPort();
    const store = new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port });
    const first = observation();
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (typeof flags === 'number' && (flags & fsConstants.O_DIRECTORY) !== 0) {
        throw errno('EIO', String(file));
      }
      return realOpen(file, flags, mode);
    });
    await storeErrorOf(store.saveObservation({ observation: first }), 'unreadable', target);
    open.mockRestore();

    // The new bytes are in place, so the change is announced although the save failed.
    expect(await diskEntries()).toEqual([first.toRecord()]);
    const stat = await fs.stat(target);
    expect(port.signals).toEqual([
      {
        kind: 'forge-observation',
        id: 'fleet-v2:acme/app',
        stateFile: path.resolve(target),
        before: null,
        written: { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino },
      },
    ]);
    // The retry finds identical content: saved, without a second write or signal.
    expect(await store.saveObservation({ observation: first })).toEqual({
      outcome: 'saved',
      observation: first.toRecord(),
    });
    expect((await fs.stat(target)).ino).toBe(stat.ino);
    expect(port.signals).toHaveLength(1);
  });

  it('keeps every observation of concurrent savers and lets one of them create a key', async () => {
    const port = new RecordingChangeSignalPort();
    const savers = Array.from(
      { length: 6 },
      () => new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port }),
    );
    const distinct = await Promise.all(
      savers.map((store, index) =>
        store.saveObservation({ observation: observation({ repository: `acme/app-${index}` }) }),
      ),
    );
    expect(distinct.map((result) => result.outcome)).toEqual(savers.map(() => 'saved'));
    expect(await savers[0]!.listObservations()).toHaveLength(savers.length);

    const contended = await Promise.all(
      savers.map((store, index) =>
        store.saveObservation({
          observation: observation({ pullRequests: [{ ...record().pullRequests[0]!, number: index + 1 }] }),
          expectedReadAtIso: null,
        }),
      ),
    );
    const winners = contended.filter((result) => result.outcome === 'saved');
    expect(winners).toHaveLength(1);
    expect(contended.filter((result) => result.outcome === 'conflict')).toEqual(
      savers.slice(1).map(() => ({ outcome: 'conflict', currentReadAtIso: READ_AT_1 })),
    );
    expect(winners[0]).toEqual({
      outcome: 'saved',
      observation: await savers[0]!.findObservation('fleet-v2', 'acme/app'),
    });
    expect(port.signals).toHaveLength(savers.length + 1);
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

    /** `value` as JSON text with one more own key, which an object literal cannot express for `__proto__`. */
    function withOwnKey(value: object, key: string): string {
      const text = `${JSON.stringify(value).slice(0, -1)},"${key}":{}}`;
      const parsed = JSON.parse(text) as Record<string, unknown>;
      // Valid JSON whose only fault is the added own key.
      expect(Object.keys(parsed)).toEqual([...Object.keys(value), key]);
      return text;
    }

    it('refuses a stored record with a reserved key', async () => {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        await expectCorruptDiskRefusal(`[${withOwnKey(record(), key)}]`);
      }
    });

    it('refuses a stored pull request with an unknown or a reserved key', async () => {
      const entry = record().pullRequests[0]!;
      for (const key of ['extra', '__proto__', 'constructor', 'prototype']) {
        const plain = JSON.stringify([record()]);
        const bytes = plain.replace(JSON.stringify(entry), () => withOwnKey(entry, key));
        expect(bytes).not.toBe(plain);
        await expectCorruptDiskRefusal(bytes);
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
      const stores = [
        new ForgeObservationRepositoryAdapter({ stateDir: tempDir, changeSignal: port }),
        new ForgeObservationRepositoryAdapter({ changeSignal: port }),
      ];
      for (const store of stores) {
        for (const input of [
          null,
          undefined,
          {},
          { observation: null },
          { observation: record() },
          { observation: observation(), expectedReadAtIso: 7 },
          { observation: observation(), expectedReadAtIso: 'not-an-iso' },
          // The same instants as valid times, but not in the canonical form.
          { observation: observation(), expectedReadAtIso: '2026-12-01T10:00:00Z' },
          { observation: observation(), expectedReadAtIso: '2026-12-01T11:00:00.000+01:00' },
        ]) {
          expect(await store.saveObservation(asRequest(input))).toEqual({ outcome: 'refused', code: 'invalid' });
        }
        expect(await store.listObservations()).toEqual([]);
      }
      expect(port.signals).toEqual([]);
      expect(await fs.readdir(tempDir)).toEqual([]);
    });

    it('reads each request field once, so a value that changes later is never used', async () => {
      for (const options of [{ stateDir: tempDir }, {}]) {
        const store = new ForgeObservationRepositoryAdapter(options);
        await store.saveObservation({ observation: observation() });
        const reads = { observation: 0, expected: 0 };
        const newer = observation({ readAtIso: READ_AT_2 });
        const request = {
          get observation(): ForgeObservation {
            reads.observation += 1;
            return newer;
          },
          // Stale when first read; a second read would match the stored time.
          get expectedReadAtIso(): string {
            reads.expected += 1;
            return reads.expected === 1 ? READ_AT_3 : READ_AT_1;
          },
        };
        expect(await store.saveObservation(request)).toEqual({ outcome: 'conflict', currentReadAtIso: READ_AT_1 });
        expect(reads).toEqual({ observation: 1, expected: 1 });
      }
    });
  });
});
