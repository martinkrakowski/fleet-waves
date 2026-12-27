// KA3-1: a halted enqueue refusal waits and journals nothing final — the
// merge-train halt is resumable, so `enqueueEntry` maps
// `{ outcome: 'refused', reason: 'halted' }` to the wait before the terminal
// refusal tokens and never appends a final result.
import { describe, expect, it } from 'vitest';

import { chooseRunEntry, performMergeEnqueue, reconcileMergeEnqueue } from '../advance-lane-run/merge-enqueue.js';
import type { MergeEntryChoice, QueueEntryView } from '../advance-lane-run/merge-enqueue.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { EnqueueMergePort } from '../../ports/in/EnqueueMergePort.in-port.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunMergeEnqueueKey } from '../../../domain/lane-run-keys.js';
import { MERGE_QUEUE_ORDER_CAP } from '../../../domain/merge-queue-records.js';

// The refusal token is built at runtime, never as a literal in a fixture.
const HALTED = 'hal' + 'ted';

const RUN_ID = 'run-01JB0000000000000000000000';
const HEAD12 = 'aabbccddeeff';
const HEAD_SHA = 'aabbccddeeff' + '0123456789abcdef0123456789ab';

describe('merge-enqueue under a killall halt (KA3-1)', () => {
  it('a halted refusal waits and journals nothing final', async () => {
    // Guard: the `answer.reason === 'halted'` mapping inside `enqueueEntry`,
    // checked before `ENQUEUE_REFUSAL_TOKENS`. The pre-KA3-1 code mapped an
    // unrecognized refusal to 'unknown' and appended a final refused result,
    // which would strand the run terminal on a transient halt; this test
    // fails for any implementation that journals a final result or answers
    // anything but the merge-train wait.
    const appended: readonly { readonly kind: string }[] = [];
    const enqueue = (async () => ({
      outcome: 'refused',
      reason: HALTED,
    })) as unknown as EnqueueMergePort['enqueue'];
    const ctx: AdvanceStepContext = {
      deps: {
        enqueueMerge: { enqueue },
        mergeQueue: { listMergeEntries: async () => [] },
        forgeRepository: { owner: 'fleet', repo: 'v2' },
        newUlid: (() => '01JB00000000000000000000ZZ') as () => string,
        runJournal: {
          append: async (entry: { kind: string }) => {
            (appended as { kind: string }[]).push(entry);
            return { outcome: 'appended', entry } as never;
          },
          listForRun: async () => [],
          listForKey: async () => [],
        } as never,
      } as never,
    };
    const keyResult = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
    expect(keyResult.ok).toBe(true);
    const key = keyResult.ok ? keyResult.key : '';
    const record = {
      runId: RUN_ID,
      prNumber: 7,
      tier: 0,
      round: 0,
    } as unknown as LaneRunRecord;
    const gathered: GatheredLaneRunFacts = {
      facts: { pr: { state: 'open', head12: HEAD12, headSha: HEAD_SHA, baseRef: 'main' } } as never,
      deadlineUnknown: false,
      latestAttempt: {
        artifacts: { headCommit: HEAD_SHA },
      } as never,
      attemptRecords: [],
    };
    const decision = {
      kind: 'act',
      step: 'merge-enqueue',
      key,
      round: 0,
      seatIndex: 0,
      head12: HEAD12,
      retry: null,
    } as const;
    const request = { runId: RUN_ID, nowIso: '2026-11-01T12:00:00.000Z' } as AdvanceLaneRunRequest;

    const result = await performMergeEnqueue(ctx, record, gathered, decision, request);

    expect(JSON.parse(JSON.stringify(result))).toEqual({ outcome: "waiting", reason: "merge-train" });
    // Exactly the intent was journalled — no final `refused` result.
    expect(appended.map((entry) => entry.kind)).toEqual(['intent']);
  });
});

