import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { InvariantJournalAdapter } from '../../../infrastructure/adapters/InvariantJournalAdapter.adapter.js';
import type { InvariantSnapshotPort } from '../../ports/out/InvariantSnapshotPort.out-port.js';
import { RunInvariantChecksUseCase } from '../RunInvariantChecksUseCase.use-case.js';

const NOW = '2026-12-02T12:00:00.000Z';

function snapshot(blindProbe: boolean): Record<string, unknown> {
  return {
    gatingStalls: blindProbe ? { unavailable: true } : [],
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
    advisoryAge: [],
    gateRepeatFailures: [],
    scheduledJobs: { jobs: 2, hostsUnread: 0, hostsNotChecked: [], settling: 0, findingCount: 0, findings: [] },
    strandedWorkOrders: [],
    reviewerSilence: [],
    legacyRootWrites: { armed: true, markerIso: '2026-12-01T00:00:00.000Z', checkedRoots: 2, violations: [] },
  };
}

function build(blindProbe: () => boolean) {
  const snapshotPort = { read: async () => ({ ok: true, snapshot: snapshot(blindProbe()) }) } as unknown as InvariantSnapshotPort;
  return new RunInvariantChecksUseCase({ snapshotPort, journalPort: new InvariantJournalAdapter(), isProxy: types.isProxy });
}

describe('RunInvariantChecksUseCase persistent unknown (sentinel blind)', () => {
  it('reports a check unknown for N consecutive runs as blind, only from the Nth run on', async () => {
    const useCase = build(() => true);
    for (let i = 1; i <= 5; i += 1) {
      const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } } });
      expect(r.outcome === 'ok' && r.blind).toBeFalsy();
    }
    const sixth = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } } });
    expect(sixth.outcome === 'ok' && sixth.blind).toEqual([{ id: 'INV1', consecutive: 6 }]);
    if (sixth.outcome === 'ok') {
      expect(sixth.results[0].verdict).toBe('unknown');
      expect(sixth.exitCode).toBe(1);
    }
  });

  it('honours blindAfterRuns from the request and is reset by one answered run', async () => {
    let blind = true;
    const useCase = build(() => blind);
    const request = { nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } }, blindAfterRuns: 2 };
    expect(((await useCase.runInvariantChecks(request)) as { blind?: unknown }).blind).toBeUndefined();
    expect(((await useCase.runInvariantChecks(request)) as { blind?: unknown }).blind).toEqual([{ id: 'INV1', consecutive: 2 }]);
    blind = false;
    expect(((await useCase.runInvariantChecks(request)) as { blind?: unknown }).blind).toBeUndefined();
    blind = true;
    expect(((await useCase.runInvariantChecks(request)) as { blind?: unknown }).blind).toBeUndefined();
  });

  it('reports the full streak, not just the threshold', async () => {
    const useCase = build(() => true);
    const request = { nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } }, blindAfterRuns: 2 };
    let last: unknown;
    for (let i = 0; i < 5; i += 1) last = await useCase.runInvariantChecks(request);
    expect((last as { blind?: unknown }).blind).toEqual([{ id: 'INV1', consecutive: 5 }]);
  });

  it('refuses an invalid blindAfterRuns and treats an unreadable history as not blind', async () => {
    const useCase = build(() => true);
    for (const bad of [1, 65, 2.5, '6']) {
      const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } }, blindAfterRuns: bad as never });
      expect(r).toMatchObject({ outcome: 'refused', reason: 'invalid-request' });
    }
    const snapshotPort = { read: async () => ({ ok: true, snapshot: snapshot(true) }) } as unknown as InvariantSnapshotPort;
    const journal = new InvariantJournalAdapter();
    journal.readRecent = async () => ({ ok: false, reason: 'unreadable' });
    const broken = new RunInvariantChecksUseCase({ snapshotPort, journalPort: journal, isProxy: types.isProxy });
    const r = await broken.runInvariantChecks({ nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } }, blindAfterRuns: 2 });
    expect(r.outcome === 'ok' && r.blind).toBeFalsy();
  });

  it('returns each check\'s recent verdicts, oldest first and capped at 12, codes only', async () => {
    let blind = true;
    const useCase = build(() => blind);
    const request = { nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } } };
    await useCase.runInvariantChecks(request);
    blind = false;
    const second = await useCase.runInvariantChecks(request);
    expect(second.outcome === 'ok' && second.verdictHistory?.INV1).toEqual(['unknown', 'ok']);
    expect(second.outcome === 'ok' && second.verdictHistory?.INV2).toEqual(['ok', 'ok']);
    let last: unknown;
    for (let i = 0; i < 20; i += 1) last = await useCase.runInvariantChecks(request);
    const history = (last as { verdictHistory?: Record<string, string[]> }).verdictHistory;
    expect(history?.INV1).toHaveLength(12);
    expect(new Set(history?.INV1)).toEqual(new Set(['ok']));
  });

  it('omits the history when the journal cannot be read', async () => {
    const snapshotPort = { read: async () => ({ ok: true, snapshot: snapshot(false) }) } as unknown as InvariantSnapshotPort;
    const journal = new InvariantJournalAdapter();
    const useCase = new RunInvariantChecksUseCase({
      snapshotPort,
      journalPort: { append: journal.append.bind(journal), readRecent: async () => ({ ok: false }) } as never,
      isProxy: types.isProxy,
    });
    const r = await useCase.runInvariantChecks({ nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } } });
    expect(r.outcome === 'ok' && r.verdictHistory).toBeUndefined();
  });
});
