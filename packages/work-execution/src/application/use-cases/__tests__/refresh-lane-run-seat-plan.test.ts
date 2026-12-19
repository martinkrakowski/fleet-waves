/** `RefreshLaneRunSeatPlanUseCase`: the operator's explicit refresh of a parked run's remaining seats. */

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { readAttemptRecord } from '../../../domain/execution-record-readers.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN, readLaneRunJournalEntry } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { AttemptRevisionConflictError } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import { seatEscalationPrecheck } from '../advance-lane-run/step-context.js';
import { RefreshLaneRunSeatPlanUseCase } from '../RefreshLaneRunSeatPlanUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const EARLIER_ID = 'attempt-example-0';
const NOW = '2026-12-18T10:00:00.000Z';
const HEAD = 'c'.repeat(40);
const ULID = (n: number) => '01JB0000000000000000000' + String(n).padStart(3, '0');

const family = (model: string): string => model.split('/')[0] ?? model;
const sameFamily = (left: string, right: string): boolean => family(left) === family(right);
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

const OLD_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp', model: 'alpha/one', tool: 'opencode' }],
  fix: [{ id: 'fx-a', model: 'alpha/one', tool: 'opencode' }],
  review: [{ id: 'rv-old', model: 'old/rev' }],
};

function catalogOf(extra: { readonly reviewerModel?: string } = {}) {
  return {
    seats: [
      { id: 'fp', model: 'alpha/one', tool: 'opencode' },
      { id: 'fx-a', model: 'alpha/one', tool: 'opencode' },
      { id: 'fx-new', model: 'beta/two', tool: 'agy' },
      { id: 'rv-new', model: extra.reviewerModel ?? 'nova/rev', tool: 'opencode' },
    ],
    chains: {
      implementer: [{ seatId: 'fp' }],
      fix: [{ seatId: 'fx-a' }, { seatId: 'fx-new' }],
      reviewer: [{ seatId: 'rv-new' }],
    },
  };
}

function runRecord(parked: boolean, attemptIds: readonly string[] = [ATTEMPT_ID]): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [...attemptIds], prNumber: null,
    parked: parked ? { reason: 'fix-seats-exhausted', qualifier: null, parkedFrom: 'fixing', questionId: null } : null,
    parkCount: parked ? 1 : 0, lease: null, revision: 1, runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  });
  if (!result.success) throw new Error('fixture must be a valid LaneRun record: ' + String(result.error?.message));
  return result.value.toRecord();
}

function attemptRecord(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID, workOrderId: 'wo-example-1', kind: 'initial', state: 'collected', revision: 1, seatPlan: OLD_PLAN,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp', model: 'alpha/one', tool: 'opencode' },
    artifacts: { headCommit: HEAD },
    ...overrides,
  } as unknown as AttemptRecord;
}

interface Options {
  readonly parked?: boolean;
  readonly attempt?: AttemptRecord | null;
  readonly catalog?: unknown;
  readonly bar?: () => Promise<readonly string[]>;
  readonly failSaveOnce?: boolean;
  readonly failResultOnce?: boolean;
  /** An attempt that came before the latest one; the run lists it first. */
  readonly earlier?: AttemptRecord;
  /** The journal entries after the park: a run whose latest conduct entry is not a park. */
  readonly noParkEntry?: boolean;
  readonly throwResultOnce?: boolean;
  readonly throwRunRead?: boolean;
}

