/** Which run journals a close reads, and how long one journal may be. */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { RECEIPT_CARRY_MAX_PATHS } from '../../../domain/receipt-carry.js';
import { CloseWorkOrderUseCase } from '../CloseWorkOrderUseCase.use-case.js';
import type { CloseWorkOrderDependencies } from '../CloseWorkOrderUseCase.use-case.js';

const NOW = '2026-12-12T00:00:00.000Z';
const WO = 'wo-example-1';
const OWN = 'run-01JB000000000000000000000A';
const OTHER = 'run-01JB000000000000000000000B';
const SHA = 'c'.repeat(40);
const LONG = 400;
const MAX_ENTRIES = 10_000;

const workOrder = {
  id: WO, projectId: 'p1', taskId: 't1', laneId: 'lane-example',
  repository: 'github.com/example-owner/example-repo', baseCommit: 'a'.repeat(40),
  ownedPaths: ['packages/example'], policyRevision: 'pol-1', prerequisiteWorkOrderIds: [],
  state: 'approved', revision: 1, createdAtIso: '2026-12-10T00:00:00.000Z', updatedAtIso: NOW, risk: 'standard',
} as WorkOrderRecord;

const run = (runId: string, workOrderId: string, prNumber: number | null = null): LaneRunRecord =>
  ({ runId, workOrderId, attemptIds: [], prNumber }) as unknown as LaneRunRecord;

/** One entry with the fifteen fields a stored entry has. */
function entry(runId: string, index: number, state: string | null): Record<string, unknown> {
  return {
    version: 1, entryId: `entry-${index}`, kind: state === null ? 'intent' : 'conduct',
    key: state === null ? `key-${index}` : null, runId, recordedAtIso: NOW, mode: null, expectedRevision: null,
    mintedId: null, outcome: null, reasonCode: null, detail: null, grantId: null, state, schemaVersion: 1,
  };
}

/** A journal of `count` entries whose last one enters `state`. */
const journal = (runId: string, state: string, count = LONG): unknown[] =>
  Array.from({ length: count }, (_, index) => entry(runId, index, index === count - 1 ? state : null));

interface Options {
  readonly runs?: readonly LaneRunRecord[];
  readonly journals?: Readonly<Record<string, unknown>>;
  /** Without the grouped read the use case asks for one run at a time. */
  readonly single?: boolean;
  readonly isProxy?: CloseWorkOrderDependencies['isProxy'];
  readonly attempts?: readonly AttemptRecord[];
  readonly attemptJournal?: unknown;
  /** The stored state of the work order; `approved` unless another one is named. */
  readonly state?: WorkOrderRecord['state'];
}

function build(options: Options) {
  const asked: string[] = [];
  const saved: WorkOrderRecord[] = [];
  const read = (runId: string): unknown => {
    asked.push(runId);
    return options.journals?.[runId] ?? [];
  };
  const stored = options.state === undefined ? workOrder : { ...workOrder, state: options.state };
  const useCase = new CloseWorkOrderUseCase({
    workOrderRepo: {
      findWorkOrderById: async () => stored,
      saveWorkOrder: async (record) => { saved.push(record); },
      listWorkOrdersByProject: async () => [stored],
    },
    attemptRepo: { listAttemptsByWorkOrder: async () => options.attempts ?? [] },
    runRepo: { list: async () => options.runs ?? [] },
    runJournal: {
      listForRun: async (runId: string) => read(runId),
      ...(options.single === true ? {} : {
        listForRuns: async (runIds: readonly string[]) => new Map(runIds.map((runId) => [runId, read(runId)])),
      }),
    } as unknown as CloseWorkOrderDependencies['runJournal'],
    executionJournal: { listActiveReservations: async () => [] },
    attemptJournal: { listJournalEntriesForAttempt: async () => (options.attemptJournal ?? []) as never },
    forgeRead: {
      readPullRequest: async () => ({
        outcome: 'found',
        pullRequest: {
          number: 7, state: 'merged', mergeState: 'clean', headSha: 'd'.repeat(40), headRef: 'helper/example-fix',
          baseRef: 'main', isCrossRepository: false, headRepositoryOwner: 'example-owner',
          mergedAtIso: NOW, closedAtIso: NOW, mergeCommitSha: SHA,
        },
      }),
      readPullRequestChangedFiles: async () => ({ outcome: 'found', files: ['packages/example/a.ts'] }),
    } as unknown as CloseWorkOrderDependencies['forgeRead'],
    leaseGuard: async (work) => ({ refused: false, result: await work() }),
    recordRunStop: async () => true,
    recordCloseAudit: async () => true,
    now: () => NOW,
    isProxy: options.isProxy ?? types.isProxy,
  });
  return {
    asked,
    saved,
    stop: () => useCase.execute({ workOrderId: WO, state: 'stopped', nowIso: NOW }),
    merge: (extra: Record<string, unknown> = {}) => useCase.execute({
      workOrderId: WO, state: 'merged', nowIso: NOW, pullRequestNumber: 7, mergeCommitSha: SHA, ...extra,
    }),
  };
}

