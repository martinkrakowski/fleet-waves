/**
 * A seat stopped at its time limit that left a new commit on a clean worktree is collected and
 * gated; every other stopped seat hands the round to the next seat. Every store is in-memory, and the
 * collection runs through the real use case.
 */
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CommandCompletionReceipt } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../../domain/value-objects/LaneRunState.vo.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  laneRunStoppedHead,
} from '../../../../domain/lane-run-step-facts.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { CollectAttemptArtifactsUseCase } from '../../CollectAttemptArtifactsUseCase.use-case.js';
import { stopTimeoutDetailOf } from '../stop-cancel.js';
import { simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';
import { AttemptRevisionConflictError } from '../../../ports/out/AttemptRepositoryPort.out-port.js';
import type { AttemptArtifactPort } from '../../../ports/out/AttemptArtifactPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const START = '2026-12-16T12:00:00.000Z';
const LATE = '2026-12-16T12:06:00.000Z';
const BASE = 'a'.repeat(40);
const PRIOR_HEAD = 'b'.repeat(40);
const NEW_HEAD = 'c'.repeat(40);
const OTHER_HEAD = 'd'.repeat(40);
/** What the stop records: the commit itself, so the collection can take that one only. */
const HEAD_DETAIL = `head-advanced-${NEW_HEAD}`;
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 60, expectedArtifacts: [] });
const RUNNER = { kind: 'opencode' as const, remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: 'model-1', variant: null };
const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-2', tool: 'opencode' },
  ],
  fix: [
    { id: 'fx-1', model: 'model-1', tool: 'opencode' },
    { id: 'fx-2', model: 'model-2', tool: 'opencode' },
  ],
  review: [],
};

function receiptOf(attemptId: string, overrides: Partial<CommandCompletionReceipt> = {}): CommandCompletionReceipt {
  return { attemptId, sessionId: 'session-1', endedAtIso: LATE, authoritative: true, exitStatus: 1, stoppedByRequest: true, ...overrides };
}

function attemptOf(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/wt-1',
    baseCommit: BASE,
    state: 'running',
    outcome: null,
    briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
    briefPackagePath: '.lane/brief-package',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: null,
    runner: RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none',
    createdAtIso: START,
    updatedAtIso: START,
    ...overrides,
  };
}

const FIRST_COLLECTED = attemptOf({
  id: 'attempt-1',
  state: 'collected',
  artifacts: { headCommit: PRIOR_HEAD, commitsSinceBase: [PRIOR_HEAD], collectedArtifactPaths: [], notes: 'missing' },
});
const FIX = attemptOf({
  id: 'attempt-2',
  kind: 'fix',
  fixNumber: 1,
  priorAttemptId: 'attempt-1',
  seatSelection: { role: 'fix', seatIndex: 0, seatId: 'fx-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
});

function runOf(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const created = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-1'], prNumber: null,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-1', ...overrides,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid run');
  }
  return created.value.toRecord();
}

/** What the worktree and the probes answer; a test changes it between passes. */
interface World {
  head: unknown;
  uncommitted: unknown;
  untracked: unknown;
  ancestry: () => unknown;
  inspectThrows: boolean;
  /** The head the artifact read finds; the worktree's own head when undefined. */
  collectedHead?: string;
}

