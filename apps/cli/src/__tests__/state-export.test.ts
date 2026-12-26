/** `fleet-v2 state export attempts`: print the current attempt records as one JSON array. */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  AttemptRepositoryAdapter,
  ensureWorkExecutionSchema,
  formatStoreMarker,
  openStateDatabase,
  writeAttemptRow,
  type AttemptRecord,
} from '@fleet/work-execution';

import { runCli, type CliIo } from '../index.js';

const GENERATION = '0123456789abcdef0123456789abcdef';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-state-export-'));
  dirs.push(dir);
  return dir;
}

function io(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

const attempt = (id: string, updatedAtIso: string): AttemptRecord =>
  ({
    schemaVersion: 1,
    id,
    workOrderId: 'wo-1',
    state: 'running',
    revision: 0,
    priorAttemptId: null,
    createdAtIso: '2026-11-01T00:00:00.000Z',
    updatedAtIso,
  }) as unknown as AttemptRecord;

function idsOf(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  expect(Array.isArray(parsed)).toBe(true);
  return (parsed as { id: string }[]).map((record) => record.id);
}

/** A state directory whose attempt store lives in the database under a marker. */
function switched(records: readonly AttemptRecord[]): string {
  const dir = makeDir();
  const database = openStateDatabase({ filePath: path.join(dir, 'work-execution.db'), create: true });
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
  writeFileSync(path.join(dir, 'attempts.json'), formatStoreMarker('attempts', GENERATION));
  return dir;
}

describe('state export', () => {
  it('state export prints every attempt from the file', async () => {
    const dir = makeDir();
    const repo = new AttemptRepositoryAdapter({ stateDir: dir });
    await repo.saveAttempt(attempt('att-a', '2026-11-01T00:00:00.000Z'));
    await repo.saveAttempt(attempt('att-b', '2026-11-02T00:00:00.000Z'));

    const result = io();
    expect(await runCli(['--state-dir', dir, 'state', 'export', 'attempts'], result.io)).toBe(0);
    expect(result.out).toHaveLength(1);
    expect(result.out[0].endsWith('\n')).toBe(true);
    expect(idsOf(result.out[0])).toEqual(['att-b', 'att-a']);
    expect(result.err.join('')).toBe('');
  });

  it('state export prints every attempt from the database of a switched store', async () => {
    const dir = switched([
      attempt('att-db-1', '2026-11-01T00:00:00.000Z'),
      attempt('att-db-2', '2026-11-02T00:00:00.000Z'),
    ]);

    const result = io();
    expect(await runCli(['--state-dir', dir, 'state', 'export', 'attempts'], result.io)).toBe(0);
    expect(result.out).toHaveLength(1);
    expect(result.out[0].endsWith('\n')).toBe(true);
    expect(idsOf(result.out[0])).toEqual(['att-db-2', 'att-db-1']);
    expect(result.err.join('')).toBe('');
  });

  it('state export prints nothing and exits 1 when the store cannot be read, and writes no file', async () => {
    const unreadable = [
      '{not json',
      '[{"schemaVersion": 99, "id": "att-secret"}]',
      formatStoreMarker('attempts', GENERATION).toString('utf8'),
    ];
    for (const bytes of unreadable) {
      const dir = makeDir();
      writeFileSync(path.join(dir, 'attempts.json'), bytes);
      const before = readdirSync(dir).sort();

      const result = io();
      expect(await runCli(['--state-dir', dir, 'state', 'export', 'attempts'], result.io)).toBe(1);
      expect(result.out.join('')).toBe('');
      expect(result.err).toEqual(['state export: attempts could not be read\n']);
      expect(readdirSync(dir).sort()).toEqual(before);
    }
  });

  it('state export refuses another store name and extra arguments', async () => {
    const dir = makeDir();
    for (const words of [['reservations'], ['attempts', 'extra']]) {
      const result = io();
      expect(await runCli(['--state-dir', dir, 'state', 'export', ...words], result.io)).toBe(2);
      expect(result.out.join('')).toBe('');
      expect(result.err.join('')).toContain('Usage: fleet-v2');
    }
    const previous = process.env.FLEET_STATE_DIR;
    delete process.env.FLEET_STATE_DIR;
    try {
      const result = io();
      expect(await runCli(['state', 'export', 'attempts'], result.io)).toBe(2);
      expect(result.out.join('')).toBe('');
    } finally {
      if (previous === undefined) delete process.env.FLEET_STATE_DIR;
      else process.env.FLEET_STATE_DIR = previous;
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('state export prints an empty array when there is no store', async () => {
    const dir = makeDir();
    const result = io();
    expect(await runCli(['--state-dir', dir, 'state', 'export', 'attempts'], result.io)).toBe(0);
    expect(result.out).toEqual(['[]\n']);
    expect(result.err.join('')).toBe('');
    expect(readdirSync(dir)).toEqual([]);
  });
});