async function setup(options: Options = {}) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  await repo.create(runRecord(options.parked ?? true, options.earlier === undefined ? [ATTEMPT_ID] : [EARLIER_ID, ATTEMPT_ID]));
  await journal.append(laneRunConductEntry(ULID(90), RUN_ID, options.noParkEntry === true ? 'gating' : 'parked', NOW));
  const attempts = new Map<string, AttemptRecord>();
  if (options.earlier !== undefined) {
    attempts.set(EARLIER_ID, options.earlier);
  }
  if (options.attempt !== null) {
    attempts.set(ATTEMPT_ID, options.attempt ?? attemptRecord());
  }
  let saves = 0;
  let failSave = options.failSaveOnce === true;
  const attemptRepo = {
    findAttemptById: async (id: string) => attempts.get(id) ?? null,
    saveAttempt: async (record: AttemptRecord) => {
      if (failSave) {
        failSave = false;
        throw new Error('crash before the save');
      }
      const stored = attempts.get(record.id);
      if (stored !== undefined && (record.revision ?? 0) !== (stored.revision ?? 0) + 1) {
        throw new AttemptRevisionConflictError(record.id, stored.revision ?? 0, record.revision ?? 0);
      }
      saves += 1;
      attempts.set(record.id, record);
    },
  };
  let failResult = options.failResultOnce === true;
  let throwResult = options.throwResultOnce === true;
  const racing = {
    listForRun: (runId: string) => journal.listForRun(runId),
    append: async (...args: Parameters<typeof journal.append>) => {
      if (throwResult && args[0].kind === 'result') {
        throwResult = false;
        throw new Error('journal went away');
      }
      if (failResult && args[0].kind === 'result') {
        failResult = false;
        return { outcome: 'refused' as const, reason: 'precondition-failed' as never, detail: null };
      }
      return journal.append(...args);
    },
  };
  let catalog: unknown = options.catalog ?? catalogOf();
  let next = 100;
  const useCase = new RefreshLaneRunSeatPlanUseCase({
    runRepo: options.throwRunRead === true ? { get: async () => { throw new Error('store went away'); } } : repo,
    runJournal: racing,
    attemptRepo,
    seatCatalog: { readSeatCatalog: () => ({ outcome: 'ok' as const, catalog: catalog as never }) },
    freeSeatBar: options.bar ?? (async () => []),
    sameModelFamily: sameFamily,
    computeDigest: digest,
    newUlid: () => ULID(next++),
  });
  const refresh = (n: number, nowIso: string = NOW) => useCase.refresh({ runId: RUN_ID, refreshId: ULID(n), nowIso });
  const refreshedEntries = async () => (await journal.listForRun(RUN_ID)).filter((entry) => entry.reasonCode === 'seat-plan-refreshed');
  return { useCase, refresh, failNextResult: () => { failResult = true; }, repo, journal, attempts, saves: () => saves, refreshedEntries, setCatalog: (c: unknown) => { catalog = c; } };
}