async function setup(
  attempts: readonly AttemptRecord[] = [attemptOf()],
  run: LaneRunRecord = runOf(),
  state: LaneRunStateValue = 'running',
) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  let minted = 0;
  const newUlid = () => '01JB00000000000000000000' + String((minted += 1)).padStart(2, '0');
  const world: World = {
    head: NEW_HEAD, uncommitted: [], untracked: [], ancestry: () => ({ outcome: 'strict-descendant' }), inspectThrows: false,
  };
  const probes: { ancestorCommit: string; descendantCommit: string }[] = [];
  const commits: string[] = [];
  await runRepo.create(run);
  await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-12-16T12:09:00.000Z', nowIso: START });
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }
  const artifactPort = {
    readBriefManifest: async () => MANIFEST,
    readBriefFile: async () => PROSE,
    verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    collectCompletedAttemptArtifacts: async () => {
      const headCommit = world.collectedHead ?? String(world.head);
      return { outcome: 'collected', artifacts: { headCommit, commitsSinceBase: [headCommit], collectedArtifactPaths: [], notes: 'missing' } };
    },
  } as unknown as AttemptArtifactPort;
  const latest = attempts[attempts.length - 1]!;
  const cancelLatest = async () => {
    const stored = (await attemptRepo.findAttemptById(latest.id))!;
    const cancelled: AttemptRecord = {
      ...stored, state: 'cancelled', outcome: 'stopped', completionReceipt: receiptOf(latest.id), revision: (stored.revision ?? 0) + 1,
    };
    await attemptRepo.saveAttempt(cancelled);
    return cancelled;
  };
  const deps: { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] } = {
    runRepo, runJournal, attemptRepo, executionJournal, newUlid, artifactPort,
    isProxy: types.isProxy,
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'active', attempt: latest }) as never },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    stopAttempt: {
      stopAttempt: async () => ({
        outcome: 'terminated', attempt: await cancelLatest(), receipt: receiptOf(latest.id), capacityReleased: true,
      }),
    },
    commitEditOnlyAttempt: {
      commitEditOnlyAttempt: async (request) => {
        commits.push(request.attemptId);
        return { outcome: 'refused', reason: 'not-ended', findings: [] };
      },
    },
    collectAttemptArtifacts: new CollectAttemptArtifactsUseCase({ attemptRepo, journal: executionJournal, artifactPort }),
    worktreeInspect: {
      inspectWorktree: async () => {
        if (world.inspectThrows) {
          throw new Error('unreadable');
        }
        return { checkedOutCommit: world.head, uncommittedPaths: world.uncommitted, untrackedPaths: world.untracked } as never;
      },
      isStrictDescendant: async (request) => {
        probes.push({ ancestorCommit: request.ancestorCommit, descendantCommit: request.descendantCommit });
        return world.ancestry() as never;
      },
    },
  };
  await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, state, START));
  const round = run.round;
  const seat = latest.seatSelection!.seatIndex;
  const dispatchKey = `${RUN_ID}/r${round}/dispatch/${seat}/a${attempts.length}`;
  await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, dispatchKey, latest.id, START));
  await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, dispatchKey, 'completed', 'dispatch-started', START));
  const stopKey = `${RUN_ID}/r${round}/stop/${seat}`;
  return {
    deps, world, probes, commits, attemptRepo, runJournal, cancelLatest, newUlid, stopKey,
    advance: (overrides: Record<string, unknown> = {}) =>
      new AdvanceLaneRunUseCase(deps).advanceLaneRun({
        runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: LATE, ...overrides,
      }),
    stopDetail: async () => {
      const entry = (await runJournal.listForKey(stopKey)).find((candidate) => candidate.kind === 'result');
      return entry === undefined ? undefined : [entry.reasonCode, entry.detail];
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

describe('a stopped seat that left a new commit', () => {
  it('is collected and gated, and no next seat is prepared', async () => {
    const lane = await setup();
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
    expect(await lane.stopDetail()).toEqual(['stop-timeout', HEAD_DETAIL]);
    expect(lane.probes).toEqual([{ ancestorCommit: BASE, descendantCommit: NEW_HEAD }]);

    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'collecting' });
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' });
    expect(await lane.attemptRepo.findAttemptById('attempt-1')).toMatchObject({
      state: 'collected', outcome: 'done', artifacts: { headCommit: NEW_HEAD },
    });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
    // The commit step belongs to an ended attempt; a stopped one has nothing left to commit.
    expect(lane.commits).toEqual([]);
    expect((await lane.runJournal.listForRun(RUN_ID)).some((entry) => entry.key?.includes('/prepare/'))).toBe(false);
  });

  it('is measured from the prior head for a fix seat and from the adopted head after an adoption', async () => {
    const fixRun = runOf({ round: 1, attemptIds: ['attempt-1', 'attempt-2'], cursors: { 'first-pass': 0, fix: 0, review: null } });
    const fix = await setup([FIRST_COLLECTED, FIX], fixRun);
    await fix.advance();
    expect(await fix.stopDetail()).toEqual(['stop-timeout', HEAD_DETAIL]);
    expect(fix.probes[0]).toEqual({ ancestorCommit: PRIOR_HEAD, descendantCommit: NEW_HEAD });

    const adopted = await setup([attemptOf({ adoptedHeadCommit: OTHER_HEAD })]);
    await adopted.advance();
    expect(await adopted.stopDetail()).toEqual(['stop-timeout', HEAD_DETAIL]);
    expect(adopted.probes[0]).toEqual({ ancestorCommit: OTHER_HEAD, descendantCommit: NEW_HEAD });
  });

  it('is collected, and only that one, in a repository with SHA-256 ids', async () => {
    const long = (digit: string) => digit.repeat(64);
    for (const [headAtCollection, result] of [[long('c'), 'completed'], [long('d'), 'refused']] as const) {
      const lane = await setup([attemptOf({ baseCommit: long('a') })]);
      lane.world.head = long('c');
      await lane.advance();
      expect(await lane.stopDetail()).toEqual(['stop-timeout', HEAD_DETAIL]);
      expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'collecting' });
      lane.world.head = headAtCollection;
      expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'collect', result });
      expect((await lane.attemptRepo.findAttemptById('attempt-1'))?.artifacts?.headCommit).toBe(result === 'completed' ? long('c') : undefined);
    }
  });

  it('is recorded by the reconcile after a crash between the stop and its result', async () => {
    const lane = await setup();
    await lane.runJournal.append(laneRunIntentEntry(lane.newUlid(), RUN_ID, lane.stopKey, null, LATE));
    await lane.cancelLatest();
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
    expect(await lane.stopDetail()).toEqual(['stop-timeout', HEAD_DETAIL]);
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'collecting' });
  });

  const COLLECT_KEY = `${RUN_ID}/r0/collect/0/a1`;

  it('is collected on the retry after a crash between the collect intent and the collection', async () => {
    const lane = await setup();
    await lane.advance();
    await lane.advance();
    await lane.runJournal.append(laneRunIntentEntry(lane.newUlid(), RUN_ID, COLLECT_KEY, null, LATE));
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' });
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  });

  it('is not collected again after a crash between the collection and its result', async () => {
    const lane = await setup();
    await lane.advance();
    await lane.advance();
    const append = lane.runJournal.append.bind(lane.runJournal);
    lane.runJournal.append = async (entry, ...rest) => {
      if (entry.kind === 'result' && entry.key === COLLECT_KEY) {
        throw new Error('crash');
      }
      return append(entry, ...rest);
    };
    await expect(lane.advance()).rejects.toThrow('crash');
    lane.runJournal.append = append;
    const collected = await lane.attemptRepo.findAttemptById('attempt-1');
    expect(collected).toMatchObject({ state: 'collected', artifacts: { headCommit: NEW_HEAD } });

    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'collect', result: 'reconciled', reasonCode: 'collected' });
    expect(await lane.attemptRepo.findAttemptById('attempt-1')).toEqual(collected);
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'gating' });
  });
});

