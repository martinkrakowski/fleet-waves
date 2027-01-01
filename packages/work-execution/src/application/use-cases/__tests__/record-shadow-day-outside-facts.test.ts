// CUTMEAS-7: outside premerge status and parked/dropped keys through the whole day check.
import { describe, expect, it } from 'vitest';
import { CUTOVER_SHADOW_CRITERIA, type CutoverShadowCriterion } from '../../../domain/cutover-records.js';
import type { DaemonEventRecord } from '../../../domain/daemon-events.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey, buildMergeKey, laneRunPremergeKey } from '../../../domain/lane-run-keys.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { sha256HexDigest } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import type { ImportTrainStateKey, ImportTrainStateResult } from '../../ports/in/ImportTrainStatePort.in-port.js';
import type { RecordShadowDayRequest, RecordShadowDayResult } from '../../ports/in/RecordShadowDayPort.in-port.js';
import type { LegacyTrainEventsRead, LegacyTrainStateRead } from '../../ports/out/LegacyTrainStateReadPort.out-port.js';
import type { ReadForgeMergeRequest, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { ShadowConformanceRunsDependencies, ShadowGateHeadsDependencies } from '../shadow-day/index.js';
import { RecordShadowDayUseCase, type RecordShadowDayDependencies } from '../RecordShadowDayUseCase.use-case.js';

const REPOSITORY = { owner: 'octo', repo: 'train' };
const REPO_DIGEST = '0123456789ab';
const POSTER = 'fleet-bot';
const DAY = '2026-11-16';
const NOW = '2026-11-17T12:00:00.000Z';
const DEADLINE = '2026-11-17T12:05:00.000Z';
const RECORDED_AT_ISO = '2026-11-17T12:02:30.000Z';
const RELEASE = 'c'.repeat(40);
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const HEAD_PARKED = 'f'.repeat(40);
const POSTED_AT = `${DAY}T09:15:00.000Z`;
const LATE_POSTED_AT = `${DAY}T09:30:00.000Z`;
const ENQUEUED_AT = `${DAY}T09:00:00.000Z`;
const DROPPED_AT = `${DAY}T09:05:00.000Z`;
const PRS: readonly { pr: number; tier: 1 | 2 }[] = [
  { pr: 7, tier: 1 }, { pr: 8, tier: 1 }, { pr: 9, tier: 1 }, { pr: 10, tier: 2 }, { pr: 11, tier: 2 },
];
const FORGE_DEP = { forge: {} as never, posterLogin: POSTER };
const oid = (n: number): string => `${'9'.repeat(36)}${n.toString(16).padStart(4, '0')}`;
const mergeHead = (pr: number): string => (pr === 7 ? HEAD_A : oid(500 + pr));
const mergeAt = (pr: number): string => (pr === 7 ? `${DAY}T10:00:00Z` : `${DAY}T09:${String(10 + pr).padStart(2, '0')}:00Z`);
function ulid(n: number): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let rest = n, id = '0';
  for (let i = 0; i < 25; i += 1) { id += alphabet[rest % alphabet.length]; rest = Math.floor(rest / alphabet.length); }
  return id;
}
const runId = (n: number): string => `run-${ulid(n)}`;
const shellResultLine = (atIso: string, pr: number, headOid: string): string =>
  JSON.stringify({ at: atIso, kind: 'result', outcome: 'merged', pr, headOid, detail: '' });
