import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CUTOVER_SHADOW_CRITERIA, type CutoverShadowCriterion } from '../../../domain/cutover-records.js';
import type { DaemonEventRecord } from '../../../domain/daemon-events.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey, buildMergeKey, laneRunPremergeKey } from '../../../domain/lane-run-keys.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { evaluateShadowIntake } from '../../../domain/shadow-day-intake.js';
import { sha256HexDigest } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import type { ImportTrainStateKey } from '../../ports/in/ImportTrainStatePort.in-port.js';
import type { RecordShadowDayResult } from '../../ports/in/RecordShadowDayPort.in-port.js';
import type { ReadForgeMergeRequest, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { LegacyTrainStateRead } from '../../ports/out/LegacyTrainStateReadPort.out-port.js';
import { RecordShadowDayUseCase, type RecordShadowDayDependencies } from '../RecordShadowDayUseCase.use-case.js';

// The real evaluation, watched: the samples it gets are the only place where the named keys can be seen.
vi.mock('../../../domain/shadow-day-intake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../domain/shadow-day-intake.js')>();
  return { ...actual, evaluateShadowIntake: vi.fn(actual.evaluateShadowIntake) };
});
beforeEach(() => { vi.mocked(evaluateShadowIntake).mockClear(); });

const REPOSITORY = { owner: 'octo', repo: 'train' };
const REPO_DIGEST = '0123456789ab';
/** A repository that is known under two names, and the digest of its older one. */
const RENAMED = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const OLDER_DIGEST = 'bbbbbbbbbbbb';
const POSTER = 'fleet-bot';
const DAY = '2026-11-16';
const NOW = '2026-11-17T12:00:00.000Z';
const DEADLINE = '2026-11-17T12:05:00.000Z';
const LATER_DEADLINE = '2026-11-17T12:20:00.000Z';
const RECORDED_AT = '2026-11-17T12:02:30.000Z';
const RECORDED_LATER = '2026-11-17T12:05:00.000Z';
const RELEASE = 'c'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const HEAD_PARKED = 'f'.repeat(40);
const POSTED_AT = `${DAY}T09:15:00.000Z`;
const LATE_POSTED_AT = `${DAY}T09:30:00.000Z`;
const ENQUEUED_AT = `${DAY}T09:00:00.000Z`;
const DROPPED_AT = `${DAY}T09:05:00.000Z`;
/** Three merged runs of tier 1 and two of tier 2; the merge of 10 is at 09:20. */
const PRS = [7, 8, 9, 10, 11];
const mergeHead = (pr: number): string => String(pr).padStart(40, '9');

const idOf = (n: number): string => String(n).padStart(26, '0');
function keyOf(built: { readonly ok: true; readonly key: string } | { readonly ok: false; readonly error: string }): string {
  if (!built.ok) throw new Error(built.error);
  return built.key;
}
type MergeAction = 'merge-pr' | 'would-drop' | 'would-supersede';
const mergeKey = (pullRequest: number, headOid: string, action: MergeAction): string => keyOf(buildMergeKey({
  repoDigest: REPO_DIGEST, pullRequest, head12: headOid.slice(0, 12), action, attemptOrdinal: null, retry: null, retryProof: null,
}));
const journalEntry = (key: string, recordedAtIso: string, outcome: string | null, reasonCode: string | null): LaneRunJournalEntryRecord => ({
  version: 1, entryId: idOf(1), kind: outcome === null ? 'intent' : 'result', key, runId: null, recordedAtIso, mode: null,
  expectedRevision: null, mintedId: null, outcome, reasonCode, detail: null, grantId: null, state: null,
} as LaneRunJournalEntryRecord);
const shadowResult = (action: 'would-drop' | 'would-supersede', atIso = DROPPED_AT): LaneRunJournalEntryRecord =>
  journalEntry(mergeKey(20, HEAD_PARKED, action), atIso, 'dry-run', action);
