/** The attempts of one worktree folder, from each form of the store: memory, the state file and a database. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptRepositoryAdapter } from '../../adapters/AttemptRepositoryAdapter.adapter.js';
import { openStateDatabase, type StateDatabase } from '../state-database.js';
import { ensureWorkExecutionSchema } from '../work-execution-schema.js';

const dirs: string[] = [];
const handles: StateDatabase[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'attempts-by-worktree-'));
  dirs.push(dir);
  return dir;
}

function openDatabase(): { handle: StateDatabase; filePath: string } {
  const filePath = join(newDir(), 'state.db');
  writeFileSync(filePath, '', { mode: 0o600 });
  chmodSync(filePath, 0o600);
  const handle = openStateDatabase({ filePath, create: false });
  handles.push(handle);
  ensureWorkExecutionSchema(handle);
  return { handle, filePath };
}

function record(id: string, worktreePath: string, minute = 0): AttemptRecord {
  const at = `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
  return {
    id, workOrderId: `wo-${id}`, kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath, baseCommit: 'base-1',
    state: 'running', revision: 0, outcome: null, briefDigest: 'digest', briefPackagePath: null, sessionId: 'session',
    completionReceipt: null, artifacts: null, createdAtIso: at, updatedAtIso: at,
  };
}

const forms: ReadonlyArray<readonly [string, () => AttemptRepositoryAdapter]> = [
  ['memory', () => new AttemptRepositoryAdapter()],
  ['the state file', () => new AttemptRepositoryAdapter({ stateDir: newDir() })],
  ['a database', () => new AttemptRepositoryAdapter({ database: openDatabase() })],
];

const isRecord = (value: unknown): boolean => typeof value === 'object' && value !== null && Object.hasOwn(value, 'worktreePath');

describe.each(forms)('the attempts of one worktree folder from %s', (_, create) => {
  it('are those of exactly that folder, newest first, whatever slashes end the path', async () => {
    const repository = create();
    for (const entry of [
      record('a', '/work/lane', 1), record('b', '/work/lane/', 2), record('c', '/work/lane-2', 3),
      record('d', '/work/lane/sub', 4), record('e', '/work/Lane', 5),
    ]) await repository.saveAttempt(entry);
    for (const asked of ['/work/lane', '/work/lane/', '/work/lane//']) {
      expect((await repository.listAttemptsByWorktreePath(asked)).map(({ id }) => id)).toEqual(['b', 'a']);
    }
    await repository.saveAttempt(record('f', '/work/lane', 6));
    expect((await repository.listAttemptsByWorktreePath('/work/lane')).map(({ id }) => id)).toEqual(['f', 'b', 'a']);
    expect(await repository.listAttemptsByWorktreePath('/work')).toEqual([]);
  });
});

describe.each(forms.slice(1))('one read of a folder from %s', (_, create) => {
  it('copies the matching records only', async () => {
    const repository = create();
    for (let index = 0; index < 20; index += 1) await repository.saveAttempt(record(`x${index}`, `/work/x${index}`));
    await repository.saveAttempt(record('a', '/work/lane'));
    await repository.listAllAttempts();

    const parsed = vi.spyOn(JSON, 'parse');
    const copies = () => parsed.mock.results.filter(({ value }) => isRecord(value)).length;
    await repository.listAttemptsByWorktreePath('/work/lane');
    expect(copies()).toBe(1);
    await repository.listAttemptsByWorktreePath('/work/none');
    expect(copies()).toBe(1);
    // The count sees a copy of the whole store when there is one.
    await repository.listAllAttempts();
    expect(copies()).toBe(22);
  });
});

describe('a folder read', () => {
  it.each(['file', 'database'])('passes over a record without a folder, which the full list still gives (%s)', async (form) => {
    const bare = { ...record('old', ''), worktreePath: undefined };
    const text = JSON.stringify(bare);
    expect(text).not.toContain('worktreePath');
    let repository: AttemptRepositoryAdapter;
    if (form === 'file') {
      const stateDir = newDir();
      writeFileSync(join(stateDir, 'attempts.json'), `[${text}]`, { mode: 0o600 });
      repository = new AttemptRepositoryAdapter({ stateDir });
    } else {
      const database = openDatabase();
      database.handle.write((statements) => {
        statements.run('INSERT INTO attempt (id, work_order_id, revision, body) VALUES (?, ?, 0, ?)', 'old', bare.workOrderId, text);
      });
      repository = new AttemptRepositoryAdapter({ database });
    }
    expect(await repository.listAllAttempts()).toHaveLength(1);
    await repository.saveAttempt(record('a', '/work/lane'));
    expect((await repository.listAttemptsByWorktreePath('/work/lane')).map(({ id }) => id)).toEqual(['a']);
    expect(await repository.listAllAttempts()).toHaveLength(2);
  });

  it('gives copies that a caller can change without changing the next read', async () => {
    const repository = new AttemptRepositoryAdapter({ stateDir: newDir() });
    await repository.saveAttempt(record('a', '/work/lane'));
    const [found] = await repository.listAttemptsByWorktreePath('/work/lane');
    (found as unknown as { state: string }).state = 'cancelled';
    expect(await repository.listAttemptsByWorktreePath('/work/lane')).toMatchObject([{ state: 'running' }]);
  });

  it('fails when a row of the database cannot be read, also one of another folder', async () => {
    const database = openDatabase();
    const repository = new AttemptRepositoryAdapter({ database });
    await repository.saveAttempt(record('a', '/work/lane'));
    await repository.saveAttempt(record('b', '/work/other'));
    database.handle.write((statements) => {
      statements.run('UPDATE attempt SET body = ? WHERE id = ?', '{"worktreePath":', 'b');
    });
    await expect(repository.listAttemptsByWorktreePath('/work/lane')).rejects.toThrow();
  });
});
