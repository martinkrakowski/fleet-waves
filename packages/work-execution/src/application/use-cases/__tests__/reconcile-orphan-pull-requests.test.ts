// H21: the periodic orphan pull request reconciliation, one test per terminal transition.
import { describe, expect, it, vi } from 'vitest';

import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { OpenPullRequestHeadSummary } from '../../ports/out/ForgeReadPort.out-port.js';
import type {
  MarkOrphanPullRequestRequest,
  MarkOrphanPullRequestResult,
  PullRequestOrphanMarkPort,
} from '../../ports/out/PullRequestOrphanMarkPort.out-port.js';
import type {
  OrphanPullRequestNoticePort,
  OrphanPullRequestNoticeResult,
  RaiseOrphanPullRequestNoticeCommand,
} from '../../ports/out/OrphanPullRequestNoticePort.out-port.js';
import { HARD_RELEASE_AFTER_DEADLINE_MS, MAX_MARKS_PER_PASS, ReconcileOrphanPullRequestsUseCase } from '../ReconcileOrphanPullRequestsUseCase.use-case.js';

const RUN_STOPPED = 'run-01M8FT9GBQHY1HS152SX1ETR8T';
const RUN_OLD = 'run-01M8F8713KVVYHCANHHYA5HVTB';
const RUN_NEW = 'run-01M8SBQQ43V73EZHRAKZM9DBFZ';
const RUN_MERGED = 'run-01M8KEJKESHTPHTH5X186Y15TH';
const RUN_UNKNOWN = 'run-01M8KFQWW1V876GXZPD4V7V0BM';
const RUN_PARKED = 'run-01M8RAEB6YE0P3HN98NB2BSTX9';

function rec(runId: string, workOrderId: string, prNumber: number | null): LaneRunRecord {
  return { runId, workOrderId, prNumber } as unknown as LaneRunRecord;
}

function entries(runId: string, state: 'stopped' | 'merged' | 'parked' | 'watching-ci'): LaneRunJournalEntryRecord[] {
  return [laneRunConductEntry('01M8SXFXDRSJYVE58GES1N10V3', runId, state, '2026-12-01T23:00:00.000Z')];
}

class FakeNotice implements OrphanPullRequestNoticePort {
  readonly raised: RaiseOrphanPullRequestNoticeCommand[] = [];
  readonly cleared: number[] = [];
  open = new Set<number>();
  refuse = false;
  listUnavailable = false;
  async raiseOrphanPullRequestNotice(c: RaiseOrphanPullRequestNoticeCommand): Promise<OrphanPullRequestNoticeResult> {
    this.raised.push(c);
    if (this.refuse) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const had = this.open.has(c.number);
    this.open.add(c.number);
    return { outcome: had ? 'refreshed' : 'raised' };
  }
  async clearOrphanPullRequestNotice(n: number): Promise<OrphanPullRequestNoticeResult> {
    this.cleared.push(n);
    return { outcome: this.open.delete(n) ? 'cleared' : 'not-found' };
  }
  async listOpenOrphanPullRequestNotices() {
    return this.listUnavailable ? ({ outcome: 'unavailable' } as const) : ({ outcome: 'found', numbers: [...this.open] } as const);
  }
}

class FakeMark implements PullRequestOrphanMarkPort {
  readonly requests: MarkOrphanPullRequestRequest[] = [];
  next: MarkOrphanPullRequestResult = { outcome: 'marked' };
  async markOrphanPullRequest(r: MarkOrphanPullRequestRequest): Promise<MarkOrphanPullRequestResult> {
    this.requests.push(r);
    return this.next;
  }
}

interface Setup {
  readonly open: OpenPullRequestHeadSummary[];
  readonly records: LaneRunRecord[];
  readonly states: Record<string, 'stopped' | 'merged' | 'parked' | 'watching-ci'>;
  readonly forgeCalls: { count: number };
  readonly uc: ReconcileOrphanPullRequestsUseCase;
  readonly notice: FakeNotice;
  readonly mark: FakeMark;
  now: number;
  listAnswer: { outcome: 'listed' } | { outcome: 'unavailable'; reason: string };
}