const queueEntry = (pr: number, headOid: string, state = 'queued', enqueuedAtIso = ENQUEUED_AT): MergeQueueEntryRecord => ({
  entryId: idOf(100 + pr), pullRequest: pr, headOid, state, enqueuedAtIso, repository: REPOSITORY, repoDigest: REPO_DIGEST,
} as unknown as MergeQueueEntryRecord);
const DAEMON_EVENTS = Array.from({ length: 1440 }, (_, index): DaemonEventRecord => ({
  version: 1, eventId: idOf(10_000 + index), tickId: `tick-${idOf(index)}`, jobId: `merge-pass:${REPO_DIGEST}`, kind: 'job',
  key: null, entryId: null, outcome: 'completed', reasonCode: null,
  recordedAtIso: new Date(Date.parse(`${DAY}T00:00:00Z`) + index * 60_000).toISOString(),
}));

interface Fixture {
  readonly queueEntries: readonly MergeQueueEntryRecord[];
  readonly journalEntries: readonly LaneRunJournalEntryRecord[];
  readonly shellState: LegacyTrainStateRead;
  readonly importKeys: readonly ImportTrainStateKey[];
}
function makeFixture(): Fixture {
  return {
    queueEntries: PRS.map((pr) => queueEntry(pr, mergeHead(pr))),
    journalEntries: PRS.flatMap((pr) => {
      const key = mergeKey(pr, mergeHead(pr), 'merge-pr');
      return [journalEntry(key, `${DAY}T09:00:00Z`, null, null), journalEntry(key, `${DAY}T09:01:00Z`, 'dry-run', 'would-merge')];
    }),
    shellState: {
      queue: { status: 'read', lines: PRS.map((pr) => `${pr} ${mergeHead(pr)} main`) }, parked: { status: 'read', lines: [] },
      chains: { status: 'absent' }, batch: { status: 'absent' },
      inprogress: { status: 'read', lines: [] }, batchesEnabled: { status: 'read', lines: [] },
    },
    importKeys: PRS.map((pr) => ({ pullRequest: pr, headOid: mergeHead(pr), base: 'main', source: 'queue', disposition: 'would-import' })),
  };
}
/** The fixture with pull request 20 parked in the shell, and these rows and results of the platform. */
function parkedFixture(rows: readonly MergeQueueEntryRecord[] = [], results: readonly LaneRunJournalEntryRecord[] = []): Fixture {
  const fixture = makeFixture();
  return {
    queueEntries: [...fixture.queueEntries, ...rows],
    journalEntries: [...fixture.journalEntries, ...results],
    shellState: { ...fixture.shellState, parked: { status: 'read', lines: [`20 ${HEAD_PARKED} parked 0 0 main`] } },
    importKeys: [...fixture.importKeys, { pullRequest: 20, headOid: HEAD_PARKED, base: 'main', source: 'parked', disposition: 'would-import' }],
  };
}

/** The facts of the conducted runs; the runs of `lacking` have neither a pre-merge receipt nor a premerge status. */
function conductedFacts(lacking: readonly number[], receipt: boolean): NonNullable<RecordShadowDayDependencies['conducted']>['facts'] {
  const runIdOf = (pr: number): string => `run-${idOf(pr)}`;
  const journalOf = (pr: number): LaneRunJournalEntryRecord[] => {
    const [runId, head12] = [runIdOf(pr), mergeHead(pr).slice(0, 12)];
    const gate = keyOf(buildLaneRunStepKey({ runId, round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12, retry: null }));
    const entries = [journalEntry(gate, `${DAY}T08:00:00Z`, 'completed', 'gate-passed')];
    if (!lacking.includes(pr)) entries.push(journalEntry(keyOf(laneRunPremergeKey(runId, 1, head12)), `${DAY}T08:05:00Z`, 'completed', 'premerge-success'));
    return entries;
  };
  const kindsOf = (pr: number): string[] => (lacking.includes(pr) && !receipt ? ['code-review'] : ['code-review', 'pre-merge']);
  return {
    runs: { list: async () => PRS.map((pr) => ({ runId: runIdOf(pr), prNumber: pr, tier: pr < 10 ? 1 : 2, attemptIds: [String(pr)] })) },
    journal: { listForRuns: async () => new Map(PRS.map((pr) => [runIdOf(pr), journalOf(pr)])) },
    attempts: { findAttemptById: async (id: string) => ({ artifacts: { headCommit: mergeHead(Number(id)) } }) },
    receipts: { readReceiptsForHead: async (id: string, headSha: string) => ({
      outcome: 'found', verification: [],
      review: kindsOf(Number(id)).map((kind) => ({ kind, result: 'pass', findings: { blocker: 0, major: 0, minor: 0, nit: 0 }, headSha })),
    }) },
    forge: { readCommitContext: async ({ headSha }: { headSha: string }) => ({ outcome: 'found', headSha, state: 'success' }) },
    nowIso: () => NOW,
  } as unknown as NonNullable<RecordShadowDayDependencies['conducted']>['facts'];
}

