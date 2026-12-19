/**
 * Unit tests for K4-4a: the `AdvanceLaneRunUseCase` skeleton. The advance
 * loads the run, checks the caller's run lease, repairs a park the record and
 * the journal disagree on, and performs the record-only decisions (`enter`,
 * `park`, `wait`, `done`). Acting decisions are reported `not-built` and
 * write nothing; the stubbed admission fact waits fail-closed and the
 * admission port is never called. Every store is in-memory; no runner, no
 * subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { ArtifactManifestVerdict } from '../../../domain/artifact-manifest.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey, laneRunStopKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../../domain/lane-run-journal.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
} from '../../../domain/lane-run-step-facts.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { DispatchAttemptRequest, DispatchAttemptResult } from '../../ports/in/DispatchAttemptPort.in-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const EXPIRED = '2026-10-27T11:00:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const SECOND_COMMIT = 'b'.repeat(40);
const SHA = 'c'.repeat(64);

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: SHA,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

/** A run record via the domain entity, like the decider's fixture. */
function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

type ManifestVerdict = ArtifactManifestVerdict;

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly verifyCalls: Record<string, unknown>[];
  readonly admissionCalls: unknown[];
  readonly reconcileCalls: unknown[];
  readonly dispatchRequests: DispatchAttemptRequest[];
  readonly deps: AdvanceLaneRunDependencies;
  setManifestVerdict(verdict: ManifestVerdict | 'throw'): void;
  /** Serve a verified frozen brief (prose + manifest) to the frozen-manifest reads. */
  setFrozenBrief(prose: string, manifestJson: string): void;
  /** Make the dispatch port refuse, storing the attempt cancelled with `stopReason`. */
  setDispatchRefusal(stopReason: string, reason: string): void;
  setSameFamily(fn: (left: string, right: string) => boolean): void;
  /** Name the attempts that hold an active capacity reservation (the admission fact). */
  setReservedAttemptIds(ids: readonly string[]): void;
}

async function makeHarness(
  record: LaneRunRecord,
  attempt: AttemptRecord | null,
  options: { readonly sameFamily?: boolean } = {},
): Promise<Harness> {  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const verifyCalls: Record<string, unknown>[] = [];
  const admissionCalls: unknown[] = [];
  const reconcileCalls: unknown[] = [];
  const dispatchRequests: DispatchAttemptRequest[] = [];
  let manifestVerdict: ManifestVerdict | 'throw' = { outcome: 'missing' };
  let frozenProse: string | null = null;
  let frozenManifestJson: string | null = null;
  let dispatchRefusal: { readonly stopReason: string; readonly reason: string } | null = null;
  let sameFamilyImpl: (left: string, right: string) => boolean = (left, right) => left === right;
  let reservedAttemptIds: readonly string[] = [];
  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  if (attempt !== null) {
    await attemptRepo.saveAttempt(attempt);
  }
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: {
      listActiveReservations: async () =>
        reservedAttemptIds.map((attemptId) => ({
          id: 'res-' + attemptId,
          attemptId,
          hostId: 'lane-host-example',
          slotIndex: 0,
          held: true,
          seatTool: 'opencode' as const,
          reservedAtIso: NOW,
          releasedAtIso: null,
        })),
      listJournalEntriesForAttempt: async () => [],
    },
    artifactPort: {
      readBriefFile: async () => {
        if (frozenProse === null) {
          throw new Error('no frozen brief prose served');
        }
        return frozenProse;
      },
      readBriefManifest: async () => {
        if (frozenManifestJson === null) {
          throw new Error('no frozen brief manifest served');
        }
        return frozenManifestJson;
      },
      verifyArtifactManifest: async (request) => {
        verifyCalls.push({ ...request });
        if (manifestVerdict === 'throw') {
          throw new Error('unreadable manifest');
        }
        return manifestVerdict;
      },
    },
    reconcileAttempt: {
      reconcileAttempt: async (request) => {
        reconcileCalls.push(request);
        throw new Error('reconcile must never run in K4-4a');
      },
    },
    admission: {
      admit: async (request) => {
        admissionCalls.push(request);
        return { outcome: 'admitted' };
      },
    },
    sameModelFamily: options.sameFamily === true
      ? (left, right) => sameFamilyImpl(left, right)
      : undefined,
    dispatchAttempt: {
      dispatchAttempt: async (request) => {
        dispatchRequests.push(request);
        if (dispatchRefusal === null) {
          return {
            outcome: 'started',
            attempt: attemptFixture({ id: request.attemptId }),
            sessionId: 'session-example-1',
          } as DispatchAttemptResult;
        }
        // The runner-refusal pipeline stores the attempt cancelled with its
        // stop reason before the conductor sees the refusal.
        const existing = await attemptRepo.findAttemptById(request.attemptId);
        if (existing !== null) {
          await attemptRepo.saveAttempt({
            ...existing,
            state: 'cancelled',
            outcome: 'stopped',
            stopReason: dispatchRefusal.stopReason as AttemptRecord['stopReason'],
            revision: (existing.revision ?? 0) + 1,
            updatedAtIso: LATER,
          });
        }
        return { outcome: 'refused', reason: dispatchRefusal.reason };
      },
    },
    newUlid: makeUlidMinter(),
  };
  return {
    runRepo,
    runJournal,
    attemptRepo,
    verifyCalls,
    admissionCalls,
    reconcileCalls,
    dispatchRequests,
    deps,
    setManifestVerdict: (verdict) => {
      manifestVerdict = verdict;
    },
    setFrozenBrief: (prose, manifestJson) => {
      frozenProse = prose;
      frozenManifestJson = manifestJson;
    },
    setDispatchRefusal: (stopReason, reason) => {
      dispatchRefusal = { stopReason, reason };
    },
    setSameFamily: (fn) => {
      sameFamilyImpl = fn;
    },
    setReservedAttemptIds: (ids) => {
      reservedAttemptIds = ids;
    },
  };
}