function setup(withMark = true, withNotice = true): Setup {
  const s = {
    open: [] as OpenPullRequestHeadSummary[],
    records: [
      rec(RUN_STOPPED, 'wo-solo', 1428),
      rec(RUN_OLD, 'wo-redispatched', 1405),
      rec(RUN_NEW, 'wo-redispatched', 1570),
      rec(RUN_MERGED, 'wo-merged', 1541),
      rec(RUN_PARKED, 'wo-parked', 1552),
    ],
    states: {
      [RUN_STOPPED]: 'stopped',
      [RUN_OLD]: 'stopped',
      [RUN_NEW]: 'watching-ci',
      [RUN_MERGED]: 'merged',
      [RUN_PARKED]: 'parked',
    } as Record<string, 'stopped' | 'merged' | 'parked' | 'watching-ci'>,
    forgeCalls: { count: 0 },
    notice: new FakeNotice(),
    mark: new FakeMark(),
    now: 1_000_000,
    listAnswer: { outcome: 'listed' } as Setup['listAnswer'],
  };
  const uc = new ReconcileOrphanPullRequestsUseCase({
    runRepo: { list: async () => s.records },
    runJournal: {
      listForRun: async (runId: string) => (s.states[runId] === undefined ? [] : entries(runId, s.states[runId]!)),
    },
    forgeRead: {
      listOpenPullRequestHeads: async () => {
        s.forgeCalls.count += 1;
        return s.listAnswer.outcome === 'listed'
          ? { outcome: 'listed', pullRequests: s.open }
          : { outcome: 'unavailable', reason: (s.listAnswer as { reason: string }).reason };
      },
    },
    ...(withNotice ? { notice: s.notice } : {}),
    ...(withMark ? { mark: s.mark } : {}),
    nowMs: () => s.now,
    intervalMs: 60_000,
  });
  return Object.assign(s, { uc }) as unknown as Setup;
}

const pr = (number: number, runId: string) => ({ number, headRef: `fleet/${runId}`, baseRef: 'main' });

