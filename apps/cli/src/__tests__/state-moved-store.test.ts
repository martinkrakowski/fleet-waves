/** `state check`, `state compact` and `state restore` over an attempt store that moved to the database. */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ensureWorkExecutionSchema,
  formatStoreMarker,
  openStateDatabase,
  writeAttemptRow,
  type AttemptRecord,
} from '@fleet/work-execution';

import { runCli, type CliIo } from '../index.js';
import { planCompaction, stateCommand } from '../state.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const GENERATION = '0123456789abcdef0123456789abcdef';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-state-moved-'));
  dirs.push(dir);
  return dir;
}

async function run(dir: string, ...words: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t) };
  const code = await runCli(['--state-dir', dir, 'state', ...words], io);
  return { code, out: out.join(''), err: err.join('') };
}

const databaseFile = (dir: string): string => path.join(dir, 'work-execution.db');
const stateFile = (dir: string, name: string): string => path.join(dir, name);
const read = (dir: string, name: string): string => readFileSync(stateFile(dir, name), 'utf8');
const seed = (dir: string, name: string, records: unknown): void =>
  writeFileSync(stateFile(dir, name), `${JSON.stringify(records, null, 2)}\n`);

const attempt = (id: string, state: string): AttemptRecord =>
  ({
    schemaVersion: 1,
    id,
    workOrderId: 'w1',
    state,
    revision: 0,
    priorAttemptId: null,
    createdAtIso: '2026-11-01T00:00:00.000Z',
    updatedAtIso: '2026-11-01T00:00:00.000Z',
  }) as unknown as AttemptRecord;

const journalEntry = (id: string, attemptId: string, status: string) => ({
  id,
  attemptId,
  workOrderId: 'w1',
  action: 'collect',
  baseCommit: 'c1',
  recordedAtIso: '2026-11-01T00:00:00.000Z',
  status,
  sessionId: null,
  detail: null,
});

/** A state directory whose attempt store is in the database, under a marker. */
function switched(records: readonly AttemptRecord[]): string {
  const dir = makeDir();
  const database = openStateDatabase({ filePath: databaseFile(dir), create: true });
  try {
    ensureWorkExecutionSchema(database);
    database.write((statements) => {
      statements.run(
        "INSERT INTO store_state (store, mode, generation, changed_at) VALUES ('attempts', 'database', ?, ?)",
        GENERATION,
        '2026-11-01T00:00:00.000Z',
      );
      for (const record of records) writeAttemptRow(statements, record);
    });
  } finally {
    database.close();
  }
  writeFileSync(stateFile(dir, 'attempts.json'), formatStoreMarker('attempts', GENERATION));
  return dir;
}

