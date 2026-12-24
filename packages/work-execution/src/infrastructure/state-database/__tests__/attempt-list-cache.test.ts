import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptRepositoryAdapter } from '../../adapters/AttemptRepositoryAdapter.adapter.js';
import { StateFileUnreadableError } from '../../adapters/file-store.js';
import { StateDatabaseRefusedError } from '../open-state-connection.js';
import { openStateDatabase, type StateDatabase, type StateStatements } from '../state-database.js';
import { ensureWorkExecutionSchema } from '../work-execution-schema.js';

const dirs: string[] = [];
const handles: StateDatabase[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openAt(filePath: string): StateDatabase {
  const handle = openStateDatabase({ filePath, create: false });
  handles.push(handle);
  ensureWorkExecutionSchema(handle);
  return handle;
}

function makeDatabase(): { handle: StateDatabase; filePath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-list-cache-'));
  dirs.push(dir);
  const filePath = join(dir, 'state.db');
  writeFileSync(filePath, '', { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return { handle: openAt(filePath), filePath };
}

interface Spy {
  readonly handle: StateDatabase;
  /** The statements of each `read`, in order. */
  readonly reads: string[][];
  /** Runs once, directly after the next `read` has returned. */
  afterRead?: () => Promise<void>;
  /** Thrown once by the next `read`, after its work ran. */
  failRead?: Error;
  /** Replaces the row that answers `PRAGMA data_version`. */
  versionAnswer?: { readonly row: unknown };
  pending?: Promise<void>;
}

function spyOn(inner: StateDatabase): Spy {
  const reads: string[][] = [];
  const watch = (statements: StateStatements, seen: string[]): StateStatements => ({
    run: (sql, ...values) => statements.run(sql, ...values),
    get: (sql, ...values) => {
      seen.push(sql);
      const row = statements.get(sql, ...values);
      return sql === 'PRAGMA data_version' && spy.versionAnswer !== undefined ? spy.versionAnswer.row : row;
    },
    all: (sql, ...values) => {
      seen.push(sql);
      return statements.all(sql, ...values);
    },
  });
  const spy: Spy = {
    reads,
    handle: {
      read: (work) => {
        const seen: string[] = [];
        reads.push(seen);
        const result = inner.read((statements) => work(watch(statements, seen)));
        const { afterRead, failRead } = spy;
        spy.afterRead = undefined;
        spy.failRead = undefined;
        spy.pending = afterRead?.();
        if (failRead !== undefined) throw failRead;
        return result;
      },
      write: (work) => inner.write(work),
      writeCount: () => inner.writeCount(),
      close: () => inner.close(),
    },
  };
  return spy;
}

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

const over = (handle: StateDatabase, filePath: string): AttemptRepositoryAdapter =>
  new AttemptRepositoryAdapter({ database: { handle, filePath } });

/** A spied adapter over a fresh database that holds attempt `a` and has listed it once. */
async function listedOnce() {
  const database = makeDatabase();
  const spy = spyOn(database.handle);
  const repository = over(spy.handle, database.filePath);
  await repository.saveAttempt(record('a'));
  await repository.listAllAttempts();
  return { ...database, spy, repository };
}

const list = async (repository: AttemptRepositoryAdapter): Promise<string[]> =>
  (await repository.listAllAttempts()).map((entry) => `${entry.id}:${entry.state}`).sort();

const selectedRows = (statements: readonly string[] | undefined): boolean =>
  (statements ?? []).some((sql) => sql.startsWith('SELECT'));

describe('the attempt list over a state database', () => {
  it('a second list with no change selects no rows', async () => {
    const { spy, repository } = await listedOnce();
    expect(selectedRows(spy.reads.at(-1))).toBe(true);

    expect(await list(repository)).toEqual(['a:running']);

    expect(spy.reads.at(-1)).toEqual(['PRAGMA data_version']);
  });

  it('lists a save made through the same handle and one made through another connection', async () => {
    const { spy, repository, filePath } = await listedOnce();

    await repository.saveAttempt(record('a', { revision: 1, state: 'ended' }));
    expect(await list(repository)).toEqual(['a:ended']);

    await over(openAt(filePath), filePath).saveAttempt(record('b'));
    expect(await list(repository)).toEqual(['a:ended', 'b:running']);
    expect(selectedRows(spy.reads.at(-1))).toBe(true);
  });

  it("two adapters on one handle see each other's saves", async () => {
    const { handle, filePath } = makeDatabase();
    const first = over(handle, filePath);
    const second = over(handle, filePath);
    expect(await list(first)).toEqual([]);
    expect(await list(second)).toEqual([]);

    await first.saveAttempt(record('a'));
    expect(await list(second)).toEqual(['a:running']);

    await second.saveAttempt(record('b'));
    expect(await list(first)).toEqual(['a:running', 'b:running']);
  });

  it('lists a row written directly through the handle without the adapter', async () => {
    const { handle, repository } = await listedOnce();

    handle.write((statements) => {
      statements.run(
        'INSERT INTO attempt (id, work_order_id, revision, body) VALUES (?, ?, 0, ?)',
        'raw',
        'wo-1',
        JSON.stringify(record('raw')),
      );
    });

    expect(await list(repository)).toEqual(['a:running', 'raw:running']);
  });

  it('takes the data version and the rows from one read', async () => {
    const { handle, filePath } = makeDatabase();
    const spy = spyOn(handle);
    const repository = over(spy.handle, filePath);
    await repository.saveAttempt(record('a'));
    const other = over(openAt(filePath), filePath);
    spy.afterRead = () => other.saveAttempt(record('b'));

    expect(await list(repository)).toEqual(['a:running']);
    const firstList = [...spy.reads];
    await spy.pending;

    expect(await list(repository)).toEqual(['a:running', 'b:running']);
    expect(firstList).toHaveLength(1);
    expect(firstList[0]?.[0]).toBe('PRAGMA data_version');
    expect(selectedRows(firstList[0])).toBe(true);
  });

  it('gives copies that a caller can change without changing the next list', async () => {
    const { handle, filePath } = makeDatabase();
    const repository = over(handle, filePath);
    await repository.saveAttempt(record('a', { artifacts: { n: 1 } as unknown as AttemptRecord['artifacts'] }));
    const spoil = async (): Promise<void> => {
      const [found] = await repository.listAllAttempts();
      (found as unknown as { state: string }).state = 'cancelled';
      (found?.artifacts as unknown as { n: number }).n = 9;
    };

    await spoil(); // the list that read the rows
    await spoil(); // a list served from what was kept

    expect(await repository.listAllAttempts()).toMatchObject([{ state: 'running', artifacts: { n: 1 } }]);
  });

  it('reads again after a failed read and after a failed save', async () => {
    const { spy, repository, filePath } = await listedOnce();
    const busy = new StateDatabaseRefusedError('busy', filePath);
    spy.failRead = busy;
    await expect(repository.listAllAttempts()).rejects.toBe(busy);
    expect(await list(repository)).toEqual(['a:running']);
    expect(selectedRows(spy.reads.at(-1))).toBe(true);

    await expect(repository.saveAttempt(record('a', { revision: 5 }))).rejects.toThrow();
    expect(await list(repository)).toEqual(['a:running']);
    expect(selectedRows(spy.reads.at(-1))).toBe(true);

    openAt(filePath).write((statements) => {
      statements.run('UPDATE attempt SET body = ? WHERE id = ?', 'not a record', 'a');
    });
    await expect(repository.listAllAttempts()).rejects.toBeInstanceOf(StateFileUnreadableError);
    await expect(repository.listAllAttempts()).rejects.toBeInstanceOf(StateFileUnreadableError);
  });

  it('allows the data version in a read and refuses it in a write', () => {
    const { handle } = makeDatabase();
    const ask = (statements: StateStatements, sql: string): unknown => statements.get(sql);

    expect(handle.read((statements) => ask(statements, 'PRAGMA data_version'))).toHaveProperty('data_version');
    const refusals: ReadonlyArray<() => unknown> = [
      () => handle.write((statements) => ask(statements, 'PRAGMA data_version')),
      () => handle.read((statements) => ask(statements, 'PRAGMA data_version = 1')),
      () => handle.read((statements) => ask(statements, 'PRAGMA data_version(1)')),
      () => handle.read((statements) => ask(statements, 'PRAGMA journal_mode')),
    ];
    for (const refusal of refusals) {
      expect(refusal).toThrow(expect.objectContaining({ reason: 'statement-not-allowed' }));
    }
  });

  it('reads the rows every time when the data version answer is not a whole number', async () => {
    const answers: unknown[] = [
      undefined,
      null,
      {},
      { data_version: null },
      { data_version: '1' },
      { data_version: 1.5 },
      { data_version: -1 },
    ];
    const { spy, repository } = await listedOnce();

    for (const row of answers) {
      spy.versionAnswer = { row };
      for (const turn of [1, 2]) {
        expect(await list(repository)).toEqual(['a:running']);
        expect(selectedRows(spy.reads.at(-1)), `${JSON.stringify(row)} turn ${turn}`).toBe(true);
      }
    }
  });
});