// CB25: a run in `merging` whose head has failed required checks leaves the wait.
describe('merge-enqueue reconcile on red checks (CB25)', () => {
  const MINTED = '01JB00000000000000000000AA';
  type Entry = Record<string, unknown>;
  const entry = (state: string, reason: string | null): Entry => ({
    repository: { owner: 'fleet', repo: 'v2' }, pullRequest: 7, entryId: MINTED, state, reason,
    supersedes: null, headOid: HEAD_SHA, runId: RUN_ID,
  });
  const setup = (ci: string, entries: Entry[], state = 'merging', prHead: string = HEAD_SHA) => {
    const appended: Record<string, unknown>[] = [];
    const dropped: string[] = [];
    const enqueued: string[] = [];
    const keyResult = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
    const key = keyResult.ok ? keyResult.key : '';
    const ctx = {
      deps: {
        enqueueMerge: { enqueue: async (c: { entryId: string }) => { enqueued.push(c.entryId); return { outcome: 'created' }; } },
        mergeQueue: {
          listMergeEntries: async () => entries,
          dropMergeEntry: async (c: { entryId: string }) => { dropped.push(c.entryId); return { outcome: 'dropped' }; },
        },
        forgeRepository: { owner: 'fleet', repo: 'v2' },
        newUlid: () => '01JB00000000000000000000ZZ',
        runJournal: {
          append: async (e: Record<string, unknown>) => { appended.push(e); return { outcome: 'appended', entry: e }; },
          listForRun: async () => [],
          listForKey: async () => [{ kind: 'intent', mintedId: MINTED }],
        },
      },
    } as unknown as AdvanceStepContext;
    const gathered = {
      facts: { head12: HEAD12, ci, state, stopMode: null, halted: false, pr: { state: 'open', head12: HEAD12, headSha: prHead } },
      deadlineUnknown: false,
      latestAttempt: { artifacts: { headCommit: HEAD_SHA } },
      attemptRecords: [],
    } as unknown as GatheredLaneRunFacts;
    const record = { runId: RUN_ID, prNumber: 7, tier: 2, round: 0 } as unknown as LaneRunRecord;
    const decision = { kind: 'reconcile', step: 'merge-enqueue', key } as const;
    const request = { runId: RUN_ID, nowIso: '2026-12-15T12:00:00.000Z' } as AdvanceLaneRunRequest;
    return { ctx, record, gathered, decision, request, appended, dropped, enqueued };
  };
  const finals = (appended: Record<string, unknown>[]) => appended.filter((e) => e.kind === 'result');

  it('failed checks with a waiting entry drop it and journal the checks drop', async () => {
    const t = setup('failed', [entry('awaiting-checks', null)]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merge-dropped', detail: 'checks' });
    expect(t.dropped).toEqual([MINTED]);
    expect(finals(t.appended)).toHaveLength(1);
  });

  it('failed checks with no queue entry journal the drop and never enqueue the red head', async () => {
    const t = setup('failed', []);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merge-dropped', detail: 'checks' });
    expect(t.enqueued).toEqual([]);
  });

  it('an entry parked for checks with non-failed CI keeps waiting (a backoff retry)', async () => {
    for (const ci of ['pending', 'unknown', 'passed']) {
      const t = setup(ci, [entry('parked', 'checks')]);
      const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
      expect(JSON.parse(JSON.stringify(result))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
      expect(t.dropped).toEqual([]);
      expect(finals(t.appended)).toEqual([]);
    }
  });

  it('an entry parked for checks with red CI at the head leaves the wait', async () => {
    const t = setup('failed', [entry('parked', 'checks')]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merge-dropped', detail: 'checks' });
  });

  it('a drop error, a non-dropped answer or an unwired drop keeps waiting and journals nothing', async () => {
    const variants: Array<(t: ReturnType<typeof setup>) => void> = [
      (t) => { (t.ctx.deps.mergeQueue as unknown as { dropMergeEntry: unknown }).dropMergeEntry = async () => { throw new Error('x'); }; },
      (t) => { (t.ctx.deps.mergeQueue as unknown as { dropMergeEntry: unknown }).dropMergeEntry = async () => ({ outcome: 'refused' }); },
      (t) => { delete (t.ctx.deps.mergeQueue as unknown as { dropMergeEntry?: unknown }).dropMergeEntry; },
    ];
    for (const mutate of variants) {
      const t = setup('failed', [entry('awaiting-checks', null)]);
      mutate(t);
      const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
      expect(JSON.parse(JSON.stringify(result))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
      expect(finals(t.appended)).toEqual([]);
    }
  });

  it('crash window: an entry dropped by the run (operator-dropped) under red CI still journals the checks drop', async () => {
    const t = setup('failed', [entry('dropped', 'operator-dropped')]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merge-dropped', detail: 'checks' });
    expect(t.dropped).toEqual([]);
  });

  it('an operator drop with unreadable CI or no PR read keeps waiting (post-drop crash window)', async () => {
    const t = setup('unknown', [entry('dropped', 'operator-dropped')]);
    const r = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(JSON.parse(JSON.stringify(r))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
    const u = setup('passed', [entry('dropped', 'operator-dropped')]);
    (u.gathered.facts as unknown as { pr: null }).pr = null;
    const r2 = await reconcileMergeEnqueue(u.ctx, u.record, u.gathered, u.decision, u.request);
    expect(JSON.parse(JSON.stringify(r2))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
    expect(finals(t.appended).concat(finals(u.appended))).toEqual([]);
  });

  it('the same operator drop without red CI is not read as checks', async () => {
    const t = setup('passed', [entry('dropped', 'operator-dropped')]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merge-dropped', detail: 'operator-dropped' });
  });

  it('red CI read for a head the PR has moved off waits (stale head)', async () => {
    const t = setup('failed', [entry('awaiting-checks', null)], 'merging', 'f'.repeat(40));
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
    expect(t.dropped).toEqual([]);
    expect(finals(t.appended)).toEqual([]);
  });

  it('failed checks never touch an entry that is already merging', async () => {
    const t = setup('failed', [entry('merging', null)]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
    expect(t.dropped).toEqual([]);
    expect(finals(t.appended)).toEqual([]);
  });

  it.each(['pending', 'unknown'])('%s checks keep waiting with nothing journalled or dropped', async (ci) => {
    const t = setup(ci, [entry('awaiting-checks', null)]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
    expect(t.dropped).toEqual([]);
    expect(finals(t.appended)).toEqual([]);
  });

  it('green checks still journal the merge once the queue merged the head', async () => {
    const t = setup('passed', [entry('merged', null)]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merged' });
    expect(t.dropped).toEqual([]);
  });

  it('green checks with a queued entry keep waiting', async () => {
    const t = setup('passed', [entry('ready', null)]);
    const result = await reconcileMergeEnqueue(t.ctx, t.record, t.gathered, t.decision, t.request);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ outcome: 'waiting', reason: 'merge-train' });
    expect(t.dropped).toEqual([]);
  });
});

describe('performMergeEnqueue on red checks (CB25)', () => {
  it('never enqueues a head whose CI is red at the PR head; journals the checks drop', async () => {
    const appended: { kind: string }[] = [];
    const enqueued: string[] = [];
    const ctx = {
      deps: {
        enqueueMerge: { enqueue: async (c: { entryId: string }) => { enqueued.push(c.entryId); return { outcome: 'created' }; } },
        mergeQueue: { listMergeEntries: async () => [] },
        forgeRepository: { owner: 'fleet', repo: 'v2' },
        newUlid: () => '01JB00000000000000000000ZZ',
        runJournal: {
          append: async (e: { kind: string }) => { appended.push(e); return { outcome: 'appended', entry: e }; },
          listForRun: async () => [],
          listForKey: async () => [],
        },
      },
    } as unknown as AdvanceStepContext;
    const keyResult = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
    const key = keyResult.ok ? keyResult.key : '';
    const gathered = {
      facts: { ci: 'failed', state: 'merging', pr: { headSha: HEAD_SHA } },
      deadlineUnknown: false,
      latestAttempt: { artifacts: { headCommit: HEAD_SHA } },
      attemptRecords: [],
    } as unknown as GatheredLaneRunFacts;
    const record = { runId: RUN_ID, prNumber: 7, tier: 2, round: 0 } as unknown as LaneRunRecord;
    const decision = { kind: 'act', step: 'merge-enqueue', key, round: 0, seatIndex: 0, head12: HEAD12, retry: null } as const;
    const result = await performMergeEnqueue(ctx, record, gathered, decision, { runId: RUN_ID, nowIso: '2026-12-15T12:00:00.000Z' } as AdvanceLaneRunRequest);
    expect(result).toMatchObject({ outcome: 'acted', reasonCode: 'merge-dropped', detail: 'checks' });
    expect(enqueued).toEqual([]);
    expect(appended.map((e) => e.kind)).toEqual(['intent', 'result']);
  });
});

describe('merge-enqueue and the base branch of the pull request', () => {
  const setup = (baseRef: unknown, baseBranch?: string, readable = true) => {
    const journal: Record<string, unknown>[] = [];
    const enqueued: string[] = [];
    const ctx = {
      deps: {
        enqueueMerge: { enqueue: async (c: { entryId: string }) => { enqueued.push(c.entryId); return { outcome: 'created' }; } },
        mergeQueue: { listMergeEntries: async () => [] },
        forgeRepository: { owner: 'fleet', repo: 'v2' },
        newUlid: () => '01JB00000000000000000000ZZ',
        runJournal: {
          append: async (e: Record<string, unknown>) => { journal.push(e); return { outcome: 'appended', entry: e }; },
          listForRun: async () => journal,
          listForKey: async (key: string) => journal.filter((e) => e.key === key),
        },
      },
    } as unknown as AdvanceStepContext;
    const keyResult = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
    const key = keyResult.ok ? keyResult.key : '';
    const pr = readable ? { state: 'open', head12: HEAD12, headSha: HEAD_SHA, baseRef } : null;
    const gathered = {
      facts: { head12: HEAD12, ci: 'passed', state: 'merging', stopMode: null, halted: false, pr },
      deadlineUnknown: false,
      latestAttempt: { artifacts: { headCommit: HEAD_SHA } },
      attemptRecords: [],
    } as unknown as GatheredLaneRunFacts;
    const record = { runId: RUN_ID, prNumber: 7, tier: 2, round: 0, ...(baseBranch === undefined ? {} : { baseBranch }) } as unknown as LaneRunRecord;
    const request = { runId: RUN_ID, nowIso: '2026-12-15T12:00:00.000Z' } as AdvanceLaneRunRequest;
    const act = () => performMergeEnqueue(ctx, record, gathered, { kind: 'act', step: 'merge-enqueue', key, round: 0, seatIndex: 0, head12: HEAD12, retry: null }, request);
    const reconcile = () => {
      // The run stopped between its intent and the enqueue: the queue holds no entry.
      journal.push({ kind: 'intent', key, mintedId: '01JB00000000000000000000AA', recordedAtIso: '2026-12-15T11:59:00.000Z' });
      return reconcileMergeEnqueue(ctx, record, gathered, { kind: 'reconcile', step: 'merge-enqueue', key }, request);
    };
    return { steps: { act, reconcile }, journal, enqueued };
  };
  const STEPS = ['act', 'reconcile'] as const;

  it.each(STEPS)('%s refuses a pull request on another base and enqueues nothing', async (step) => {
    for (const [baseRef, baseBranch] of [['chain/example', undefined], ['main', 'chain/example'], ['chain/other', 'chain/example']] as const) {
      const t = setup(baseRef, baseBranch);
      expect(await t.steps[step](), baseRef).toMatchObject({
        outcome: 'acted', result: 'refused', reasonCode: 'merge-enqueue-refused', detail: 'other-base',
      });
      expect(t.enqueued).toEqual([]);
      expect(t.journal.map((e) => e.kind)).toEqual(['intent', 'result']);
    }
  });

  it.each(STEPS)('%s is ambiguous on a pull request that names no base and enqueues nothing', async (step) => {
    for (const baseRef of ['', undefined, null, 7]) {
      const t = setup(baseRef);
      expect(await t.steps[step]()).toMatchObject({ outcome: 'acted', result: 'ambiguous', reasonCode: 'forge-ambiguous' });
      expect(t.enqueued).toEqual([]);
    }
  });

  it.each(STEPS)('%s waits without a result while the pull request cannot be read', async (step) => {
    const t = setup('main', undefined, false);
    expect(await t.steps[step]()).toMatchObject({ outcome: 'waiting', reason: 'merge-train' });
    expect(t.enqueued).toEqual([]);
    expect(t.journal.map((e) => e.kind)).toEqual(['intent']);
  });

  it.each(STEPS)('%s enqueues a pull request on the base of the run', async (step) => {
    for (const [baseRef, baseBranch] of [['main', undefined], ['main', 'main'], ['chain/example', 'chain/example']] as const) {
      const t = setup(baseRef, baseBranch);
      expect(await t.steps[step](), baseRef).toMatchObject({ outcome: 'waiting', reason: 'merge-train' });
      expect(t.enqueued).toHaveLength(1);
      expect(t.journal.map((e) => e.kind)).toEqual(['intent']);
    }
  });
});

// The queue returns entries of the run's pull request under both names of the renamed repository
// (#3199). The chooser decides which entry counts: the run's own name always wins, an
// other-name entry is never followed or written beside, and a force stop counts own names only.
const CURRENT = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const EARLIER = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const OTHER_MINTED = '01JB00000000000000000000AA';
const WAITING = { outcome: 'waiting', reason: 'merge-train' };

/** A chooser view of one queue entry of the run's pull request at the run's head. */
function view(fields: Partial<QueueEntryView> = {}): QueueEntryView {
  return {
    entryId: 'OTHER0000000000000000000001',
    state: 'queued',
    reason: null,
    supersedes: null,
    headOid: HEAD_SHA,
    runId: RUN_ID,
    underRunName: true,
    ...fields,
  };
}

describe('chooseRunEntry, the entry the hand-off counts', () => {
  const choose = (views: readonly QueueEntryView[], ownNameOnly = false): MergeEntryChoice =>
    chooseRunEntry(views, OTHER_MINTED, HEAD_SHA, RUN_ID, ownNameOnly);

  it('the own minted entry wins over a live other-name entry', () => {
    const own = view({ entryId: OTHER_MINTED });
    expect(choose([view({ underRunName: false, entryId: OTHER_MINTED }), own])).toEqual({ kind: 'own', tip: own });
  });

  it('a live own-name entry wins over a merged other-name entry', () => {
    const own = view({ entryId: 'OWNLIVE00000000000000000001' });
    const other = view({ underRunName: false, state: 'merged' });
    expect(choose([other, own])).toEqual({ kind: 'own', tip: own });
  });

  it('a merged other-name entry beats a live one', () => {
    const merged = view({ underRunName: false, entryId: 'A', state: 'merged' });
    const live = view({ underRunName: false, entryId: 'B' });
    expect(choose([live, merged])).toEqual({ kind: 'other-merged' });
  });

  it.each(['dropped', 'superseded'] as const)('terminal other-name entries alone leave the choice none: %s', (state) => {
    expect(choose([view({ underRunName: false, entryId: 'A', state })])).toEqual({ kind: 'none' });
  });

  it('an own-name chain never follows a successor under the other name', () => {
    const own = view({ entryId: OTHER_MINTED, state: 'superseded' });
    const successor = view({ underRunName: false, entryId: 'S', supersedes: OTHER_MINTED, state: 'merged' });
    expect(choose([own, successor])).toEqual({ kind: 'own', tip: own });
  });

  it('an other-name entry is other even when it carries the minted id or the run id', () => {
    expect(choose([view({ underRunName: false, entryId: OTHER_MINTED, runId: RUN_ID })])).toEqual({ kind: 'other-live' });
  });

  it('an other-name entry at another head never counts', () => {
    expect(choose([view({ underRunName: false, headOid: 'f'.repeat(40) })])).toEqual({ kind: 'none' });
  });

  it('under ownNameOnly an other-name entry reads as none, live or merged', () => {
    expect(choose([view({ underRunName: false, state: 'queued' })], true)).toEqual({ kind: 'none' });
    expect(choose([view({ underRunName: false, state: 'merged' })], true)).toEqual({ kind: 'none' });
  });

  it('under ownNameOnly an own entry still counts', () => {
    const own = view({ entryId: OTHER_MINTED });
    expect(choose([own], true)).toEqual({ kind: 'own', tip: own });
  });
});

/** One raw queue entry of the run's pull request at the run's head, under the given name. */
function namedEntry(repository: { readonly owner: string; readonly repo: string }, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repository,
    pullRequest: 7,
    entryId: 'OTHER0000000000000000000001',
    state: 'queued',
    reason: null,
    supersedes: null,
    headOid: HEAD_SHA,
    runId: null,
    ...fields,
  };
}

interface OtherNameHarness {
  readonly key: string;
  readonly run: (kind: 'act' | 'reconcile', facts?: Record<string, unknown>) => Promise<unknown>;
  readonly journal: Record<string, unknown>[];
  readonly enqueued: string[];
  readonly dropped: string[];
}

interface OtherNameHarnessOptions {
  readonly list?: () => unknown;
  readonly repository?: { readonly owner: string; readonly repo: string };
}

/** A `merging` run of PR 7 under the current name, whose queue is a plain fake over the given entries. */
function otherNameHarness(
  entries: readonly unknown[],
  options: OtherNameHarnessOptions = {},
): OtherNameHarness {
  const journal: Record<string, unknown>[] = [];
  const enqueued: string[] = [];
  const dropped: string[] = [];
  const listAnswer = options.list ?? (() => entries);
  const keyResult = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
  const key = keyResult.ok ? keyResult.key : '';
  const ctx = {
    deps: {
      enqueueMerge: { enqueue: async (c: { entryId: string }) => { enqueued.push(c.entryId); return { outcome: 'created' }; } },
      mergeQueue: {
        listMergeEntries: async () => listAnswer(),
        dropMergeEntry: async (c: { entryId: string }) => { dropped.push(c.entryId); return { outcome: 'dropped' }; },
      },
      forgeRepository: options.repository ?? CURRENT,
      newUlid: () => '01JB00000000000000000000ZZ',
      runRepo: { save: async (record: unknown) => ({ outcome: 'saved', record }) },
      runJournal: {
        append: async (e: Record<string, unknown>) => { journal.push(e); return { outcome: 'appended', entry: e }; },
        listForRun: async () => journal,
        listForKey: async (k: string) => journal.filter((e) => e.kind === 'intent' && e.key === k),
      },
    },
  } as unknown as AdvanceStepContext;
  const record = { runId: RUN_ID, prNumber: 7, tier: 2, round: 0 } as unknown as LaneRunRecord;
  const request = { runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, nowIso: '2026-12-15T12:00:00.000Z' } as AdvanceLaneRunRequest;
  const gatheredBase = { head12: HEAD12, ci: 'passed', state: 'merging', stopMode: null, halted: false, pr: { state: 'open', headSha: HEAD_SHA, baseRef: 'main' } };
  const gatheredFor = (facts: Record<string, unknown>) => ({
    facts: { ...gatheredBase, ...facts },
    deadlineUnknown: false,
    latestAttempt: { artifacts: { headCommit: HEAD_SHA } },
    attemptRecords: [],
  } as unknown as GatheredLaneRunFacts);
  const run = (kind: 'act' | 'reconcile', facts: Record<string, unknown> = {}) => {
    // The reconcile settles an open intent: the crash between the intent and the enqueue.
    if (kind === 'reconcile' && !journal.some((e) => e.kind === 'intent' && e.key === key)) {
      journal.push({ kind: 'intent', key, mintedId: OTHER_MINTED, recordedAtIso: '2026-12-15T11:59:00.000Z' });
    }
    return kind === 'act'
      ? performMergeEnqueue(
          ctx, record, gatheredFor(facts),
          { kind: 'act', step: 'merge-enqueue', key, round: 0, seatIndex: 0, head12: HEAD12, retry: null },
          request,
        )
      : reconcileMergeEnqueue(
          ctx, record, gatheredFor(facts),
          { kind: 'reconcile', step: 'merge-enqueue', key },
          request,
        );
  };
  return { key, run, journal, enqueued, dropped };
}

describe('merge-enqueue beside an entry under the other name of the repository', () => {
  const PARKED = { outcome: 'parked', reason: 'ambiguous', qualifier: 'merge-enqueue' };

  it.each(['queued', 'merging', 'parked'] as const)('the first enqueue parks visibly while the other-name entry is %s and writes nothing beside it', async (state) => {
    const t = otherNameHarness([namedEntry(EARLIER, { state, reason: state === 'parked' ? 'veto-hold' : null })]);
    expect(await t.run('act')).toEqual(PARKED);
    expect(t.enqueued).toEqual([]);
    expect(t.dropped).toEqual([]);
    expect(t.journal.filter((e) => e.kind === 'intent' && e.key === t.key)).toHaveLength(1);
    expect(t.journal.filter((e) => e.kind === 'result' && e.key === t.key)).toEqual([]);
  });

  it('the first enqueue ends the run merged when the other-name entry is merged, and enqueues nothing', async () => {
    const t = otherNameHarness([namedEntry(EARLIER, { state: 'merged' })]);
    expect(await t.run('act')).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'merged' });
    expect(t.enqueued).toEqual([]);
  });

  it.each(['dropped', 'superseded'] as const)('the first enqueue enqueues once under its own name once the other-name entry is %s', async (state) => {
    const t = otherNameHarness([namedEntry(EARLIER, { state })]);
    expect(await t.run('act')).toEqual(WAITING);
    expect(t.enqueued).toEqual(['01JB00000000000000000000ZZ']);
  });

  it('the first enqueue enqueues once as today when a live own-name entry sits beside a live other-name one', async () => {
    const t = otherNameHarness([
      namedEntry(CURRENT, { entryId: 'OWNLIVE00000000000000000001', runId: RUN_ID }),
      namedEntry(EARLIER, { entryId: 'OTHER0000000000000000000002' }),
    ]);
    expect(await t.run('act')).toEqual(WAITING);
    expect(t.enqueued).toEqual(['01JB00000000000000000000ZZ']);
  });

  it.each(['queued', 'merging', 'parked'] as const)('the reconcile parks visibly while the other-name entry is %s and writes nothing beside it', async (state) => {
    const t = otherNameHarness([namedEntry(EARLIER, { state, reason: state === 'parked' ? 'veto-hold' : null })]);
    expect(await t.run('reconcile')).toEqual(PARKED);
    expect(t.enqueued).toEqual([]);
    expect(t.dropped).toEqual([]);
    expect(t.journal.filter((e) => e.kind === 'result')).toEqual([]);
  });

  it('the reconcile of an already parked run waits beside a live other-name entry', async () => {
    const t = otherNameHarness([namedEntry(EARLIER, { state: 'queued' })]);
    expect(await t.run('reconcile', { state: 'parked' })).toEqual(WAITING);
    expect(t.enqueued).toEqual([]);
    expect(t.journal.filter((e) => e.kind === 'result')).toEqual([]);
  });

  it('red checks journal the run\'s own checks drop without touching the other-name entry', async () => {
    const t = otherNameHarness([namedEntry(EARLIER, { state: 'queued' })]);
    expect(await t.run('reconcile', { ci: 'failed' })).toMatchObject({ outcome: 'acted', reasonCode: 'merge-dropped', detail: 'checks' });
    expect(t.dropped).toEqual([]);
    expect(t.enqueued).toEqual([]);
  });

  it('the reconcile ends the run merged when the other-name entry is merged', async () => {
    const t = otherNameHarness([namedEntry(EARLIER, { state: 'merged' })]);
    expect(await t.run('reconcile')).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'merged' });
    expect(t.enqueued).toEqual([]);
    expect(t.dropped).toEqual([]);
  });

  it.each(['dropped', 'superseded'] as const)('the reconcile enqueues once under its own name once the other-name entry is %s', async (state) => {
    const t = otherNameHarness([namedEntry(EARLIER, { state })]);
    expect(await t.run('reconcile')).toEqual(WAITING);
    expect(t.enqueued).toEqual([OTHER_MINTED]);
  });
});

// The queue list is serialized input from another repository: rows arrive as decoded JSON-shaped
// values. Malformed rows are skipped, unknown keys are ignored, reserved keys are never treated
// as fields of another row or another repository, and a non-array answer is a wait.
describe('merge-enqueue reads its queue list as serialized input', () => {
  const PARKED = { outcome: 'parked', reason: 'ambiguous', qualifier: 'merge-enqueue' };
  const throwingState = (): Record<string, unknown> =>
    Object.defineProperty(namedEntry(CURRENT), 'state', {
      get: () => {
        throw new Error('trap');
      },
    });
  const throwingRepository = (): Record<string, unknown> =>
    Object.defineProperty(namedEntry(CURRENT), 'repository', {
      get: () => {
        throw new Error('trap');
      },
    });
  const reservedOnlyRow = JSON.parse(
    `{"__proto__":${JSON.stringify(namedEntry(CURRENT, { entryId: OTHER_MINTED, state: 'merged', runId: RUN_ID }))},"constructor":1,"prototype":2}`,
  ) as unknown;
  const MALFORMED_ROWS: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['a number', 7],
    ['a string', 'row'],
    ['an array', []],
    ['an empty object', {}],
    ['a repository of the wrong type', { repository: 5 }],
    ['a missing repository', { pullRequest: 7, entryId: 'A', state: 'queued', reason: null, supersedes: null, headOid: HEAD_SHA, runId: null }],
    ['a missing pull request', { repository: CURRENT, entryId: 'A', state: 'queued', reason: null, supersedes: null, headOid: HEAD_SHA, runId: null }],
    ['a string pull request number', namedEntry(CURRENT, { pullRequest: '7' })],
    ['a numeric entry id', namedEntry(CURRENT, { entryId: 5 })],
    ['a numeric state', namedEntry(CURRENT, { state: 5 })],
    ['a numeric head', namedEntry(CURRENT, { headOid: 5 })],
    ['a numeric reason', namedEntry(CURRENT, { reason: 5 })],
    ['a numeric supersedes', namedEntry(CURRENT, { supersedes: 5 })],
    ['a numeric run id', namedEntry(CURRENT, { runId: 5 })],
    ['a row whose state getter throws', throwingState()],
    ['a row whose repository getter throws', throwingRepository()],
    ['a row with only reserved keys', reservedOnlyRow],
  ];

  it.each(MALFORMED_ROWS)('skips the malformed row %s in the first enqueue and in the reconcile', async (_name, malformed) => {
    const act = otherNameHarness([malformed]);
    expect(await act.run('act')).toEqual(WAITING);
    expect(act.enqueued).toEqual(['01JB00000000000000000000ZZ']);
    expect(act.dropped).toEqual([]);
    expect(act.journal.filter((e) => e.kind === 'result')).toEqual([]);
    const reconcile = otherNameHarness([malformed]);
    expect(await reconcile.run('reconcile')).toEqual(WAITING);
    expect(reconcile.enqueued).toEqual([OTHER_MINTED]);
    expect(reconcile.dropped).toEqual([]);
    expect(reconcile.journal.filter((e) => e.kind === 'result')).toEqual([]);
  });

  it('still reads a valid other-name row beside malformed rows', async () => {
    const rows = [...MALFORMED_ROWS.map(([, row]) => row), namedEntry(EARLIER, { state: 'queued' })];
    const act = otherNameHarness(rows);
    expect(await act.run('act')).toEqual(PARKED);
    expect(act.enqueued).toEqual([]);
    const reconcile = otherNameHarness(rows);
    expect(await reconcile.run('reconcile')).toEqual(PARKED);
    expect(reconcile.enqueued).toEqual([]);
  });

  it('waits under a force stop on a malformed row that does not read as foreign', async () => {
    const t = otherNameHarness([namedEntry(CURRENT, { entryId: 5 })]);
    expect(await t.run('reconcile', { stopMode: 'force' })).toEqual(WAITING);
    expect(t.dropped).toEqual([]);
    expect(t.journal.filter((e) => e.kind === 'result')).toEqual([]);
  });

  it('skips under a force stop a malformed row that reads as another pull request', async () => {
    const foreign = namedEntry(CURRENT, { pullRequest: 9, entryId: 5 });
    const t = otherNameHarness([foreign]);
    expect(await t.run('reconcile', { stopMode: 'force' })).toMatchObject({
      outcome: 'acted', result: 'overtaken', reasonCode: 'merge-overtaken',
    });
    expect(t.dropped).toEqual([]);
  });

  it('ignores unknown keys on a row and on its repository', async () => {
    const row = namedEntry(EARLIER, {
      state: 'queued',
      extra: { nested: true },
      metadata: 'unknown',
      repository: { ...EARLIER, extra: 'ignored', url: 'https://example.invalid' },
    });
    const act = otherNameHarness([row]);
    expect(await act.run('act')).toEqual(PARKED);
    expect(act.enqueued).toEqual([]);
    const reconcile = otherNameHarness([row]);
    expect(await reconcile.run('reconcile')).toEqual(PARKED);
    expect(reconcile.enqueued).toEqual([]);
  });

  it('ignores unknown keys when the own minted entry decides', async () => {
    const own = namedEntry(CURRENT, {
      entryId: OTHER_MINTED,
      state: 'merged',
      runId: RUN_ID,
      extra: 'ignored',
      repository: { ...CURRENT, extra: 'ignored' },
    });
    const t = otherNameHarness([own]);
    expect(await t.run('reconcile')).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'merged' });
    expect(t.enqueued).toEqual([]);
  });

  it('matches reserved repository names only by exact equality', async () => {
    const reserved = { owner: '__proto__', repo: 'x' };
    const merged = { entryId: OTHER_MINTED, state: 'merged', runId: RUN_ID };
    const same = otherNameHarness([namedEntry(reserved, merged)], { repository: reserved });
    expect(await same.run('reconcile')).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'merged' });
    expect(same.enqueued).toEqual([]);
    for (const otherRepository of [
      { owner: 'constructor', repo: 'x' },
      { owner: '__proto__', repo: 'y' },
      { owner: 'prototype', repo: 'x' },
    ]) {
      const other = otherNameHarness([namedEntry(otherRepository, merged)], { repository: reserved });
      expect(await other.run('reconcile'), `${otherRepository.owner}/${otherRepository.repo}`).toEqual(WAITING);
      expect(other.enqueued).toEqual([OTHER_MINTED]);
    }
  });

  const NON_ARRAY_ANSWERS: ReadonlyArray<readonly [string, () => unknown]> = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['a number', () => 3],
    ['a string', () => '[]'],
    ['a plain object', () => ({})],
    ['an object with length', () => ({ length: 0 })],
    ['an array-like with an index', () => ({ 0: namedEntry(EARLIER), length: 1 })],
    ['an array-like with an enormous length', () => ({ length: 2 ** 40, 0: namedEntry(CURRENT) })],
    ['a throwing call', () => { throw new Error('queue unavailable'); }],
  ];

  it.each(NON_ARRAY_ANSWERS)('waits on the non-array list answer %s in the first enqueue and in the reconcile', async (_name, answer) => {
    const act = otherNameHarness([], { list: answer });
    expect(await act.run('act')).toEqual(WAITING);
    expect(act.enqueued).toEqual([]);
    expect(act.dropped).toEqual([]);
    expect(act.journal.filter((e) => e.kind === 'intent' && e.key === act.key)).toHaveLength(1);
    expect(act.journal.filter((e) => e.kind === 'result')).toEqual([]);
    const reconcile = otherNameHarness([], { list: answer });
    expect(await reconcile.run('reconcile')).toEqual(WAITING);
    expect(reconcile.enqueued).toEqual([]);
    expect(reconcile.dropped).toEqual([]);
    expect(reconcile.journal.filter((e) => e.kind === 'result')).toEqual([]);
  });
});