describe('RefreshLaneRunSeatPlanUseCase', () => {
  it('refreshes a parked run: one intent, one saved attempt, one result, run record untouched', async () => {
    const { refresh, repo, journal, attempts, saves, refreshedEntries } = await setup();
    const before = await repo.get(RUN_ID);
    const result = await refresh(50);
    expect(result).toMatchObject({ outcome: 'refreshed', runId: RUN_ID, key: `${RUN_ID}/park-label/${ULID(50)}`, added: ['fx-new'] });
    expect(saves()).toBe(1);
    expect(await repo.get(RUN_ID)).toEqual(before);
    const saved = attempts.get(ATTEMPT_ID)!;
    expect(saved.revision).toBe(2);
    expect(saved.seatPlan?.fix.map((seat) => seat.id)).toEqual(['fx-a', 'fx-new']);
    expect(saved.seatPlan?.review.map((seat) => seat.id)).toEqual(['rv-new']);
    const entries = (await journal.listForRun(RUN_ID)).filter((entry) => entry.key === `${RUN_ID}/park-label/${ULID(50)}`);
    expect(entries.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    expect((await refreshedEntries()).length).toBe(1);
  });

  it('keeps the earliest replaced plan on the attempt as audit', async () => {
    const { refresh, attempts, setCatalog } = await setup();
    await refresh(50);
    const first = attempts.get(ATTEMPT_ID)!.seatPlanRefresh!;
    expect(first.from).toEqual(OLD_PLAN);
    expect(first.fromRef).toBe(digest(JSON.stringify(OLD_PLAN)));
    const changed = catalogOf({ reviewerModel: 'zeta/rev' });
    setCatalog(changed);
    expect((await refresh(51)).outcome).toBe('refreshed');
    const second = attempts.get(ATTEMPT_ID)!.seatPlanRefresh!;
    expect(second.from).toEqual(OLD_PLAN);
    expect(second.fromRef).toBe(first.fromRef);
    expect(second.toRef).not.toBe(first.toRef);
  });

  it('refuses an unparked run, an unsettled latest attempt and an unreadable attempt without writing', async () => {
    const unparked = await setup({ parked: false });
    expect(await unparked.refresh(50)).toEqual({ outcome: 'refused', reason: 'not-parked' });
    const running = await setup({ attempt: attemptRecord({ state: 'running' }) });
    expect(await running.refresh(50)).toEqual({ outcome: 'refused', reason: 'attempt-not-settled' });
    const missing = await setup({ attempt: null });
    expect(await missing.refresh(50)).toEqual({ outcome: 'refused', reason: 'attempt-unreadable' });
    const noPlan = await setup({ attempt: attemptRecord({ seatPlan: null }) });
    expect(await noPlan.refresh(50)).toEqual({ outcome: 'refused', reason: 'no-seat-plan' });
    for (const each of [unparked, running, missing, noPlan]) {
      expect(each.saves()).toBe(0);
      expect((await each.journal.listForRun(RUN_ID)).length).toBe(1);
    }
    expect(await (await setup()).useCase.refresh({ runId: 'x', refreshId: 'y', nowIso: 'z' })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('refuses when the installation catalogue or the free-seat bar cannot be read', async () => {
    const throwing = await setup({ bar: async () => { throw new Error('bar'); } });
    expect(await throwing.refresh(50)).toEqual({ outcome: 'refused', reason: 'free-seat-bar-unreadable' });
    const malformedBar = await setup({ bar: async () => [1] as never });
    expect(await malformedBar.refresh(50)).toEqual({ outcome: 'refused', reason: 'free-seat-bar-unreadable' });
    const noCatalog = await setup();
    const unreadable = new RefreshLaneRunSeatPlanUseCase({
      runRepo: noCatalog.repo, runJournal: noCatalog.journal,
      attemptRepo: { findAttemptById: async () => attemptRecord(), saveAttempt: async () => undefined },
      seatCatalog: { readSeatCatalog: () => ({ outcome: 'unknown' as const, reason: 'x' }) },
      freeSeatBar: async () => [], sameModelFamily: sameFamily, computeDigest: digest, newUlid: () => ULID(1),
    });
    expect(await unreadable.refresh({ runId: RUN_ID, refreshId: ULID(50), nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'installation-unreadable' });
    const noChain = await setup({ catalog: { seats: [], chains: {} } });
    expect(await noChain.refresh(50)).toEqual({ outcome: 'refused', reason: 'installation-plan-unavailable' });
    for (const each of [throwing, malformedBar, noChain]) {
      expect(each.saves()).toBe(0);
    }
  });

  it('refuses when a verdict-giving or pinned review seat would move', async () => {
    const verdict = await setup();
    const key = buildLaneRunStepKey({ runId: RUN_ID, round: 2, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12: HEAD.slice(0, 12), retry: null });
    if (!key.ok) throw new Error('key');
    await verdict.journal.append(laneRunIntentEntry(ULID(60), RUN_ID, key.key, null, NOW));
    await verdict.journal.append(laneRunResultEntry(ULID(61), RUN_ID, key.key, 'completed', 'review-passed', NOW));
    expect(await verdict.refresh(50)).toEqual({ outcome: 'refused', reason: 'locked-review-index-moved' });
    expect(verdict.saves()).toBe(0);
    // A seat that only reported itself unavailable locks nothing.
    const busy = await setup();
    await busy.journal.append(laneRunIntentEntry(ULID(60), RUN_ID, key.key, null, NOW));
    await busy.journal.append(laneRunResultEntry(ULID(61), RUN_ID, key.key, 'refused', 'review-seat-unavailable', NOW));
    expect((await busy.refresh(50)).outcome).toBe('refreshed');
    // A recorded failure at an older head pins its seat index.
    const pinned = await setup();
    const older = buildLaneRunStepKey({ runId: RUN_ID, round: 1, step: 'brief-check', seatIndex: 0, attemptOrdinal: null, head12: 'd'.repeat(12), retry: null });
    if (!older.ok) throw new Error('key');
    await pinned.journal.append(laneRunIntentEntry(ULID(60), RUN_ID, older.key, null, NOW));
    await pinned.journal.append(laneRunResultEntry(ULID(61), RUN_ID, older.key, 'completed', 'review-failed', NOW));
    expect(await pinned.refresh(50)).toEqual({ outcome: 'refused', reason: 'locked-review-index-moved' });
  });

  it('completes a retry after a crash between the save and the result with one save and one result', async () => {
    const { refresh, saves, refreshedEntries, attempts } = await setup({ failResultOnce: true });
    expect((await refresh(50)).outcome).toBe('refused');
    expect(saves()).toBe(1);
    expect((await refreshedEntries()).length).toBe(0);
    const retry = await refresh(51);
    expect(retry).toMatchObject({ outcome: 'refreshed', toRef: attempts.get(ATTEMPT_ID)!.seatPlanRefresh!.toRef });
    expect(saves()).toBe(1);
    expect((await refreshedEntries()).length).toBe(1);
  });

  it('completes a retry after a crash between the intent and the save', async () => {
    const { refresh, saves, refreshedEntries, journal } = await setup({ failSaveOnce: true });
    expect((await refresh(50)).outcome).toBe('refused');
    expect(saves()).toBe(0);
    expect((await refresh(51)).outcome).toBe('refreshed');
    expect(saves()).toBe(1);
    expect((await refreshedEntries()).length).toBe(1);
    // The orphan intent has no result and no reader treats it as a label or a pending step.
    const orphan = (await journal.listForRun(RUN_ID)).filter((entry) => entry.key === `${RUN_ID}/park-label/${ULID(50)}`);
    expect(orphan.map((entry) => entry.kind)).toEqual(['intent']);
  });

  it('returns unchanged for a second identical refresh', async () => {
    const { refresh, saves, refreshedEntries } = await setup();
    await refresh(50);
    expect(await refresh(51)).toEqual({ outcome: 'unchanged', runId: RUN_ID });
    expect(saves()).toBe(1);
    expect((await refreshedEntries()).length).toBe(1);
  });

  it('keeps the earliest replaced plan across a refresh, a new fix attempt and a second refresh', async () => {
    const { refresh, attempts, setCatalog } = await setup();
    await refresh(50);
    const first = attempts.get(ATTEMPT_ID)!;
    // A fix attempt copies the plan but not the refresh record (PrepareFixAttempt), and the run lists it last.
    const fix = attemptRecord({
      id: 'attempt-example-2', kind: 'fix', priorAttemptId: ATTEMPT_ID, revision: 1,
      seatPlan: first.seatPlan, seatPlanRefresh: undefined,
      seatSelection: { role: 'fix', seatIndex: 1, seatId: 'fx-new', model: 'beta/two', tool: 'agy' } as never,
    });
    attempts.set('attempt-example-2', fix);
    const repo = new LaneRunRepositoryAdapter();
    await repo.create({ ...runRecord(true), attemptIds: [ATTEMPT_ID, 'attempt-example-2'], round: 1 });
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await journal.append(laneRunConductEntry(ULID(90), RUN_ID, 'parked', NOW));
    let counter = 70;
    const second = new RefreshLaneRunSeatPlanUseCase({
      runRepo: repo, runJournal: journal,
      attemptRepo: {
        findAttemptById: async (id: string) => attempts.get(id) ?? null,
        saveAttempt: async (record: AttemptRecord) => void attempts.set(record.id, record),
      },
      seatCatalog: { readSeatCatalog: () => ({ outcome: 'ok' as const, catalog: catalogOf({ reviewerModel: 'zeta/rev' }) as never }) },
      freeSeatBar: async () => [], sameModelFamily: sameFamily, computeDigest: digest, newUlid: () => ULID(counter++),
    });
    setCatalog(catalogOf({ reviewerModel: 'zeta/rev' }));
    const secondResult = await second.refresh({ runId: RUN_ID, refreshId: ULID(51), nowIso: NOW });
    expect(secondResult.outcome).toBe('refreshed');
    const saved = attempts.get('attempt-example-2')!.seatPlanRefresh!;
    expect(saved.from).toEqual(OLD_PLAN);
    expect(saved.fromRef).toBe(first.seatPlanRefresh!.fromRef);
  });

  it('drops an attempt field the reader does not know, as an older build would drop seatPlanRefresh', () => {
    const read = readAttemptRecord({
      schemaVersion: 1, id: ATTEMPT_ID, workOrderId: 'wo', kind: 'initial', fixNumber: 0, priorAttemptId: null,
      worktreePath: '/w', baseCommit: 'a'.repeat(40), state: 'collected', revision: 1, outcome: null, briefDigest: null,
      briefPackagePath: null, sessionId: null, completionReceipt: null, artifacts: null, createdAtIso: NOW, updatedAtIso: NOW,
      seatPlan: OLD_PLAN, someFutureField: { x: 1 },
    });
    expect(read.ok).toBe(true);
    expect(read.ok && 'someFutureField' in read.record).toBe(false);
    // The plan itself stays: after a rollback the run keeps the refreshed seats and only the audit block is lost.
    expect(read.ok && read.record.seatPlan).toEqual(OLD_PLAN);
  });

  it('refuses a stale attempt revision without a result', async () => {
    const { refresh, attempts, refreshedEntries } = await setup();
    attempts.set(ATTEMPT_ID, attemptRecord({ revision: 1 }));
    const racingRepo = attempts;
    racingRepo.get(ATTEMPT_ID);
    const original = attempts.get.bind(attempts);
    attempts.get = (id: string) => {
      const value = original(id);
      // The stored record moves on after the use case read it.
      if (value !== undefined && value.revision === 1) {
        attempts.set = Map.prototype.set.bind(attempts);
        Map.prototype.set.call(attempts, id, { ...value, revision: 5 });
        return value;
      }
      return value;
    };
    const result = await refresh(50);
    expect(result).toEqual({ outcome: 'refused', reason: 'attempt-changed' });
    expect((await refreshedEntries()).length).toBe(0);
  });

  it('never admits a reviewer of an earlier attempt\'s implementer family or a barred seat', async () => {
    const earlierAttempt = attemptRecord({
      id: EARLIER_ID,
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp', model: 'nova/earlier', tool: 'opencode' } as never,
    });
    const family = await setup({ earlier: earlierAttempt });
    expect(await family.refresh(50)).toEqual({ outcome: 'refused', reason: 'no-eligible-reviewer' });
    // The same run without the earlier attempt admits the reviewer, so the refusal comes from the earlier attempt alone.
    const onlyLatest = await setup();
    expect((await onlyLatest.refresh(50)).outcome).toBe('refreshed');
    const barred = await setup({ bar: async () => ['fx-new', 'rv-new'] });
    expect(await barred.refresh(50)).toEqual({ outcome: 'refused', reason: 'no-eligible-reviewer' });
    const barredFix = await setup({ bar: async () => ['fx-new'] });
    expect((await barredFix.refresh(50)).outcome).toBe('refreshed');
    expect(barredFix.attempts.get(ATTEMPT_ID)!.seatPlan?.fix.map((seat) => seat.id)).toEqual(['fx-a']);
  });

  it('lets a fix-seats-exhausted run pass the escalation precheck after the refresh', async () => {
    const { refresh, attempts } = await setup();
    const gatheredOf = () => ({ attemptRecords: [attempts.get(ATTEMPT_ID)!], facts: { attempt: { phase: 'collected' } } }) as never;
    expect(seatEscalationPrecheck(gatheredOf(), 'fx-new')).toEqual({ ok: false, reason: 'escalation-seat-not-in-plan' });
    await refresh(50);
    expect(seatEscalationPrecheck(gatheredOf(), 'fx-new')).toEqual({ ok: true });
  });

  it('writes only journal entries the current reader accepts and whose key kind older builds already accept', async () => {
    const { refresh, journal } = await setup();
    await refresh(50);
    const written = (await journal.listForRun(RUN_ID)).filter((entry) => entry.key === `${RUN_ID}/park-label/${ULID(50)}`);
    expect(written).toHaveLength(2);
    for (const entry of written) {
      expect(readLaneRunJournalEntry(JSON.parse(JSON.stringify(entry))).ok).toBe(true);
      // park-label is a key kind of every build that reads this journal; no new kind is introduced.
      expect(parseLaneRunKey(entry.key)?.kind).toBe('park-label');
    }
    const result = written[1]!;
    expect(result.reasonCode).toMatch(LANE_RUN_JOURNAL_REASON_CODE_PATTERN);
    expect(result.detail).toMatch(LANE_RUN_JOURNAL_REASON_CODE_PATTERN);
    expect(result.detail).toMatch(/^from-[0-9a-f]{12}-to-[0-9a-f]{12}$/);
  });

  it('keeps the attempt\'s own update time and records the refresh time on the refresh record', async () => {
    const { refresh, attempts } = await setup({ attempt: attemptRecord({ updatedAtIso: '2026-12-17T09:00:00.000Z' } as never) });
    expect((await refresh(50)).outcome).toBe('refreshed');
    const saved = attempts.get(ATTEMPT_ID)!;
    expect(saved.updatedAtIso).toBe('2026-12-17T09:00:00.000Z');
    expect(saved.seatPlanRefresh?.refreshedAtIso).toBe(NOW);
  });

  it('refuses a parked run whose latest conduct entry is not a park, without writing', async () => {
    const { refresh, saves, journal } = await setup({ noParkEntry: true });
    expect(await refresh(50)).toEqual({ outcome: 'refused', reason: 'park-changed' });
    expect(saves()).toBe(0);
    expect((await journal.listForRun(RUN_ID)).length).toBe(1);
    // The same holds when nothing changes: no park to bind a no-op result to.
    const unchanged = await setup({ noParkEntry: true });
    await unchanged.refresh(50);
    expect(unchanged.saves()).toBe(0);
  });

  it('says the plan was changed when the result cannot be appended after the save', async () => {
    const refused = await setup({ failResultOnce: true });
    expect(await refused.refresh(50)).toEqual({ outcome: 'refused', reason: 'plan-changed-result-missing' });
    expect(refused.saves()).toBe(1);
    const thrown = await setup({ throwResultOnce: true });
    expect(await thrown.refresh(50)).toEqual({ outcome: 'refused', reason: 'plan-changed-result-missing' });
    expect(thrown.saves()).toBe(1);
  });

  it('maps a port that throws before any write to its own reason', async () => {
    const broken = await setup({ throwRunRead: true });
    expect(await broken.refresh(50)).toEqual({ outcome: 'refused', reason: 'port-failed' });
    expect(broken.saves()).toBe(0);
  });

  it('completes the missing result of a refresh back to an earlier plan, not an older refresh with the same digests', async () => {
    const t = (n: number) => `2026-12-18T10:0${n}:00.000Z`;
    const { refresh, failNextResult, setCatalog, attempts, journal } = await setup();
    const first = catalogOf();
    const second = catalogOf({ reviewerModel: 'zeta/rev' });
    expect((await refresh(50, t(1))).outcome).toBe('refreshed'); // old -> first
    setCatalog(second);
    expect((await refresh(51, t(2))).outcome).toBe('refreshed'); // first -> second
    setCatalog(first);
    failNextResult();
    expect(await refresh(52, t(3))).toEqual({ outcome: 'refused', reason: 'plan-changed-result-missing' }); // second -> first saved, no result
    const savedRefresh = attempts.get(ATTEMPT_ID)!.seatPlanRefresh!;
    expect(savedRefresh.refreshedAtIso).toBe(t(3));
    const retry = await refresh(53, t(4));
    expect(retry).toMatchObject({ outcome: 'refreshed', toRef: savedRefresh.toRef });
    const results = (await journal.listForRun(RUN_ID)).filter((entry) => entry.kind === 'result' && entry.reasonCode === 'seat-plan-refreshed');
    expect(results.map((entry) => entry.recordedAtIso)).toEqual([t(1), t(2), t(3)]);
    // The completed refresh is now settled: a further call changes nothing.
    expect(await refresh(54, t(5))).toEqual({ outcome: 'unchanged', runId: RUN_ID });
  });
});
