import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../execution-records.js';
import { Attempt } from '../entities/Attempt.js';
import { readAttemptRecord } from '../execution-record-readers.js';
import {
  AttemptRepositoryAdapter,
  parseVersionedAttemptStateRecord,
} from '../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { StateFileUnreadableError } from '../../infrastructure/adapters/file-store.js';
import { openStateDatabase } from '../../infrastructure/state-database/state-database.js';
import { ensureWorkExecutionSchema } from '../../infrastructure/state-database/work-execution-schema.js';

const HEAD_A = 'a1b2c3d4'.repeat(5);
const HEAD_B = '0f1e2d3c'.repeat(5);
const BAD_HEX = 'g'.repeat(40);

const MALFORMED = { ok: false, reason: 'malformed' } as const;

/** A valid fix attempt carrying a resumed head, with every required field present. */
function resumedFix(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    schemaVersion: 1,
    id: 'att-resumed-1',
    workOrderId: 'wo-1',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: null,
    resumedFromHead: HEAD_A,
    worktreePath: '.lane/worktrees/abc',
    baseCommit: 'deadbeef',
    state: 'dispatching',
    revision: 0,
    outcome: null,
    briefDigest: 'sha256:abc',
    briefPackagePath: '.lane/briefs/abc.json',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    ownerDecisionReferences: [],
    createdAtIso: '2026-11-01T00:00:00.000Z',
    updatedAtIso: '2026-11-01T00:01:00.000Z',
    ...overrides,
  };
}

function withoutResumedHead(record: AttemptRecord): AttemptRecord {
  const copy = { ...record };
  delete copy.resumedFromHead;
  return copy;
}

function withOwnKey(record: AttemptRecord, key: string): unknown {
  if (key === '__proto__') {
    return JSON.parse(`{"${key}":{},${JSON.stringify(record).slice(1)}`) as unknown;
  }
  const raw = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
  Object.defineProperty(raw, key, { value: 1, enumerable: true, configurable: true, writable: true });
  return raw;
}