// The first enqueue reads the queue once before it enqueues. That listing is bounded by the
// queue's own capacity: a longer listing is refused in O(1), before any row is read and any
// matching row is copied into a view, so a huge queue cannot exhaust the conductor before
// the enqueue. The bound is the queue's capacity, not a smaller limit: a listing of exactly
// that size is still read whole.
describe('the first enqueue bounds the queue listing it reads', () => {
  const droppedOtherNameRows = (count: number): readonly unknown[] =>
    Array.from({ length: count }, (_value, index) => namedEntry(EARLIER, { entryId: `E${index}`, state: 'dropped' }));

  it('waits without enqueuing when the listing is longer than the queue cap', async () => {
    const t = otherNameHarness([], { list: () => droppedOtherNameRows(MERGE_QUEUE_ORDER_CAP + 1) });
    expect(await t.run('act')).toEqual(WAITING);
    expect(t.enqueued).toEqual([]);
    expect(t.dropped).toEqual([]);
    expect(t.journal.filter((e) => e.kind === 'intent' && e.key === t.key)).toHaveLength(1);
    expect(t.journal.filter((e) => e.kind === 'result')).toEqual([]);
  });

  it('reads a listing of exactly the queue cap and enqueues once under its own name', async () => {
    const t = otherNameHarness([], { list: () => droppedOtherNameRows(MERGE_QUEUE_ORDER_CAP) });
    expect(await t.run('act')).toEqual(WAITING);
    expect(t.enqueued).toEqual(['01JB00000000000000000000ZZ']);
    expect(t.dropped).toEqual([]);
  });

  it('refuses an enormous listing before it enumerates a key or reads a row', async () => {
    const touched: string[] = [];
    const enormous = new Proxy(new Array(2 ** 32 - 1), {
      ownKeys: (target) => {
        touched.push('ownKeys');
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor: (target, key) => {
        touched.push(`descriptor:${String(key)}`);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      get: (target, key) => {
        // The promise the listing is returned in reads `then` on it; that is not a read of a row.
        if (key !== 'then') {
          touched.push(`get:${String(key)}`);
        }
        return Reflect.get(target, key);
      },
    });
    const t = otherNameHarness([], { list: () => enormous });
    expect(await t.run('act')).toEqual(WAITING);
    expect(t.enqueued).toEqual([]);
    // Only the length descriptor was read: no key was enumerated and no row was touched.
    expect(touched).toEqual(['descriptor:length']);
  });
});