const GREEN = { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: POSTED_AT };
const MISSING = { name: 'premerge', state: 'missing', isGreen: false, creatorLogin: null, createdAtIso: null };
const UNAVAILABLE = { outcome: 'unavailable', code: 'forge-error', reason: 'failed' };
const answerOf = (context: unknown = GREEN): unknown =>
  ({ outcome: 'ok', prState: 'merged', liveHeadSha: mergeHead(10), mergeState: 'clean', unresolvedThreads: 0, contexts: [context] });

interface HarnessOptions {
  /** The answers of the forge; without it the new dependency is absent. */
  readonly forge?: (index: number) => unknown;
  readonly lacking?: readonly number[];
  readonly receipt?: boolean;
  readonly nowIso?: () => string;
  readonly unreadable?: 'queue' | 'journal';
  readonly repository?: typeof REPOSITORY;
}
interface StoredLedger {
  readonly revision: number;
  readonly days: readonly { readonly verdicts: Readonly<Partial<Record<CutoverShadowCriterion, unknown>>> }[];
}
function makeHarness(fixture: Fixture, options: HarnessOptions = {}) {
  const { forge, lacking = [], receipt = false, unreadable, repository = REPOSITORY } = options;
  let now = NOW;
  let stored: StoredLedger | null = null;
  const calls = { events: 0, state: 0, queue: 0, journal: 0, daemon: 0, checkState: 0, import: 0, save: 0 };
  const requests: ReadForgeMergeRequest[] = [];
  const readForgeMerge = async (request: ReadForgeMergeRequest): Promise<ReadForgeMergeResult> => {
    requests.push(request);
    return forge?.(requests.length - 1) as ReadForgeMergeResult;
  };
  const shellLines = PRS.map((pr) =>
    JSON.stringify({ at: `${DAY}T09:${10 + pr}:00Z`, kind: 'result', outcome: 'merged', pr, headOid: mergeHead(pr), detail: '' }));
  const deps = {
    evidence: {
      read: async () => (stored === null ? { status: 'missing' } : { status: 'ok', ledger: stored }),
      compareAndSet: async (request: { expectedRevision: number; next: StoredLedger }) => {
        calls.save += 1;
        if ((stored?.revision ?? 0) !== request.expectedRevision) return { outcome: 'conflict', currentRevision: stored?.revision ?? 0 };
        stored = request.next;
        return { outcome: 'saved', ledger: stored };
      },
    },
    legacy: {
      readLegacyTrainState: async () => { calls.state += 1; return fixture.shellState; },
      readLegacyTrainEvents: async () => { calls.events += 1; return { status: 'read', lines: shellLines }; },
    },
    queue: { listMergeEntries: async () => { calls.queue += 1; if (unreadable === 'queue') throw new Error('unreadable'); return fixture.queueEntries; } },
    journal: { listForKeyPrefix: async () => { calls.journal += 1; if (unreadable === 'journal') throw new Error('unreadable'); return fixture.journalEntries; } },
    daemonEvents: { readAfterCursor: async () => { calls.daemon += 1; return { ok: true, events: DAEMON_EVENTS, nextCursor: null }; } },
    checkState: async () => { calls.checkState += 1; return { checked: 5, bad: 0 }; },
    importDryRun: { importTrainState: async () => {
      calls.import += 1;
      return { outcome: 'dry-run', unknownBySource: { queue: [], parked: [], inprogress: [] }, keys: fixture.importKeys, keysTruncated: false };
    } },
    sleep: async (ms: number) => { now = new Date(Date.parse(now) + ms).toISOString(); },
    computeDigest: sha256HexDigest, repoDigestOf: ({ repo }: typeof REPOSITORY) => (repo === 'fleet-v2' ? OLDER_DIGEST : REPO_DIGEST), releaseSha: async () => RELEASE,
    nowIso: options.nowIso ?? (() => now), settings: { excludeBatchMerges: false },
    conducted: { repository: REPOSITORY, facts: conductedFacts(lacking, receipt) },
    ...(forge === undefined ? {} : { outsideFacts: { forge: { readForgeMerge }, posterLogin: POSTER } }),
  } as unknown as RecordShadowDayDependencies;
  const useCase = new RecordShadowDayUseCase(deps);
  const record = (deadlineIso = DEADLINE): Promise<RecordShadowDayResult> =>
    useCase.execute({ repository, legacyStateDir: '/state/legacy', day: DAY, deadlineIso });
  return { record, calls, requests, stored: (): StoredLedger | null => stored };
}
type Harness = ReturnType<typeof makeHarness>;