const UNREADABLE = { outcome: 'refused', reason: 'pr-unverifiable' };

/** The ids of the order's own runs, one per journal of the total. */
const ownRunId = (index: number): string => `${OWN.slice(0, -1)}${'ABCDE'[index]}`;

/** The order's own runs, one per journal, with the journal of each. */
function ownRuns(count: number, journalOf: (runId: string, index: number) => unknown[]): {
  readonly runs: readonly LaneRunRecord[];
  readonly journals: Record<string, unknown[]>;
} {
  const journals: Record<string, unknown[]> = {};
  const runs = Array.from({ length: count }, (_value, index) => {
    const runId = ownRunId(index);
    journals[runId] = journalOf(runId, index);
    return run(runId, WO);
  });
  return { runs, journals };
}

describe('the run journals a close reads', () => {
  it.each([false, true])('closes an order without runs beside a long and an unreadable journal of other runs (one read per run: %s)', async (single) => {
    const third = 'run-01JB000000000000000000000C';
    const h = build({
      single,
      runs: [run(OTHER, 'wo-other'), run(third, 'wo-other')],
      journals: { [OTHER]: journal(OTHER, 'implementing'), [third]: 'not a journal' },
    });
    expect(await h.stop()).toMatchObject({ outcome: 'closed', state: 'stopped' });
    expect(h.asked).toEqual([]);
  });

  it('closes an order whose own run has a long journal and is terminal', async () => {
    const h = build({ runs: [run(OWN, WO), run(OTHER, 'wo-other')], journals: { [OWN]: journal(OWN, 'stopped') } });
    expect(await h.stop()).toMatchObject({ outcome: 'closed', state: 'stopped' });
    expect(h.asked).toEqual([OWN]);
  });

  it('refuses an order whose own run has a long journal and is not terminal', async () => {
    const h = build({ runs: [run(OWN, WO)], journals: { [OWN]: journal(OWN, 'implementing') } });
    expect(await h.stop()).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal', runIds: [OWN] });
    expect(h.saved).toEqual([]);
  });

  it('refuses an order when the journal of its own run is unreadable', async () => {
    const holed = journal(OWN, 'stopped', 3);
    delete holed[1];
    class Rows extends Array<unknown> {}
    const bad: unknown[] = [
      'not a journal', holed, new Proxy([], {}), [new Proxy({}, {})], [{ state: 7 }], Rows.from(journal(OWN, 'stopped', 2)),
    ];
    for (const entries of bad) {
      const h = build({ runs: [run(OWN, WO)], journals: { [OWN]: entries } });
      expect(await h.stop()).toMatchObject(UNREADABLE);
      expect(h.saved).toEqual([]);
    }
  });
});

