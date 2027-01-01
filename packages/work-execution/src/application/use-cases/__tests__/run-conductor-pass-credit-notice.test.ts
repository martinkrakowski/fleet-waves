import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, promises as fsPromises, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { creditFloorUnusableCount } from '../../../infrastructure/adapters/CreditFloorUnusableCount.helper.js';
import { CREDIT_NOTICE_CALL_TIMEOUT_MS } from '../credit-balance-warning.js';
import {
  CREDIT_NOTICE_UNREADABLE_SUMMARY,
  RunConductorPassUseCase,
  type RunConductorPassDependencies,
} from '../RunConductorPassUseCase.use-case.js';

const NOW = '2026-12-20T10:00:00.000Z';
const FILE = 'conductor-credit-notice.json';
const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); dirs.length = 0; });

function harness(memory = false) {
  const stateDir = memory ? '' : mkdtempSync(join(tmpdir(), 'credit-notice-'));
  if (!memory) dirs.push(stateDir);
  const halt = new ConductorHaltAdapter(memory ? {} : { stateDir });
  const noticePath = join(stateDir, FILE);
  const attention: { kind: string; summary: string }[] = [];
  const calls = { note: 0, pending: 0, clear: 0, balance: 0, resolve: 0, lateRejected: 0 };
  const config = { usd: 5, warnUsd: undefined as number | undefined, fail: '', hang: '', lateReject: false };
  const late: (() => Promise<unknown>)[] = [];
  const stamps: (string | undefined)[] = [];
  /** Hangs or fails the call that the test names; every other call goes on. */
  const gate = async (call: string): Promise<void> => {
    if (config.hang === call) await new Promise(() => undefined);
    if (config.fail === call) throw new Error(`${call} failed`);
  };
  const floor = (): NonNullable<RunConductorPassDependencies['creditFloor']> => ({
    minUsd: 10,
    readCredit: async () => { calls.balance += 1; return { usd: config.usd }; },
    unusableReadings: creditFloorUnusableCount(),
    setHalt: {
      haltForCredit: (iso, scope) => halt.haltForCredit(iso, scope),
      noteCreditBlock: (blocked, iso) => halt.noteCreditBlock(blocked, iso),
      noteCreditNotice: async (notice) => {
        calls.note += 1;
        late.push(() => halt.noteCreditNotice(notice));
        stamps.push(notice.haltChangedAtIso);
        await gate('note');
        return await halt.noteCreditNotice(notice);
      },
      pendingCreditNotice: async (state) => { calls.pending += 1; await gate('pending'); return await halt.pendingCreditNotice(state); },
      clearCreditNotice: async (stamp) => { calls.clear += 1; await gate('clear'); await halt.clearCreditNotice(stamp); },
    },
    attentionProjectId: async () => {
      if (config.lateReject) {
        await new Promise((resolve) => setTimeout(resolve, CREDIT_NOTICE_CALL_TIMEOUT_MS + 1));
        calls.lateRejected += 1;
        throw new Error('late project failure');
      }
      await gate('project');
      return config.fail === 'null-project' ? null : 'project-1';
    },
    recordAttentionItem: async (body) => {
      await gate('raise');
      if (config.fail === 'refused') return { outcome: 'refused' };
      attention.push({ kind: body.kind, summary: body.summary });
      return { outcome: 'recorded' };
    },
    resolveAttentionItems: async () => { calls.resolve += 1; await gate('resolve'); },
    ...(config.warnUsd === undefined ? {} : { warning: {
      warnUsd: config.warnUsd,
      hasOpenNotice: async () => { await gate('hasOpen'); return false; },
      closeNotices: () => gate('close'),
    } }),
  });
  const run = async (): Promise<boolean> => {
    const useCase = new RunConductorPassUseCase({
      isProxy: () => false, driverLease: new ConductorDriverLeaseAdapter(),
      runRepo: new LaneRunRepositoryAdapter(),
      runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
      halt, resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
      now: () => NOW, creditFloor: floor(),
    });
    const result = await useCase.runPass({ holderId: 'driver-1', nowIso: NOW });
    if (result.outcome !== 'completed') throw new Error(`the pass must complete: ${result.reason}`);
    return result.halted;
  };
  return { halt, attention, calls, config, noticePath, late, stamps, run };
}

