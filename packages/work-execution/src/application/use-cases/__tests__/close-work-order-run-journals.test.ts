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
}

function build(options: Options) {
  const asked: string[] = [];
  const saved: WorkOrderRecord[] = [];
  const read = (runId: string): unknown => {
    asked.push(runId);
    return options.journals?.[runId] ?? [];
  };
  const useCase = new CloseWorkOrderUseCase({
    workOrderRepo: {
      findWorkOrderById: async () => workOrder,
      saveWorkOrder: async (record) => { saved.push(record); },
      listWorkOrdersByProject: async () => [workOrder],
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