describe('a stopped seat without a commit to collect', () => {
  const cases: readonly (readonly [string, (lane: Setup) => void])[] = [
    ['the head is still the start head', (lane) => { lane.world.head = BASE; }],
    ['a tracked path is uncommitted', (lane) => { lane.world.uncommitted = ['src/a.ts']; }],
    ['a path is untracked', (lane) => { lane.world.untracked = ['src/new.ts']; }],
    ['the head is not a strict descendant', (lane) => { lane.world.ancestry = () => ({ outcome: 'not-descendant' }); }],
    ['the ancestry is unknown', (lane) => { lane.world.ancestry = () => ({ outcome: 'unknown', reason: 'timeout' }); }],
    ['the ancestry probe throws', (lane) => { lane.world.ancestry = () => { throw new Error('probe'); }; }],
    ['the ancestry answer is null', (lane) => { lane.world.ancestry = () => null; }],
    ['the ancestry answer is a Proxy', (lane) => { lane.world.ancestry = () => new Proxy({ outcome: 'strict-descendant' }, {}); }],
    ['the ancestry outcome is a getter', (lane) => {
      lane.world.ancestry = () => Object.defineProperty({}, 'outcome', { get: () => 'strict-descendant', enumerable: true });
    }],
    ['the inspection throws', (lane) => { lane.world.inspectThrows = true; }],
    ['the head is malformed', (lane) => { lane.world.head = 'c'.repeat(39); }],
    ['a path list is missing', (lane) => { lane.world.untracked = undefined; }],
    ['a path list only looks like an array', (lane) => { lane.world.untracked = { length: 0 }; }],
    ['no ancestry probe is wired', (lane) => {
      lane.deps.worktreeInspect = { inspectWorktree: lane.deps.worktreeInspect!.inspectWorktree };
    }],
    ['the collection cannot take a stopped attempt', (lane) => {
      lane.deps.collectAttemptArtifacts = { collectAttemptArtifacts: async () => ({ outcome: 'refused', reason: 'unused' }) };
    }],
  ];

  it.each(cases)('hands the round to the next seat when %s', async (_name, change) => {
    const lane = await setup();
    change(lane);
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
    expect(await lane.stopDetail()).toEqual(['stop-timeout', null]);
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
  });

  it('hands the round on when a fix seat still stands at its prior head, or its lineage cannot be read', async () => {
    const run = runOf({ round: 1, attemptIds: ['attempt-1', 'attempt-2'], cursors: { 'first-pass': 0, fix: 0, review: null } });
    const unchanged = await setup([FIRST_COLLECTED, FIX], run);
    unchanged.world.head = PRIOR_HEAD;
    await unchanged.advance();
    expect(await unchanged.stopDetail()).toEqual(['stop-timeout', null]);

    const foreign = await setup([{ ...FIRST_COLLECTED, worktreePath: '/lanes/other' }, FIX], run);
    await foreign.advance();
    expect(await foreign.stopDetail()).toEqual(['stop-timeout', null]);
  });

  it('never collects the commits of an agy seat this way', async () => {
    const lane = await setup([attemptOf({ runner: { ...RUNNER, kind: 'agy', remotePort: null } })]);
    await lane.advance();
    expect(await lane.stopDetail()).toEqual(['stop-timeout', null]);
    expect(lane.probes).toEqual([]);
  });

  it('records nothing when the stop proved no end of the attempt\'s own session', async () => {
    for (const receipt of [null, receiptOf('attempt-1', { authoritative: false }), receiptOf('attempt-1', { sessionId: 'session-9' }), receiptOf('attempt-9')]) {
      const lane = await setup();
      await lane.runJournal.append(laneRunIntentEntry(lane.newUlid(), RUN_ID, lane.stopKey, null, LATE));
      const cancelled = await lane.cancelLatest();
      await lane.attemptRepo.saveAttempt({ ...cancelled, completionReceipt: receipt, revision: (cancelled.revision ?? 0) + 1 });
      await lane.advance();
      expect(await lane.stopDetail()).toEqual(['stop-timeout', null]);
    }
  });

  it('records nothing for an operator stop, graceful or force', async () => {
    for (const [mode, key, reasonCode] of [['graceful', 'stop@cli', 'stop-timeout'], ['force', 'stop-force@cli', 'stop-force']] as const) {
      const lane = await setup();
      const requested = await lane.runJournal.append({
        ...laneRunIntentEntry(lane.newUlid(), RUN_ID, `${RUN_ID}/${key}`, null, LATE), mode, expectedRevision: 1,
      });
      expect(requested.outcome).toBe('appended');
      await lane.advance();
      expect(await lane.stopDetail()).toEqual([reasonCode, null]);
      expect(lane.probes).toEqual([]);
    }
  });

  it('records nothing once the pull request is confirmed merged', async () => {
    const lane = await setup();
    const cancelled = await lane.cancelLatest();
    const gathered = (mergedConfirmed: boolean) =>
      ({ latestAttempt: cancelled, attemptRecords: [cancelled], facts: { stopMode: null, pr: { mergedConfirmed } } }) as never;
    const ctx = { deps: lane.deps } as never;
    const request = { runId: RUN_ID, nowIso: LATE } as never;
    expect(await stopTimeoutDetailOf(ctx, gathered(false), cancelled, request)).toBe(HEAD_DETAIL);
    expect(await stopTimeoutDetailOf(ctx, gathered(true), cancelled, request)).toBeNull();
  });
});