const verdictOf = (criterion: CutoverShadowCriterion, verdict: string, reason: string, extra: Record<string, unknown> = {}, recordedAtIso = RECORDED_AT) => ({
  verdict, reason, recordedAtIso, digest: sha256HexDigest(JSON.stringify({ criterion, day: DAY, status: verdict, reason, ...extra })),
});
const storedVerdict = (harness: Harness, criterion: CutoverShadowCriterion): unknown => harness.stored()?.days[0]?.verdicts[criterion];
const requestOf = (pullRequestNumber: number, nowIso = RECORDED_AT): ReadForgeMergeRequest => ({
  repository: REPOSITORY, pullRequestNumber, headSha: mergeHead(pullRequestNumber),
  requiredContexts: ['premerge'], posterLogin: POSTER, nowIso, deadlineIso: DEADLINE,
});
/** What one run answers: the recorded criteria, and the reason of each open one. */
function expectDay(result: RecordShadowDayResult, recorded: Partial<Record<CutoverShadowCriterion, string>>, openS6?: string): void {
  if (result.outcome !== 'recorded') throw new Error(`expected recorded, got ${result.outcome}`);
  expect(result.recorded).toEqual(recorded);
  const reasons: Partial<Record<CutoverShadowCriterion, string | undefined>> = { S4: 'no-settled-heads', S6: openS6 };
  const open = CUTOVER_SHADOW_CRITERIA.filter((criterion) => recorded[criterion] === undefined);
  expect(result.unevaluated).toEqual(open.map((criterion) => ({ criterion, reason: reasons[criterion] ?? 'not-wired' })));
}
const OTHERS = { S1: 'pass', S8: 'pass', S9: 'pass', S12: 'pass' } as const;
/** S6 is open with this reason, and the other criteria are stored. */
function expectOpenS6(harness: Harness, result: RecordShadowDayResult, reason: string): void {
  expectDay(result, OTHERS, reason);
  expect(new Set(Object.keys(harness.stored()?.days[0]?.verdicts ?? {}))).toEqual(new Set(Object.keys(OTHERS)));
}
/** What each of the two samples of the day names; `absent` when a sample has no such key. */
const namedKeys = (): unknown[] => {
  const [input] = vi.mocked(evaluateShadowIntake).mock.calls.at(-1) ?? [];
  return (input as { samples: readonly object[] }).samples.map((sample) => ('parkedAndDropped' in sample ? sample.parkedAndDropped : 'absent'));
};

