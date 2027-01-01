import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, promises as fsPromises, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import {
  ConductorHaltAdapter,
  type CreditHaltNoticeKind,
} from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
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
  const calls = { note: 0, pending: 0, clear: 0, balance: 0, resolve: 0 };
  const config = { usd: 5, warnUsd: undefined as number | undefined, fail: '', hang: '', lateNote: false, lateReject: false };
  const late: Promise<void>[] = [];
  const slow = <T>(): Promise<T> => new Promise(() => undefined);
  const floor = (): NonNullable<RunConductorPassDependencies['creditFloor']> => ({
    minUsd: 10,
    readCredit: async () => { calls.balance += 1; return { usd: config.usd }; },
    unusableReadings: creditFloorUnusableCount(),
    setHalt: {
      haltForCredit: (iso, scope) => halt.haltForCredit(iso, scope),
      noteCreditBlock: (blocked, iso) => halt.noteCreditBlock(blocked, iso),
      noteCreditNotice: async (notice) => {
        calls.note += 1;
        if (config.hang === 'note') {
          if (config.lateNote) late.push(new Promise((resolve) => setTimeout(() => {
            void halt.noteCreditNotice(notice).then(() => resolve(), () => resolve());
          }, CREDIT_NOTICE_CALL_TIMEOUT_MS + 1)));
          return slow();
        }
        if (config.fail === 'note') throw new Error('note failed');
        return await halt.noteCreditNotice(notice);
      },
      pendingCreditNotice: async (state) => {
        calls.pending += 1;
        if (config.hang === 'pending') return slow();
        if (config.fail === 'pending') throw new Error('pending failed');
        return await halt.pendingCreditNotice(state);
      },
      clearCreditNotice: async (stamp) => {
        calls.clear += 1;
        if (config.hang === 'clear') return slow();
        if (config.fail === 'clear') throw new Error('clear failed');
        return await halt.clearCreditNotice(stamp);
      },
    },
    attentionProjectId: async () => {
      if (config.hang === 'project') return config.lateReject
        ? new Promise<string | null>((_, reject) => setTimeout(() => reject(new Error('late project failure')), CREDIT_NOTICE_CALL_TIMEOUT_MS + 1))
        : slow();
      if (config.fail === 'project') throw new Error('project failed');
      return config.fail === 'null-project' ? null : 'project-1';
    },
    recordAttentionItem: async (body) => {
      if (config.hang === 'raise') return slow();
      if (config.fail === 'raise') throw new Error('raise failed');
      if (config.fail === 'refused') return { outcome: 'refused' };
      attention.push({ kind: body.kind, summary: body.summary });
      return { outcome: 'recorded' };
    },
    resolveAttentionItems: async () => {
      calls.resolve += 1;
      if (config.hang === 'resolve') return slow();
      if (config.fail === 'resolve') throw new Error('resolve failed');
    },
    ...(config.warnUsd === undefined ? {} : { warning: {
      warnUsd: config.warnUsd,
      hasOpenNotice: async () => (config.hang === 'hasOpen' ? slow<boolean>() : false),
      closeNotices: async () => {
        if (config.hang === 'close') return slow();
        if (config.fail === 'close') throw new Error('close failed');
      },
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
    if (result.outcome !== 'completed') {
      throw new Error(`the pass must complete: ${result.reason}`);
    }
    return result.halted;
  };
  return { halt, attention, calls, config, noticePath, late, run };
}

const hasRecord = async (h: ReturnType<typeof harness>): Promise<boolean> =>
  (await h.halt.pendingCreditNotice(await h.halt.read())).status === 'pending';
/** The stamp of the halt in force; the marker must be halted. */
async function haltStamp(halt: ConductorHaltAdapter): Promise<string> {
  const state = await halt.read();
  if (state.state !== 'halted') {
    throw new Error('the halt marker must be halted');
  }
  return state.record.changedAtIso;
}
async function timedOutPass(run: () => Promise<boolean>): Promise<boolean> {
  let done = false;
  const pending = run().finally(() => { done = true; });
  void pending.catch(() => undefined);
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
    expect({ ...h.calls }).toEqual({ note: 1, pending: 2, clear: 1, balance: 1, resolve: 0 });
  });

  it('does not repeat the halt notice under a halt the floor did not set', async () => {
    const h = harness();
    h.config.fail = 'raise';
    expect(await h.run()).toBe(true);
    await h.halt.set({ halted: true, nowIso: NOW });
    h.config.fail = '';
    expect(await h.run()).toBe(true);
    expect(h.attention).toEqual([]);
    expect(existsSync(h.noticePath)).toBe(true);
    expect(h.calls.balance).toBe(1);
  });

  it('forgets a pending halt notice when the halt is lifted', async () => {
    const h = harness();
    h.config.fail = 'raise';
    expect(await h.run()).toBe(true);
    await h.halt.set({ halted: false, nowIso: NOW });
    h.config.fail = '';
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
    await h.halt.haltForCredit(NOW);
    const first = await haltStamp(h.halt);
    await h.halt.noteCreditNotice({ kind: 'credit-floor-halted', summary: 'first notice' });
    await h.halt.set({ halted: false, nowIso: NOW });
    await h.halt.haltForCredit(NOW);
    const second = await haltStamp(h.halt);
    await h.halt.noteCreditNotice({ kind: 'credit-floor-halted', summary: 'second notice' });
    await h.halt.clearCreditNotice(first);
    expect(second).not.toBe(first);
    expect(await h.halt.pendingCreditNotice(await h.halt.read())).toMatchObject({
      status: 'pending',
      notice: { summary: 'second notice' },
    });
    expect(await h.run()).toBe(true);
    expect(h.attention.map((item) => item.summary)).toEqual(['second notice']);
    expect(existsSync(h.noticePath)).toBe(false);
  });

  it('raises no second notice while no halt notice is pending', async () => {
    const h = harness();
    expect(await h.run()).toBe(true);
    expect(h.attention).toHaveLength(1);
    expect(existsSync(h.noticePath)).toBe(false);
    expect(await h.run()).toBe(true);
    expect(await h.run()).toBe(true);
    expect(h.attention).toHaveLength(1);
    expect({ ...h.calls }).toEqual({ note: 1, pending: 2, clear: 1, balance: 1, resolve: 0 });
  });

  it('raises one notice of its own for a pending notice it cannot read, and goes on with the pass', async () => {
    const h = harness();
    h.config.fail = 'raise';
    expect(await h.run()).toBe(true);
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
    h.config.fail = '';
    for (const bytes of cases) {
      writeFileSync(h.noticePath, bytes);
      h.attention.length = 0;
      expect(await h.run()).toBe(true);
      expect(readFileSync(h.noticePath, 'utf8')).toBe(bytes);
      expect(h.attention).toHaveLength(1);
      expect(h.attention[0]?.kind).toBe('credit-floor-halted');
      expect(h.attention[0]?.summary).toBe(CREDIT_NOTICE_UNREADABLE_SUMMARY);
    }
    expect(h.calls.note).toBe(1);
    writeFileSync(h.noticePath, JSON.stringify([valid]));
    h.attention.length = 0;
    expect(await h.run()).toBe(true);
    expect(h.attention.map((item) => item.summary)).toEqual(['stored']);
    expect(existsSync(h.noticePath)).toBe(false);
  });

  it('takes an empty pending notice for none, and the file stays', async () => {
    const h = harness();
    h.config.fail = 'raise';
    expect(await h.run()).toBe(true);
    h.config.fail = '';
    writeFileSync(h.noticePath, '[]');
    expect(await h.run()).toBe(true);
    expect(h.attention).toEqual([]);
    expect(readFileSync(h.noticePath, 'utf8')).toBe('[]');
  });

  it('reads the pending notice bounded: an oversized file is refused before it is read', async () => {
    const h = harness();
    h.config.fail = 'raise';
    expect(await h.run()).toBe(true);
    const readFile = vi.spyOn(fsPromises, 'readFile');
    try {
      writeFileSync(h.noticePath, 'x'.repeat(4 * 1024 * 1024));
      h.config.fail = '';
      expect(await h.run()).toBe(true);
      expect(readFile.mock.calls.map(([path]) => path)).not.toContain(h.noticePath);
      expect(h.attention).toHaveLength(1);
      expect(h.attention[0]?.summary).toBe(CREDIT_NOTICE_UNREADABLE_SUMMARY);
    } finally {
      readFile.mockRestore();
    }
  });

  it('refuses a pending notice that is not a regular file without reading it', async () => {
    const h = harness();
    h.config.fail = 'raise';
    expect(await h.run()).toBe(true);
    rmSync(h.noticePath);
    execFileSync('mkfifo', [h.noticePath]);
    const readFile = vi.spyOn(fsPromises, 'readFile');
    try {
      h.config.fail = '';
      expect(await h.run()).toBe(true);
      expect(readFile.mock.calls.map(([path]) => path)).not.toContain(h.noticePath);
      expect(h.attention).toHaveLength(1);
      expect(h.attention[0]?.summary).toBe(CREDIT_NOTICE_UNREADABLE_SUMMARY);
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
    note.config.lateNote = true;
    expect(await timedOutPass(note.run)).toBe(true);
    expect(note.attention.map((item) => item.kind)).toEqual(['credit-floor-halted']);
    expect(await hasRecord(note)).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all(note.late);
    expect(await hasRecord(note)).toBe(true);
    note.config.hang = '';
    note.config.lateNote = false;
    expect(await note.run()).toBe(true);
    expect(note.attention).toHaveLength(2);
    expect(await hasRecord(note)).toBe(false);

    const project = hung('project');
    expect(await timedOutPass(project.run)).toBe(true);
    expect(project.attention).toEqual([]);
    expect(await hasRecord(project)).toBe(true);
    project.config.hang = '';
    expect(await project.run()).toBe(true);
    expect(project.attention).toHaveLength(1);

    const raise = hung('raise');
    expect(await timedOutPass(raise.run)).toBe(true);
    expect(raise.attention).toEqual([]);
    raise.config.hang = '';
    expect(await raise.run()).toBe(true);
    expect(raise.attention).toHaveLength(1);
    expect(await hasRecord(raise)).toBe(false);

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
    const h = harness(true);
    h.config.hang = 'project';
    h.config.lateReject = true;
    expect(await timedOutPass(h.run)).toBe(true);
    expect(h.attention).toEqual([]);
    expect(h.calls.note).toBe(1);
    expect(await hasRecord(h)).toBe(true);
  });

  it('calls the halt store on the store itself, so a store whose methods use `this` still works', async () => {
    class Store {
      readonly calls: string[] = [];
      async haltForCredit(): Promise<unknown> {
        this.calls.push('halt');
        return { outcome: 'changed' };
      }
      async noteCreditBlock(): Promise<void> {
        this.calls.push('block');
      }
      async noteCreditNotice(notice: { readonly kind: CreditHaltNoticeKind; readonly summary: string }): Promise<string | null> {
        this.calls.push(`note:${notice.kind}`);
        return 'stamp-1';
      }
      async pendingCreditNotice(): Promise<{ readonly status: 'none' }> {
        this.calls.push('pending');
        return { status: 'none' };
      }
      async clearCreditNotice(haltChangedAtIso: string): Promise<void> {
        this.calls.push(`clear:${haltChangedAtIso}`);
      }
    }
    const store = new Store();
    const useCase = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: new ConductorDriverLeaseAdapter(),
      runRepo: new LaneRunRepositoryAdapter(),
      runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
      halt: new ConductorHaltAdapter(),
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
      now: () => NOW,
      creditFloor: {
        minUsd: 10,
        readCredit: async () => ({ usd: 5 }),
        unusableReadings: creditFloorUnusableCount(),
        setHalt: store,
        recordAttentionItem: async () => ({ outcome: 'recorded' }),
        attentionProjectId: async () => 'project-1',
      },
    });

    const result = await useCase.runPass({ holderId: 'driver-1', nowIso: NOW });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(store.calls).toEqual(['block', 'halt', 'note:credit-floor-halted', 'clear:stamp-1']);
  });
});