describe('a stopped seat whose commit can no longer be collected', () => {
  async function collecting(): Promise<Setup> {
    const lane = await setup();
    await lane.advance();
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'collecting' });
    return lane;
  }

  const changes: readonly (readonly [string, (lane: Setup) => void])[] = [
    ['the tree turned dirty', (lane) => { lane.world.untracked = ['late.ts']; }],
    ['the worktree cannot be read', (lane) => { lane.world.inspectThrows = true; }],
    ['the head moved to a later descendant before the collection', (lane) => { lane.world.head = OTHER_HEAD; }],
    ['the head moved during the collection', (lane) => { lane.world.collectedHead = OTHER_HEAD; }],
    ['the collection lost the method', (lane) => {
      lane.deps.collectAttemptArtifacts = { collectAttemptArtifacts: async () => { throw new Error('must not be called'); } };
    }],
  ];

  it.each(changes)('refuses the collection and prepares the next seat when %s', async (_name, change) => {
    const lane = await collecting();
    change(lane);
    expect(await lane.advance()).toMatchObject({ outcome: 'acted', step: 'collect', result: 'refused', reasonCode: 'collect-refused' });
    expect((await lane.attemptRepo.findAttemptById('attempt-1'))?.state).toBe('cancelled');
    expect(await lane.advance()).toEqual({ outcome: 'entered', state: 'seat-failed' });
    const prepared = await lane.advance();
    expect(prepared).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    const next = (await lane.runJournal.listForRun(RUN_ID)).find((entry) => entry.kind === 'intent' && entry.key?.includes('/prepare/'));
    expect(await lane.attemptRepo.findAttemptById(next!.mintedId!)).toMatchObject({
      state: 'intent-recorded', priorAttemptId: 'attempt-1', seatSelection: { seatId: 'fp-2' },
    });
  });
});