describe('the bounds of one journal', () => {
  it('reads a journal up to the entry limit and looks at no entry of a longer one', async () => {
    const shared = entry(OWN, 0, 'stopped');
    const seen: unknown[] = [];
    const isProxy = (value: unknown): boolean => {
      seen.push(value);
      return types.isProxy(value);
    };
    const closeWith = (length: number) => build({
      isProxy, runs: [run(OWN, WO)], journals: { [OWN]: new Array(length).fill(shared) },
    }).stop();
    expect(await closeWith(MAX_ENTRIES)).toMatchObject({ outcome: 'closed' });
    expect(seen).toContain(shared);
    seen.length = 0;
    expect(await closeWith(MAX_ENTRIES + 1)).toMatchObject(UNREADABLE);
    expect(seen).not.toContain(shared);
  });

  it('accepts one entry with a full carry and stops at the total of all entries', async () => {
    const carry = (paths: number) => ({ ...entry(OWN, 0, 'stopped'), carry: { paths: new Array(paths).fill('a') } });
    let looked = 0;
    const wide = carry(RECEIPT_CARRY_MAX_PATHS);
    const isProxy = (value: unknown): boolean => {
      looked += value === wide ? 1 : 0;
      return types.isProxy(value);
    };
    const closeWith = (entries: unknown[]) => build({ isProxy, runs: [run(OWN, WO)], journals: { [OWN]: entries } }).stop();
    expect(await closeWith([wide])).toMatchObject({ outcome: 'closed' });
    expect(await closeWith([carry(RECEIPT_CARRY_MAX_PATHS + 1)])).toMatchObject(UNREADABLE);
    looked = 0;
    expect(await closeWith(new Array(5000).fill(wide))).toMatchObject(UNREADABLE);
    // 320,000 values in total at a little over 5,000 per entry.
    expect(looked).toBeLessThan(70);
  });
});

describe('the total of all journals of one read', () => {
  /** The entries of a journal that hold a full carry: about 5,000 values each. */
  const wide = (runId: string): Record<string, unknown> => ({
    ...entry(runId, 0, 'stopped'),
    carry: { paths: new Array(RECEIPT_CARRY_MAX_PATHS).fill('a') },
  });
  /** The entries one journal of full entries may hold: 63 of them stay under its own limit. */
  const WIDE_ENTRIES = 63;
  const isWide = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && 'carry' in value;

  it('reads the journals of an order up to the total of all of them', async () => {
    const { runs, journals } = ownRuns(4, (runId) => new Array(MAX_ENTRIES).fill(entry(runId, 0, 'stopped')));
    const h = build({ runs, journals });
    expect(await h.stop()).toMatchObject({ outcome: 'closed', state: 'stopped' });
    expect(h.saved).toHaveLength(1);
  }, 60_000);

  it('refuses an order whose journals are together over the total', async () => {
    const seen: unknown[] = [];
    const isProxy = (value: unknown): boolean => {
      seen.push(value);
      return types.isProxy(value);
    };
    const { runs, journals } = ownRuns(5, (runId, index) =>
      new Array(index === 4 ? 1 : MAX_ENTRIES).fill(entry(runId, 0, 'stopped')));
    const h = build({ isProxy, runs, journals });
    expect(await h.stop()).toMatchObject(UNREADABLE);
    expect(h.saved).toEqual([]);
    // The four first journals are read; the fifth breaks the total, so no entry of it is looked at.
    expect(seen).toContain(journals[ownRunId(0)][0]);
    expect(seen).not.toContain(journals[ownRunId(4)][0]);

    // Without the grouped read, the journal that breaks the total is the last one asked for.
    const oneAtATime = build({
      single: true,
      ...ownRuns(6, (runId, index) => new Array(index === 4 ? 1 : MAX_ENTRIES).fill(entry(runId, 0, 'stopped'))),
    });
    expect(await oneAtATime.stop()).toMatchObject(UNREADABLE);
    expect(oneAtATime.asked).toEqual([0, 1, 2, 3, 4].map(ownRunId));

    // Four journals of full entries are within the total of values; a fifth one is not.
    expect(await build(ownRuns(4, (runId) => new Array(WIDE_ENTRIES).fill(wide(runId)))).stop())
      .toMatchObject({ outcome: 'closed', state: 'stopped' });
    let looked = 0;
    const counting = (value: unknown): boolean => {
      looked += isWide(value) ? 1 : 0;
      return types.isProxy(value);
    };
    const over = build({ isProxy: counting, ...ownRuns(5, (runId) => new Array(WIDE_ENTRIES).fill(wide(runId))) });
    expect(await over.stop()).toMatchObject(UNREADABLE);
    expect(over.saved).toEqual([]);
    // The fifth journal breaks the total of values, so it is not copied whole.
    expect(looked).toBeLessThan(5 * WIDE_ENTRIES);
  }, 120_000);

  it('keeps already-terminal without the lists when the journals are over the total', async () => {
    // The fifth journal breaks the total, so it is never read and its run never holds the order.
    const { runs, journals } = ownRuns(5, (runId, index) =>
      new Array(index === 4 ? 1 : MAX_ENTRIES).fill(entry(runId, 0, index === 4 ? 'implementing' : 'stopped')));
    const h = build({ runs, journals, state: 'merged' });
    expect(await h.stop()).toEqual({ outcome: 'refused', workOrderId: WO, reason: 'already-terminal' });
    expect(h.saved).toEqual([]);
  }, 60_000);

  it('refuses attempt journals that are together over the total', async () => {
    const entries = Array.from({ length: MAX_ENTRIES }, (_value, index) => ({
      id: `e-${index}`, attemptId: 'attempt-1', workOrderId: WO, action: 'forge', baseCommit: 'a'.repeat(40),
      recordedAtIso: NOW, status: 'completed', sessionId: null, detail: null,
      pullRequest: { repository: 'github.com/example-owner/example-repo', number: 7 },
    }));
    const attempts = (count: number) => Array.from({ length: count }, (_value, index) =>
      ({ id: `attempt-${index}`, state: 'ended' })) as unknown as readonly AttemptRecord[];
    expect(await build({ attempts: attempts(4), attemptJournal: entries }).merge())
      .toMatchObject({ outcome: 'closed' });
    const h = build({ attempts: attempts(5), attemptJournal: entries });
    expect(await h.merge()).toMatchObject(UNREADABLE);
    expect(h.saved).toEqual([]);
  }, 60_000);
});