function advance(harness: Harness, overrides: Record<string, unknown> = {}) {
  const useCase = new AdvanceLaneRunUseCase(harness.deps);
  return useCase.advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...overrides,
  });
}

/** A stop intent entry: mode and expectedRevision are the stop's own. */
function stopIntentEntry(harness: Harness, nowIso: string, expectedRevision: number): LaneRunJournalEntryRecord {
  const built = laneRunStopKey(RUN_ID, 'web');
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a stop key');
  }
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: harness.deps.newUlid(),
    kind: 'intent',
    key: built.key,
    runId: RUN_ID,
    recordedAtIso: nowIso,
    mode: 'graceful',
    expectedRevision,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

async function conduct(harness: Harness, state: LaneRunStateValue, nowIso: string): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, nowIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function lastJournalState(harness: Harness): Promise<string | null> {
  const entries = await harness.runJournal.listForRun(RUN_ID);
  const last = entries[entries.length - 1];
  return last === undefined ? null : last.kind === 'conduct' ? last.state : last.kind;
}

describe('AdvanceLaneRunUseCase (K4-4a, record-only)', () => {
  it('test 1: another holder is refused lease-not-held, an expired lease lease-expired; nothing written', async () => {
    const harness = await makeHarness(runRecord(), attemptFixture());
    const other = await advance(harness, { lease: { holderId: 'other-holder', fence: 1 } });
    expect(other).toEqual({ outcome: 'refused', reason: 'lease-not-held' });
    const expired = await advance(harness, { nowIso: EXPIRED });
    expect(expired).toEqual({ outcome: 'refused', reason: 'lease-expired' });
    expect(await harness.runJournal.listForRun(RUN_ID)).toEqual([]);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.lease).toEqual({ holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL });
    expect(after?.revision).toBe(1);
  });

  it('test 1b: a request with a missing or null lease is refused invalid-request, never thrown; nothing written', async () => {
    const harness = await makeHarness(runRecord(), attemptFixture());
    for (const lease of [undefined, null, 'holder']) {
      const result = await advance(harness, { lease: lease as never });
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(await harness.runJournal.listForRun(RUN_ID)).toEqual([]);
    expect((await harness.runRepo.get(RUN_ID))?.revision).toBe(1);
  });

  it('test 2: a dispatching journal state with a running attempt enters running; revision unchanged', async () => {
    const harness = await makeHarness(runRecord(), attemptFixture({ state: 'running' }));
    await conduct(harness, 'dispatching', NOW);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'entered', state: 'running' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries).toHaveLength(2);
    expect(entries[entries.length - 1]).toMatchObject({ kind: 'conduct', state: 'running' });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.revision).toBe(1);
  });

  it('test 3: a collected attempt with a mismatched manifest parks artifacts-unsealed', async () => {
    const harness = await makeHarness(
      runRecord(),
      attemptFixture({
        state: 'collected',
        artifacts: {
          headCommit: SECOND_COMMIT,
          commitsSinceBase: [SECOND_COMMIT],
          collectedArtifactPaths: [],
          notes: 'missing',
          manifestPath: '.lane/artifacts-manifest-example.json',
          manifestSha256: SHA,
        },
      }),
    );
    harness.setManifestVerdict({ outcome: 'mismatch', mismatches: [] });
    await conduct(harness, 'collecting', NOW);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'parked', reason: 'artifacts-unsealed', qualifier: null });
    expect(harness.verifyCalls).toEqual([
      {
        attemptId: 'attempt-example-1',
        worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
        recordedHost: {
          kind: 'opencode',
          remotePort: 4166,
          host: 'lane-alias-example',
          hostName: 'lane-host-example',
          agent: null,
          model: null,
          variant: null,
        },
        manifestPath: '.lane/artifacts-manifest-example.json',
        expectedManifestSha256: SHA,
      },
    ]);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toEqual({
      reason: 'artifacts-unsealed',
      qualifier: null,
      parkedFrom: 'collecting',
      questionId: null,
      class: 'other',
    });
    expect(after?.parkCount).toBe(1);
    expect(after?.revision).toBe(2);
    expect(await lastJournalState(harness)).toBe('parked');
  });

  it('test 4: a halted park with a recorded graceful stop leaves the park by itself (G4h)', async () => {
    const harness = await makeHarness(
      runRecord({
        parked: { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null },
        parkCount: 1,
      }),
      null,
    );
    await conduct(harness, 'parked', NOW);
    const appended = await harness.runJournal.append(stopIntentEntry(harness, NOW, 1));
    expect(appended.outcome).toBe('appended');
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'entered', state: 'gating' });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toBeNull();
    expect(after?.revision).toBe(2);
    expect(await lastJournalState(harness)).toBe('gating');
  });

  it('test 5: a park whose conduct entry was lost is repaired by appending it', async () => {
    const harness = await makeHarness(
      runRecord({
        parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null },
        parkCount: 1,
        attemptIds: [],
      }),
      null,
    );
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'repaired', state: 'parked' });
    expect(await lastJournalState(harness)).toBe('parked');
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.revision).toBe(1);
  });

  it('test 5b: a park exit whose save was lost is repaired by saving parked null', async () => {
    const harness = await makeHarness(
      runRecord({
        parked: { reason: 'stop-unconfirmed', qualifier: null, parkedFrom: 'running', questionId: null },
        parkCount: 1,
        attemptIds: [],
      }),
      null,
    );
    await conduct(harness, 'parked', NOW);
    await conduct(harness, 'gating', NOW);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'repaired', state: 'gating' });
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.parked).toBeNull();
    expect(after?.revision).toBe(2);
  });

  it('test 6: a run not parked whose journal says parked waits facts-inconsistent; nothing written', async () => {
    const harness = await makeHarness(runRecord(), null);
    await conduct(harness, 'parked', NOW);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    expect(await harness.runJournal.listForRun(RUN_ID)).toHaveLength(1);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.revision).toBe(1);
  });

  it('test 7: a prepared attempt under no-capacity admission waits and asks the admission port once (K4-4b)', async () => {
    const harness = await makeHarness(runRecord(), attemptFixture());
    const result = await advance(harness);
    // This harness's admit port answers `admitted` (it writes no reservation), so the wait carries the mark.
    expect(result).toEqual({ outcome: 'waiting', reason: 'admission', admitted: true });
    expect(harness.admissionCalls).toEqual([
      {
        attemptId: 'attempt-example-1',
        workOrderId: 'wo-example-1',
        seatTool: 'opencode',
        worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
        nowIso: LATER,
      },
    ]);
    expect(await harness.runJournal.listForRun(RUN_ID)).toEqual([]);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.revision).toBe(1);
  });

  it('test 8: a collect act with no collect port wired reports not-wired and writes nothing', async () => {
    const harness = await makeHarness(runRecord(), attemptFixture({ state: 'running' }));
    await conduct(harness, 'collecting', NOW);
    const result = await advance(harness);
    // K4-6 built the collect act; this harness wires no collect port, so the
    // reached decision reports not-wired (the old not-built pin is superseded).
    expect(result).toEqual({ outcome: 'not-wired', step: 'collect' });
    expect(await harness.runJournal.listForRun(RUN_ID)).toHaveLength(1);
    expect(harness.reconcileCalls).toEqual([]);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.revision).toBe(1);
  });

  it('test 9: a dispatch reconcile without a runner records ambiguous worktree-unknown', async () => {
    const harness = await makeHarness(runRecord(), attemptFixture());
    const built = buildLaneRunStepKey({
      runId: RUN_ID,
      round: 0,
      step: 'dispatch',
      seatIndex: 0,
      attemptOrdinal: 1,
      head12: null,
      retry: null,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      throw new Error('fixture must build a dispatch key');
    }
    const intent = laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, built.key, 'attempt-example-1', NOW);
    const appended = await harness.runJournal.append(intent);
    expect(appended.outcome).toBe('appended');
    const result = await advance(harness);
    // K4-7 built the reconcile; this harness wires no runnerForAttempt, so the
    // worktree read records ambiguous worktree-unknown (the old not-built pin
    // is superseded).
    expect(result).toEqual({
      outcome: 'acted',
      step: 'dispatch',
      key: built.key,
      result: 'ambiguous',
      reasonCode: 'worktree-unknown',
    });
    expect(harness.reconcileCalls).toEqual([]);
    expect(harness.admissionCalls).toEqual([]);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.revision).toBe(1);
  });

  it('test 10: a cancel decision with no cancel port wired reports not-wired and writes nothing', async () => {
    const harness = await makeHarness(runRecord(), attemptFixture());
    const stop = await harness.runJournal.append(stopIntentEntry(harness, NOW, 1));
    expect(stop.outcome).toBe('appended');
    const result = await advance(harness);
    // K4-5 built the G4e cancel act; this harness wires no cancel port, so the
    // reached decision reports not-wired (the old not-built pin is superseded).
    expect(result).toEqual({ outcome: 'not-wired', step: 'stop' });
    expect(harness.reconcileCalls).toEqual([]);
    expect(harness.admissionCalls).toEqual([]);
    expect(await harness.runJournal.listForRun(RUN_ID)).toHaveLength(1);
    const after = await harness.runRepo.get(RUN_ID);
    expect(after?.revision).toBe(1);
  });

  /** G11a: the frozen brief serving a verified manifest with the limits dispatch needs. */
  const G11A_PROSE = '# Task\n\nFail on the first-pass seat.\n';
  const G11A_MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });

  function g11aAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
    return attemptFixture({
      briefDigest: simpleDeterministicHexDigest(G11A_PROSE + '\n' + G11A_MANIFEST),
      ...overrides,
    });
  }

  /** The run's journalled advance tokens (`next-seat-…` details), in journal order. */
  async function g11aAdvanceTokens(harness: Harness): Promise<string[]> {
    const entries = await harness.runJournal.listForRun(RUN_ID);
    return entries
      .filter((entry) => entry.kind === 'result' && entry.detail?.startsWith('next-seat-'))
      .map((entry) => entry.detail as string);
  }

  it('G11a test 11: a refused dispatch records exactly one final result whose detail names the next seat', async () => {
    const harness = await makeHarness(runRecord(), g11aAttempt(), { sameFamily: true });
    harness.setFrozenBrief(G11A_PROSE, G11A_MANIFEST);
    harness.setDispatchRefusal('rate-limited', 'HTTP 429 Too Many Requests');
    harness.setReservedAttemptIds(['attempt-example-1']);
    await conduct(harness, 'seat-failed', NOW);
    const result = await advance(harness);
    expect(result).toMatchObject({
      outcome: 'acted',
      step: 'dispatch',
      result: 'refused',
      reasonCode: 'runner-refused',
    });
    // One move per failure, journalled: the spent dispatch key carries the
    // advance token; no second result can ever be appended to it.
    expect(await g11aAdvanceTokens(harness)).toEqual(['next-seat-rate-limited-1']);
  });

  it('G11a test 12: the recorded advance, not a re-derivation, picks the next prepare seat', async () => {
    const harness = await makeHarness(runRecord(), g11aAttempt(), { sameFamily: true });
    harness.setFrozenBrief(G11A_PROSE, G11A_MANIFEST);
    harness.setDispatchRefusal('rate-limited', 'HTTP 429 Too Many Requests');
    harness.setReservedAttemptIds(['attempt-example-1']);
    await conduct(harness, 'seat-failed', NOW);
    await advance(harness);
    // Second advance: the cancelled attempt enters seat-failed; third advance:
    // seat-failed prepares at the RECORDED seat (the decider never re-picks).
    await advance(harness);
    const prepared = await advance(harness);
    expect(prepared).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    const attempts = await Promise.all(
      (await harness.runRepo.get(RUN_ID))?.attemptIds.map((id) => harness.attemptRepo.findAttemptById(id)) ?? [],
    );
    const latest = attempts[attempts.length - 1];
    expect(latest?.seatSelection?.seatIndex).toBe(1);
    expect(latest?.seatSelection?.role).toBe('first-pass');
    // Replay of the failure records no second move.
    expect(await g11aAdvanceTokens(harness)).toEqual(['next-seat-rate-limited-1']);
  });

  it('G11a test 13: an exhausted plan records next-seat-none and parks seat-plan-exhausted', async () => {
    const single = {
      version: 1 as const,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    };
    const attempt = g11aAttempt({ seatPlan: single });
    const harness = await makeHarness(runRecord(), attempt, { sameFamily: true });
    harness.setFrozenBrief(G11A_PROSE, G11A_MANIFEST);
    harness.setDispatchRefusal('rate-limited', 'HTTP 429 Too Many Requests');
    harness.setReservedAttemptIds(['attempt-example-1']);
    await conduct(harness, 'seat-failed', NOW);
    await advance(harness);
    expect(await g11aAdvanceTokens(harness)).toEqual(['next-seat-rate-limited-none']);
    // The exhausted round parks; no independent re-selection happens.
    await advance(harness);
    const parked = await advance(harness);
    expect(parked).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });
  });

  it('G11a test 14: an unbound family comparator fails closed and records no next seat', async () => {
    const harness = await makeHarness(runRecord(), g11aAttempt());
    harness.setFrozenBrief(G11A_PROSE, G11A_MANIFEST);
    harness.setDispatchRefusal('rate-limited', 'HTTP 429 Too Many Requests');
    harness.setReservedAttemptIds(['attempt-example-1']);
    // No family comparator is wired: the failure still records its outcome,
    // but with no next seat — the history fallback must never derive one.
    await conduct(harness, 'seat-failed', NOW);
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', result: 'refused', reasonCode: 'runner-refused' });
    expect(await g11aAdvanceTokens(harness)).toEqual(['next-seat-rate-limited-none']);
    // Fail closed: the exhausted advance parks the run; no independent
    // re-selection happens.
    await advance(harness);
    const parked = await advance(harness);
    expect(parked).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });
  });

  it('G11a test 15: an unmapped stop reason records next-seat-none and fails closed', async () => {
    const harness = await makeHarness(runRecord(), g11aAttempt(), { sameFamily: true });
    harness.setFrozenBrief(G11A_PROSE, G11A_MANIFEST);
    harness.setDispatchRefusal('unknown', 'Unknown runner refusal');
    harness.setReservedAttemptIds(['attempt-example-1']);
    await conduct(harness, 'seat-failed', NOW);
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', result: 'refused', reasonCode: 'runner-refused' });
    expect(await g11aAdvanceTokens(harness)).toEqual(['next-seat-none']);
    await advance(harness);
    const parked = await advance(harness);
    expect(parked).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });
  });

  it('G11a test 16: an unbound family comparator fails closed when recorded advance is absent and reviewer seats exist', async () => {
    const withReview = {
      ...SEAT_PLAN,
      review: [{ id: 'rev-1', model: 'model-reviewer-1', tool: 'opencode' }],
    };
    const harness = await makeHarness(runRecord(), g11aAttempt({ state: 'cancelled', seatPlan: withReview }));
    await conduct(harness, 'seat-failed', NOW);
    const parked = await advance(harness);
    expect(parked).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });
  });

  it('G11a test 17: a cancelled attempt with no reviewer seats moves to the next seat without a family comparator', async () => {
    const harness = await makeHarness(runRecord(), g11aAttempt({ state: 'cancelled' }));
    await conduct(harness, 'seat-failed', NOW);
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
  });
});