describe('ReconcileOrphanPullRequestsUseCase', () => {
  it('stopped run: raises an item and marks the pull request as orphaned, closing nothing', async () => {
    const s = setup();
    s.open.push(pr(1428, RUN_STOPPED));
    const result = await s.uc.reconcileOrphanPullRequests();
    expect(result).toMatchObject({ outcome: 'completed', openPullRequests: 1, live: 0 });
    expect(s.notice.raised).toEqual([{ number: 1428, cause: 'run-stopped', runId: RUN_STOPPED, workOrderId: 'wo-solo' }]);
    expect(s.mark.requests).toHaveLength(1);
    expect(s.mark.requests[0]).toMatchObject({ number: 1428, cause: 'run-stopped', expectedHeadRef: `fleet/${RUN_STOPPED}`, successorPrNumber: null });
  });

  it('re-dispatched work order: the old pull request is marked superseded with the new pull request', async () => {
    const s = setup();
    s.open.push(pr(1405, RUN_OLD), pr(1570, RUN_NEW));
    const result = await s.uc.reconcileOrphanPullRequests();
    expect(result).toMatchObject({ outcome: 'completed', live: 1 });
    expect(s.mark.requests).toEqual([
      expect.objectContaining({ number: 1405, cause: 'run-superseded', successorPrNumber: 1570 }),
    ]);
  });

  it('merged run with an open pull request is flagged and marked; parked runs are live and untouched', async () => {
    const s = setup();
    s.open.push(pr(1541, RUN_MERGED), pr(1552, RUN_PARKED));
    const result = await s.uc.reconcileOrphanPullRequests();
    expect(result).toMatchObject({ outcome: 'completed', live: 1 });
    expect(s.notice.raised.map((c) => c.cause)).toEqual(['run-merged-pr-open']);
    expect(s.mark.requests.map((r) => r.number)).toEqual([1541]);
  });

  it('unknown run: flagged with an item only, never labelled (the state directory may be the wrong one)', async () => {
    const s = setup();
    s.open.push(pr(900, RUN_UNKNOWN));
    s.records.length = 0;
    const result = await s.uc.reconcileOrphanPullRequests();
    expect(result).toMatchObject({ outcome: 'completed' });
    expect((result as unknown as { orphans: { mark: string }[] }).orphans[0]?.mark).toBe('not-eligible');
    expect(s.notice.raised).toHaveLength(1);
    expect(s.mark.requests).toEqual([]);
  });

  it('lists non-conducted pull requests in the report and never raises, marks or clears for them', async () => {
    const s = setup();
    s.open.push({ number: 1408, headRef: 'salvage/fc8h', baseRef: 'main' }, { number: 1193, headRef: 'plan/shell-to-platform', baseRef: 'main' });
    const result = await s.uc.reconcileOrphanPullRequests();
    expect(result).toMatchObject({
      outcome: 'completed',
      orphans: [],
      notConducted: [
        { number: 1408, headRef: 'salvage/fc8h' },
        { number: 1193, headRef: 'plan/shell-to-platform' },
      ],
    });
    expect(s.notice.raised).toEqual([]);
    expect(s.mark.requests).toEqual([]);
  });

  it('is idempotent: a second forced pass refreshes the item and the mark answers already-marked', async () => {
    const s = setup();
    s.open.push(pr(1428, RUN_STOPPED));
    await s.uc.reconcileOrphanPullRequests();
    s.mark.next = { outcome: 'already-marked' };
    const second = await s.uc.reconcileOrphanPullRequests({ force: true });
    expect(second).toMatchObject({ orphans: [{ notice: 'refreshed', mark: 'already-marked' }] });
    expect(s.notice.open.size).toBe(1);
  });

  it('resolves the item once the pull request is merged, closed or handed over', async () => {
    const s = setup();
    s.open.push(pr(1428, RUN_STOPPED));
    await s.uc.reconcileOrphanPullRequests();
    s.open.length = 0;
    const second = await s.uc.reconcileOrphanPullRequests({ force: true });
    expect(second).toMatchObject({ clearedNotices: 1 });
    expect(s.notice.cleared).toEqual([1428]);
  });

  it('an unreadable item listing clears nothing', async () => {
    const s = setup();
    s.notice.open.add(7);
    s.notice.listUnavailable = true;
    const result = await s.uc.reconcileOrphanPullRequests();
    expect(result).toMatchObject({ outcome: 'completed', clearedNotices: 0 });
    expect(s.notice.cleared).toEqual([]);
  });

  it('is bounded: not due inside the interval, forced past it, one pass at a time', async () => {
    const s = setup();
    await s.uc.reconcileOrphanPullRequests();
    expect(await s.uc.reconcileOrphanPullRequests()).toEqual({ outcome: 'skipped', reason: 'not-due' });
    s.now += 59_999;
    expect(await s.uc.reconcileOrphanPullRequests()).toEqual({ outcome: 'skipped', reason: 'not-due' });
    s.now += 2;
    expect(await s.uc.reconcileOrphanPullRequests()).toMatchObject({ outcome: 'completed' });
    expect(s.forgeCalls.count).toBe(2);

    const gate: { release: () => void } = { release: () => undefined };
    const slow = setup();
    const uc = new ReconcileOrphanPullRequestsUseCase({
      runRepo: { list: async () => new Promise<LaneRunRecord[]>((resolve) => { gate.release = () => resolve([]); }) },
      runJournal: { listForRun: async () => [] },
      forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [] }) },
      nowMs: () => slow.now,
    });
    const first = uc.reconcileOrphanPullRequests();
    await Promise.resolve();
    await Promise.resolve();
    expect(await uc.reconcileOrphanPullRequests({ force: true })).toEqual({ outcome: 'skipped', reason: 'in-flight' });
    gate.release();
    expect(await first).toMatchObject({ outcome: 'completed' });
  });

  it('caps forge writes per pass', async () => {
    const s = setup();
    for (let i = 0; i < MAX_MARKS_PER_PASS + 2; i += 1) {
      const runId = `run-01M8SBQQ43V73EZHRAKZM9DB${'ABCDEFGHJKMN'[i]}Z`;
      s.records.push(rec(runId, `wo-${i}`, 100 + i));
      s.states[runId] = 'stopped';
      s.open.push(pr(100 + i, runId));
    }
    const result = (await s.uc.reconcileOrphanPullRequests()) as unknown as { orphans: { mark: string }[] };
    expect(s.mark.requests).toHaveLength(MAX_MARKS_PER_PASS);
    expect(result.orphans.filter((o) => o.mark === 'capped')).toHaveLength(2);
  });

  it('counts refused attempts toward the cap too', async () => {
    const s = setup();
    s.mark.next = { outcome: 'refused', reason: 'comment-failed' };
    for (let i = 0; i < MAX_MARKS_PER_PASS + 3; i += 1) {
      const runId = `run-01M8SBQQ43V73EZHRAKZM9DB${'ABCDEFGHJKMNP'[i]}Z`;
      s.records.push(rec(runId, `wo-${i}`, 100 + i));
      s.states[runId] = 'stopped';
      s.open.push(pr(100 + i, runId));
    }
    await s.uc.reconcileOrphanPullRequests();
    expect(s.mark.requests).toHaveLength(MAX_MARKS_PER_PASS);
  });

  it('a hung store read is abandoned at the deadline, ends the body at the deadline, frees the guard and writes nothing late', async () => {
    let release: () => void = () => undefined;
    let hang = true;
    const notice = new FakeNotice();
    const mark = new FakeMark();
    const uc = new ReconcileOrphanPullRequestsUseCase({
      runRepo: {
        list: async () =>
          hang
            ? new Promise<LaneRunRecord[]>((resolve) => {
                release = () => resolve([]);
              })
            : [],
      },
      runJournal: { listForRun: async () => [] },
      forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [pr(9, RUN_UNKNOWN)] }) },
      notice,
      mark,
      nowMs: () => 0,
      deadlineMs: 20,
    });
    expect(await uc.reconcileOrphanPullRequests({ force: true })).toEqual({ outcome: 'unavailable', reason: 'deadline' });
    hang = false;
    // The read raced the cancellation, so the body ended at the deadline and the guard is free
    // even though the hung read never answered.
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    expect(mark.requests).toEqual([]);
    expect(await uc.reconcileOrphanPullRequests({ force: true })).toMatchObject({ outcome: 'completed' });
  });

  it('an item call still pending at the deadline cannot lead to a late mark', async () => {
    let releaseNotice: () => void = () => undefined;
    const mark = new FakeMark();
    const uc = new ReconcileOrphanPullRequestsUseCase({
      runRepo: { list: async () => [rec(RUN_STOPPED, 'wo-solo', 1428)] },
      runJournal: { listForRun: async () => entries(RUN_STOPPED, 'stopped') },
      forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [pr(1428, RUN_STOPPED)] }) },
      notice: {
        ...new FakeNotice(),
        raiseOrphanPullRequestNotice: () =>
          new Promise((resolve) => {
            releaseNotice = () => resolve({ outcome: 'raised' });
          }),
        clearOrphanPullRequestNotice: async () => ({ outcome: 'not-found' }),
        listOpenOrphanPullRequestNotices: async () => ({ outcome: 'found', numbers: [] }),
      },
      mark,
      nowMs: () => 0,
      deadlineMs: 20,
    });
    expect(await uc.reconcileOrphanPullRequests({ force: true })).toEqual({ outcome: 'unavailable', reason: 'deadline' });
    releaseNotice();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mark.requests).toEqual([]);
  });

  it('keeps the guard until a slow write settles: no overlap, no write after the deadline', async () => {
    let releaseRaise: () => void = () => undefined;
    let now = 0;
    const mark = new FakeMark();
    const raises: number[] = [];
    const uc = new ReconcileOrphanPullRequestsUseCase({
      runRepo: { list: async () => [rec(RUN_STOPPED, 'wo-solo', 1428), rec(RUN_OLD, 'wo-old', 1405)] },
      runJournal: { listForRun: async (id: string) => entries(id, 'stopped') },
      forgeRead: {
        listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [pr(1428, RUN_STOPPED), pr(1405, RUN_OLD)] }),
      },
      notice: {
        raiseOrphanPullRequestNotice: (c) =>
          new Promise((resolve) => {
            raises.push(c.number);
            releaseRaise = () => resolve({ outcome: 'raised' });
          }),
        clearOrphanPullRequestNotice: async () => ({ outcome: 'not-found' }),
        listOpenOrphanPullRequestNotices: async () => ({ outcome: 'found', numbers: [] }),
      },
      mark,
      nowMs: () => now,
      deadlineMs: 20,
    });
    expect(await uc.reconcileOrphanPullRequests({ force: true })).toEqual({ outcome: 'unavailable', reason: 'deadline' });
    // The slow write is still pending: a second pass must not overlap it.
    expect(await uc.reconcileOrphanPullRequests({ force: true })).toEqual({ outcome: 'skipped', reason: 'in-flight' });
    releaseRaise();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Nothing further was written after the deadline: one raise, no mark, no second item.
    expect(raises).toEqual([1428]);
    expect(mark.requests).toEqual([]);
    now += 1;
    // Settled: the guard is free again.
    expect(await uc.reconcileOrphanPullRequests({ force: true })).not.toEqual({ outcome: 'skipped', reason: 'in-flight' });
  });

  it('reads the runs before it lists the pull requests', async () => {
    const order: string[] = [];
    const uc = new ReconcileOrphanPullRequestsUseCase({
      runRepo: { list: async () => (order.push('runs'), []) },
      runJournal: { listForRun: async () => [] },
      forgeRead: { listOpenPullRequestHeads: async () => (order.push('forge'), { outcome: 'listed', pullRequests: [] }) },
      nowMs: () => 0,
    });
    await uc.reconcileOrphanPullRequests();
    expect(order).toEqual(['runs', 'forge']);
  });

  it('a write hung past the hard release stops holding the guard, and its late settle never frees a newer pass', async () => {
    vi.useFakeTimers();
    try {
      const releases: (() => void)[] = [];
      let hangRaises = true;
      const uc = new ReconcileOrphanPullRequestsUseCase({
        runRepo: { list: async () => [rec(RUN_STOPPED, 'wo-solo', 1428)] },
        runJournal: { listForRun: async () => entries(RUN_STOPPED, 'stopped') },
        forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [pr(1428, RUN_STOPPED)] }) },
        notice: {
          raiseOrphanPullRequestNotice: () =>
            hangRaises
              ? new Promise((resolve) => {
                  releases.push(() => resolve({ outcome: 'raised' }));
                })
              : Promise.resolve({ outcome: 'raised' as const }),
          clearOrphanPullRequestNotice: async () => ({ outcome: 'not-found' }),
          listOpenOrphanPullRequestNotices: () => new Promise(() => undefined),
        },
        nowMs: () => 0,
        deadlineMs: 20,
      });
      const a = uc.reconcileOrphanPullRequests({ force: true });
      await vi.advanceTimersByTimeAsync(25);
      expect(await a).toEqual({ outcome: 'unavailable', reason: 'deadline' });
      expect(await uc.reconcileOrphanPullRequests({ force: true })).toEqual({ outcome: 'skipped', reason: 'in-flight' });
      await vi.advanceTimersByTimeAsync(HARD_RELEASE_AFTER_DEADLINE_MS);
      // Pass B starts after the hard release and holds the guard.
      const b = uc.reconcileOrphanPullRequests({ force: true });
      await vi.advanceTimersByTimeAsync(0);
      // Pass A's hung write finally settles: it must not free B's guard.
      releases[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(await uc.reconcileOrphanPullRequests({ force: true })).toEqual({ outcome: 'skipped', reason: 'in-flight' });
      hangRaises = false;
      await vi.advanceTimersByTimeAsync(25);
      await b;
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands the mark the absolute deadline of the pass', async () => {
    const s = setup();
    s.open.push(pr(1428, RUN_STOPPED));
    await s.uc.reconcileOrphanPullRequests();
    expect(s.mark.requests[0]?.deadlineAtMs).toBe(1_000_000 + 30_000);
  });

  it('reports a forge that cannot list as unavailable and writes nothing', async () => {
    const s = setup();
    s.listAnswer = { outcome: 'unavailable', reason: 'gh api pulls failed (exit 1)' };
    expect(await s.uc.reconcileOrphanPullRequests()).toEqual({ outcome: 'unavailable', reason: 'gh api pulls failed (exit 1)' });
    expect(s.notice.raised).toEqual([]);
    expect(s.mark.requests).toEqual([]);
  });

  it('a refused item or mark is reported, not thrown; with neither port wired the pass only reports', async () => {
    const s = setup();
    s.open.push(pr(1428, RUN_STOPPED));
    s.notice.refuse = true;
    s.mark.next = { outcome: 'refused', reason: 'head-changed' };
    expect(await s.uc.reconcileOrphanPullRequests()).toMatchObject({ orphans: [{ notice: 'refused', mark: 'refused' }] });
    const bare = setup(false, false);
    bare.open.push(pr(1428, RUN_STOPPED));
    expect(await bare.uc.reconcileOrphanPullRequests()).toMatchObject({ orphans: [{ notice: 'not-wired', mark: 'not-wired' }] });
  });

  it('without the forge listing it skips as not-wired', async () => {
    const uc = new ReconcileOrphanPullRequestsUseCase({
      runRepo: { list: async () => [] },
      runJournal: { listForRun: async () => [] },
      forgeRead: {},
      nowMs: () => 0,
    });
    expect(await uc.reconcileOrphanPullRequests()).toEqual({ outcome: 'skipped', reason: 'not-wired' });
  });
});