describe('laneRunStoppedHead', () => {
  const at = (step: string) => `${RUN_ID}/r0/${step}`;
  const intent = (id: string, key: string, mintedId: string | null) => laneRunIntentEntry('01JB0000000000000000000' + id, RUN_ID, key, mintedId, START);
  const stopped = (detail: string | null, reasonCode: 'stop-timeout' | 'stop-force' = 'stop-timeout') => [
    intent('001', at('dispatch/0/a1'), 'attempt-1'),
    intent('002', at('stop/0'), null),
    laneRunResultEntry('01JB0000000000000000000003', RUN_ID, at('stop/0'), 'completed', reasonCode, LATE, detail),
  ];

  it('reads the commit only from the exact detail of a stop-timeout', () => {
    expect(laneRunStoppedHead(stopped(HEAD_DETAIL), RUN_ID, 'attempt-1')).toBe(NEW_HEAD);
    for (const detail of [null, 'seat-no-progress', 'head-advanced', 'head-advanced-', HEAD_DETAIL.slice(0, -1), `${HEAD_DETAIL}c`, `x${HEAD_DETAIL}`]) {
      expect(laneRunStoppedHead(stopped(detail), RUN_ID, 'attempt-1')).toBeNull();
    }
    expect(laneRunStoppedHead(stopped(HEAD_DETAIL, 'stop-force'), RUN_ID, 'attempt-1')).toBeNull();
  });

  it('gives a stop only to the attempt it stopped, when two attempts used the same seat', () => {
    const entries = [...stopped(HEAD_DETAIL), intent('004', at('dispatch/0/a2'), 'attempt-2')];
    expect(laneRunStoppedHead(entries, RUN_ID, 'attempt-1')).toBe(NEW_HEAD);
    expect(laneRunStoppedHead(entries, RUN_ID, 'attempt-2')).toBeNull();
    expect(laneRunStoppedHead(entries, RUN_ID, 'attempt-3')).toBeNull();

    // The later attempt's own stop belongs to it alone.
    const both = [
      ...stopped(null),
      intent('004', at('dispatch/0/a2'), 'attempt-2'),
      intent('005', at('stop/0/retry1'), null),
      laneRunResultEntry('01JB0000000000000000000006', RUN_ID, at('stop/0/retry1'), 'completed', 'stop-timeout', LATE, HEAD_DETAIL),
    ];
    expect(laneRunStoppedHead(both, RUN_ID, 'attempt-1')).toBeNull();
    expect(laneRunStoppedHead(both, RUN_ID, 'attempt-2')).toBe(NEW_HEAD);
  });
});