function stepKey(id: string, step: 'gate', headOid: string): string {
  const built = buildLaneRunStepKey({ runId: id, round: 1, step, seatIndex: 0, attemptOrdinal: null, head12: headOid.slice(0, 12), retry: null });
  if (!built.ok) throw new Error(built.error);
  return built.key;
}
function premergeKey(id: string, headOid: string): string {
  const built = laneRunPremergeKey(id, 1, headOid.slice(0, 12));
  if (!built.ok) throw new Error(built.error);
  return built.key;
}
function mergeKey(pr: number, headOid: string, action: 'merge-pr' | 'would-drop' | 'would-supersede' = 'merge-pr'): string {
  const built = buildMergeKey({ repoDigest: REPO_DIGEST, pullRequest: pr, head12: headOid.slice(0, 12), action, attemptOrdinal: null, retry: null, retryProof: null });
  if (!built.ok) throw new Error(built.error);
  return built.key;
}
function journalEntry(init: { readonly kind: 'intent' | 'result'; readonly key: string; readonly recordedAtIso: string; readonly outcome?: string; readonly reasonCode?: string }): LaneRunJournalEntryRecord {
  return {
    version: 1, entryId: ulid(1), kind: init.kind, key: init.key, runId: null, recordedAtIso: init.recordedAtIso,
    mode: null, expectedRevision: null, mintedId: null, outcome: (init.outcome as LaneRunJournalEntryRecord['outcome']) ?? null,
    reasonCode: init.reasonCode ?? null, detail: null, grantId: null, state: null,
  } as LaneRunJournalEntryRecord;
}
const queueEntry = (pr: number, headOid: string, state = 'queued', enqueuedAtIso = ENQUEUED_AT): MergeQueueEntryRecord => ({
  entryId: ulid(100 + pr), pullRequest: pr, headOid, state, enqueuedAtIso, repository: REPOSITORY, repoDigest: REPO_DIGEST,
} as unknown as MergeQueueEntryRecord);
const daemonJobEvent = (index: number): DaemonEventRecord => ({
  version: 1, eventId: ulid(10_000 + index), tickId: `tick-${ulid(index + 1)}`,
  jobId: `merge-pass:${REPO_DIGEST}`, kind: 'job', key: null, entryId: null, outcome: 'completed', reasonCode: null,
  recordedAtIso: `${DAY}T${String(Math.floor(index / 60) % 24).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00Z`,
});

interface RunSpec {
  readonly pr: number; readonly tier: 1 | 2; readonly headOid: string;
  readonly premergeReceipt: 'pass' | 'fail' | null; readonly premergeAtIso: string | null;
}
const defaultRunSpecs = (): RunSpec[] => PRS.map(({ pr, tier }) => ({
  pr, tier, headOid: mergeHead(pr), premergeReceipt: 'pass', premergeAtIso: `${DAY}T08:0${pr - 7}:00Z`,
}));
const outsideRunSpecs = (): RunSpec[] => defaultRunSpecs().map((spec) =>
  spec.pr === 10 ? { ...spec, premergeReceipt: null, premergeAtIso: null } : spec,
);
interface Fixture {
  readonly shellLines: string[]; readonly journalEntries: LaneRunJournalEntryRecord[];
  readonly queueEntries: MergeQueueEntryRecord[]; shellState: LegacyTrainStateRead; readonly importKeys: ImportTrainStateKey[];
}
function makeFixture(): Fixture {
  const shellLines: string[] = [], journalEntries: LaneRunJournalEntryRecord[] = [], queueEntries: MergeQueueEntryRecord[] = [];
  const queueLines: string[] = [], importKeys: ImportTrainStateKey[] = [];
  for (const { pr } of PRS) {
    const headOid = mergeHead(pr), key = mergeKey(pr, headOid);
    shellLines.push(shellResultLine(mergeAt(pr), pr, headOid));
    journalEntries.push(
      journalEntry({ kind: 'intent', key, recordedAtIso: `${DAY}T09:00:00Z` }),
      journalEntry({ kind: 'result', key, outcome: 'dry-run', reasonCode: 'would-merge', recordedAtIso: `${DAY}T09:01:00Z` }),
    );
    queueEntries.push(queueEntry(pr, headOid));
    queueLines.push(`${pr} ${headOid} main`);
    importKeys.push({ pullRequest: pr, headOid, base: 'main', source: 'queue', disposition: 'would-import' });
  }
  return {
    shellLines, journalEntries, queueEntries, importKeys,
    shellState: {
      queue: { status: 'read', lines: queueLines }, parked: { status: 'read', lines: [] },
      chains: { status: 'absent' }, batch: { status: 'absent' },
      inprogress: { status: 'read', lines: [] }, batchesEnabled: { status: 'read', lines: [] },
    },
  };
}
function conductedFacts(specs: readonly RunSpec[]): ShadowConformanceRunsDependencies & ShadowGateHeadsDependencies {
  const runs: Record<string, unknown>[] = [], journals = new Map<string, LaneRunJournalEntryRecord[]>();
  const attempts = new Map<string, { readonly artifacts: { readonly headCommit: string } | null }>();
  const receiptsByAttempt = new Map<string, readonly { kind: string; result: string }[]>();
  for (const [index, spec] of specs.entries()) {
    const id = runId(100 + index), attemptId = `att-${spec.pr}`;
    runs.push({ runId: id, prNumber: spec.pr, tier: spec.tier, attemptIds: [attemptId] });
    attempts.set(attemptId, { artifacts: { headCommit: spec.headOid } });
    const entries = [journalEntry({ kind: 'result', key: stepKey(id, 'gate', spec.headOid), outcome: 'completed', reasonCode: 'gate-passed', recordedAtIso: `${DAY}T08:00:00Z` })];
    if (spec.premergeAtIso !== null) entries.push(journalEntry({ kind: 'result', key: premergeKey(id, spec.headOid), outcome: 'completed', reasonCode: 'premerge-success', recordedAtIso: spec.premergeAtIso }));
    journals.set(id, entries);
    const reviews: { kind: string; result: string }[] = [{ kind: 'code-review', result: 'pass' }];
    if (spec.premergeReceipt !== null) reviews.push({ kind: 'pre-merge', result: spec.premergeReceipt });
    receiptsByAttempt.set(attemptId, reviews);
  }
  return {
    runs: { list: async () => runs } as unknown as ShadowConformanceRunsDependencies['runs'],
    journal: { listForRuns: async (ids: readonly string[]) => {
      const grouped = new Map<string, readonly LaneRunJournalEntryRecord[]>();
      for (const id of ids) { const entries = journals.get(id); if (entries !== undefined) grouped.set(id, entries); }
      return grouped;
    } } as unknown as ShadowConformanceRunsDependencies['journal'],
    attempts: { findAttemptById: async (attemptId: string) => attempts.get(attemptId) ?? null } as unknown as ShadowConformanceRunsDependencies['attempts'],
    receipts: { readReceiptsForHead: async (attemptId: string, headSha: string) => ({
      outcome: 'found' as const, verification: [],
      review: (receiptsByAttempt.get(attemptId) ?? []).map((r) => ({ kind: r.kind, result: r.result, findings: { blocker: 0, major: 0, minor: 0, nit: 0 }, headSha })),
    }) } as unknown as ShadowConformanceRunsDependencies['receipts'],
    forge: { readCommitContext: async (command: { headSha: string }) => ({ outcome: 'found' as const, headSha: command.headSha, state: 'success' }) } as unknown as ShadowGateHeadsDependencies['forge'],
    nowIso: () => NOW,
  };
}
const okAnswer = (atIso = POSTED_AT, headOid = mergeHead(10)): ReadForgeMergeResult => ({
  outcome: 'ok', prState: 'merged', liveHeadSha: headOid, mergeState: 'clean', unresolvedThreads: 0,
  contexts: [{ name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: atIso }],
});