const hasRecord = async (h: ReturnType<typeof harness>): Promise<boolean> =>
  (await h.halt.pendingCreditNotice(await h.halt.read())).status === 'pending';
/** The stamp of the halt in force; the marker must be halted. */
async function haltStamp(halt: ConductorHaltAdapter): Promise<string> {
  const state = await halt.read();
  if (state.state !== 'halted') throw new Error('the halt marker must be halted');
  return state.record.changedAtIso;
}
/** A floor's halt in force whose first notice was not stored; the store answers again. */
async function halted(): Promise<ReturnType<typeof harness>> {
  const h = harness();
  h.config.fail = 'raise';
  expect(await h.run()).toBe(true);
  h.config.fail = '';
  return h;
}
/** Two halts of the floor after each other; answers their stamps. */
async function twoHalts(halt: ConductorHaltAdapter): Promise<[string, string]> {
  await halt.haltForCredit(NOW);
  const first = await haltStamp(halt);
  await halt.noteCreditNotice({ kind: 'credit-floor-halted', summary: 'first notice' });
  await halt.set({ halted: false, nowIso: NOW });
  await halt.haltForCredit(NOW);
  return [first, await haltStamp(halt)];
}
async function timedOutPass(run: () => Promise<boolean>): Promise<boolean> {
  let done = false;
  const pending = run().finally(() => { done = true; });
  for (let i = 0; i < 10 && !done; i += 1) await vi.advanceTimersByTimeAsync(CREDIT_NOTICE_CALL_TIMEOUT_MS);
  return await pending;
}

