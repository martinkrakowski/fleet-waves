import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AttemptRepositoryAdapter } from '../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { StateFileUnreadableError } from '../../infrastructure/adapters/file-store.js';
import { openStateDatabase, type StateDatabase } from '../../infrastructure/state-database/state-database.js';
import { ensureWorkExecutionSchema } from '../../infrastructure/state-database/work-execution-schema.js';
import { readAttemptRecord } from '../execution-record-readers.js';
import { inheritedLaneFolder, laneFolderFormOf, type AttemptRecord, type LaneFolderRecord } from '../execution-records.js';

const BASE = 'a1b2c3d4'.repeat(5);
const HEAD = '0f1e2d3c'.repeat(5);
const OWN: LaneFolderRecord = { form: 'own', baseCommit: BASE, receivedHead: HEAD };
const REPLACING = { replacedCommit: HEAD, commit: 'e'.repeat(40), newBaseCommit: 'f'.repeat(40) };

/** The key order is the one a stored record has, so the text of a saved record can be compared. */
function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/att-1',
    baseCommit: BASE,
    state: 'running',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-11-01T00:00:00.000Z',
    updatedAtIso: '2026-11-01T00:00:00.000Z',
    schemaVersion: 1,
    revision: 0,
    ...overrides,
  };
}

/** Values that are no lane folder block: an unknown form, or an own form without usable commits. */
const BAD_BLOCKS: readonly unknown[] = [
  null,
  'own',
  [],
  {},
  { form: 'other' },
  { form: 'OWN', baseCommit: BASE, receivedHead: null },
  { form: 'own' },
  { form: 'own', baseCommit: BASE },
  { form: 'own', receivedHead: HEAD },
  { form: 'own', baseCommit: 'main', receivedHead: null },
  { form: 'own', baseCommit: BASE.toUpperCase(), receivedHead: null },
  { form: 'own', baseCommit: BASE, receivedHead: '' },
  { form: 'own', baseCommit: BASE, receivedHead: HEAD.slice(1) },
  // A replacement that is there has all three commits.
  { ...OWN, replacing: null },
  { ...OWN, replacing: HEAD },
  { ...OWN, replacing: {} },
  { ...OWN, replacing: { ...REPLACING, replacedCommit: undefined } },
  { ...OWN, replacing: { ...REPLACING, commit: 'main' } },
  { ...OWN, replacing: { ...REPLACING, newBaseCommit: BASE.slice(1) } },
];

describe('attempt lane folder', () => {
  let tempDir: string;
  let handles: StateDatabase[];

  beforeEach(async () => {
    handles = [];
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-folder-test-'));
  });

  afterEach(async () => {
    for (const handle of handles) {
      handle.close();
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** One store of each kind, by name. */
  function stores(): readonly (readonly [string, AttemptRepositoryAdapter])[] {
    const filePath = path.join(tempDir, 'work-execution.db');
    const handle = openStateDatabase({ filePath, create: true });
    handles.push(handle);
    ensureWorkExecutionSchema(handle);
    return [
      ['memory', new AttemptRepositoryAdapter()],
      ['file', new AttemptRepositoryAdapter({ stateDir: tempDir })],
      ['database', new AttemptRepositoryAdapter({ database: { handle, filePath } })],
    ];
  }

  it('reads both forms back as they were stored, in the reader and in every store', async () => {
    const blocks: readonly LaneFolderRecord[] = [
      { form: 'worktree' },
      { form: 'own', baseCommit: BASE, receivedHead: null },
      OWN,
      { form: 'own', baseCommit: 'c'.repeat(64), receivedHead: 'd'.repeat(64) },
      { ...OWN, replacing: REPLACING },
    ];
    const all = stores();
    for (const [index, laneFolder] of blocks.entries()) {
      const record = attempt({ id: `att-${index}`, laneFolder });
      expect(readAttemptRecord(record)).toEqual({ ok: true, record });
      expect(readAttemptRecord(record, { isProxy: types.isProxy })).toEqual({ ok: true, record });
      for (const [name, store] of all) {
        await store.saveAttempt(record);
        expect(await store.findAttemptById(record.id), name).toEqual(record);
      }
    }
  });

  it('takes a record without the field for a worktree and saves it with the same bytes as before', async () => {
    const record = attempt();
    expect(laneFolderFormOf(record)).toBe('worktree');
    expect(laneFolderFormOf(attempt({ laneFolder: OWN }))).toBe('own');
    const read = readAttemptRecord(record);
    expect(read.ok && Object.hasOwn(read.record, 'laneFolder')).toBe(false);

    const file = path.join(tempDir, 'attempts.json');
    const other = attempt({ id: 'att-2' });
    await fs.writeFile(file, `${JSON.stringify([record], null, 2)}\n`, 'utf8');
    await new AttemptRepositoryAdapter({ stateDir: tempDir }).saveAttempt(other);
    expect(await fs.readFile(file, 'utf8')).toBe(`${JSON.stringify([record, other], null, 2)}\n`);
  });

  it('refuses an unknown form and an own form without its commits, on read and on save', async () => {
    const all = stores();
    for (const laneFolder of BAD_BLOCKS) {
      const label = JSON.stringify(laneFolder);
      const record = attempt({ laneFolder: laneFolder as LaneFolderRecord });
      expect(readAttemptRecord(record), label).toEqual({ ok: false, reason: 'malformed' });
      for (const [name, store] of all) {
        await expect(store.saveAttempt(record), `${name} ${label}`).rejects.toThrow('Invalid field laneFolder');
      }
      const dir = await fs.mkdtemp(path.join(tempDir, 'stored-'));
      await fs.writeFile(path.join(dir, 'attempts.json'), JSON.stringify([record]), 'utf8');
      const reading = new AttemptRepositoryAdapter({ stateDir: dir }).findAttemptById(record.id);
      await expect(reading, label).rejects.toBeInstanceOf(StateFileUnreadableError);
    }
  });

  it('refuses a save that changes the form of a stored attempt and lets the commits move on', async () => {
    const moved: LaneFolderRecord = { form: 'own', baseCommit: HEAD, receivedHead: BASE };
    for (const [name, store] of stores()) {
      await store.saveAttempt(attempt({ laneFolder: OWN }));
      await store.saveAttempt(attempt({ laneFolder: moved, revision: 1 }));
      expect((await store.findAttemptById('att-1'))?.laneFolder, name).toEqual(moved);
      await expect(store.saveAttempt(attempt({ revision: 2 })), name).rejects.toThrow(/identity changed.*laneFolder/);
      await store.saveAttempt(attempt({ id: 'att-2' }));
      await expect(store.saveAttempt(attempt({ id: 'att-2', laneFolder: OWN, revision: 1 })), name).rejects.toThrow(
        /identity changed.*laneFolder/,
      );
    }
  });

  it('leaves the replacement out of a record that has none', () => {
    const read = readAttemptRecord(attempt({ laneFolder: OWN }));
    expect(read.ok && Object.keys(read.record.laneFolder ?? {})).toEqual(['form', 'baseCommit', 'receivedHead']);
  });

  it('hands the field to a following attempt only when the source has it', () => {
    for (const laneFolder of [OWN, { ...OWN, replacing: REPLACING }]) {
      expect(inheritedLaneFolder(attempt({ laneFolder }))).toEqual({ laneFolder });
    }
    expect(Object.keys(inheritedLaneFolder(attempt()))).toEqual([]);
  });
});
