import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { INVARIANT_IDS } from '../../../domain/invariant-checks.js';
import type { InvariantResult, InvariantSnapshot } from '../../../domain/invariant-checks.js';
import type {
  InvariantJournalAppendResult,
  InvariantJournalPort,
  InvariantJournalReadResult,
} from '../../ports/out/InvariantJournalPort.out-port.js';
import type {
  InvariantSnapshotPort,
  InvariantSnapshotProbeResult,
} from '../../ports/out/InvariantSnapshotPort.out-port.js';
import { RunInvariantChecksUseCase } from '../RunInvariantChecksUseCase.use-case.js';

const NOW = '2026-12-02T12:00:00.000Z';

function healthySnapshot(): Record<string, unknown> {
  return {
    gatingStalls: [],
    worktreeCapacity: { available: 10, active: 2 },
    diskFreeGiB: [{ root: '/a', freeGiB: 100 }],
    creditBalance: { usd: 50 },
    seatStats: [{ seat: 'glm', errors: 0, total: 10 }],
    driverRestarts: [],
    driverLease: { present: true, lapsed: false, activeRuns: 1 },
    haltMarker: { state: 'clear' },
    journalIntegrity: { corruptCount: 0 },
    activeRunWorktrees: [],
    passTimings: [{ durationMs: 20000, slowestPhase: 'gate-poll', slowestPhaseCalls: 2 }, { durationMs: 21000, slowestPhase: 'gate-poll', slowestPhaseCalls: 2 }, { durationMs: 22000, slowestPhase: 'gate-poll', slowestPhaseCalls: 2 }],
    seatChains: [{ role: 'fix', steps: 1, usable: 1, unavailable: [] }],
    worktreeGc: { state: 'enabled' },
    activeRunsBacklog: { activeRuns: 1, lastActiveRunAtIso: '2026-12-02T11:59:00.000Z', parked: 0, held: 0, queued: 0 },
    premergePendingRuns: [],
    parkedRuns: [],
    defaultBranchCi: { baseBranch: 'main', headSha: '0123456789abcdef0123456789abcdef01234567', state: 'green' },
    telemetryExport: { configured: false, pending: 0, lastExportAtIso: null },
    gateRepeatFailures: [],
    scheduledJobs: { jobs: 2, hostsUnread: 0, hostsNotChecked: [], settling: 0, findingCount: 0, findings: [] },
    strandedWorkOrders: [],
    advisoryAge: [],
    reviewerSilence: [],
    legacyRootWrites: { armed: true, markerIso: '2026-12-01T00:00:00.000Z', checkedRoots: 2, violations: [] },
  };
}

class FakeSnapshotPort implements InvariantSnapshotPort {
  calls: number[] = [];
  constructor(private readonly answer: () => unknown | Promise<unknown>) {}
  async read(deadlineMs: number): Promise<InvariantSnapshotProbeResult> {
    this.calls.push(deadlineMs);
    return (await this.answer()) as InvariantSnapshotProbeResult;
  }
}

class FakeJournalPort implements InvariantJournalPort {
  journal: (readonly InvariantResult[])[] = [];
  appendCalls = 0;
  constructor(private readonly appendAnswer?: () => unknown) {}
  async append(results: readonly InvariantResult[]): Promise<InvariantJournalAppendResult> {
    this.appendCalls += 1;
    if (this.appendAnswer !== undefined) {
      return this.appendAnswer() as InvariantJournalAppendResult;
    }
    this.journal.push(results);
    return { ok: true };
  }
  async readLast(): Promise<InvariantJournalReadResult> {
    const last = this.journal.at(-1);
    if (last !== undefined && !Array.isArray(last)) {
      return { ok: false, reason: 'malformed' };
    }
    return { ok: true, results: last ?? null };
  }
}

function build(snapshot: () => unknown, journal = new FakeJournalPort()) {
  const snapshotPort = new FakeSnapshotPort(snapshot);
  const useCase = new RunInvariantChecksUseCase({ snapshotPort, journalPort: journal, isProxy: types.isProxy });
  return { useCase, snapshotPort, journal };
}

const okSnapshot = (over: Record<string, unknown> = {}) => () => ({
  ok: true,
  snapshot: { ...healthySnapshot(), ...over } as unknown as InvariantSnapshot,
});

const REQUEST = { nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } } };

