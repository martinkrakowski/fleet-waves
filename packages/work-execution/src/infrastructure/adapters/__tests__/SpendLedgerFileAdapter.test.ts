import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, describe, expect, it } from 'vitest';
import { types } from 'node:util';

import {
  buildSpendLedgerRow,
  type SpendLedgerRow,
} from '../../../domain/spend-ledger.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { SpendLedgerFileAdapter } from '../SpendLedgerFileAdapter.adapter.js';

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/run-1/attempt-1',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: 'done',
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: { kind: 'opencode', remotePort: null, host: null, hostName: null, agent: null, model: null, variant: null },
    usage: {
      source: 'opencode-db',
      readAtIso: NOW_ISO,
      sessionId: null,
      steps: 3,
      wallSeconds: 60,
      runnerMinutes: 1,
      tokensInput: 10,
      tokensOutput: 5,
      tokensReasoning: null,
      tokensCacheRead: null,
      tokensCacheWrite: null,
      costUsd: 0.01,
      model: 'openai/gpt-6-luna',
      agent: null,
      reason: null,
    },
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
    ...overrides,
  };
}

const NOW_ISO = '2026-11-16T09:05:00.000Z';

function row(id = 'attempt-1', nowIso = NOW_ISO, overrides: Partial<AttemptRecord> = {}): SpendLedgerRow {
  const built = buildSpendLedgerRow({
    attempt: attempt({ id, ...overrides }),
    nowIso,
    isProxy: types.isProxy,
  });
  if (built === null) {
    throw new Error('test row must build');
  }
  return built;
}