describe('attempt resumed head', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-resumed-head-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('accepts fix attempt with null priorAttemptId when resumedFromHead is a 40-hex SHA and round-trips through reader and repository', async () => {
    const record = resumedFix();
    const entityRecord = Attempt.fromRecord(record).toRecord();
    expect(entityRecord).toEqual(record);
    expect(entityRecord.resumedFromHead).toBe(HEAD_A);

    const plainRead = readAttemptRecord(record);
    const guardedRead = readAttemptRecord(record, { isProxy: types.isProxy });
    expect(plainRead).toEqual({ ok: true, record });
    expect(guardedRead).toEqual({ ok: true, record });
    if (!guardedRead.ok) {
      return;
    }
    expect(guardedRead.record.priorAttemptId).toBeNull();
    expect(guardedRead.record.resumedFromHead).toBe(HEAD_A);
    expect(Object.isFrozen(guardedRead.record)).toBe(true);

    const distinct = readAttemptRecord(resumedFix({ resumedFromHead: HEAD_B }), { isProxy: types.isProxy });
    expect(distinct.ok).toBe(true);
    if (distinct.ok) {
      expect(distinct.record.resumedFromHead).toBe(HEAD_B);
      expect(distinct.record.resumedFromHead).not.toBe(guardedRead.record.resumedFromHead);
    }

    expect(parseVersionedAttemptStateRecord(JSON.parse(JSON.stringify(record)))).toEqual({
      status: 'ok',
      record,
      schemaVersion: 1,
    });

    const fileAdapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await fileAdapter.saveAttempt(record);
    expect(await fileAdapter.findAttemptById(record.id)).toEqual(record);

    const databaseFile = path.join(tempDir, 'work-execution.db');
    const handle = openStateDatabase({ filePath: databaseFile, create: true });
    ensureWorkExecutionSchema(handle);
    const dbAdapter = new AttemptRepositoryAdapter({ database: { handle, filePath: databaseFile } });
    await dbAdapter.saveAttempt(resumedFix({ id: 'att-resumed-db' }));
    expect(await dbAdapter.findAttemptById('att-resumed-db')).toEqual(
      resumedFix({ id: 'att-resumed-db' }),
    );

    // An ordinary fix attempt with a prior id still reads without the new field.
    const ordinary = withoutResumedHead(
      resumedFix({ id: 'att-ordinary', priorAttemptId: 'att-prior' }),
    );
    expect(readAttemptRecord(ordinary)).toEqual({ ok: true, record: ordinary });
    expect(parseVersionedAttemptStateRecord(JSON.parse(JSON.stringify(ordinary))).status).toBe('ok');
  });

  it('refuses resumedFromHead on initial attempts and non-hex SHAs', async () => {
    const invalid: AttemptRecord[] = [
      resumedFix({ kind: 'initial', fixNumber: 0 }),
      resumedFix({ resumedFromHead: BAD_HEX }),
      resumedFix({ resumedFromHead: HEAD_A.toUpperCase() }),
      resumedFix({ resumedFromHead: HEAD_A.slice(0, 39) }),
      resumedFix({ resumedFromHead: HEAD_A + 'a' }),
      resumedFix({ resumedFromHead: null as unknown as string }),
      resumedFix({ resumedFromHead: 7 as unknown as string }),
    ];
    for (const record of invalid) {
      expect(() => Attempt.fromRecord(record), String(record.resumedFromHead)).toThrow();
      expect(readAttemptRecord(record), String(record.resumedFromHead)).toEqual(MALFORMED);
      expect(readAttemptRecord(record, { isProxy: types.isProxy }), String(record.resumedFromHead)).toEqual(
        MALFORMED,
      );
      expect(parseVersionedAttemptStateRecord(JSON.parse(JSON.stringify(record))), String(record.resumedFromHead)).toEqual({
        status: 'invalid',
      });
    }
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.saveAttempt(resumedFix({ kind: 'initial', fixNumber: 0 }))).rejects.toThrow(
      /resumedFromHead/,
    );
    await expect(adapter.saveAttempt(resumedFix({ resumedFromHead: BAD_HEX }))).rejects.toThrow(/resumedFromHead/);
  });

  it('refuses fix attempt with null priorAttemptId when resumedFromHead is absent', async () => {
    for (const record of [
      withoutResumedHead(resumedFix()),
      resumedFix({ resumedFromHead: undefined }),
    ]) {
      expect(() => Attempt.fromRecord(record)).toThrow();
      expect(readAttemptRecord(record)).toEqual(MALFORMED);
      expect(readAttemptRecord(record, { isProxy: types.isProxy })).toEqual(MALFORMED);
      expect(parseVersionedAttemptStateRecord(JSON.parse(JSON.stringify(record)))).toEqual({ status: 'invalid' });
    }
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.saveAttempt(withoutResumedHead(resumedFix()))).rejects.toThrow(/priorAttemptId/);
  });

  it('refuses mutating resumedFromHead on an existing attempt', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const original = resumedFix();
    await adapter.saveAttempt(original);

    const changed = { ...original, resumedFromHead: HEAD_B, revision: 1 };
    await expect(adapter.saveAttempt(changed)).rejects.toThrow(/Immutable attempt identity changed.*resumedFromHead/);

    const removed = {
      ...withoutResumedHead(original),
      priorAttemptId: 'att-prior',
      revision: 1,
    };
    await expect(adapter.saveAttempt(removed)).rejects.toThrow(/Immutable attempt identity changed.*resumedFromHead/);

    expect(await adapter.findAttemptById(original.id)).toEqual(original);
  });

  it('refuses hostile runtime inputs, Proxies, and prototype-polluting keys on readAttemptRecord', () => {
    const base = resumedFix();
    const sparse: string[] = ['a', 'b'];
    delete sparse[0];
    const enormousArrayLike = { length: 2 ** 32 - 1, 0: 'a' };
    const lyingArrayLike = { length: 1_000_000, 0: 'a' };
    const nonIterableArrayField = { ...base, ownerDecisionReferences: { length: 1, 0: 'a' } as never };
    const sparseArrayField = { ...base, ownerDecisionReferences: sparse as never };
    const enormousArrayField = { ...base, ownerDecisionReferences: enormousArrayLike as never };
    const lyingArrayField = { ...base, ownerDecisionReferences: lyingArrayLike as never };
    const wideInput = { ...base } as Record<string, unknown>;
    for (let index = 0; index < 20_000; index += 1) {
      wideInput[`extra-${String(index)}`] = 'filler';
    }
    const overlongString = { ...base, ownerDecisionReferences: ['x'.repeat(100_000)] };

    const plainHostile: readonly (readonly [string, unknown])[] = [
      ['null', null],
      ['undefined', undefined],
      ['number root', 7],
      ['string root', 'not-a-record'],
      ['array root', []],
      ['array-like root with enormous length', enormousArrayLike],
      ['non-iterable where an array is declared', nonIterableArrayField],
      ['sparse array inside an array field', sparseArrayField],
      ['array-like field with enormous length', enormousArrayField],
      ['array-like field with lying length', lyingArrayField],
      ['number where a string is declared', { ...base, id: 7 }],
      ['string where a number is declared', { ...base, fixNumber: '1' }],
      ['number resumedFromHead', { ...base, resumedFromHead: 7 }],
      ['null resumedFromHead', { ...base, resumedFromHead: null }],
      ['__proto__ own key', withOwnKey(base, '__proto__')],
      ['constructor own key', withOwnKey(base, 'constructor')],
      ['prototype own key', withOwnKey(base, 'prototype')],
    ];
    for (const [label, input] of plainHostile) {
      expect(readAttemptRecord(input), label).toEqual(MALFORMED);
      expect(readAttemptRecord(input, { isProxy: types.isProxy }), `${label} (guarded)`).toEqual(MALFORMED);
    }
    // Cost-bound cases: the snapshot kernel's key and string limits bound the read.
    expect(readAttemptRecord(wideInput, { isProxy: types.isProxy }), 'wide input').toEqual(MALFORMED);
    expect(readAttemptRecord(overlongString, { isProxy: types.isProxy }), 'overlong string').toEqual(MALFORMED);

    let getterCalls = 0;
    const throwingGetter: Record<string, unknown> = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    Object.defineProperty(throwingGetter, 'resumedFromHead', {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return HEAD_A;
      },
    });
    expect(readAttemptRecord(throwingGetter, { isProxy: types.isProxy })).toEqual(MALFORMED);
    expect(readAttemptRecord(throwingGetter)).toEqual(MALFORMED);
    expect(getterCalls).toBe(0);

    let trapCalls = 0;
    let nestedTrapCalls = 0;
    const nestedProxy = new Proxy(['a'], {
      get() {
        nestedTrapCalls += 1;
        return undefined as never;
      },
      ownKeys() {
        nestedTrapCalls += 1;
        return [];
      },
    });
    const proxy = new Proxy(base, {
      get() {
        trapCalls += 1;
        return undefined as never;
      },
      ownKeys() {
        trapCalls += 1;
        return [];
      },
      getOwnPropertyDescriptor() {
        trapCalls += 1;
        return undefined;
      },
      getPrototypeOf() {
        trapCalls += 1;
        return Object.prototype;
      },
      has() {
        trapCalls += 1;
        return false;
      },
    });
    expect(readAttemptRecord(proxy, { isProxy: types.isProxy })).toEqual(MALFORMED);
    expect(trapCalls).toBe(0);
    expect(readAttemptRecord({ ...base, ownerDecisionReferences: nestedProxy as never }, { isProxy: types.isProxy })).toEqual(
      MALFORMED,
    );
    expect(nestedTrapCalls).toBe(0);
  });

  it('rejects a stored malformed resumedFromHead on file and database loads', async () => {
    const badHead = { ...resumedFix(), resumedFromHead: BAD_HEX };
    const file = path.join(tempDir, 'attempts.json');
    await fs.writeFile(file, JSON.stringify([badHead]), 'utf8');
    await expect(new AttemptRepositoryAdapter({ stateDir: tempDir }).findAttemptById(badHead.id)).rejects.toBeInstanceOf(
      StateFileUnreadableError,
    );

    const databaseFile = path.join(tempDir, 'work-execution.db');
    const handle = openStateDatabase({ filePath: databaseFile, create: true });
    ensureWorkExecutionSchema(handle);
    handle.write((statements) => {
      statements.run(
        'INSERT INTO attempt (id, work_order_id, state, revision, created_at, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
        badHead.id,
        badHead.workOrderId,
        badHead.state,
        badHead.revision,
        badHead.createdAtIso,
        badHead.updatedAtIso,
        JSON.stringify(badHead),
      );
    });
    await expect(
      new AttemptRepositoryAdapter({ database: { handle, filePath: databaseFile } }).findAttemptById(badHead.id),
    ).rejects.toBeInstanceOf(StateFileUnreadableError);
  });
});