describe('a pull-request close beside long journals', () => {
  const others = { runs: [run(OTHER, 'wo-other', 8)], journals: { [OTHER]: journal(OTHER, 'implementing') } };

  it.each([{}, { bindExternal: true }])('closes merged with %j', async (extra) => {
    const h = build(others);
    expect(await h.merge(extra)).toMatchObject({ outcome: 'closed', state: 'merged' });
    expect(h.asked).toEqual([]);
  });

  it.each([{}, { bindExternal: true }])('still refuses a number another run carries with %j', async (extra) => {
    const h = build({ runs: [run(OTHER, 'wo-other', 7)] });
    expect(await h.merge(extra)).toMatchObject({ outcome: 'refused', reason: 'pr-not-bound' });
  });

  it.each([{}, { bindExternal: true }])('still refuses a live own run with %j', async (extra) => {
    const h = build({ runs: [run(OWN, WO, 7)], journals: { [OWN]: journal(OWN, 'implementing') } });
    expect(await h.merge(extra)).toMatchObject({ outcome: 'refused', reason: 'run-not-terminal' });
  });

  it('finds the pull request in a long attempt journal', async () => {
    const entries = Array.from({ length: LONG }, (_, index) => ({
      id: `e-${index}`, attemptId: 'attempt-1', workOrderId: WO, action: 'forge', baseCommit: 'a'.repeat(40),
      recordedAtIso: NOW, status: 'completed', sessionId: null, detail: null,
      pullRequest: { repository: 'github.com/example-owner/example-repo', number: index === LONG - 1 ? 7 : 6 },
    }));
    const attempts = [{ id: 'attempt-1', state: 'ended' }] as unknown as readonly AttemptRecord[];
    expect(await build({ attempts, attemptJournal: entries }).merge()).toMatchObject({ outcome: 'closed' });
    expect(await build({ attempts, attemptJournal: entries.slice(0, -1) }).merge())
      .toMatchObject({ outcome: 'refused', reason: 'pr-not-bound' });
  });
});
