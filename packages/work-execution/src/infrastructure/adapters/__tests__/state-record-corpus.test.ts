import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readMergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { parseVersionedAttemptStateRecord } from '../AttemptRepositoryAdapter.adapter.js';
import {
  parseVersionedJournalEntryStateRecord,
  parseVersionedReservationStateRecord,
} from '../ExecutionJournalAdapter.adapter.js';
import { parseMergeQueueStateRecord } from '../MergeQueueRepositoryAdapter.adapter.js';
import { parseWorkOrderStateRecord } from '../WorkOrderRepositoryAdapter.adapter.js';
import {
  inspectRecordListBytes,
  inspectVersionedRecordListBytes,
  readOrQuarantineVersionedRecordList,
  StateFileUnknownVersionError,
} from '../file-store.js';

const corpus = JSON.parse(
  readFileSync(fileURLToPath(new URL('../__fixtures__/state-record-corpus.json', import.meta.url)), 'utf8'),
) as Record<string, Record<string, unknown>[]>;

const workOrders = corpus['work-orders.json'] as Record<string, unknown>[];
const attempts = corpus['attempts.json'] as Record<string, unknown>[];
const journal = corpus['journal.json'] as Record<string, unknown>[];
const reservations = corpus['reservations.json'] as Record<string, unknown>[];
const mergeQueue = corpus['merge-queue.json'] as Record<string, unknown>[];

const bytesOf = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

