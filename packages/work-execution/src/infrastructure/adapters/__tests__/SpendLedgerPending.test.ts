import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  const dir = await mkdtemp(join(tmpdir(), 'opencode-spend-pending-'));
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

const MONTH = '2026-11';
const OTHER_MONTH = '2026-12';

function pendingDir(stateDir: string, month = MONTH): string {
  return join(stateDir, 'telemetry', `spend-ledger-${month}.pending`);
}

function entryName(attemptId: string): string {
  return createHash('sha256').update(attemptId).digest('hex');
}

const lockPath = (stateDir: string): string =>
  join(stateDir, 'telemetry', `spend-ledger-${MONTH}.jsonl.lock`);

/** A state directory holding a month lock someone else owns, so appends are refused. */
async function lockedStateDir(): Promise<string> {
  const stateDir = await tempStateDir();
  await mkdir(join(stateDir, 'telemetry'), { recursive: true });
  await writeFile(lockPath(stateDir), 'held-by-someone-else', 'utf8');
  return stateDir;
}

const locked = { outcome: 'refused', reason: 'lock-timeout' };

describe('SpendLedgerFileAdapter pending markers', () => {
  it('a refused append leaves a gap for its month only', async () => {
    const stateDir = await lockedStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 50 });
    expect(await adapter.append(row())).toEqual(locked);
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
    expect(await adapter.hasGap(OTHER_MONTH, [])).toBe(false);
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);

    const full = new SpendLedgerFileAdapter({ stateDir: await tempStateDir(), maxRows: 0 });
    expect(await full.append(row())).toEqual({ outcome: 'refused', reason: 'ledger-budget-exhausted' });
    expect(await full.hasGap(MONTH, [])).toBe(true);

    const damagedDir = await tempStateDir();
    await mkdir(join(damagedDir, 'telemetry'), { recursive: true });
    await writeFile(join(damagedDir, 'telemetry', `spend-ledger-${MONTH}.jsonl`), 'no header', 'utf8');
    const damaged = new SpendLedgerFileAdapter({ stateDir: damagedDir });
    expect(await damaged.append(row())).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    expect(await damaged.hasGap(MONTH, [])).toBe(true);
  });

  it('a pending entry left by a stopped process is a gap', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
  });

  it('a stored, duplicate or invalid row leaves no gap', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(row())).toEqual({ outcome: 'appended' });
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
    expect(await adapter.append(row())).toEqual({ outcome: 'duplicate' });
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
    const invalid = { ...row('attempt-2'), attemptId: 7 } as unknown as SpendLedgerRow;
    expect(await adapter.append(invalid)).toEqual({ outcome: 'refused', reason: 'invalid-row' });
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
    expect(await readdir(pendingDir(stateDir))).toEqual([]);
  });

  it('an invalid row for an attempt id that has a marker leaves that marker', async () => {
    const stateDir = await lockedStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 50 });
    expect(await adapter.append(row())).toEqual(locked);
    expect(await adapter.append({ ...row(), costUsd: -1 })).toEqual({ outcome: 'refused', reason: 'invalid-row' });
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
  });

  it('rows at the limits of the reader are stored and read back', async () => {
    const id = fc.constantFrom('a', 'A.b_c:d-9', 'i'.repeat(127), 'i'.repeat(128));
    const optionalId = fc.option(id);
    const count = fc.constantFrom(null, 0, 5e-324, 1e-7, 0.1, 1e21, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE);
    const model = fc.constantFrom('a/m', 'openrouter/z-ai/glm:free', `p/${'m'.repeat(126)}`, `${'p'.repeat(126)}/m`);
    const rows = fc.sample(
      fc.record({
        workOrderId: id,
        runId: optionalId,
        seatId: optionalId,
        seatRole: fc.constantFrom(null, 'first-pass' as const, 'fix' as const, 'review' as const),
        model,
        tokensInput: count,
        tokensOutput: count,
        tokensReasoning: count,
        tokensCacheRead: count,
        tokensCacheWrite: count,
        costUsd: count,
        costBasis: fc.constantFrom('metered' as const, 'plan-estimate' as const, 'unknown' as const),
        recordedAtIso: fc.constantFrom('2026-11-01T00:00:00.000Z', '2026-11-30T23:59:59.999Z'),
      }),
      { seed: 20261224, numRuns: 10 },
    ).map(
      (sample, index): SpendLedgerRow => ({
        ...sample,
        attemptId: `${index}-`.padEnd(index % 2 === 0 ? 128 : 4, 'x'),
        provider: sample.model.slice(0, sample.model.indexOf('/')),
        month: MONTH,
      }),
    );
    const adapter = new SpendLedgerFileAdapter({ stateDir: await tempStateDir() });
    for (const sample of rows) {
      expect(await adapter.append(sample)).toEqual({ outcome: 'appended' });
    }
    expect(await adapter.readMonth(MONTH)).toEqual({ outcome: 'read', rows });
  });

  it('an entry for a settled attempt is not a gap', async () => {
    const stateDir = await lockedStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 50 });
    expect(await adapter.append(row())).toEqual(locked);
    expect(await adapter.hasGap(MONTH, ['attempt-1'])).toBe(false);
    expect(await adapter.hasGap(MONTH, ['attempt-2'])).toBe(true);

    const memory = new SpendLedgerFileAdapter({ maxRows: 0 });
    await memory.append(row());
    expect(await memory.hasGap(MONTH, ['attempt-1'])).toBe(false);
  });

  it('a settled list that is not an array settles nothing', async () => {
    const stateDir = await lockedStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 50 });
    expect(await adapter.append(row())).toEqual(locked);
    const arrayLike = { length: 1, 0: 'attempt-1' } as unknown as string[];
    expect(await adapter.hasGap(MONTH, arrayLike)).toBe(true);
  });

  it('a failed arm does not refuse the append', async () => {
    const stateDir = await tempStateDir();
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(pendingDir(stateDir), 'not a directory');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(row())).toEqual({ outcome: 'appended' });
  });

  it('a gap that could not be written is still answered in this process', async () => {
    const stateDir = await tempStateDir();
    await writeFile(join(stateDir, 'telemetry'), 'not a directory');
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 50 });
    expect((await adapter.append(row())).outcome).toBe('refused');
    await rm(join(stateDir, 'telemetry'));
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
    expect(await new SpendLedgerFileAdapter({ stateDir }).hasGap(MONTH, [])).toBe(true);
    expect(await adapter.hasGap(MONTH, ['attempt-1'])).toBe(false);
  });

  it('a pending path that is not a directory is a gap', async () => {
    const makers: ((path: string, stateDir: string) => Promise<void>)[] = [
      async (path, stateDir) => {
        await mkdir(join(stateDir, 'elsewhere'));
        await symlink(join(stateDir, 'elsewhere'), path);
      },
      async (path) => {
        execFileSync('mkfifo', [path]);
      },
      async (path) => {
        await writeFile(path, '');
      },
    ];
    for (const make of makers) {
      const stateDir = await tempStateDir();
      await mkdir(join(stateDir, 'telemetry'), { recursive: true });
      await make(pendingDir(stateDir), stateDir);
      expect(await new SpendLedgerFileAdapter({ stateDir }).hasGap(MONTH, [])).toBe(true);
    }
  });

  it.skipIf(process.getuid?.() === 0)('a state directory that cannot record a gap is a gap', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
    await chmod(pendingDir(stateDir), 0o500);
    try {
      expect(await adapter.hasGap(MONTH, [])).toBe(true);
    } finally {
      await chmod(pendingDir(stateDir), 0o700);
    }
  });

  it('a malformed month is a gap', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    for (const month of ['2026-13', '../2026-11', '', 202611 as unknown as string]) {
      expect(await adapter.hasGap(month, [])).toBe(true);
    }
    expect(await readdir(stateDir)).toEqual([]);
    expect(await new SpendLedgerFileAdapter().hasGap('2026-1', [])).toBe(true);
  });

  it('a memory ledger holds a gap for a refused row', async () => {
    const adapter = new SpendLedgerFileAdapter({ maxRows: 0 });
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
    expect(await adapter.append(row())).toEqual({ outcome: 'refused', reason: 'ledger-budget-exhausted' });
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
    expect(await adapter.hasGap(OTHER_MONTH, [])).toBe(false);
    expect(await new SpendLedgerFileAdapter().hasGap(MONTH, [])).toBe(false);
  });

  it('an append waiting for the month lock is already a gap', async () => {
    const stateDir = await lockedStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 8_000 });
    let settled = false;
    const pending = adapter.append(row()).finally(() => {
      settled = true;
    });
    let gap = false;
    for (let attempt = 0; attempt < 100 && !gap; attempt += 1) {
      gap = await adapter.hasGap(MONTH, []);
      if (!gap) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const settledWhenSeen = settled;
    await rm(lockPath(stateDir), { force: true });
    expect(await pending).toEqual({ outcome: 'appended' });
    expect(gap).toBe(true);
    expect(settledWhenSeen).toBe(false);
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
  }, 20_000);

  it('the marker is synced before the month write', async () => {
    const stateDir = await tempStateDir();
    const events: string[] = [];
    const realOpen = fsPromises.open.bind(fsPromises);
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const path = String(args[0]);
      const handle = await realOpen(...args);
      events.push(`open ${path}`);
      const realSync = handle.sync.bind(handle);
      handle.sync = async () => {
        await realSync();
        events.push(`sync ${path}`);
      };
      return handle;
    });
    try {
      const adapter = new SpendLedgerFileAdapter({ stateDir });
      expect(await adapter.append(row())).toEqual({ outcome: 'appended' });
    } finally {
      spy.mockRestore();
    }
    const monthWrite = events.findIndex(
      (event) => event.startsWith('open ') && event.includes(`${MONTH}.jsonl.`) && event.endsWith('.tmp'),
    );
    expect(monthWrite).toBeGreaterThan(-1);
    const before = events.slice(0, monthWrite);
    expect(before).toContain(`sync ${join(pendingDir(stateDir), entryName('attempt-1'))}`);
    expect(before).toContain(`sync ${pendingDir(stateDir)}`);
    expect(before).toContain(`sync ${join(stateDir, 'telemetry')}`);
    expect(before).toContain(`sync ${stateDir}`);
  });
});