function change(dir: string, sql: string): void {
  const database = new DatabaseSync(databaseFile(dir));
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

function rowIds(dir: string): unknown[] {
  const database = new DatabaseSync(databaseFile(dir), { readOnly: true });
  try {
    return database
      .prepare('SELECT id FROM attempt ORDER BY id')
      .all()
      .map((row) => (row as { id: unknown }).id);
  } finally {
    database.close();
  }
}

const LIVE_RUN = {
  version: 1,
  runId: `run-01J${'0'.repeat(23)}`,
  workOrderId: 'w1',
  tier: 1,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': null, fix: null, review: null },
  round: 0,
  attemptIds: ['att-done'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy@1',
};

const TWO = [attempt('att-done', 'collected'), attempt('att-live', 'running')];

/** Each way a marker's database can be unusable, with the detail `state check` gives. */
const BROKEN: readonly (readonly [string, (dir: string) => void, string])[] = [
  ['missing', (dir) => rmSync(databaseFile(dir)), 'the database is missing'],
  ['empty', (dir) => writeFileSync(databaseFile(dir), ''), 'the database is empty or not a file'],
  [
    'damaged',
    (dir) => {
      writeFileSync(databaseFile(dir), 'not a database '.repeat(200));
      chmodSync(databaseFile(dir), 0o600);
    },
    'the database was refused (file-damaged)',
  ],
  [
    'readable by others',
    (dir) => chmodSync(databaseFile(dir), 0o644),
    'the database was refused (file-permissions)',
  ],
  [
    'another generation',
    (dir) => change(dir, `UPDATE store_state SET generation = '${'f'.repeat(32)}'`),
    'the database was refused (generation-differs)',
  ],
  [
    'another mode',
    (dir) => change(dir, "UPDATE store_state SET mode = 'shadow'"),
    'the database was refused (not-switched)',
  ],
  [
    'no row',
    (dir) => change(dir, 'DELETE FROM store_state'),
    'the database was refused (not-switched)',
  ],
  [
    'a row that is not a record',
    (dir) => change(dir, `UPDATE attempt SET body = '{"id":"att-done","workOrderId":null}' WHERE id = 'att-done'`),
    'the database rows could not be read',
  ],
];

describe('state commands over a moved attempt store', () => {
  it('state check reads a moved store and reports its record count', async () => {
    const dir = switched([...TWO, attempt('att-third', 'collected')]);
    const marker = read(dir, 'attempts.json');

    const result = await run(dir, 'check');
    expect(result.code).toBe(0);
    expect(result.out).toContain('attempts.json: ok (3 records, schemaVersion 1)\n');
    expect(read(dir, 'attempts.json')).toBe(marker);
    expect(rowIds(dir)).toEqual(['att-done', 'att-live', 'att-third']);
  });

  it('state check names a moved store whose database is missing, damaged or of another generation', async () => {
    for (const [name, breakIt, detail] of BROKEN) {
      const dir = switched(TWO);
      breakIt(dir);
      const present = existsSync(databaseFile(dir));

      const result = await run(dir, 'check');
      expect(result.code, name).toBe(1);
      expect(result.out, name).toContain(`attempts.json: unreadable: ${detail}\n`);
      expect(existsSync(databaseFile(dir)), name).toBe(present);

      seed(dir, 'journal.json', [journalEntry('j-done', 'att-done', 'completed')]);
      const journal = read(dir, 'journal.json');
      const compacted = await run(dir, 'compact', '--yes');
      expect(compacted.code, name).toBe(1);
      expect(compacted.err, name).toBe('state compact refused: attempts.json is not readable\n');
      expect(read(dir, 'journal.json'), name).toBe(journal);
    }
  });

  it('state compact keeps attempts and removes only entries of removable attempts in the database', async () => {
    const dir = switched(TWO);
    const marker = read(dir, 'attempts.json');
    seed(dir, 'journal.json', [
      journalEntry('j-done', 'att-done', 'completed'),
      journalEntry('j-live', 'att-live', 'completed'),
    ]);
    const entries = (): string[] =>
      (JSON.parse(read(dir, 'journal.json')) as { id: string }[]).map((entry) => entry.id);
    expect(entries()).toHaveLength(2);

    const result = await run(dir, 'compact', '--yes');
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.out).toContain('attempts.json: kept (in the database)\n');
    expect(result.out).toContain('compacted journal.json: 2 -> 1 records\n');
    expect(entries()).toEqual(['j-live']);
    expect(read(dir, 'attempts.json')).toBe(marker);
    expect(rowIds(dir)).toEqual(['att-done', 'att-live']);

    // The removable attempt stays in the database, so a second run has nothing left to do.
    const again = await run(dir, 'compact', '--yes');
    expect(again).toEqual({
      code: 0,
      out: 'attempts.json: kept (in the database)\nstate compact: nothing to compact\n',
      err: '',
    });
  });

  it('state restore refuses to overwrite a marker', async () => {
    const dir = switched(TWO);
    const marker = read(dir, 'attempts.json');
    const copy = 'attempts.json.20261025T101500.123Z-0.0123456789ab';
    mkdirSync(stateFile(dir, 'quarantine'));
    seed(dir, path.join('quarantine', copy), [attempt('old', 'collected')]);

    const result = await run(dir, 'restore', 'attempts.json', '--from', copy, '--yes');
    expect(result).toEqual({
      code: 1,
      out: 'nothing changed\n',
      err: 'attempts.json holds a marker: the records are in the database; switch back before restoring\n',
    });
    expect(read(dir, 'attempts.json')).toBe(marker);
  });

  it('state check leaves the database as it is: no mode switch and no schema', async () => {
    const dir = switched(TWO);
    change(dir, 'PRAGMA journal_mode = DELETE');
    const before = readFileSync(databaseFile(dir));
    expect((await run(dir, 'check')).out).toContain('attempts.json: ok (2 records, schemaVersion 1)\n');
    expect(readFileSync(databaseFile(dir))).toEqual(before);

    change(dir, 'PRAGMA user_version = 0');
    const unversioned = readFileSync(databaseFile(dir));
    const result = await run(dir, 'check');
    expect(result.out).toContain('attempts.json: unreadable: the database was refused (schema-version-unknown)\n');
    expect(readFileSync(databaseFile(dir))).toEqual(unversioned);
  });

  it('the compaction plan of a moved store lists no attempt as removable', async () => {
    const dir = switched(TWO);
    seed(dir, 'journal.json', [journalEntry('j-done', 'att-done', 'completed')]);
    const plan = await planCompaction(dir);
    if (typeof plan === 'string') throw new Error(plan);
    expect([...plan.removable[0]!]).toEqual([]);
    expect([...plan.removable[1]!]).toEqual(['j-done']);
    expect(plan.keepLists[0]).toHaveLength(2);
  });

  it('state compact still refuses when a run takes up an attempt whose entries it would remove', async () => {
    const dir = switched(TWO);
    seed(dir, 'journal.json', [journalEntry('j-done', 'att-done', 'completed')]);
    const journal = read(dir, 'journal.json');
    const err: string[] = [];
    const code = await stateCommand(['compact'], { stdout: () => {}, stderr: (t) => err.push(t) }, {
      stateDir: dir,
      confirm: async () => {
        seed(dir, 'lane-runs.json', [LIVE_RUN]);
        return true;
      },
    });
    expect(err.join('')).toBe('state compact refused: the lane runs changed while the plan was being made\n');
    expect(code).toBe(1);
    expect(read(dir, 'journal.json')).toBe(journal);
  });

  it('guard of old behaviour: leaves a store without a marker as before', async () => {
    const dir = makeDir();
    seed(dir, 'attempts.json', TWO);
    seed(dir, 'journal.json', [journalEntry('j-done', 'att-done', 'completed')]);

    expect((await run(dir, 'check')).out).toContain('attempts.json: ok (2 records, schemaVersion 1)\n');
    const result = await run(dir, 'compact', '--yes');
    expect(result.code).toBe(0);
    expect(result.out).toContain('compacted attempts.json: 2 -> 1 records\n');
    expect(result.out).not.toContain('in the database');
    expect(existsSync(databaseFile(dir))).toBe(false);

    // A list that only looks like a marker is an unsupported version, as before.
    seed(dir, 'attempts.json', [{ schemaVersion: 'database', store: 'attempts' }]);
    expect((await run(dir, 'check')).out).toContain('attempts.json: unsupported schemaVersion at record 0');
  });
});