interface Harness {
  readonly deps: RecordShadowDayDependencies; readonly stored: () => unknown; readonly forgeRequests: ReadForgeMergeRequest[];
  readonly calls: { readonly legacy: number; readonly legacyState: number; readonly queue: number; readonly journal: number; readonly daemon: number; readonly checkState: number; readonly import: number; readonly cas: number };
  readonly setQueueThrows: () => void; readonly setJournalUnavailable: () => void;
}
interface HarnessOptions {
  readonly outsideFacts?: RecordShadowDayDependencies['outsideFacts']; readonly runSpecs?: readonly RunSpec[];
  readonly answerFor?: (request: ReadForgeMergeRequest, index: number) => unknown | Promise<unknown>;
  readonly nowIso?: () => string; readonly queueEntries?: readonly MergeQueueEntryRecord[];
  readonly journalEntries?: readonly LaneRunJournalEntryRecord[]; readonly shellState?: LegacyTrainStateRead;
  readonly importKeys?: readonly ImportTrainStateKey[];
}
function makeHarness(fixture: Fixture, options: HarnessOptions = {}): Harness {
  let now = NOW, stored: unknown = null, queueThrows = false, journalUnavailable = false;
  const forgeRequests: ReadForgeMergeRequest[] = [];
  const calls = { legacy: 0, legacyState: 0, queue: 0, journal: 0, daemon: 0, checkState: 0, import: 0, cas: 0 };
  const daemonEvents = Array.from({ length: 1440 }, (_, index) => daemonJobEvent(index));
  const shellState = options.shellState ?? fixture.shellState, importKeys = options.importKeys ?? fixture.importKeys;
  const journalEntries = options.journalEntries ?? fixture.journalEntries, queueEntries = options.queueEntries ?? fixture.queueEntries;
  const deps: RecordShadowDayDependencies = {
    evidence: {
      read: async () => (stored === null ? { status: 'missing' as const } : { status: 'ok' as const, ledger: stored as never }),
      compareAndSet: async (request: { expectedRevision: number; next: unknown }) => {
        calls.cas += 1;
        const currentRevision = stored === null ? 0 : (stored as { revision: number }).revision;
        if (currentRevision !== request.expectedRevision || (request.next as { revision: number }).revision !== currentRevision + 1) return { outcome: 'conflict' as const, currentRevision };
        stored = request.next;
        return { outcome: 'saved' as const, ledger: request.next as never };
      },
    },
    legacy: {
      readLegacyTrainState: async () => { calls.legacyState += 1; return shellState; },
      readLegacyTrainEvents: async (): Promise<LegacyTrainEventsRead> => { calls.legacy += 1; return { status: 'read', lines: fixture.shellLines }; },
    },
    queue: { listMergeEntries: async () => { calls.queue += 1; if (queueThrows) throw new Error('queue read failed'); return queueEntries; } },
    journal: { listForKeyPrefix: async () => { calls.journal += 1; if (journalUnavailable) throw new Error('journal read failed'); return journalEntries; } },
    daemonEvents: { readAfterCursor: async () => { calls.daemon += 1; return { ok: true as const, events: daemonEvents, nextCursor: null }; } },
    checkState: async () => { calls.checkState += 1; return { checked: 5, bad: 0 }; },
    importDryRun: { importTrainState: async (): Promise<ImportTrainStateResult> => {
      calls.import += 1;
      return {
        outcome: 'dry-run', wouldImport: importKeys.length, unknownLineNumbers: [], notImportableBase: 0, alreadyQueued: 0,
        parkedLines: 0, chainFiles: 0, batchLines: 0, inprogressLines: 0,
        unknownBySource: { queue: [], parked: [], inprogress: [] }, keys: importKeys, keysTruncated: false,
      };
    } },
    sleep: async (ms) => { now = new Date(Date.parse(now) + ms).toISOString(); },
    computeDigest: sha256HexDigest, repoDigestOf: () => REPO_DIGEST, releaseSha: async () => RELEASE,
    nowIso: options.nowIso ?? (() => now), settings: { excludeBatchMerges: false },
    conducted: { repository: REPOSITORY, facts: conductedFacts(options.runSpecs ?? defaultRunSpecs()) },
    ...(options.outsideFacts === undefined ? {} : {
      outsideFacts: {
        ...options.outsideFacts,
        forge: { readForgeMerge: async (request: ReadForgeMergeRequest) => {
          forgeRequests.push(request);
          const answer = options.answerFor === undefined ? okAnswer() : await options.answerFor(request, forgeRequests.length - 1);
          return (typeof answer === 'function' ? (answer as () => unknown)() : answer) as ReadForgeMergeResult;
        } },
      },
    }),
  };
  return { deps, forgeRequests, calls, stored: () => stored, setQueueThrows: () => { queueThrows = true; }, setJournalUnavailable: () => { journalUnavailable = true; } };
}
const makeRequest = (overrides: Partial<RecordShadowDayRequest> = {}): RecordShadowDayRequest => ({
  repository: REPOSITORY, legacyStateDir: '/state/legacy', day: DAY, deadlineIso: DEADLINE, ...overrides,
});
type RecordedResult = Extract<RecordShadowDayResult, { outcome: 'recorded' | 'unchanged' }>;
function expectRecorded(result: RecordShadowDayResult): asserts result is RecordedResult {
  if (result.outcome !== 'recorded' && result.outcome !== 'unchanged') throw new Error(`expected recorded, got ${result.outcome}`);
}
function storedVerdict(harness: Harness, criterion: CutoverShadowCriterion): unknown {
  const ledger = harness.stored() as { days: readonly { day: string; verdicts: Record<string, unknown> }[] } | null;
  return ledger?.days.find((entry) => entry.day === DAY)?.verdicts[criterion];
}
const expectedDigest = (criterion: string, status: string, reason: string, extra: Record<string, unknown> = {}): string =>
  sha256HexDigest(JSON.stringify({ criterion, day: DAY, status, reason, ...extra }));