describe('the pending credit halt notice', () => {
  it('repeats a halt notice that was not stored in the next process and stops once it is', async () => {
    const h = harness();
    h.config.fail = 'raise';
    expect(await h.run()).toBe(true);
    expect(h.attention).toEqual([]);
    expect(existsSync(h.noticePath)).toBe(true);
    h.config.fail = '';
    expect(await h.run()).toBe(true);
    expect(h.attention.map((item) => item.kind)).toEqual(['credit-floor-halted']);
    expect(h.attention[0]?.summary).toContain('$5.00');
    expect(existsSync(h.noticePath)).toBe(false);
    expect(await h.run()).toBe(true);
    expect(h.attention).toHaveLength(1);
    expect({ ...h.calls }).toEqual({ note: 1, pending: 2, clear: 1, balance: 1, resolve: 0, lateRejected: 0 });
  });

  it('does not repeat the halt notice under a halt the floor did not set', async () => {
    const h = await halted();
    await h.halt.set({ halted: true, nowIso: NOW });
    expect(await h.run()).toBe(true);
    expect(h.attention).toEqual([]);
    expect(existsSync(h.noticePath)).toBe(true);
    expect(h.calls.balance).toBe(1);
  });

  it('forgets a pending halt notice when the halt is lifted', async () => {
    const h = await halted();
    await h.halt.set({ halted: false, nowIso: NOW });
    h.config.usd = 50;
    expect(await h.run()).toBe(false);
    expect(h.attention).toEqual([]);
    expect(h.calls.resolve).toBe(1);
    h.config.usd = 5;
    expect(await h.run()).toBe(true);
    expect(h.attention.map((item) => item.kind)).toEqual(['credit-floor-halted']);
    expect(existsSync(h.noticePath)).toBe(false);
  });

  it('a late clear leaves the record of a newer halt', async () => {
    const h = harness();
    const [first, second] = await twoHalts(h.halt);
    await h.halt.noteCreditNotice({ kind: 'credit-floor-halted', summary: 'second notice' });
    await h.halt.clearCreditNotice(first);
    expect(second).not.toBe(first);
    expect(await h.run()).toBe(true);
    expect(h.attention.map((item) => item.summary)).toEqual(['second notice']);
    expect(existsSync(h.noticePath)).toBe(false);
  });

  it('raises no second notice while no halt notice is pending', async () => {
    const h = harness();
    expect(await h.run()).toBe(true);
    expect(h.attention).toHaveLength(1);
    expect(existsSync(h.noticePath)).toBe(false);
    expect([await h.run(), await h.run()]).toEqual([true, true]);
    expect(h.attention).toHaveLength(1);
    expect({ ...h.calls }).toEqual({ note: 1, pending: 2, clear: 1, balance: 1, resolve: 0, lateRejected: 0 });
  });

  it('takes a malformed pending notice for none and goes on with the pass', async () => {
    const h = await halted();
    const valid = { version: 1, haltChangedAtIso: await haltStamp(h.halt), kind: 'credit-floor-halted', summary: 'stored' };
    const row = (patch: object) => JSON.stringify([{ ...valid, ...patch }]);
    const withKey = (key: string) => `[${JSON.stringify(valid).replace('}', `,"${key}":1}`)}]`;
    const cases = [
      'x'.repeat(9000), 'not json', '[null]', JSON.stringify([valid, valid]),
      JSON.stringify({ 0: valid, length: 1 }),
      JSON.stringify([{ version: 1, kind: 'credit-floor-halted', summary: 'stored' }]),
      row({ version: 2 }), row({ kind: 'credit-warning-low' }),
      row({ haltChangedAtIso: '2026-12-20T10:00:00' }),
      row({ summary: '' }), row({ summary: 'a'.repeat(1025) }), row({ summary: 42 }),
      withKey('extra'), withKey('__proto__'), withKey('constructor'), withKey('prototype'),
    ];
    for (const bytes of cases) {
      writeFileSync(h.noticePath, bytes);
      h.attention.length = 0;
      expect(await h.run()).toBe(true);
      expect(readFileSync(h.noticePath, 'utf8')).toBe(bytes);
      // The stored text is never raised; the owner still learns that the conductor stands still.
      expect(h.attention).toEqual([{ kind: 'credit-floor-halted', summary: CREDIT_NOTICE_UNREADABLE_SUMMARY }]);
    }
    expect({ ...h.calls }).toMatchObject({ note: 1, clear: 0 });
    writeFileSync(h.noticePath, JSON.stringify([valid]));
    h.attention.length = 0;
    expect(await h.run()).toBe(true);
    expect(h.attention.map((item) => item.summary)).toEqual(['stored']);
    expect(existsSync(h.noticePath)).toBe(false);
  });

  it('raises nothing for an empty stored list or a valid notice that names another halt, and the file stays', async () => {
    const h = await halted();
    const other = { version: 1, haltChangedAtIso: '2026-12-19T10:00:00.000Z', kind: 'credit-floor-halted', summary: 'older' };
    for (const bytes of ['[]', JSON.stringify([other])]) {
      writeFileSync(h.noticePath, bytes);
      expect(await h.run()).toBe(true);
      expect(h.attention).toEqual([]);
      expect(readFileSync(h.noticePath, 'utf8')).toBe(bytes);
    }
    expect(h.calls.clear).toBe(0);
  });

  it('a late note of an older halt leaves the record of a newer halt', async () => {
    const halt = new ConductorHaltAdapter();
    const [first, second] = await twoHalts(halt);
    expect(await halt.noteCreditNotice({ kind: 'credit-floor-halted', summary: 'new', haltChangedAtIso: second })).toBe(second);
    expect(await halt.noteCreditNotice({ kind: 'credit-floor-config-invalid', summary: 'old', haltChangedAtIso: first })).toBeNull();
    expect(await halt.pendingCreditNotice(await halt.read())).toMatchObject({ status: 'pending', notice: { summary: 'new' } });
  });

  it('refuses a pending notice that is oversized or no regular file without reading it', async () => {
    const h = await halted();
    const readFile = vi.spyOn(fsPromises, 'readFile');
    try {
      for (const fifo of [false, true]) {
        rmSync(h.noticePath);
        if (fifo) execFileSync('mkfifo', [h.noticePath]);
        else writeFileSync(h.noticePath, 'x'.repeat(4 * 1024 * 1024));
        h.attention.length = 0;
        expect(await h.run()).toBe(true);
        expect(readFile.mock.calls.map(([path]) => path)).not.toContain(h.noticePath);
        expect(h.attention.map((item) => item.summary)).toEqual([CREDIT_NOTICE_UNREADABLE_SUMMARY]);
      }
    } finally {
      readFile.mockRestore();
    }
  });

  it('tries again on every pass while nothing is stored, once per pass and without a limit', async () => {
    for (const fail of ['note', 'raise', 'refused', 'null-project']) {
      const h = harness();
      h.config.fail = fail;
      expect(await h.run()).toBe(true);
      expect(h.attention).toHaveLength(fail === 'note' ? 1 : 0);
      h.config.fail = '';
      expect(await h.run()).toBe(true);
      expect(h.attention).toHaveLength(1);
      expect(existsSync(h.noticePath)).toBe(false);
    }
    const h = harness();
    h.config.fail = 'refused';
    for (let i = 0; i < 4; i += 1) expect(await h.run()).toBe(true);
    expect(h.attention).toEqual([]);
    expect({ ...h.calls }).toMatchObject({ note: 1, pending: 3, clear: 0 });
    expect(existsSync(h.noticePath)).toBe(true);
  });

  it('goes on with the pass when a notice call of the floor never answers', async () => {
    vi.useFakeTimers();
    const hung = (hang: string) => { const h = harness(true); h.config.hang = hang; return h; };
    const note = hung('note');
    expect(await timedOutPass(note.run)).toBe(true);
    expect(note.attention.map((item) => item.kind)).toEqual(['credit-floor-halted']);
    expect(await hasRecord(note)).toBe(false);
    expect(note.stamps).toEqual([await haltStamp(note.halt)]);
    await note.late[0]?.();
    expect(await hasRecord(note)).toBe(true);
    note.config.hang = '';
    expect(await note.run()).toBe(true);
    expect(note.attention).toHaveLength(2);
    expect(await hasRecord(note)).toBe(false);

    for (const call of ['project', 'raise']) {
      const h = hung(call);
      expect(await timedOutPass(h.run)).toBe(true);
      expect(h.attention).toEqual([]);
      expect(await hasRecord(h)).toBe(true);
      h.config.hang = '';
      expect(await h.run()).toBe(true);
      expect(h.attention).toHaveLength(1);
      expect(await hasRecord(h)).toBe(false);
    }

    const repeat = harness(true);
    repeat.config.fail = 'raise';
    expect(await repeat.run()).toBe(true);
    repeat.config.fail = '';
    repeat.config.hang = 'pending';
    expect(await timedOutPass(repeat.run)).toBe(true);
    expect(repeat.attention).toEqual([]);
    repeat.config.hang = 'clear';
    expect(await timedOutPass(repeat.run)).toBe(true);
    expect(repeat.attention).toHaveLength(1);
    expect(await hasRecord(repeat)).toBe(true);
    repeat.config.hang = '';
    expect(await repeat.run()).toBe(true);
    expect(await hasRecord(repeat)).toBe(false);

    const resolve = hung('resolve');
    resolve.config.usd = 50;
    expect(await timedOutPass(resolve.run)).toBe(false);
    resolve.config.hang = '';
    expect(await resolve.run()).toBe(false);
    expect(resolve.calls.resolve).toBe(2);
  });

  it('goes on with the pass when a notice call of the warning level never answers', async () => {
    vi.useFakeTimers();
    const h = harness(true);
    Object.assign(h.config, { warnUsd: 25, usd: 20, hang: 'hasOpen' });
    expect(await timedOutPass(h.run)).toBe(false);
    expect(h.attention).toEqual([]);
    h.config.hang = '';
    expect(await h.run()).toBe(false);
    expect(h.attention.map((item) => item.kind)).toEqual(['credit-warning-low']);
    Object.assign(h.config, { usd: 30, hang: 'close' });
    expect(await timedOutPass(h.run)).toBe(false);
    expect(h.attention).toHaveLength(1);
    h.config.hang = '';
    expect(await h.run()).toBe(false);
    expect(h.attention).toHaveLength(1);
  });

  it('ignores a notice answer that arrives after its limit and does not leave a late rejection unhandled', async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const h = harness(true);
      h.config.lateReject = true;
      expect(await timedOutPass(h.run)).toBe(true);
      expect(h.calls.lateRejected).toBe(0);
      await vi.advanceTimersByTimeAsync(2);
      expect(h.calls.lateRejected).toBe(1);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(h.attention).toEqual([]);
      expect(await hasRecord(h)).toBe(true);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