describe('work-execution stored-record compatibility corpus', () => {
  it('reads work-orders.json fixtures through the current reader', () => {
    const inspection = inspectRecordListBytes(bytesOf(workOrders), parseWorkOrderStateRecord);
    expect(inspection).toEqual({ status: 'ok', records: workOrders });
    expect(parseWorkOrderStateRecord(workOrders[0])).toEqual({ id: 'work-order-legacy-0001', revision: 0 });
    expect(parseWorkOrderStateRecord(workOrders[1])).toEqual({
      id: 'work-order-base-0002',
      revision: 1,
      baseBranch: 'chain/corpus-example',
    });
  });

  it('normalizes legacy and explicit attempts.json fixtures', () => {
    expect(parseVersionedAttemptStateRecord(attempts[0])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: {
        id: 'attempt-legacy-0001',
        workOrderId: 'work-order-legacy-0001',
        schemaVersion: 1,
        revision: 0,
        kind: 'initial',
        fixNumber: 0,
        priorAttemptId: null,
        worktreePath: '/tmp/wt',
        baseCommit: 'abc123',
        state: 'ended',
        outcome: null,
        createdAtIso: '2026-10-25T00:00:00.000Z',
        updatedAtIso: '2026-10-25T00:00:00.000Z',
        runner: {
          host: 'example-ssh-alias',
          kind: 'opencode',
          remotePort: null,
          hostName: null,
        },
      },
    });
    expect(parseVersionedAttemptStateRecord(attempts[1])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: attempts[1],
    });
    expect(inspectVersionedRecordListBytes(bytesOf(attempts), parseVersionedAttemptStateRecord)).toMatchObject({
      status: 'ok',
      schemaVersions: [1],
    });
  });

  it('normalizes legacy and explicit journal.json fixtures', () => {
    expect(parseVersionedJournalEntryStateRecord(journal[0])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: {
        id: 'journal-legacy-0001',
        attemptId: 'attempt-legacy-0001',
        action: 'dispatch',
        schemaVersion: 1,
      },
    });
    expect(parseVersionedJournalEntryStateRecord(journal[1])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: journal[1],
    });
    expect(inspectVersionedRecordListBytes(bytesOf(journal), parseVersionedJournalEntryStateRecord)).toMatchObject({
      status: 'ok',
      schemaVersions: [1],
    });
  });

  it('normalizes legacy and explicit reservations.json fixtures', () => {
    expect(parseVersionedReservationStateRecord(reservations[0])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: {
        id: 'reservation-legacy-0001',
        attemptId: 'attempt-legacy-0001',
        schemaVersion: 1,
        seatTool: null,
        hostName: null,
        hostKind: null,
        transport: null,
        sshAlias: null,
        port: null,
        worktreePath: null,
      },
    });
    expect(parseVersionedReservationStateRecord(reservations[1])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: reservations[1],
    });
    expect(inspectVersionedRecordListBytes(bytesOf(reservations), parseVersionedReservationStateRecord)).toMatchObject({
      status: 'ok',
      schemaVersions: [1],
    });
  });

  it('normalizes legacy, version 1 and version 2 merge-queue.json fixtures', () => {
    const legacy = parseMergeQueueStateRecord(mergeQueue[0]);
    expect(legacy).toStrictEqual({ ...mergeQueue[0], version: 1 });
    expect(Object.hasOwn(legacy ?? {}, 'baseBranch')).toBe(false);

    expect(parseMergeQueueStateRecord(mergeQueue[1])).toStrictEqual(mergeQueue[1]);
    expect(parseMergeQueueStateRecord(mergeQueue[2])).toStrictEqual(mergeQueue[2]);
    expect(parseMergeQueueStateRecord(mergeQueue[2])).toMatchObject({
      version: 2,
      baseBranch: 'chain/corpus-example',
    });

    expect(inspectRecordListBytes(bytesOf(mergeQueue), parseMergeQueueStateRecord)).toMatchObject({
      status: 'ok',
      records: [{ version: 1 }, { version: 1 }, { version: 2 }],
    });
  });

  it('refuses unknown future schemaVersion for attempts, journal, reservations, and merge-queue', () => {
    expect(parseVersionedAttemptStateRecord({ ...attempts[1], schemaVersion: 99 })).toEqual({
      status: 'unknown-version',
    });
    expect(parseVersionedJournalEntryStateRecord({ ...journal[1], schemaVersion: 99 })).toEqual({
      status: 'unknown-version',
    });
    expect(parseVersionedReservationStateRecord({ ...reservations[1], schemaVersion: 99 })).toEqual({
      status: 'unknown-version',
    });

    expect(parseMergeQueueStateRecord({ ...mergeQueue[1], version: 99 })).toBeUndefined();
    expect(readMergeQueueEntryRecord({ ...mergeQueue[1], version: 99 })).toEqual({
      ok: false,
      reason: 'unknown-version',
      error: 'MergeQueueEntry version must be 1 or 2',
    });

    expect(
      inspectVersionedRecordListBytes(
        bytesOf([attempts[0], { ...attempts[1], schemaVersion: 99 }]),
        parseVersionedAttemptStateRecord,
      ),
    ).toEqual({
      status: 'unknown-version',
      detail: expect.stringMatching(/^record 1 has an unsupported schemaVersion \(.+\)$/),
      recordIndex: 1,
    });
    expect(
      inspectVersionedRecordListBytes(
        bytesOf([journal[0], { ...journal[1], schemaVersion: 99 }]),
        parseVersionedJournalEntryStateRecord,
      ),
    ).toMatchObject({ status: 'unknown-version', recordIndex: 1 });
    expect(
      inspectVersionedRecordListBytes(
        bytesOf([{ ...reservations[0], schemaVersion: 99 }]),
        parseVersionedReservationStateRecord,
      ),
    ).toMatchObject({ status: 'unknown-version', recordIndex: 0 });
  });

  describe('unknown-version refusal on disk', () => {
    let dir: string;

    beforeEach(async () => {
      await mkdir('/tmp/opencode', { recursive: true });
      dir = await mkdtemp(join('/tmp/opencode', 'state-corpus-'));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('throws StateFileUnknownVersionError without quarantining the file', async () => {
      const filePath = join(dir, 'attempts.json');
      const bytes = JSON.stringify([{ ...attempts[1], schemaVersion: 99 }]);
      await writeFile(filePath, bytes, 'utf8');

      await expect(
        readOrQuarantineVersionedRecordList({
          filePath,
          parseRecord: parseVersionedAttemptStateRecord,
        }),
      ).rejects.toBeInstanceOf(StateFileUnknownVersionError);

      expect(await readFile(filePath, 'utf8')).toBe(bytes);
      expect((await readdir(dir)).sort()).toEqual(['attempts.json']);
    });
  });

  it('refuses invalid JSON bytes', () => {
    const invalid = Buffer.from('[{"id":', 'utf8');
    expect(inspectRecordListBytes(invalid, parseWorkOrderStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'not valid JSON',
      recordIndex: null,
    });
    expect(inspectVersionedRecordListBytes(invalid, parseVersionedAttemptStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'not valid JSON',
      recordIndex: null,
    });
  });

  it('refuses non-array JSON root', () => {
    for (const root of ['{}', '"text"', '42', 'null', 'true']) {
      const bytes = Buffer.from(root, 'utf8');
      expect(inspectRecordListBytes(bytes, parseWorkOrderStateRecord)).toEqual({
        status: 'unreadable',
        detail: 'expects a record list',
        recordIndex: null,
      });
      expect(inspectVersionedRecordListBytes(bytes, parseVersionedJournalEntryStateRecord)).toEqual({
        status: 'unreadable',
        detail: 'expects a record list',
        recordIndex: null,
      });
    }
  });

  it('refuses null record element', () => {
    expect(parseWorkOrderStateRecord(null)).toBeUndefined();
    expect(parseMergeQueueStateRecord(null)).toBeUndefined();
    expect(parseVersionedAttemptStateRecord(null)).toEqual({ status: 'invalid' });
    expect(parseVersionedJournalEntryStateRecord(null)).toEqual({ status: 'invalid' });
    expect(parseVersionedReservationStateRecord(null)).toEqual({ status: 'invalid' });

    expect(inspectRecordListBytes(Buffer.from('[null]', 'utf8'), parseWorkOrderStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'record 0 failed validation',
      recordIndex: 0,
    });
    expect(
      inspectVersionedRecordListBytes(bytesOf([journal[0], null]), parseVersionedJournalEntryStateRecord),
    ).toEqual({
      status: 'unreadable',
      detail: 'record 1 failed validation',
      recordIndex: 1,
    });
  });

  it('refuses malformed records and unknown journal action', () => {
    expect(parseWorkOrderStateRecord({ id: 'work-order-missing-revision' })).toBeUndefined();
    expect(
      parseWorkOrderStateRecord({ id: 'work-order-unsafe-base', revision: 0, baseBranch: '../escape' }),
    ).toBeUndefined();

    expect(parseVersionedAttemptStateRecord({ id: 'attempt-missing-work-order' })).toEqual({ status: 'invalid' });

    expect(parseVersionedJournalEntryStateRecord({ ...journal[0], action: 'undeclared-action' })).toEqual({
      status: 'invalid',
    });
    expect(parseVersionedReservationStateRecord({ id: 42, attemptId: 'attempt-x' })).toEqual({ status: 'invalid' });

    expect(parseMergeQueueStateRecord({ ...mergeQueue[0], extra: true })).toBeUndefined();
    expect(parseMergeQueueStateRecord({ ...mergeQueue[0], state: 'undeclared-state' })).toBeUndefined();

    expect(
      inspectRecordListBytes(bytesOf([workOrders[0], { id: 'work-order-missing-revision' }]), parseWorkOrderStateRecord),
    ).toEqual({
      status: 'unreadable',
      detail: 'record 1 failed validation',
      recordIndex: 1,
    });
    expect(
      inspectVersionedRecordListBytes(
        bytesOf([{ ...journal[0], action: 'undeclared-action' }]),
        parseVersionedJournalEntryStateRecord,
      ),
    ).toEqual({
      status: 'unreadable',
      detail: 'record 0 failed validation',
      recordIndex: 0,
    });
  });

  it('refuses throwing getter and accessor schemaVersion without invoking them', () => {
    const getter = vi.fn(() => {
      throw new Error('getter must not run');
    });
    const hostileJournal = { id: 'journal-hostile-0001', attemptId: 'attempt-hostile-0001', action: 'dispatch' };
    Object.defineProperty(hostileJournal, 'schemaVersion', { enumerable: true, configurable: true, get: getter });
    const hostileAttempt = { id: 'attempt-hostile-0001', workOrderId: 'work-order-hostile-0001' };
    Object.defineProperty(hostileAttempt, 'schemaVersion', { enumerable: true, configurable: true, get: getter });
    const hostileReservation = { id: 'reservation-hostile-0001', attemptId: 'attempt-hostile-0001' };
    Object.defineProperty(hostileReservation, 'schemaVersion', { enumerable: true, configurable: true, get: getter });

    expect(parseVersionedJournalEntryStateRecord(hostileJournal)).toEqual({ status: 'invalid' });
    expect(parseVersionedAttemptStateRecord(hostileAttempt)).toEqual({ status: 'invalid' });
    expect(parseVersionedReservationStateRecord(hostileReservation)).toEqual({ status: 'invalid' });
    expect(getter).not.toHaveBeenCalled();

    expect(
      inspectRecordListBytes(Buffer.from('[{"id":"hostile-0001"}]', 'utf8'), () => {
        throw new Error('parser fault');
      }),
    ).toEqual({
      status: 'unreadable',
      detail: 'record 0 failed validation',
      recordIndex: 0,
    });
  });
});