const workspaceDirs: string[] = [];

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-spend-ledger-'));
  workspaceDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (workspaceDirs.length > 0) {
    const dir = workspaceDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function monthPath(stateDir: string, month = '2026-11'): string {
  return join(stateDir, 'telemetry', `spend-ledger-${month}.jsonl`);
}

describe('SpendLedgerFileAdapter', () => {
  it('append then readMonth returns the row in append order', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    expect(await adapter.append(row('attempt-2'))).toEqual({ outcome: 'appended' });
    expect(await adapter.append(row('attempt-3'))).toEqual({ outcome: 'appended' });
    expect(await adapter.readMonth('2026-11')).toEqual({
      outcome: 'read',
      rows: [row('attempt-1'), row('attempt-2'), row('attempt-3')],
    });
    const file = await readFile(monthPath(stateDir), 'utf8');
    expect(file.split('\n')[0]).toBe('{"schemaVersion":1}');
  });

  it('a second append of the same attemptId answers duplicate and writes nothing', async () => {
    for (const stateDir of [await tempStateDir(), undefined]) {
      const adapter = new SpendLedgerFileAdapter(stateDir === undefined ? {} : { stateDir });
      expect(await adapter.append(row())).toEqual({ outcome: 'appended' });
      expect(await adapter.append(row())).toEqual({ outcome: 'duplicate' });
      expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [row()] });
      if (stateDir !== undefined) {
        const file = await readFile(monthPath(stateDir), 'utf8');
        expect(file.trimEnd().split('\n')).toHaveLength(2);
      }
    }
  });

  it('rows of different months go to different files', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    const december = '2026-12-01T00:00:00.000Z';
    expect(await adapter.append(row('attempt-2', december))).toEqual({ outcome: 'appended' });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [row('attempt-1')] });
    expect(await adapter.readMonth('2026-12')).toEqual({
      outcome: 'read',
      rows: [row('attempt-2', december)],
    });
    expect(await readFile(monthPath(stateDir, '2026-12'), 'utf8')).toContain('attempt-2');
    expect(await readFile(monthPath(stateDir, '2026-11'), 'utf8')).not.toContain('attempt-2');
  });

  it('an append past the row budget refuses ledger-budget-exhausted', async () => {
    const memory = new SpendLedgerFileAdapter({ maxRows: 1 });
    expect(await memory.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    expect(await memory.append(row('attempt-2'))).toEqual({
      outcome: 'refused', reason: 'ledger-budget-exhausted',
    });

    const stateDir = await tempStateDir();
    const rowsAdapter = new SpendLedgerFileAdapter({ stateDir, maxRows: 1 });
    expect(await rowsAdapter.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    expect(await rowsAdapter.append(row('attempt-2'))).toEqual({
      outcome: 'refused', reason: 'ledger-budget-exhausted',
    });
    expect(await rowsAdapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [row('attempt-1')] });

    const bytesStateDir = await tempStateDir();
    const rowBytes = Buffer.byteLength(JSON.stringify(row('attempt-1')) + '\n', 'utf8');
    const bytesAdapter = new SpendLedgerFileAdapter({
      stateDir: bytesStateDir, maxFileBytes: 20 + rowBytes, maxRows: 100,
    });
    expect(await bytesAdapter.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    expect(await bytesAdapter.append(row('attempt-2'))).toEqual({
      outcome: 'refused', reason: 'ledger-budget-exhausted',
    });
  });

  it('a malformed line makes readMonth unreadable and names the line number', async () => {
    const stateDir = await tempStateDir();
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(monthPath(stateDir), `{"schemaVersion":1}\n${JSON.stringify(row('attempt-1'))}\nnot-json\n`, 'utf8');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.readMonth('2026-11')).toEqual({
      outcome: 'unreadable', reason: 'malformed-row', lineNumber: 3,
    });
  });

  it('a symlinked month file is unreadable and append refuses', async () => {
    const stateDir = await tempStateDir();
    const realDir = await tempStateDir();
    const good = new SpendLedgerFileAdapter({ stateDir: realDir });
    expect(await good.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    // The real store writes to spend-ledger-2026-11.jsonl; copy its bytes to the link target.
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await symlink(monthPath(realDir), monthPath(stateDir));
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'unreadable', reason: 'store-unreadable' });
    expect(await adapter.append(row('attempt-2'))).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
  });

  it('an absent month reads as known absence', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [] });
  });

  it('in-memory mode keeps rows without touching disk', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir: '' });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [] });
    expect(await adapter.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    expect(await adapter.append(row('attempt-2'))).toEqual({ outcome: 'appended' });
    expect(await adapter.append(row('attempt-1'))).toEqual({ outcome: 'duplicate' });
    expect(await adapter.readMonth('2026-11')).toEqual({
      outcome: 'read',
      rows: [row('attempt-1'), row('attempt-2')],
    });
    // Nothing was written under the state dir, which stays empty.
    expect(await readdir(stateDir)).toEqual([]);
  });

  it('refuses invalid and hostile rows with invalid-row and writes nothing', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(null as never)).toEqual({ outcome: 'refused', reason: 'invalid-row' });
    expect(await adapter.append([] as never)).toEqual({ outcome: 'refused', reason: 'invalid-row' });
    expect(await adapter.append({ ...row(), schemaVersion: 2 } as never)).toEqual({
      outcome: 'refused', reason: 'invalid-row',
    });
    const getter = {
      ...row('attempt-9'),
      get attemptId() {
        throw new Error('getter ran');
      },
    } as unknown as SpendLedgerRow;
    expect(await adapter.append(getter)).toEqual({ outcome: 'refused', reason: 'invalid-row' });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [] });
  });

  it('returns lock-timeout when the month file lock cannot be acquired', async () => {
    const stateDir = await tempStateDir();
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(`${monthPath(stateDir)}.lock`, 'held-by-someone-else', 'utf8');
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 50 });
    expect(await adapter.append(row())).toEqual({ outcome: 'refused', reason: 'lock-timeout' });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [] });
  });

  it('a month file whose header carries another schemaVersion is unreadable', async () => {
    const stateDir = await tempStateDir();
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(monthPath(stateDir), `{"schemaVersion":2}\n${JSON.stringify(row())}\n`, 'utf8');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'unreadable', reason: 'invalid-header' });
    expect(await adapter.append(row('attempt-9'))).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
  });

  it('a duplicate-attempt line already on disk makes readMonth unreadable and names the line', async () => {
    const stateDir = await tempStateDir();
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(monthPath(stateDir), `{"schemaVersion":1}\n${JSON.stringify(row('attempt-1'))}\n${JSON.stringify(row('attempt-1'))}\n`, 'utf8');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.readMonth('2026-11')).toEqual({
      outcome: 'unreadable', reason: 'malformed-row', lineNumber: 3,
    });
  });

  it('an oversized month file is unreadable', async () => {
    const stateDir = await tempStateDir();
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(monthPath(stateDir), `{"schemaVersion":1}\n${'x'.repeat(64)}\n`, 'utf8');
    const adapter = new SpendLedgerFileAdapter({ stateDir, maxFileBytes: 32 });
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'unreadable', reason: 'store-unreadable' });
  });

  it('an invalid month key is unreadable without touching disk', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    for (const month of ['2026-00', '2026-13', '2026-1', '../etc/passwd', '2026-11-extra', '']) {
      expect(await adapter.readMonth(month as never)).toEqual({
        outcome: 'unreadable', reason: 'invalid-month',
      });
    }
    // No month file was created for any refused key: a valid read stays absent.
    await expect(adapter.readMonth('2026-11')).resolves.toEqual({ outcome: 'read', rows: [] });
  });

  it('a non-string month is refused before any coercion, never as a different file name', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    // A boxed String object: `typeof` refuses it before a regex test could
    // coerce it, so no stateful coercion can pass one check and name
    // another file in the path build.
    expect(await adapter.readMonth(new String('2026-11') as never)).toEqual({
      outcome: 'unreadable', reason: 'invalid-month',
    });
    let coercions = 0;
    const stateful = {
      toString() {
        coercions += 1;
        return coercions % 2 === 1 ? '2026-11' : '../evil';
      },
    } as unknown as string;
    expect(await adapter.readMonth(stateful)).toEqual({
      outcome: 'unreadable', reason: 'invalid-month',
    });
    // The primitive check refused it: no coercion ever ran at all.
    expect(coercions).toBe(0);
    // Only the one valid month file could ever exist under telemetry.
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'read', rows: [] });
  });

  it('mutating a row read back from memory leaves the stored rows intact', async () => {
    const adapter = new SpendLedgerFileAdapter({ stateDir: '' });
    expect(await adapter.append(row('attempt-1'))).toEqual({ outcome: 'appended' });
    const read = await adapter.readMonth('2026-11');
    if (read.outcome !== 'read') {
      throw new Error('the month must read back');
    }
    const mutated = read.rows[0] as { attemptId: string; month: string; costUsd: number | null };
    mutated.attemptId = 'attempt-9';
    mutated.month = '2020-01';
    mutated.costUsd = 999;
    // The stored deduplication still answers on the original attempt id: a
    // corrupted store would answer duplicate for attempt-9 instead.
    expect(await adapter.append(row('attempt-1'))).toEqual({ outcome: 'duplicate' });
    expect(await adapter.append(row('attempt-9'))).toEqual({ outcome: 'appended' });
    expect(await adapter.readMonth('2026-11')).toEqual({
      outcome: 'read',
      rows: [row('attempt-1'), row('attempt-9')],
    });
  });

  it('returns store-unreadable when the telemetry directory cannot be created', async () => {
    const stateDir = await tempStateDir();
    // A regular file sits where the telemetry directory must be created.
    await writeFile(join(stateDir, 'telemetry'), 'not a directory', 'utf8');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(row())).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    // The month file cannot exist either, so the read is unreadable too.
    expect(await adapter.readMonth('2026-11')).toEqual({ outcome: 'unreadable', reason: 'store-unreadable' });
  });
});
