import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  AttemptRevisionConflictError,
  type AttemptRepositoryPort,
} from '../../../application/ports/out/AttemptRepositoryPort.out-port.js';
import type { ChangeSignal } from '../../../application/ports/out/ChangeSignalPort.out-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptRepositoryAdapter } from '../../adapters/AttemptRepositoryAdapter.adapter.js';
import {
  ReadOnlyStateStoreError,
  StateFileUnknownVersionError,
  StateFileUnreadableError,
} from '../../adapters/file-store.js';
import { StateDatabaseRefusedError, type StateDatabaseReason } from '../open-state-connection.js';
import { openStateDatabase, type StateDatabase } from '../state-database.js';
import { ensureWorkExecutionSchema } from '../work-execution-schema.js';

const BODY_LIMIT = 8 * 1024 * 1024;

const dirs: string[] = [];
const handles: StateDatabase[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-contract-'));
  dirs.push(dir);
  return dir;
}

function openAt(filePath: string): StateDatabase {
  const handle = openStateDatabase({ filePath, create: false });
  handles.push(handle);
  ensureWorkExecutionSchema(handle);
  return handle;
}

function makeDatabase(): { handle: StateDatabase; filePath: string; dir: string } {
  const dir = makeDir();
  const filePath = join(dir, 'state.db');
  writeFileSync(filePath, '', { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return { handle: openAt(filePath), filePath, dir };
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function record(id: string, over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: `/work/${id}`,
    baseCommit: 'base-1',
    state: 'running',
    revision: 0,
    outcome: null,
    briefDigest: 'digest',
    briefPackagePath: null,
    sessionId: 'session',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-01-01T00:00:00.000Z',
    updatedAtIso: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** What either store hands back for a saved `record`. */
function stored(input: AttemptRecord): AttemptRecord {
  return { ...input, schemaVersion: 1 };
}

const ids = (records: readonly AttemptRecord[]): string[] => records.map((entry) => entry.id);

const factories: ReadonlyArray<readonly [string, () => () => AttemptRepositoryPort]> = [
  [
    'file',
    () => {
      const stateDir = makeDir();
      return () => new AttemptRepositoryAdapter({ stateDir });
    },
  ],
  [
    'database',
    () => {
      const database = makeDatabase();
      return () => new AttemptRepositoryAdapter({ database });
    },
  ],
];

describe.each(factories)('attempt repository over a %s', (_name, factory) => {
  it('saves and reads back the same record from a file and from a database', async () => {
    const open = factory();
    const first = record('a', { state: 'dispatching' });
    const second = record('a', { state: 'running', revision: 1 });

    await open().saveAttempt(first);
    expect(await open().findAttemptById('a')).toEqual(stored(first));
    await open().saveAttempt(second);

    expect(await open().findAttemptById('a')).toEqual(stored(second));
    expect(await open().listAllAttempts()).toEqual([stored(second)]);
    expect(await open().findAttemptById('missing')).toBeNull();
  });

  it('refuses a stale revision and a changed identity field in both stores and keeps the stored record', async () => {
    const repository = factory()();
    const first = record('a', { revision: 2 });
    await repository.saveAttempt(first);

    await expect(repository.saveAttempt(record('a', { revision: 2, state: 'cancelled' }))).rejects.toBeInstanceOf(
      AttemptRevisionConflictError,
    );
    await expect(repository.saveAttempt(record('a', { revision: 4 }))).rejects.toBeInstanceOf(
      AttemptRevisionConflictError,
    );
    await expect(repository.saveAttempt(record('a', { revision: 3, baseCommit: 'other' }))).rejects.toThrow(
      'Immutable attempt identity changed for a: baseCommit',
    );

    expect(await repository.findAttemptById('a')).toEqual(stored(first));
  });

  it('lists by work order in creation order and all attempts newest first, with the same order for equal times', async () => {
    const repository = factory()();
    const late = { createdAtIso: '2026-01-03T00:00:00.000Z', updatedAtIso: '2026-01-03T00:00:00.000Z' };
    const early = { createdAtIso: '2025-12-01T00:00:00.000Z', updatedAtIso: '2025-12-01T00:00:00.000Z' };
    await repository.saveAttempt(record('late', late));
    await repository.saveAttempt(record('tie-z'));
    await repository.saveAttempt(record('tie-a'));
    await repository.saveAttempt(record('other', { workOrderId: 'wo-2' }));
    await repository.saveAttempt(record('early', early));
    // Saving a record again must not move it behind the records it ties with.
    await repository.saveAttempt(record('tie-z', { revision: 1 }));

    expect(ids(await repository.listAttemptsByWorkOrder('wo-1'))).toEqual(['early', 'tie-z', 'tie-a', 'late']);
    expect(ids(await repository.listAllAttempts())).toEqual(['late', 'tie-z', 'tie-a', 'other', 'early']);
    expect(ids(await repository.listAttemptsByWorkOrder('wo-2'))).toEqual(['other']);
    expect(await repository.listAttemptsByWorkOrder('wo-3')).toEqual([]);
  });

  it('returns a copy that a caller can change without changing the stored record', async () => {
    const repository = factory()();
    const input = record('a');
    await repository.saveAttempt(input);
    const change = (found: AttemptRecord | null | undefined): void => {
      (found as { state: string }).state = 'cancelled';
    };

    change(await repository.findAttemptById('a'));
    change((await repository.listAllAttempts())[0]);
    change((await repository.listAttemptsByWorkOrder('wo-1'))[0]);

    expect(await repository.findAttemptById('a')).toEqual(stored(input));
  });

  it('refuses to save an attempt that the next read would refuse', async () => {
    const open = factory();
    const kept = record('a');
    await open().saveAttempt(kept);
    const broken: ReadonlyArray<readonly [string, unknown]> = [
      ['kind', 'second'],
      ['state', 'finished'],
      ['outcome', 'secret-outcome'],
      ['stopReason', null],
      ['worktreePath', 7],
      ['sessionId', 7],
      ['fixNumber', Number.NaN],
      ['dispatchRevision', -1],
      ['completionReceipt', ['secret']],
      ['artifacts', 'secret'],
      ['usage', 7],
      ['runner', []],
      ['constructor', 'secret'],
    ];

    for (const [key, value] of broken) {
      const bad = { ...record('a', { revision: 1 }), [key]: value } as unknown as AttemptRecord;
      const error: unknown = await open()
        .saveAttempt(bad)
        .catch((failure: unknown) => failure);
      expect(error, key).toMatchObject({ name: 'AttemptRecordFieldError' });
      expect((error as Error).message, key).toBe(`Invalid field ${key} on attempt a: the record was not saved`);
    }

    expect(await open().listAllAttempts()).toEqual([stored(kept)]);
  });

  it('refuses to save an id that a store cannot give back', async () => {
    const open = factory();
    const kept = record('a');
    await open().saveAttempt(kept);
    const badIds = ['', 'x\u0000y', 'x\ud800', '\udc00x'];

    for (const bad of badIds) {
      await expect(open().saveAttempt(record(bad)), JSON.stringify(bad)).rejects.toThrow(
        'Invalid field id: the record was not saved',
      );
      await expect(open().saveAttempt(record('b', { workOrderId: bad })), JSON.stringify(bad)).rejects.toThrow(
        'Invalid field workOrderId on attempt b: the record was not saved',
      );
    }
    expect(await open().listAllAttempts()).toEqual([stored(kept)]);

    // A character outside the basic plane is a pair and stays a valid id.
    await open().saveAttempt(record('pair-\u{1F600}'));
    expect(ids(await open().listAllAttempts())).toContain('pair-\u{1F600}');
  });
});

interface Row {
  readonly id: string;
  readonly workOrderId: string;
  readonly body: string;
}

function insertRow(handle: StateDatabase, row: Row): void {
  handle.write((statements) => {
    statements.run(
      'INSERT INTO attempt (id, work_order_id, revision, body) VALUES (?, ?, 0, ?)',
      row.id,
      row.workOrderId,
      row.body,
    );
  });
}

function allRows(handle: StateDatabase): unknown[] {
  return handle.read((statements) => statements.all('SELECT * FROM attempt ORDER BY rowid'));
}

const goodBody = JSON.stringify(record('a'));

const unreadableRows: ReadonlyArray<readonly [string, Partial<Row>]> = [
  ['text that does not parse', { body: '{"id":"a",' }],
  ['null', { body: 'null' }],
  ['a number', { body: '7' }],
  ['an array', { body: `[${goodBody}]` }],
  ['an array-like object', { body: `{"0":${goodBody},"length":1}` }],
  ['no id', { body: JSON.stringify({ ...record('a'), id: undefined }) }],
  ['no work order id', { body: JSON.stringify({ ...record('a'), workOrderId: undefined }) }],
  ['a body over the size limit', { body: goodBody.padEnd(BODY_LIMIT + 1, ' ') }],
  ['another id than its column', { body: JSON.stringify(record('b')) }],
  ['another work order than its column', { body: JSON.stringify(record('a', { workOrderId: 'wo-2' })) }],
];

async function expectEveryUseToFail(
  database: { handle: StateDatabase; filePath: string },
  errorType: new (...args: never[]) => Error,
): Promise<void> {
  const repository = new AttemptRepositoryAdapter({ database });
  const before = allRows(database.handle);
  const uses = [
    () => repository.findAttemptById('a'),
    () => repository.listAllAttempts(),
    () => repository.listAttemptsByWorkOrder('wo-1'),
    () => repository.saveAttempt(record('a', { revision: 1 })),
  ];
  for (const use of uses) {
    const error: unknown = await use().then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(errorType);
    expect((error as { filePath: string }).filePath).toBe(database.filePath);
  }
  expect(allRows(database.handle)).toEqual(before);
}

describe('attempt repository over a database only', () => {
  it('refuses a row that does not parse, is too long, disagrees with its columns or has an unknown version, and fails the whole list', async () => {
    for (const [name, row] of unreadableRows) {
      const database = makeDatabase();
      insertRow(database.handle, {
        id: 'good',
        workOrderId: 'wo-1',
        body: JSON.stringify(record('good')),
      });
      insertRow(database.handle, { id: 'a', workOrderId: 'wo-1', body: goodBody, ...row });

      await expectEveryUseToFail(database, StateFileUnreadableError);
      const error: unknown = await new AttemptRepositoryAdapter({ database })
        .findAttemptById('a')
        .catch((failure: unknown) => failure);
      expect(error, name).toMatchObject({ quarantinePath: null });
      expect((error as Error).message, name).toContain('no quarantine was attempted');
      expect(
        readdirSync(database.dir).filter((entry) => !/^state\.db(-wal|-shm)?$/.test(entry)),
        name,
      ).toEqual([]);
    }

    const database = makeDatabase();
    insertRow(database.handle, {
      id: 'a',
      workOrderId: 'wo-1',
      body: JSON.stringify({ ...record('a'), schemaVersion: 2 }),
    });
    await expectEveryUseToFail(database, StateFileUnknownVersionError);
  });

  it('reads a row whose body is exactly at the size limit', async () => {
    const database = makeDatabase();
    insertRow(database.handle, { id: 'a', workOrderId: 'wo-1', body: goodBody.padEnd(BODY_LIMIT, ' ') });

    expect(await new AttemptRepositoryAdapter({ database }).findAttemptById('a')).toEqual(stored(record('a')));
  });

  it('refuses a save whose text is over the size limit and writes no row', async () => {
    const database = makeDatabase();
    const repository = new AttemptRepositoryAdapter({ database });

    await expect(repository.saveAttempt(record('a', { briefDigest: 'x'.repeat(BODY_LIMIT) }))).rejects.toThrow(
      'attempt a was not saved',
    );

    expect(allRows(database.handle)).toEqual([]);
  });

  it('refuses a stored body with a reserved key and changes no prototype', async () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const database = makeDatabase();
      insertRow(database.handle, {
        id: 'a',
        workOrderId: 'wo-1',
        body: `{"${key}":{"polluted":1},${goodBody.slice(1)}`,
      });

      await expectEveryUseToFail(database, StateFileUnreadableError);
    }
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('writes the record columns beside the body and null for values that are not strings', async () => {
    const database = makeDatabase();
    const repository = new AttemptRepositoryAdapter({ database });
    const full = record('a', { revision: 3, updatedAtIso: '2026-01-02T00:00:00.000Z' });
    const bare = record('b', { state: undefined, createdAtIso: undefined, updatedAtIso: undefined });

    await repository.saveAttempt(full);
    await repository.saveAttempt(bare);

    expect(allRows(database.handle)).toEqual([
      {
        id: 'a',
        work_order_id: 'wo-1',
        state: 'running',
        revision: 3,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
        body: JSON.stringify(stored(full)),
      },
      {
        id: 'b',
        work_order_id: 'wo-1',
        state: null,
        revision: 0,
        created_at: null,
        updated_at: null,
        body: JSON.stringify(stored(bare)),
      },
    ]);
  });

  it('looks one record or one work order up without reading the other rows', async () => {
    const database = makeDatabase();
    const repository = new AttemptRepositoryAdapter({ database });
    await repository.saveAttempt(record('a'));
    insertRow(database.handle, { id: 'bad', workOrderId: 'wo-2', body: 'not a record' });

    expect(await repository.findAttemptById('a')).toEqual(stored(record('a')));
    expect(ids(await repository.listAttemptsByWorkOrder('wo-1'))).toEqual(['a']);
  });

  it('two adapters on the same database file accept exactly one of two saves of the same revision', async () => {
    const database = makeDatabase();
    const second = new AttemptRepositoryAdapter({
      database: { handle: openAt(database.filePath), filePath: database.filePath },
    });
    await second.saveAttempt(record('a'));
    let competing: Promise<void> | undefined;
    // The second saver runs at the moment the first one asks for its write transaction.
    const handle: StateDatabase = {
      read: (work) => database.handle.read(work),
      write: (work) => {
        competing ??= second.saveAttempt(record('a', { revision: 1, state: 'ended' }));
        return database.handle.write(work);
      },
      writeCount: () => database.handle.writeCount(),
      close: () => {},
    };
    const first = new AttemptRepositoryAdapter({ database: { handle, filePath: database.filePath } });

    await expect(first.saveAttempt(record('a', { revision: 1, state: 'cancelled' }))).rejects.toBeInstanceOf(
      AttemptRevisionConflictError,
    );

    await expect(competing).resolves.toBeUndefined();
    expect((await first.findAttemptById('a'))?.state).toBe('ended');
  });

  it('refuses every save when read-only and writes no row', async () => {
    const database = makeDatabase();
    let touched = 0;
    const touch = (): never => {
      touched += 1;
      throw new Error('the database was touched');
    };
    const repository = new AttemptRepositoryAdapter({
      readOnly: true,
      database: { handle: { read: touch, write: touch, writeCount: touch, close: touch }, filePath: database.filePath },
    });

    await expect(repository.saveAttempt(record('a'))).rejects.toBeInstanceOf(ReadOnlyStateStoreError);

    expect(touched).toBe(0);
    expect(allRows(database.handle)).toEqual([]);
  });

  it('passes every database error through as the same object', async () => {
    const reasons: StateDatabaseReason[] = [
      'busy',
      'file-damaged',
      'file-unreadable',
      'write-failed',
      'statement-not-allowed',
      'transaction-ended',
      'closed',
    ];
    for (const reason of reasons) {
      const error = new StateDatabaseRefusedError(reason, '/data/state.db');
      const fail = (): never => {
        throw error;
      };
      const repository = new AttemptRepositoryAdapter({
        database: { handle: { read: fail, write: fail, writeCount: fail, close: fail }, filePath: '/data/state.db' },
      });

      await expect(repository.findAttemptById('a')).rejects.toBe(error);
      await expect(repository.listAllAttempts()).rejects.toBe(error);
      await expect(repository.listAttemptsByWorkOrder('wo-1')).rejects.toBe(error);
      await expect(repository.saveAttempt(record('a'))).rejects.toBe(error);
    }
  });

  it('signals a save with no state file', async () => {
    const signals: ChangeSignal[] = [];
    const repository = new AttemptRepositoryAdapter({
      database: makeDatabase(),
      changeSignal: { emit: (signal) => void signals.push(signal) },
    });

    await repository.saveAttempt(record('a'));

    expect(signals).toEqual([{ kind: 'attempt', id: 'a', stateFile: null, before: null, written: null }]);
  });

  it('refuses a database together with a state directory', () => {
    const database = makeDatabase();

    expect(() => new AttemptRepositoryAdapter({ database, stateDir: database.dir })).toThrow(
      'either a database or a state directory',
    );
  });
});
