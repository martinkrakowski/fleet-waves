import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { IsProxy } from '@fleet/shared';

import { SettleMergeQueueUseCase } from '../SettleMergeQueueUseCase.use-case.js';
import type { SettleMergeQueueRequest } from '../SettleMergeQueueUseCase.use-case.js';
import type { ForgeMergeReadPort, ReadForgeMergeRequest, ReadForgeMergeResult } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type {
  MergeQueueRepositoryPort,
  MergeQueueTransitionCommand,
} from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import { MERGE_QUEUE_ENTRY_VERSION, MERGE_QUEUE_ORDER_CAP } from '../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { decideMergeTransition } from '../../../domain/merge-pass-transitions.js';
import type { MergeTransitionDecision } from '../../../domain/merge-pass-transitions.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const MERGE_OID = 'fedcba9876543210fedcba9876543210fedcba98';
const MERGED_AT = '2026-11-01T11:00:00.000Z';
const isProxy: IsProxy = types.isProxy;
const ulid = (n: number): string => '01JD' + String(n).padStart(22, '0');
const TURN_START_MS = 2 * 60_000; // this minute's turn is a multiple of 8, so a pass over 8 rows starts at the oldest

function entry(n: number): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: ulid(n),
    repository: { owner: 'fleet', repo: 'v2' },
    repoDigest: '0123456789ab',
    pullRequest: n,
    headOid: HEAD,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: new Date(Date.parse('2026-11-01T10:00:00.000Z') + n * 1_000).toISOString(),
    enqueuedBy: 'conductor',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
  };
}

class FakeQueue {
  entries: MergeQueueEntryRecord[];
  readonly listCalls: unknown[] = [];
  readonly transitionCalls: MergeQueueTransitionCommand[] = [];
  mode: 'normal' | 'throw' | 'garbage' | 'proxy' | 'over-cap' | 'conflict' = 'normal';

  constructor(rows: readonly MergeQueueEntryRecord[]) {
    this.entries = [...rows];
  }

  port(): Pick<MergeQueueRepositoryPort, 'listMergeEntries' | 'applyMergeTransition'> {
    return {
      listMergeEntries: async (query) => this.listMergeEntries(query),
      applyMergeTransition: async (command) => this.applyMergeTransition(command),
    };
  }

  async listMergeEntries(query: { readonly deadlineIso: string }): Promise<readonly MergeQueueEntryRecord[]> {
    this.listCalls.push(query);
    if (this.mode === 'throw') throw new Error('queue unavailable');
    if (this.mode === 'garbage') return undefined as unknown as readonly MergeQueueEntryRecord[];
    if (this.mode === 'proxy') return new Proxy([...this.entries], {});
    if (this.mode === 'over-cap') {
      return Array.from(
        { length: MERGE_QUEUE_ORDER_CAP + 1 },
        (_, index) => this.entries[index % this.entries.length],
      );
    }
    return [...this.entries];
  }

  async applyMergeTransition(command: MergeQueueTransitionCommand): Promise<MergeTransitionDecision> {
    this.transitionCalls.push(command);
    if (this.mode === 'conflict') {
      this.entries = this.entries.map((row) =>
        row.entryId === command.entryId ? { ...row, revision: command.expectedRevision + 1 } : row,
      );
    }
    const decision = decideMergeTransition(this.entries, command);
    if (decision.outcome === 'applied') {
      this.entries = [...decision.entries];
    }
    return decision;
  }

  byId(entryId: string): MergeQueueEntryRecord | undefined {
    return this.entries.find((row) => row.entryId === entryId);
  }
}

class FakeForge {
  readonly calls: ReadForgeMergeRequest[] = [];
  answer: (request: ReadForgeMergeRequest) => ReadForgeMergeResult | Promise<ReadForgeMergeResult>;

  constructor(answer: (request: ReadForgeMergeRequest) => ReadForgeMergeResult | Promise<ReadForgeMergeResult>) {
    this.answer = answer;
  }

  port(): Pick<ForgeMergeReadPort, 'readForgeMerge'> {
    return { readForgeMerge: (request) => this.readForgeMerge(request) };
  }

  async readForgeMerge(request: ReadForgeMergeRequest): Promise<ReadForgeMergeResult> {
    this.calls.push(request);
    return this.answer(request);
  }
}

function okResult(prState: 'open' | 'merged' | 'closed', extra?: Partial<ReadForgeMergeResult>): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState,
    liveHeadSha: HEAD,
    mergeState: 'clean',
    contexts: [],
    unresolvedThreads: 0,
    ...extra,
  } as ReadForgeMergeResult;
}

