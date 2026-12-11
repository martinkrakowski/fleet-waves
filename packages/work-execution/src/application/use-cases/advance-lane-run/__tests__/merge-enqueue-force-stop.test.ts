/**
 * The merge-enqueue reconcile under a force stop: a live queue entry is dropped
 * before the intent closes, and an absent one is never enqueued. In-memory fakes only.
 */

import { describe, expect, it } from 'vitest';

import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { reconcileMergeEnqueue } from '../merge-enqueue.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../step-context.js';

const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = 'a'.repeat(40);
const RUN_ID = 'run-01JB0000000000000000000000';
const KEY = `${RUN_ID}/r0/merge-enqueue@${HEAD.slice(0, 12)}`;
const MINTED = '01JB000000000000000000000A';

function queueEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entryId: MINTED,
    repository: { owner: 'acme', repo: 'app' },
    pullRequest: 7,
    state: 'queued',
    reason: null,
    supersedes: null,
    headOid: HEAD,
    runId: RUN_ID,
    ...overrides,
  };
}

interface Scenario {
  readonly list?: () => unknown;
  /** Absent → `dropMergeEntry` is not wired. */
  readonly drop?: () => unknown;
  readonly halted?: boolean;
}

async function reconcile(scenario: Scenario) {
  const drops: unknown[] = [];
  const enqueues: unknown[] = [];
  const results: { readonly outcome?: unknown; readonly reasonCode?: unknown }[] = [];
  let ulid = 0;
  const drop = scenario.drop;
  const ctx = {
    deps: {
      mergeQueue: {
        listMergeEntries: async () => (scenario.list ?? (() => [queueEntry()]))(),
        ...(drop === undefined
          ? {}
          : {
              dropMergeEntry: async (command: unknown) => {
                drops.push(command);
                return drop();
              },
            }),
      },
      enqueueMerge: {
        enqueue: async (command: unknown) => {
          enqueues.push(command);
          return { outcome: 'enqueued' };
        },
      },
      forgeRepository: { owner: 'acme', repo: 'app' },
      newUlid: () => '01JB' + String((ulid += 1)).padStart(22, '0'),
      runJournal: {
        append: async (entry: { outcome?: unknown; reasonCode?: unknown }) => {
          results.push(entry);
          return { outcome: 'appended', entry };
        },
        listForKey: async () => [{ kind: 'intent', mintedId: MINTED }],
      },
    },
  } as unknown as AdvanceStepContext;
  const record = { runId: RUN_ID, prNumber: 7, round: 0, tier: 2, revision: 1 } as unknown as LaneRunRecord;
  const gathered = {
    facts: { head12: HEAD.slice(0, 12), stopMode: 'force', halted: scenario.halted ?? false },
    latestAttempt: { artifacts: { headCommit: HEAD } },
  } as unknown as GatheredLaneRunFacts;
  const request = { runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: NOW };
  const outcome = await reconcileMergeEnqueue(
    ctx,
    record,
    gathered,
    { kind: 'reconcile', step: 'merge-enqueue', key: KEY },
    request,
  );
  return { outcome, drops, enqueues, results };
}

const WAITING = { outcome: 'waiting', reason: 'merge-train' };
const dropped = () => ({ outcome: 'dropped' });

function closed(result: string, reasonCode: string) {
  return { outcome: 'acted', step: 'merge-enqueue', key: KEY, result, reasonCode };
}