describe('RunInvariantChecksUseCase', () => {
  it('the first seventeen invariant ids keep their names and order, and no id occurs twice', () => {
    expect(INVARIANT_IDS.slice(0, 17)).toEqual([
      'INV1', 'INV2', 'INV3', 'INV4', 'INV5', 'INV6', 'INV7', 'INV8', 'INV9',
      'INV10', 'INV11', 'INV12', 'INV13', 'INV14', 'INV15', 'INV16', 'INV17',
    ]);
    expect(INVARIANT_IDS).toContain('INV19');
    expect(INVARIANT_IDS).toContain('INV21');
    expect(INVARIANT_IDS).toContain('INV22');
    expect(INVARIANT_IDS).toContain('INV23');
    expect(INVARIANT_IDS.indexOf('INV21')).toBe(INVARIANT_IDS.indexOf('INV19') + 1);
    expect(INVARIANT_IDS.indexOf('INV22')).toBe(INVARIANT_IDS.indexOf('INV21') + 1);
    expect(INVARIANT_IDS.indexOf('INV23')).toBe(INVARIANT_IDS.indexOf('INV22') + 1);
    expect(new Set(INVARIANT_IDS).size).toBe(INVARIANT_IDS.length);
  });

  it('returns exit code 0 and journals one fact per check when all checks are ok', async () => {
    const { useCase, journal, snapshotPort } = build(okSnapshot());
    const r = await useCase.runInvariantChecks(REQUEST);
    expect(r.outcome).toBe('ok');
    if (r.outcome !== 'ok') return;
    expect(r.exitCode).toBe(0);
    expect(r.results.map((x) => x.id)).toEqual([...INVARIANT_IDS]);
    expect(r.results.every((x) => x.verdict === 'ok')).toBe(true);
    expect(snapshotPort.calls).toEqual([5000]);
    expect(journal.journal).toHaveLength(1);
    const last = await journal.readLast();
    expect(last).toEqual({ ok: true, results: r.results });
    expect(last.ok && last.results?.length).toBe(INVARIANT_IDS.length);
  });

  it('returns exit code 1 when a check fails', async () => {
    const { useCase } = build(okSnapshot({ creditBalance: { usd: 0 } }));
    const r = await useCase.runInvariantChecks(REQUEST);
    expect(r.outcome).toBe('ok');
    if (r.outcome !== 'ok') return;
    expect(r.exitCode).toBe(1);
    expect(r.results[3]?.verdict).toBe('fail');
  });

  it('returns unknown, never ok, for a partial unavailable probe and exits 1', async () => {
    const { useCase } = build(okSnapshot({ haltMarker: { unavailable: true, reason: 'unreadable-file' } }));
    const r = await useCase.runInvariantChecks(REQUEST);
    expect(r.outcome).toBe('ok');
    if (r.outcome !== 'ok') return;
    expect(r.exitCode).toBe(1);
    expect(r.results[7]).toMatchObject({ verdict: 'unknown' });
    expect(r.results.filter((x) => x.verdict === 'ok')).toHaveLength(INVARIANT_IDS.length - 1);
  });

  it('journals one fact per check per run', async () => {
    const { useCase, journal } = build(okSnapshot());
    await useCase.runInvariantChecks(REQUEST);
    await useCase.runInvariantChecks(REQUEST);
    expect(journal.journal).toHaveLength(2);
    expect(journal.journal.every((run) => run.length === INVARIANT_IDS.length)).toBe(true);
  });

  it('applies request thresholds to the evaluation', async () => {
    const { useCase } = build(okSnapshot({ creditBalance: { usd: 50 } }));
    const r = await useCase.runInvariantChecks({ ...REQUEST, thresholds: { creditMinUsd: 100, minFreeDiskGiB: { '/a': 10 } } });
    expect(r.outcome === 'ok' && r.results[3]?.verdict).toBe('fail');
  });

  it('refuses unavailable snapshot probe without journalling', async () => {
    for (const answer of [{ ok: false, reason: 'unavailable' }, {}]) {
      const { useCase, journal } = build(() => answer);
      const r = await useCase.runInvariantChecks(REQUEST);
      expect(r).toEqual({ outcome: 'refused', exitCode: 1, reason: 'snapshot-unavailable', results: null });
      expect(journal.appendCalls).toBe(0);
    }
  });

  it('refuses unreadable snapshot probe', async () => {
    const { useCase } = build(() => ({ ok: false, reason: 'unreadable' }));
    expect(await useCase.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'snapshot-unreadable', exitCode: 1 });
  });

  it('refuses unwritable journal', async () => {
    const journal = new FakeJournalPort(() => ({ ok: false, reason: 'unwritable' }));
    const { useCase } = build(okSnapshot(), journal);
    const r = await useCase.runInvariantChecks(REQUEST);
    expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: 'journal-unwritable' });
    expect(r.results).toHaveLength(INVARIANT_IDS.length);
  });

  it('refuses malformed port payloads', async () => {
    for (const answer of ['text', 7, { ok: true }, { ok: true, snapshot: 'x' }, { ok: 'yes' }, { ok: false, reason: 'weird' }]) {
      const { useCase, journal } = build(() => answer);
      const r = await useCase.runInvariantChecks(REQUEST);
      expect(r).toMatchObject({ outcome: 'refused', reason: 'snapshot-malformed' });
      expect(journal.appendCalls).toBe(0);
    }
    for (const answer of [{ ok: false, reason: 'weird' }, { ok: 'yes' }, { ok: false, reason: 'malformed' }]) {
      const { useCase } = build(okSnapshot(), new FakeJournalPort(() => answer));
      expect(await useCase.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'journal-malformed' });
    }
  });

  it('refuses null request and port results', async () => {
    const { useCase } = build(okSnapshot());
    expect(await useCase.runInvariantChecks(null as never)).toMatchObject({ reason: 'invalid-request', results: null });
    expect(await build(() => null).useCase.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'snapshot-malformed' });
    expect(await build(okSnapshot(), new FakeJournalPort(() => null)).useCase.runInvariantChecks(REQUEST)).toMatchObject({
      reason: 'journal-malformed',
    });
    expect(await useCase.runInvariantChecks({ ...REQUEST, thresholds: null } as never)).toMatchObject({
      reason: 'invalid-request',
    });
  });

  it('refuses throwing getter without invoking it', async () => {
    let runs = 0;
    const request = { nowIso: NOW };
    Object.defineProperty(request, 'deadlineMs', {
      enumerable: true,
      get() {
        runs += 1;
        return 5000;
      },
    });
    const { useCase } = build(okSnapshot());
    expect(await useCase.runInvariantChecks(request as never)).toMatchObject({ reason: 'invalid-request' });
    const answer = { ok: true };
    Object.defineProperty(answer, 'snapshot', {
      enumerable: true,
      get() {
        runs += 1;
        throw new Error('boom');
      },
    });
    expect(await build(() => answer).useCase.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'snapshot-malformed' });
    expect(runs).toBe(0);
  });

  it('refuses invalid deadline and snapshot timeout', async () => {
    const { useCase, snapshotPort } = build(okSnapshot());
    for (const deadlineMs of [0, -1, 1.5, 3_600_001, Number.NaN, '5']) {
      const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs } as never);
      expect(r).toMatchObject({ outcome: 'refused', reason: Number.isNaN(deadlineMs) ? 'invalid-request' : 'invalid-deadline' });
    }
    expect(snapshotPort.calls).toEqual([]);
    expect(await build(() => ({ ok: false, reason: 'timeout' })).useCase.runInvariantChecks(REQUEST)).toMatchObject({
      reason: 'snapshot-timeout',
    });
    const slow = build(() => new Promise(() => undefined));
    expect(await slow.useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 20 })).toMatchObject({ reason: 'snapshot-timeout' });
  });

  it('refuses over-budget minFreeDiskGiB and oversized inputs', async () => {
    const { useCase, snapshotPort } = build(okSnapshot());
    const roots = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/r${i}`, 1]));
    expect(await useCase.runInvariantChecks({ ...REQUEST, thresholds: { minFreeDiskGiB: roots } })).toMatchObject({
      reason: 'invalid-request',
    });
    expect(snapshotPort.calls).toEqual([]);
    const huge = Array.from({ length: 600 }, () => ({ root: '/a', freeGiB: 1 }));
    expect(await build(okSnapshot({ diskFreeGiB: huge })).useCase.runInvariantChecks(REQUEST)).toMatchObject({
      reason: 'snapshot-malformed',
    });
    expect(await build(okSnapshot({ creditBalance: { usd: 1, note: 'x'.repeat(300) } })).useCase.runInvariantChecks(REQUEST)).toMatchObject({
      reason: 'snapshot-malformed',
    });
  });

  it('refuses missing port methods without throwing', async () => {
    const noRead = new RunInvariantChecksUseCase({ snapshotPort: {} as never, journalPort: new FakeJournalPort(), isProxy: types.isProxy });
    expect(await noRead.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'snapshot-unavailable' });
    const noAppend = new RunInvariantChecksUseCase({
      snapshotPort: new FakeSnapshotPort(okSnapshot()),
      journalPort: {} as never,
      isProxy: types.isProxy,
    });
    expect(await noAppend.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'journal-unwritable' });
  });

  it('refuses within the budget when the journal append never resolves', async () => {
    const journal = new FakeJournalPort(() => new Promise(() => undefined) as never);
    const { useCase } = build(okSnapshot(), journal);
    const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 30 });
    expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: 'journal-unwritable' });
    expect(r.results).toHaveLength(INVARIANT_IDS.length);
  });

  it('gives the journal only the budget the snapshot left, and skips it when none is left', async () => {
    let clock = 0;
    const budgets: number[] = [];
    const snapshotPort = {
      read: async (ms: number) => {
        budgets.push(ms);
        clock += 600;
        return { ok: true, snapshot: healthySnapshot() as unknown as InvariantSnapshot } as InvariantSnapshotProbeResult;
      },
    };
    const journal = new FakeJournalPort();
    const useCase = new RunInvariantChecksUseCase({ snapshotPort, journalPort: journal, isProxy: types.isProxy, nowMs: () => clock });
    expect(await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 1000 })).toMatchObject({ outcome: 'ok' });
    expect(budgets).toEqual([1000]);
    clock = 0;
    const spent = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 500 });
    expect(spent).toMatchObject({ outcome: 'refused', reason: 'journal-unwritable' });
    expect(spent.results).toHaveLength(INVARIANT_IDS.length);
    expect(journal.appendCalls).toBe(1);
  });

  it('refuses a port that throws or rejects', async () => {
    const throwing = build(() => {
      throw new Error('boom');
    });
    expect(await throwing.useCase.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'snapshot-unavailable' });
    const journal = new FakeJournalPort(() => {
      throw new Error('boom');
    });
    expect(await build(okSnapshot(), journal).useCase.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'journal-unwritable' });
  });

  it('refuses a Proxy request and a Proxy snapshot answer without running a trap', async () => {
    let traps = 0;
    const handler: ProxyHandler<object> = {
      get(_target, key) {
        // Resolving a promise with a Proxy reads `then`; that read is the test harness, not the use case.
        if (key !== 'then') traps += 1;
        return undefined;
      },
      ownKeys() {
        traps += 1;
        return [];
      },
    };
    const { useCase } = build(okSnapshot());
    expect(await useCase.runInvariantChecks(new Proxy({}, handler) as never)).toMatchObject({ reason: 'invalid-request' });
    expect(await build(() => new Proxy({}, handler)).useCase.runInvariantChecks(REQUEST)).toMatchObject({
      reason: 'snapshot-malformed',
    });
    expect(traps).toBe(0);
  });

  it('survives undefined, wrong primitives, array holes, array-likes and enormous lengths', async () => {
    const { useCase } = build(okSnapshot());
    for (const bad of [undefined, 7, 'x', true, []]) {
      expect(await useCase.runInvariantChecks(bad as never)).toMatchObject({ outcome: 'refused', reason: 'invalid-request' });
    }
    // eslint-disable-next-line no-sparse-arrays
    const holey = okSnapshot({ driverRestarts: ['2026-12-02T11:59:00.000Z', , '2026-12-02T11:58:00.000Z'] });
    expect(await build(holey).useCase.runInvariantChecks(REQUEST)).toMatchObject({ reason: 'snapshot-malformed' });
    const arrayLike = await build(okSnapshot({ driverRestarts: { length: 1, 0: NOW } })).useCase.runInvariantChecks(REQUEST);
    expect(arrayLike.outcome === 'ok' && arrayLike.results[5]?.verdict).toBe('unknown');
    expect(await build(okSnapshot({ gatingStalls: new Array(2 ** 31) })).useCase.runInvariantChecks(REQUEST)).toMatchObject({
      reason: 'snapshot-malformed',
    });
  });

  it('is not polluted by prototype-polluting keys in request or snapshot', async () => {
    const polluted = JSON.parse('{"nowIso":"2026-12-02T12:00:00.000Z","deadlineMs":5000,"__proto__":{"x":1}}');
    const { useCase } = build(okSnapshot());
    expect(await useCase.runInvariantChecks(polluted)).toMatchObject({ outcome: 'refused', reason: 'invalid-request' });
    const answer = JSON.parse('{"ok":true,"snapshot":{"__proto__":{"usd":0},"constructor":{"x":1}}}');
    const r = await build(() => answer).useCase.runInvariantChecks(REQUEST);
    expect(r.outcome === 'ok' && r.results.every((x) => x.verdict === 'unknown')).toBe(true);
    expect(({} as Record<string, unknown>).usd).toBeUndefined();
  });

  it('refuses unknown request keys', async () => {
    const { useCase } = build(okSnapshot());
    expect(await useCase.runInvariantChecks({ ...REQUEST, extra: 1 } as never)).toMatchObject({ reason: 'invalid-request' });
  });
});