const expectedS6Verdict = (status: string, reason: string): unknown => ({ verdict: status, reason, digest: expectedDigest('S6', status, reason), recordedAtIso: RECORDED_AT_ISO });
const expectedS8Verdict = (status: string, reason: string): unknown => ({ verdict: status, reason, digest: expectedDigest('S8', status, reason), recordedAtIso: RECORDED_AT_ISO });
function expectedUnevaluated(result: RecordShadowDayResult, reasons: Readonly<Partial<Record<CutoverShadowCriterion, string>>>) {
  expectRecorded(result);
  return CUTOVER_SHADOW_CRITERIA.filter((criterion) => result.recorded[criterion] === undefined).map((criterion) => ({ criterion, reason: reasons[criterion] ?? 'not-wired' }));
}
const PARKED_LINE = `20 ${HEAD_PARKED} parked 0 0 main`;
function parkedFixture(): Fixture {
  const fixture = makeFixture();
  fixture.shellState = { ...fixture.shellState, parked: { status: 'read', lines: [PARKED_LINE] } };
  fixture.importKeys.push({ pullRequest: 20, headOid: HEAD_PARKED, base: 'main', source: 'parked', disposition: 'would-import' });
  return fixture;
}
const REQUEST_10 = {
  repository: REPOSITORY, pullRequestNumber: 10, headSha: mergeHead(10),
  requiredContexts: ['premerge'], posterLogin: POSTER, nowIso: RECORDED_AT_ISO, deadlineIso: DEADLINE,
};