describe('RecordShadowDayUseCase with outside facts', () => {
  it('a status posted outside the run lets a tier 2 run conform', async () => {
    const harness = makeHarness(makeFixture(), { lacking: [10], forge: () => answerOf() });
    expectDay(await harness.record(), { ...OTHERS, S6: 'pass' });
    expect(storedVerdict(harness, 'S6')).toEqual(verdictOf('S6', 'pass', 'conducted-runs-conform'));
    expect(harness.requests).toEqual([requestOf(10)]);
  });

  it('a status posted after the merge changes nothing', async () => {
    const forge = (): unknown => answerOf({ ...GREEN, createdAtIso: LATE_POSTED_AT });
    const harness = makeHarness(makeFixture(), { lacking: [10], receipt: true, forge });
    await harness.record();
    const ledger = harness.stored();
    expect(storedVerdict(harness, 'S6')).toEqual(verdictOf('S6', 'fail', 'premerge-not-posted-before-merge'));
    expect((await harness.record(LATER_DEADLINE)).outcome).toBe('unchanged');
    expect(harness.stored()).toEqual(ledger);
    expect(harness.requests).toHaveLength(2);
  });

  it('no status by the poster leaves the failure as it is', async () => {
    const harness = makeHarness(makeFixture(), { lacking: [10], forge: () => answerOf(MISSING) });
    await harness.record();
    const ledger = harness.stored();
    expect(storedVerdict(harness, 'S6')).toEqual(verdictOf('S6', 'fail', 'pre-merge-missing'));
    expect((await harness.record(LATER_DEADLINE)).outcome).toBe('unchanged');
    expect(harness.stored()).toEqual(ledger);
    expect(harness.requests).toHaveLength(2);
  });

  it('an unread status leaves S6 open for a later run', async () => {
    const unread: readonly [string, () => unknown][] = [
      ['unavailable', () => UNAVAILABLE],
      ['a throw', () => { throw new Error('forge failed'); }],
      ['malformed', () => null],
      ['a later status by another login', () => answerOf({ ...GREEN, creatorLogin: 'other-login', isGreen: false })],
      ['a later pending status', () => answerOf({ ...GREEN, state: 'PENDING', isGreen: false })],
    ];
    for (const [name, answer] of unread) {
      const harness = makeHarness(makeFixture(), { lacking: [10], forge: (index) => (index === 0 ? answer() : answerOf()) });
      expectOpenS6(harness, await harness.record(), 'premerge-status-unread');
      await harness.record(LATER_DEADLINE);
      expect(storedVerdict(harness, 'S6'), name).toEqual(verdictOf('S6', 'pass', 'conducted-runs-conform', {}, RECORDED_LATER));
      expect(harness.requests, name).toHaveLength(2);
    }
  });

  it('stops asking when the time is used up', async () => {
    let now = NOW;
    const late = makeHarness(makeFixture(), { lacking: [10, 11], nowIso: () => now, forge: () => { now = DEADLINE; return answerOf(); } });
    expect(await late.record()).toEqual({ outcome: 'unknown', reason: 'deadline-exceeded' });
    expect(late.requests).toEqual([requestOf(10, NOW)]);
    expect(late.stored()).toBeNull();
    const budget = makeHarness(makeFixture(), { lacking: [10, 11], forge: () => ({ outcome: 'budget-exhausted' }) });
    expectOpenS6(budget, await budget.record(), 'deadline-exceeded');
    expect(budget.requests).toEqual([requestOf(10)]);
  });

  it('uses no part of the answers when one is missing', async () => {
    const harness = makeHarness(makeFixture(), { lacking: [10, 11], forge: (index) => (index === 0 ? answerOf() : UNAVAILABLE) });
    expectOpenS6(harness, await harness.record(), 'premerge-status-unread');
    expect(harness.requests).toEqual([requestOf(10), requestOf(11)]);
  });

  it('names only a parked pull request that the queue dropped', async () => {
    const named = [{ pullRequest: 20, headOid: HEAD_PARKED, base: 'main' }];
    const dropped = queueEntry(20, HEAD_PARKED, 'dropped');
    const queued = queueEntry(20, HEAD_PARKED);
    const notParked = parkedFixture([dropped]);
    const { queue } = notParked.shellState;
    const lines = [...(queue.status === 'read' ? queue.lines : []), `20 ${HEAD_PARKED} main`];
    const rows: readonly [string, Fixture, readonly unknown[], 'pass' | 'fail'][] = [
      ['state dropped', parkedFixture([dropped]), named, 'pass'],
      ['two dropped entries', parkedFixture([dropped, dropped]), named, 'pass'],
      ['would-drop after the entry was queued', parkedFixture([queued], [shadowResult('would-drop')]), named, 'pass'],
      ['dropped and live again', parkedFixture([dropped, queueEntry(20, HEAD_PARKED, 'queued', DROPPED_AT)]), [], 'pass'],
      ['no entry', parkedFixture(), [], 'fail'],
      ['dropped at another head', parkedFixture([queueEntry(20, HEAD_B, 'dropped')]), [], 'fail'],
      ['dropped on another base', parkedFixture([{ ...dropped, baseBranch: 'chain/x' } as MergeQueueEntryRecord]), [], 'fail'],
      ['a live entry with another head', parkedFixture([dropped, queueEntry(20, HEAD_B)]), named, 'fail'],
      ['would-drop from before the entry was queued, would-supersede after it',
        parkedFixture([queued], [shadowResult('would-drop', `${DAY}T08:00:00Z`), shadowResult('would-supersede')]), [], 'fail'],
      ['would-supersede alone', parkedFixture([queued], [shadowResult('would-supersede')]), [], 'fail'],
      ['in the shell queue and not parked',
        { ...notParked, shellState: { ...notParked.shellState, parked: { status: 'read', lines: [] }, queue: { status: 'read', lines } } }, [], 'fail'],
    ];
    for (const [name, fixture, keys, verdict] of rows) {
      const harness = makeHarness(fixture, { forge: () => null });
      await harness.record();
      expect(namedKeys(), name).toEqual([keys, keys]);
      const reason = verdict === 'pass' ? 'intake-equal' : 'enqueue-coverage-divergence';
      expect(storedVerdict(harness, 'S8'), name).toEqual(verdictOf('S8', verdict, reason));
    }
  });

  it('names it in neither sample when the queue cannot be read', async () => {
    for (const unreadable of ['queue', 'journal'] as const) {
      const harness = makeHarness(parkedFixture([queueEntry(20, HEAD_PARKED, 'dropped')]), { unreadable, forge: () => null });
      const result = await harness.record();
      expect(namedKeys(), unreadable).toEqual([[], []]);
      expect('unevaluated' in result && result.unevaluated, unreadable).toContainEqual({ criterion: 'S8', reason: 'shell-state-incomplete' });
      expect(storedVerdict(harness, 'S8'), unreadable).toBeUndefined();
    }
  });

  /** S8 of a day with these rows, in both orders of the list: stored with this verdict, or open and not stored. */
  async function expectS8(name: string, rows: readonly MergeQueueEntryRecord[], verdict: 'pass' | 'fail' | 'open', keys: readonly unknown[] = []): Promise<void> {
    for (const order of [rows, [...rows].reverse()]) {
      const harness = makeHarness(parkedFixture(order), { forge: () => null, repository: RENAMED });
      const result = await harness.record();
      expect(namedKeys(), name).toEqual([keys, keys]);
      if (verdict === 'open') {
        expect('unevaluated' in result && result.unevaluated, name).toContainEqual({ criterion: 'S8', reason: 'shell-state-incomplete' });
        expect(storedVerdict(harness, 'S8'), name).toBeUndefined();
      } else {
        const reason = verdict === 'pass' ? 'intake-equal' : 'enqueue-coverage-divergence';
        expect(storedVerdict(harness, 'S8'), name).toEqual(verdictOf('S8', verdict, reason));
      }
    }
  }
  const EARLY = `${DAY}T09:10:00.000Z`;
  const LATE = `${DAY}T09:20:00.000Z`;
  const parkedRow = (state: string, atIso: string): MergeQueueEntryRecord => queueEntry(20, HEAD_PARKED, state, atIso);
  const NAMED = [{ pullRequest: 20, headOid: HEAD_PARKED, base: 'main' }];

  it('counts only the newest row of a key', async () => {
    await expectS8('dropped, then superseded', [parkedRow('dropped', EARLY), parkedRow('superseded', LATE)], 'fail');
    await expectS8('dropped, then merged', [parkedRow('dropped', EARLY), parkedRow('merged', LATE)], 'fail');
    await expectS8('superseded, then dropped', [parkedRow('superseded', EARLY), parkedRow('dropped', LATE)], 'pass', NAMED);
    await expectS8('dropped, then dropped', [parkedRow('dropped', EARLY), parkedRow('dropped', LATE)], 'pass', NAMED);
    await expectS8('the same time, both dropped', [parkedRow('dropped', EARLY), parkedRow('dropped', EARLY)], 'pass', NAMED);
    await expectS8('the same time, dropped and superseded', [parkedRow('dropped', EARLY), parkedRow('superseded', EARLY)], 'open');
    await expectS8('the same time, dropped and queued', [parkedRow('dropped', EARLY), parkedRow('queued', EARLY)], 'open');
    await expectS8('one unreadable time', [parkedRow('dropped', EARLY), parkedRow('dropped', 'not-a-time')], 'open');
  });

  it('lets a live row of a parked key count only when no newer row ended', async () => {
    await expectS8('queued, then merged', [parkedRow('queued', EARLY), parkedRow('merged', LATE)], 'fail');
    await expectS8('queued, then dropped', [parkedRow('queued', EARLY), parkedRow('dropped', LATE)], 'pass', NAMED);
    await expectS8('the same time, superseded and queued', [parkedRow('superseded', EARLY), parkedRow('queued', EARLY)], 'pass');
    await expectS8('the same time, merged and queued', [parkedRow('merged', EARLY), parkedRow('queued', EARLY)], 'pass');
    await expectS8('queued, one unreadable time', [parkedRow('queued', EARLY), parkedRow('merged', 'not-a-time')], 'open');
  });

  it('counts every live row of a key that is not parked', async () => {
    // Pull request 7 is in the shell queue, and the fixture holds a live row of it from before these rows.
    const other = (state: string, atIso: string): MergeQueueEntryRecord => queueEntry(7, mergeHead(7), state, atIso);
    const parked = parkedRow('dropped', EARLY);
    await expectS8('queued, then merged', [parked, other('merged', LATE)], 'pass', NAMED);
    await expectS8('queued, then superseded', [parked, other('superseded', LATE)], 'pass', NAMED);
    await expectS8('the same time, dropped and queued', [parked, other('dropped', ENQUEUED_AT)], 'pass', NAMED);
    await expectS8('one unreadable time', [parked, other('merged', 'not-a-time')], 'pass', NAMED);
  });

  it('fails a key that the queue holds as live twice', async () => {
    await expectS8('the same time', [parkedRow('queued', EARLY), parkedRow('queued', EARLY)], 'fail');
    await expectS8('one after the other', [parkedRow('queued', EARLY), parkedRow('queued', LATE)], 'fail');
    const olderName = { ...parkedRow('queued', EARLY), repoDigest: OLDER_DIGEST };
    await expectS8('the same time, under both names', [parkedRow('queued', EARLY), olderName], 'fail');
  });

  it('records exactly as before without the new dependency', async () => {
    const harness = makeHarness(parkedFixture([queueEntry(20, HEAD_PARKED, 'dropped')]), { lacking: [10] });
    expectDay(await harness.record(), { ...OTHERS, S6: 'fail', S8: 'fail' });
    expect(harness.stored()).toMatchObject({ revision: 1 });
    expect(harness.stored()?.days).toEqual([{
      day: DAY, mergesCompared: 5, releaseSha: RELEASE,
      verdicts: {
        S1: verdictOf('S1', 'pass', 'merge-set-equal', { mergesCompared: 5, excludedBatchMerges: 0, compared: 5, divergences: 0, excludeBatchMerges: false }),
        S6: verdictOf('S6', 'fail', 'pre-merge-missing'),
        S8: verdictOf('S8', 'fail', 'enqueue-coverage-divergence'),
        S9: verdictOf('S9', 'pass', 'state-consistent', { journalKeys: 5, duplicateIntents: 0, duplicateResults: 0, resultsAfterFinal: 0, orphanResults: 0 }),
        S12: verdictOf('S12', 'pass', 'ticks-within-budget', { totalTicks: 1440, budgetOverruns: 0, starvedJobs: 0 }),
      },
    }]);
    expect(namedKeys()).toEqual(['absent', 'absent']);
    expect(harness.calls).toEqual({ events: 1, state: 2, queue: 3, journal: 1, daemon: 1, checkState: 1, import: 2, save: 1 });
    expect(harness.requests).toEqual([]);
  });
});