describe('CollectAttemptArtifactsUseCase and a stopped attempt', () => {
  const stopped = attemptOf({ state: 'cancelled', completionReceipt: receiptOf('attempt-1') });
  const request = { attemptId: 'attempt-1', workOrderId: 'wo-1', expectedArtifacts: [], completionReceipt: receiptOf('attempt-1') };

  async function useCaseOver(attempt: AttemptRecord, conflictWith?: AttemptRecord) {
    const attemptRepo = new AttemptRepositoryAdapter();
    await attemptRepo.saveAttempt(attempt);
    const save = attemptRepo.saveAttempt.bind(attemptRepo);
    let pending = conflictWith;
    attemptRepo.saveAttempt = async (record) => {
      if (pending !== undefined) {
        const winner = pending;
        pending = undefined;
        await save(winner);
        throw new AttemptRevisionConflictError(record.id, winner.revision ?? 0, record.revision ?? 0);
      }
      await save(record);
    };
    const artifactPort = {
      collectCompletedAttemptArtifacts: async () => ({
        outcome: 'collected', artifacts: { headCommit: NEW_HEAD, commitsSinceBase: [NEW_HEAD], collectedArtifactPaths: [], notes: 'missing' },
      }),
    } as unknown as AttemptArtifactPort;
    return { attemptRepo, useCase: new CollectAttemptArtifactsUseCase({ attemptRepo, journal: new ExecutionJournalAdapter(), artifactPort }) };
  }

  it('is refused by the ordinary collection, also when the request names an expected head', async () => {
    const { attemptRepo, useCase } = await useCaseOver(stopped);
    expect(await useCase.collectAttemptArtifacts(request)).toMatchObject({ outcome: 'refused' });
    expect(await useCase.execute({ ...request, expectedHeadCommit: NEW_HEAD })).toMatchObject({ outcome: 'refused' });
    expect((await attemptRepo.findAttemptById('attempt-1'))?.state).toBe('cancelled');
  });

  it('collects only a stopped attempt, at the expected head', async () => {
    const good = await useCaseOver(stopped);
    expect(await good.useCase.collectStoppedAttemptArtifacts({ ...request, expectedHeadCommit: OTHER_HEAD })).toMatchObject({ outcome: 'refused' });
    expect(await good.useCase.collectStoppedAttemptArtifacts({ ...request, expectedHeadCommit: NEW_HEAD })).toMatchObject({ outcome: 'collected' });
    expect((await good.attemptRepo.findAttemptById('attempt-1'))?.state).toBe('collected');

    const cancelledOnly = await useCaseOver({ ...stopped, completionReceipt: null });
    expect(await cancelledOnly.useCase.collectStoppedAttemptArtifacts({ ...request, expectedHeadCommit: NEW_HEAD })).toMatchObject({ outcome: 'refused' });
    const running = await useCaseOver(attemptOf());
    expect(await running.useCase.collectStoppedAttemptArtifacts({ ...request, expectedHeadCommit: NEW_HEAD })).toMatchObject({ outcome: 'refused' });
  });

  it('after a save conflict it is collected only while it is still the stopped attempt', async () => {
    const still = await useCaseOver(stopped, { ...stopped, revision: 1 });
    expect(await still.useCase.collectStoppedAttemptArtifacts({ ...request, expectedHeadCommit: NEW_HEAD })).toMatchObject({ outcome: 'collected' });
    const moved = await useCaseOver(stopped, attemptOf({ state: 'dispatching', revision: 1 }));
    expect(await moved.useCase.collectStoppedAttemptArtifacts({ ...request, expectedHeadCommit: NEW_HEAD })).toMatchObject({ outcome: 'refused' });
    expect((await moved.attemptRepo.findAttemptById('attempt-1'))?.state).toBe('dispatching');
  });
});