describe('RecordShadowDayUseCase with outside facts', () => {
  it('a status posted outside the run lets a tier 2 run conform', async () => {
    const harness = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: outsideRunSpecs(), answerFor: () => okAnswer(POSTED_AT) });
    const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
    expectRecorded(result);
    expect(result.recorded).toEqual({ S1: 'pass', S6: 'pass', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(result.unevaluated).toEqual(expectedUnevaluated(result, { S4: 'no-settled-heads' }));
    expect(storedVerdict(harness, 'S6')).toEqual(expectedS6Verdict('pass', 'conducted-runs-conform'));
    expect(storedVerdict(harness, 'S8')).toEqual(expectedS8Verdict('pass', 'intake-equal'));
    expect(harness.forgeRequests).toEqual([REQUEST_10]);
  });

  it('a status posted after the merge changes nothing', async () => {
    const lateSpecs = outsideRunSpecs().map((spec) => (spec.pr === 10 ? { ...spec, premergeReceipt: 'pass' as const } : spec));
    const harness = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: lateSpecs, answerFor: () => okAnswer(LATE_POSTED_AT) });
    const useCase = new RecordShadowDayUseCase(harness.deps);
    const first = await useCase.execute(makeRequest());
    expectRecorded(first);
    expect(first.recorded).toEqual({ S1: 'pass', S6: 'fail', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(storedVerdict(harness, 'S6')).toEqual(expectedS6Verdict('fail', 'premerge-not-posted-before-merge'));
    const ledger = harness.stored();
    expect((await useCase.execute(makeRequest({ deadlineIso: '2026-11-17T12:20:00.000Z' }))).outcome).toBe('unchanged');
    expect(harness.stored()).toEqual(ledger);
    expect(harness.forgeRequests).toHaveLength(2);
  });

  it('no status by the poster leaves the failure as it is', async () => {
    const harness = makeHarness(makeFixture(), {
      outsideFacts: FORGE_DEP, runSpecs: outsideRunSpecs(),
      answerFor: () => ({ ...okAnswer(), contexts: [{ name: 'premerge', state: 'FAILURE', isGreen: false, creatorLogin: POSTER, createdAtIso: POSTED_AT }] }),
    });
    const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
    expectRecorded(result);
    expect(result.recorded).toEqual({ S1: 'pass', S6: 'fail', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(storedVerdict(harness, 'S6')).toEqual(expectedS6Verdict('fail', 'pre-merge-missing'));
    expect(harness.forgeRequests).toHaveLength(1);
  });

  it('a green status from another login does not let a tier 2 run conform', async () => {
    const harness = makeHarness(makeFixture(), {
      outsideFacts: FORGE_DEP, runSpecs: outsideRunSpecs(),
      answerFor: () => ({ ...okAnswer(), contexts: [{ name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: 'other-login', createdAtIso: POSTED_AT }] }),
    });
    const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
    expectRecorded(result);
    expect(result.recorded).toEqual({ S1: 'pass', S6: 'fail', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(storedVerdict(harness, 'S6')).toEqual(expectedS6Verdict('fail', 'pre-merge-missing'));
    expect(harness.forgeRequests).toEqual([REQUEST_10]);
  });

  it('a pending status by the poster leaves S6 open for a later run', async () => {
    let answer: unknown = {
      ...okAnswer(),
      contexts: [{ name: 'premerge', state: 'PENDING', isGreen: false, creatorLogin: POSTER, createdAtIso: POSTED_AT }],
    };
    const harness = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: outsideRunSpecs(), answerFor: () => answer });
    const useCase = new RecordShadowDayUseCase(harness.deps);
    const first = await useCase.execute(makeRequest());
    expectRecorded(first);
    expect(first.recorded).toEqual({ S1: 'pass', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(first.unevaluated).toEqual(expectedUnevaluated(first, { S4: 'no-settled-heads', S6: 'premerge-status-unread' }));
    expect(storedVerdict(harness, 'S6')).toBeUndefined();
    const ledger = harness.stored() as { revision: number; days: readonly { verdicts: Record<string, unknown> }[] };
    expect(ledger.revision).toBe(1);
    expect(ledger.days[0]?.verdicts.S6).toBeUndefined();
    answer = okAnswer(POSTED_AT);
    const second = await useCase.execute(makeRequest({ deadlineIso: '2026-11-17T12:20:00.000Z' }));
    expectRecorded(second);
    expect(second.recorded.S6).toBe('pass');
    expect(storedVerdict(harness, 'S6')).toEqual({
      verdict: 'pass', reason: 'conducted-runs-conform',
      digest: expectedDigest('S6', 'pass', 'conducted-runs-conform'), recordedAtIso: '2026-11-17T12:05:00.000Z',
    });
    expect(harness.forgeRequests).toHaveLength(2);
    expect((harness.stored() as { revision: number }).revision).toBe(2);
  });

  it('an unread status leaves S6 open for a later run', async () => {
    let answer: unknown = { outcome: 'unavailable', code: 'forge-error', reason: 'failed' };
    const harness = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: outsideRunSpecs(), answerFor: () => answer });
    const useCase = new RecordShadowDayUseCase(harness.deps);
    const first = await useCase.execute(makeRequest());
    expectRecorded(first);
    expect(first.recorded).toEqual({ S1: 'pass', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(first.unevaluated).toEqual(expectedUnevaluated(first, { S4: 'no-settled-heads', S6: 'premerge-status-unread' }));
    expect(storedVerdict(harness, 'S6')).toBeUndefined();
    expect(harness.forgeRequests).toHaveLength(1);
    const ledger = harness.stored() as { revision: number; days: readonly { verdicts: Record<string, unknown> }[] };
    expect(ledger.revision).toBe(1);
    expect(ledger.days[0]?.verdicts.S6).toBeUndefined();
    answer = okAnswer(POSTED_AT);
    const second = await useCase.execute(makeRequest({ deadlineIso: '2026-11-17T12:20:00.000Z' }));
    expectRecorded(second);
    expect(second.recorded.S6).toBe('pass');
    expect(storedVerdict(harness, 'S6')).toEqual({ verdict: 'pass', reason: 'conducted-runs-conform', digest: expectedDigest('S6', 'pass', 'conducted-runs-conform'), recordedAtIso: '2026-11-17T12:05:00.000Z' });
    expect(harness.forgeRequests).toHaveLength(2);
    expect((harness.stored() as { revision: number }).revision).toBe(2);
  });

  it('stops asking when the time is used up', async () => {
    const specs = outsideRunSpecs().map((spec) => (spec.pr === 11 ? { ...spec, premergeReceipt: null, premergeAtIso: null } : spec));
    let clock = NOW;
    const exhausted = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: specs, nowIso: () => clock, answerFor: () => { clock = DEADLINE; return { outcome: 'budget-exhausted' }; } });
    expect(await new RecordShadowDayUseCase(exhausted.deps).execute(makeRequest())).toEqual({ outcome: 'unknown', reason: 'deadline-exceeded' });
    expect(exhausted.forgeRequests).toEqual([{ ...REQUEST_10, nowIso: NOW }]);
    expect(exhausted.stored()).toBeNull();
    let clockLate = NOW;
    const late = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: specs, nowIso: () => clockLate, answerFor: () => { clockLate = DEADLINE; return okAnswer(); } });
    expect(await new RecordShadowDayUseCase(late.deps).execute(makeRequest())).toEqual({ outcome: 'unknown', reason: 'deadline-exceeded' });
    expect(late.forgeRequests).toHaveLength(1);
    expect(late.stored()).toBeNull();
    const budget = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: specs, answerFor: () => ({ outcome: 'budget-exhausted' }) });
    const budgetResult = await new RecordShadowDayUseCase(budget.deps).execute(makeRequest());
    expectRecorded(budgetResult);
    expect(budgetResult.recorded).toEqual({ S1: 'pass', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(budgetResult.unevaluated).toEqual(expectedUnevaluated(budgetResult, { S4: 'no-settled-heads', S6: 'deadline-exceeded' }));
    expect(storedVerdict(budget, 'S6')).toBeUndefined();
    expect(budget.forgeRequests).toHaveLength(1);
  });

  it('uses no part of the answers when one is missing', async () => {
    const specs = outsideRunSpecs().map((spec) => (spec.pr === 11 ? { ...spec, premergeReceipt: null, premergeAtIso: null } : spec));
    const harness = makeHarness(makeFixture(), {
      outsideFacts: FORGE_DEP, runSpecs: specs,
      answerFor: (_r, index) => (index === 0 ? okAnswer() : { outcome: 'unavailable', code: 'forge-error', reason: 'failed' }),
    });
    const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
    expectRecorded(result);
    expect(result.recorded).toEqual({ S1: 'pass', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(result.unevaluated).toEqual(expectedUnevaluated(result, { S4: 'no-settled-heads', S6: 'premerge-status-unread' }));
    expect(storedVerdict(harness, 'S6')).toBeUndefined();
    expect(harness.forgeRequests.map((r) => r.pullRequestNumber)).toEqual([10, 11]);
  });

  it('answers unknown for a malformed answer of the forge', async () => {
    const harness = makeHarness(makeFixture(), { outsideFacts: FORGE_DEP, runSpecs: outsideRunSpecs(), answerFor: () => null });
    const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
    expectRecorded(result);
    expect(result.recorded).toEqual({ S1: 'pass', S8: 'pass', S9: 'pass', S12: 'pass' });
    expect(result.unevaluated).toEqual(expectedUnevaluated(result, { S4: 'no-settled-heads', S6: 'premerge-status-unread' }));
    expect(storedVerdict(harness, 'S6')).toBeUndefined();
    expect(harness.forgeRequests).toHaveLength(1);
  });

  it('names only a parked pull request that the queue dropped', async () => {
    const passing: readonly [string, readonly MergeQueueEntryRecord[], readonly LaneRunJournalEntryRecord[]][] = [
      ['state dropped', [queueEntry(20, HEAD_PARKED, 'dropped')], []],
      ['would-drop after the entry was queued', [queueEntry(20, HEAD_PARKED)], [journalEntry({ kind: 'result', key: mergeKey(20, HEAD_PARKED, 'would-drop'), outcome: 'dry-run', reasonCode: 'would-drop', recordedAtIso: DROPPED_AT })]],
    ];
    for (const [name, queue, journal] of passing) {
      const fixture = parkedFixture();
      const harness = makeHarness(fixture, { outsideFacts: FORGE_DEP, queueEntries: [...fixture.queueEntries, ...queue], journalEntries: [...fixture.journalEntries, ...journal] });
      const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
      expectRecorded(result);
      expect(result.recorded.S8, name).toBe('pass');
      expect(storedVerdict(harness, 'S8'), name).toEqual(expectedS8Verdict('pass', 'intake-equal'));
      expect(harness.forgeRequests, name).toHaveLength(0);
    }
    const staleDrop = journalEntry({ kind: 'result', key: mergeKey(20, HEAD_PARKED, 'would-drop'), outcome: 'dry-run', reasonCode: 'would-drop', recordedAtIso: `${DAY}T08:00:00Z` });
    const supersede = journalEntry({ kind: 'result', key: mergeKey(20, HEAD_PARKED, 'would-supersede'), outcome: 'dry-run', reasonCode: 'would-supersede', recordedAtIso: DROPPED_AT });
    const queueNotParked: LegacyTrainStateRead = (() => {
      const base = makeFixture().shellState;
      const lines = base.queue.status === 'read' ? base.queue.lines : [];
      return { ...base, parked: { status: 'read', lines: [] }, queue: { status: 'read', lines: [...lines, `20 ${HEAD_PARKED} main`] } };
    })();
    const failing: readonly [string, LegacyTrainStateRead | undefined, readonly MergeQueueEntryRecord[], readonly LaneRunJournalEntryRecord[]][] = [
      ['no entry', undefined, [], []],
      ['a live entry under the same pull request with another head', undefined, [queueEntry(20, HEAD_PARKED, 'dropped'), queueEntry(20, HEAD_B)], []],
      ['would-drop from before the entry was queued together with a would-supersede after it', undefined, [queueEntry(20, HEAD_PARKED)], [staleDrop, supersede]],
      ['would-supersede alone', undefined, [queueEntry(20, HEAD_PARKED)], [supersede]],
      ['the key in the shell queue and not parked', queueNotParked, [queueEntry(20, HEAD_PARKED, 'dropped')], []],
    ];
    for (const [name, shellState, queue, journal] of failing) {
      const fixture = parkedFixture();
      const harness = makeHarness(fixture, {
        outsideFacts: FORGE_DEP, ...(shellState === undefined ? {} : { shellState }),
        queueEntries: [...fixture.queueEntries, ...queue], journalEntries: [...fixture.journalEntries, ...journal],
      });
      const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
      expectRecorded(result);
      expect(result.recorded.S8, name).toBe('fail');
      expect(storedVerdict(harness, 'S8'), name).toEqual(expectedS8Verdict('fail', 'enqueue-coverage-divergence'));
    }
  });

  it('names it in neither sample when the queue cannot be read', async () => {
    const fixture = parkedFixture();
    const queueEntries = [...fixture.queueEntries, queueEntry(20, HEAD_PARKED, 'dropped')];
    const harness = makeHarness(fixture, { outsideFacts: FORGE_DEP, queueEntries });
    harness.setQueueThrows();
    const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
    expectRecorded(result);
    expect(result.recorded.S8).toBeUndefined();
    expect(result.unevaluated).toEqual(expectedUnevaluated(result, { S1: 'merge-entries-unavailable', S4: 'no-settled-heads', S8: 'shell-state-incomplete' }));
    expect(storedVerdict(harness, 'S8')).toBeUndefined();
    const journalHarness = makeHarness(fixture, { outsideFacts: FORGE_DEP, queueEntries });
    journalHarness.setJournalUnavailable();
    const journalResult = await new RecordShadowDayUseCase(journalHarness.deps).execute(makeRequest());
    expectRecorded(journalResult);
    expect(journalResult.unevaluated).toEqual(expectedUnevaluated(journalResult, {
      S1: 'fleet-journal-unavailable', S4: 'no-settled-heads', S6: 'fleet-journal-unavailable',
      S8: 'shell-state-incomplete', S9: 'fleet-journal-unavailable',
    }));
    expect(storedVerdict(journalHarness, 'S8')).toBeUndefined();
  });

  it('records exactly as before without the new dependency', async () => {
    const fixture = parkedFixture();
    const harness = makeHarness(fixture, {
      runSpecs: outsideRunSpecs(), queueEntries: [...fixture.queueEntries, queueEntry(20, HEAD_PARKED, 'dropped')],
    });
    const result = await new RecordShadowDayUseCase(harness.deps).execute(makeRequest());
    expectRecorded(result);
    expect(result.recorded).toEqual({ S1: 'pass', S6: 'fail', S8: 'fail', S9: 'pass', S12: 'pass' });
    expect(result.unevaluated).toEqual(expectedUnevaluated(result, { S4: 'no-settled-heads', S6: 'pre-merge-missing', S8: 'enqueue-coverage-divergence' }));
    expect(storedVerdict(harness, 'S6')).toEqual(expectedS6Verdict('fail', 'pre-merge-missing'));
    expect(storedVerdict(harness, 'S8')).toEqual(expectedS8Verdict('fail', 'enqueue-coverage-divergence'));
    const ledger = harness.stored() as { revision: number; days: readonly { day: string; mergesCompared: number; releaseSha: string; verdicts: Record<string, unknown> }[] };
    expect(ledger.revision).toBe(1);
    expect(ledger.days).toEqual([{
      day: DAY, mergesCompared: 5, releaseSha: RELEASE,
      verdicts: {
        S1: { verdict: 'pass', reason: 'merge-set-equal', recordedAtIso: RECORDED_AT_ISO, digest: expectedDigest('S1', 'pass', 'merge-set-equal', { mergesCompared: 5, excludedBatchMerges: 0, compared: 5, divergences: 0, excludeBatchMerges: false }) },
        S6: expectedS6Verdict('fail', 'pre-merge-missing'),
        S8: expectedS8Verdict('fail', 'enqueue-coverage-divergence'),
        S9: { verdict: 'pass', reason: 'state-consistent', recordedAtIso: RECORDED_AT_ISO, digest: expectedDigest('S9', 'pass', 'state-consistent', { journalKeys: 5, duplicateIntents: 0, duplicateResults: 0, resultsAfterFinal: 0, orphanResults: 0 }) },
        S12: { verdict: 'pass', reason: 'ticks-within-budget', recordedAtIso: RECORDED_AT_ISO, digest: expectedDigest('S12', 'pass', 'ticks-within-budget', { totalTicks: 1440, budgetOverruns: 0, starvedJobs: 0 }) },
      },
    }]);
    expect(harness.calls).toEqual({ legacy: 1, legacyState: 2, queue: 3, journal: 1, daemon: 1, checkState: 1, import: 2, cas: 1 });
    expect(harness.forgeRequests).toEqual([]);
  });
});
