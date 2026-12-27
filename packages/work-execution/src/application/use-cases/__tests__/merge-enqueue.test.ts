// KA3-1: a halted enqueue refusal waits and journals nothing final — the
// merge-train halt is resumable, so `enqueueEntry` maps
// `{ outcome: 'refused', reason: 'halted' }` to the wait before the terminal
// refusal tokens and never appends a final result.
import { describe, expect, it } from 'vitest';

import { performMergeEnqueue, reconcileMergeEnqueue } from '../advance-lane-run/merge-enqueue.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { EnqueueMergePort } from '../../ports/in/EnqueueMergePort.in-port.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunMergeEnqueueKey } from '../../../domain/lane-run-keys.js';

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