describe('reconcileMergeEnqueue under a force stop', () => {
  it.each(['queued', 'ready', 'updating', 'awaiting-checks', 'verifying', 'vetoing'])(
    'drops the live %s entry and closes the intent as overtaken',
    async (state) => {
      const run = await reconcile({ list: () => [queueEntry({ state })], drop: dropped });
      expect(run.outcome).toMatchObject(closed('overtaken', 'merge-overtaken'));
      expect(run.drops).toEqual([{ entryId: MINTED, deadlineIso: '2026-10-27T10:01:00.000Z' }]);
      expect(run.results).toHaveLength(1);
    },
  );

  it('drops a veto-hold entry instead of journalling merge-held', async () => {
    const run = await reconcile({ list: () => [queueEntry({ state: 'parked', reason: 'veto-hold' })], drop: dropped });
    expect(run.outcome).toMatchObject(closed('overtaken', 'merge-overtaken'));
    expect(run.drops).toHaveLength(1);
  });

  it('drops the successor at the tip, not the superseded entry', async () => {
    const successor = '01JB000000000000000000000B';
    const run = await reconcile({
      list: () => [queueEntry({ state: 'superseded' }), queueEntry({ entryId: successor, supersedes: MINTED })],
      drop: dropped,
    });
    expect(run.drops).toMatchObject([{ entryId: successor }]);
  });

  it.each([
    ['an empty queue', []],
    ['a superseded tip', [queueEntry({ state: 'superseded' })]],
  ])('closes as overtaken without enqueueing or dropping: %s', async (_name, entries) => {
    const run = await reconcile({ list: () => entries, drop: dropped });
    expect(run.outcome).toMatchObject(closed('overtaken', 'merge-overtaken'));
    expect(run.enqueues).toEqual([]);
    expect(run.drops).toEqual([]);
  });

  it.each([
    ['merged', 'merged'],
    ['dropped', 'merge-dropped'],
  ])('journals a %s tip as %s without a drop call', async (state, reasonCode) => {
    const run = await reconcile({ list: () => [queueEntry({ state })], drop: dropped });
    expect(run.outcome).toMatchObject(closed('completed', reasonCode));
    expect(run.drops).toEqual([]);
  });

  it('waits without a drop call on a merging tip', async () => {
    const run = await reconcile({ list: () => [queueEntry({ state: 'merging' })], drop: dropped });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toEqual([]);
    expect(run.results).toEqual([]);
  });

  it.each(['queued', 'parked'])('waits merge-train when dropMergeEntry is unwired on force stop: %s', async (state) => {
    const run = await reconcile({ list: () => [queueEntry({ state, reason: state === 'parked' ? 'veto-hold' : null })] });
    expect(run.outcome).toEqual(WAITING);
    expect(run.results).toEqual([]);
  });

  it('waits merge-train when dropMergeEntry refuses', async () => {
    const run = await reconcile({ drop: () => ({ outcome: 'refused', reason: 'halted' }) });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toHaveLength(1);
    expect(run.results).toEqual([]);
  });

  it('waits merge-train when dropMergeEntry throws', async () => {
    const run = await reconcile({
      drop: () => {
        throw new Error('queue unavailable');
      },
    });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toHaveLength(1);
    expect(run.results).toEqual([]);
  });

  it('returns merge-train wait when listMergeEntries throws', async () => {
    const run = await reconcile({
      list: () => {
        throw new Error('queue unavailable');
      },
      drop: dropped,
    });
    expect(run.outcome).toEqual(WAITING);
    expect(run.results).toEqual([]);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 3],
    ['an array-like with an enormous length', { length: 2 ** 40, 0: queueEntry() }],
  ])('returns merge-train wait when listMergeEntries returns non-array: %s', async (_name, answer) => {
    const run = await reconcile({ list: () => answer, drop: dropped });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toEqual([]);
    expect(run.results).toEqual([]);
  });

  const sparse = new Array<unknown>(3);
  sparse[2] = queueEntry();

  it.each([
    ['null element', [null]],
    ['undefined element', [undefined]],
    ['array hole', sparse],
    ['a non-iterable repository', [queueEntry({ repository: 5 })]],
    ['a number for the head', [queueEntry({ headOid: 7 })]],
    ['a string for the pull request number', [queueEntry({ pullRequest: '7' })]],
    ['only prototype-polluting keys', [JSON.parse(`{"__proto__":${JSON.stringify(queueEntry())},"constructor":1,"prototype":2}`)]],
    [
      'a Proxy with a throwing trap',
      [
        new Proxy(queueEntry(), {
          get: () => {
            throw new Error('trap');
          },
        }),
      ],
    ],
  ])('waits without a drop or an enqueue on a malformed queue entry: %s', async (_name, entries) => {
    const run = await reconcile({ list: () => entries, drop: dropped });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toEqual([]);
    expect(run.enqueues).toEqual([]);
    expect(run.results).toEqual([]);
  });

  it('returns merge-train wait when queue entry getter throws', async () => {
    const entry = Object.defineProperty(queueEntry(), 'state', {
      get: () => {
        throw new Error('getter');
      },
    });
    const run = await reconcile({ list: () => [entry], drop: dropped });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toEqual([]);
    expect(run.results).toEqual([]);
  });

  it('skips many entries of other repositories and pull requests and drops only the run entry', async () => {
    const others = Array.from({ length: 5000 }, (_, index) =>
      index % 2 === 0
        ? queueEntry({ entryId: `other-${index}`, pullRequest: 8 })
        : queueEntry({ entryId: `other-${index}`, repository: { owner: 'acme', repo: 'other' } }),
    );
    const run = await reconcile({ list: () => [...others, queueEntry()], drop: dropped });
    expect(run.drops).toMatchObject([{ entryId: MINTED }]);
  });

  it('does not drop queue entry when halted during force stop', async () => {
    const run = await reconcile({ drop: dropped, halted: true });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toEqual([]);
    expect(run.results).toEqual([]);
  });
});