function harness(options: {
  clock?: () => string;
  deadlineIso?: string;
  answer?: (request: ReadForgeMergeRequest) => ReadForgeMergeResult | Promise<ReadForgeMergeResult>;
} = {}) {
  const rows = Array.from({ length: 8 }, (_, index) => entry(index + 1));
  const queue = new FakeQueue(rows);
  const forge = new FakeForge(options.answer ?? (() => okResult('open')));
  const nowIso = options.clock ?? (() => new Date(TURN_START_MS).toISOString());
  const useCase = new SettleMergeQueueUseCase({ queue: queue.port(), forge: forge.port(), nowIso, isProxy });
  const request: SettleMergeQueueRequest = {
    deadlineIso: options.deadlineIso ?? new Date(TURN_START_MS + 600_000).toISOString(),
    maxReadsPerPass: 3,
  };
  return { rows, queue, forge, nowIso, useCase, request };
}

const EMPTY_COUNTS = {
  checked: 0,
  settledMerged: 0,
  settledClosed: 0,
  kept: 0,
  writeConflicts: 0,
};

describe('SettleMergeQueueUseCase', () => {
  it('settles proven merged and closed live rows within maxReadsPerPass and leaves unread rows unchanged', async () => {
    const { rows, queue, forge, useCase, request } = harness({
      answer: (read) => {
        if (read.pullRequestNumber === 1) {
          return okResult('merged', { mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT });
        }
        if (read.pullRequestNumber === 2) {
          return okResult('closed');
        }
        return { outcome: 'unavailable', code: 'unreadable', reason: 'forge unavailable' };
      },
    });
    const result = await useCase.settleMergeQueue(request);
    expect(result).toEqual({
      outcome: 'completed',
      reasonCode: null,
      checked: 3,
      settledMerged: 1,
      settledClosed: 1,
      kept: 1,
      writeConflicts: 0,
    });
    expect(forge.calls.map((call) => call.pullRequestNumber)).toEqual([1, 2, 3]);
    for (const call of forge.calls) {
      expect(call.repository).toEqual({ owner: 'fleet', repo: 'v2' });
      expect(call.headSha).toBe(HEAD);
      expect(call.requiredContexts).toEqual([]);
      expect(call.deadlineIso).toBe(request.deadlineIso);
    }
    expect(queue.transitionCalls.map((command) => ({
      entryId: command.entryId,
      expectedRevision: command.expectedRevision,
      successor: command.successor,
    }))).toEqual([
      { entryId: rows[0].entryId, expectedRevision: rows[0].revision, successor: null },
      { entryId: rows[1].entryId, expectedRevision: rows[1].revision, successor: null },
    ]);
    expect(queue.byId(rows[0].entryId)).toMatchObject({
      state: 'merged',
      mergeCommitOid: MERGE_OID,
      mergedAtIso: MERGED_AT,
      revision: rows[0].revision + 1,
    });
    expect(queue.byId(rows[1].entryId)).toMatchObject({
      state: 'dropped',
      reason: 'closed',
      revision: rows[1].revision + 1,
    });
    expect(queue.byId(rows[2].entryId)).toEqual(rows[2]);
    expect(queue.entries.length).toBe(8);

    const throwing = harness({ answer: () => { throw new Error('forge down'); } });
    const throwResult = await throwing.useCase.settleMergeQueue(throwing.request);
    expect(throwResult).toEqual({ outcome: 'completed', reasonCode: null, ...EMPTY_COUNTS, checked: 3, kept: 3 });
    expect(throwing.queue.transitionCalls).toEqual([]);
    expect(throwing.queue.entries).toEqual(throwing.rows);
  });

  it('treats off-contract forge answers as unread and changes nothing', async () => {
    const malformed: unknown[] = [
      { outcome: 'ok', prState: 'closed' },
      { outcome: 'ok', prState: 'merged', mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT },
      { ...okResult('closed'), liveHeadSha: 'short' },
      { ...okResult('closed'), prState: 'CLOSED' },
      { ...okResult('merged'), mergeCommitOid: MERGE_OID, mergedAtIso: 7 },
      { ...okResult('merged'), mergeCommitOid: [MERGE_OID], mergedAtIso: MERGED_AT },
      [okResult('closed')],
      new Proxy(okResult('closed'), {}),
    ];
    for (const answer of malformed) {
      const scenario = harness({
        answer: () => answer as ReadForgeMergeResult,
      });
      expect(await scenario.useCase.settleMergeQueue(scenario.request)).toEqual({
        outcome: 'completed',
        reasonCode: null,
        ...EMPTY_COUNTS,
        checked: 3,
        kept: 3,
      });
      expect(scenario.forge.calls.map((call) => call.pullRequestNumber)).toEqual([1, 2, 3]);
      expect(scenario.queue.transitionCalls).toEqual([]);
      expect(scenario.queue.entries).toEqual(scenario.rows);
    }
  });

  it('reads every row in time however far apart the passes come', async () => {
    for (const minutesApart of [1, 2, 4, 8, 30, 60]) {
      let nowMs = Date.parse('2026-11-02T00:00:00.000Z');
      const scenario = harness({ clock: () => new Date(nowMs).toISOString(), deadlineIso: '2027-06-01T00:00:00.000Z' });
      for (let pass = 0; pass < 40; pass += 1) {
        await scenario.useCase.settleMergeQueue({ ...scenario.request, maxReadsPerPass: 2 });
        nowMs += minutesApart * 60_000;
      }
      expect(new Set(scenario.forge.calls.map((call) => call.pullRequestNumber)).size).toBe(8);
    }
  });

  it('stops cleanly on budget exhaustion and counts revision conflicts without throwing', async () => {
    const noBudget = harness({ deadlineIso: new Date(TURN_START_MS + 1).toISOString() });
    expect(await noBudget.useCase.settleMergeQueue(noBudget.request)).toEqual({
      outcome: 'budget-exhausted',
      reasonCode: 'budget-exhausted',
      ...EMPTY_COUNTS,
    });
    expect(noBudget.forge.calls).toEqual([]);
    expect(noBudget.queue.listCalls).toEqual([]);

    let clockMs = TURN_START_MS;
    const midBudget = harness({
      clock: () => new Date(clockMs).toISOString(),
      deadlineIso: new Date(TURN_START_MS + 12_000).toISOString(),
      answer: (read) => {
        clockMs += 10_000;
        if (read.pullRequestNumber === 1) {
          return okResult('merged', { mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT });
        }
        if (read.pullRequestNumber === 2) {
          return okResult('closed');
        }
        return okResult('open');
      },
    });
    expect(await midBudget.useCase.settleMergeQueue(midBudget.request)).toEqual({
      outcome: 'budget-exhausted',
      reasonCode: 'budget-exhausted',
      checked: 2,
      settledMerged: 1,
      settledClosed: 1,
      kept: 0,
      writeConflicts: 0,
    });
    expect(midBudget.forge.calls.map((call) => call.pullRequestNumber)).toEqual([1, 2]);
    expect(midBudget.queue.byId(midBudget.rows[0].entryId)?.state).toBe('merged');
    expect(midBudget.queue.byId(midBudget.rows[1].entryId)?.state).toBe('dropped');
    expect(midBudget.queue.byId(midBudget.rows[2].entryId)).toEqual(midBudget.rows[2]);

    const conflict = harness({
      answer: (read) =>
        read.pullRequestNumber === 1 ? okResult('merged', { mergeCommitOid: MERGE_OID, mergedAtIso: MERGED_AT }) : okResult('open'),
    });
    conflict.queue.mode = 'conflict';
    expect(await conflict.useCase.settleMergeQueue(conflict.request)).toEqual({
      outcome: 'completed',
      reasonCode: null,
      checked: 3,
      settledMerged: 0,
      settledClosed: 0,
      kept: 2,
      writeConflicts: 1,
    });
    expect(conflict.queue.byId(conflict.rows[0].entryId)).toMatchObject({ state: 'queued', revision: 2 });

    const unknownState = harness({ answer: () => okResult('unknown' as 'open') });
    expect(await unknownState.useCase.settleMergeQueue(unknownState.request)).toEqual({
      outcome: 'completed',
      reasonCode: null,
      ...EMPTY_COUNTS,
      checked: 3,
      kept: 3,
    });
    expect(unknownState.queue.transitionCalls).toEqual([]);

    for (const mode of ['throw', 'garbage', 'proxy', 'over-cap'] as const) {
      const unreadable = harness();
      unreadable.queue.mode = mode;
      expect(await unreadable.useCase.settleMergeQueue(unreadable.request)).toEqual({
        outcome: 'refused',
        reasonCode: 'queue-unreadable',
        ...EMPTY_COUNTS,
      });
      expect(unreadable.forge.calls).toEqual([]);
    }
  });
});
