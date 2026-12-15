/**
 * A resume after a transient collect refusal (the frozen manifest could not
 * be read) reads the manifest again under the next collect retry key; a
 * permanent refusal (a readable manifest whose digest does not match) keeps
 * refusing, and the digest check is never weakened. Every store is in-memory.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry, planCollectManifestRetry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { CollectAttemptArtifactsRequest, CollectAttemptArtifactsResult } from '../../ports/in/CollectAttemptArtifactsPort.in-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { classifyCollectManifestRead } from '../advance-lane-run/frozen-manifest.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const RESUME_AT = '2026-10-27T10:02:00.000Z';
const AFTER = '2026-10-27T10:03:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROSE = '# brief\n';
const GOOD_MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
const OTHER_MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [], changed: true });
const BRIEF_DIGEST = simpleDeterministicHexDigest(PROSE + '\n' + GOOD_MANIFEST);

const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: 'model-example-1',
  variant: null,
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const COLLECTED_ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present',
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'repo-example-1',
  baseCommit: COMMIT,
  ownedPaths: ['src'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function endedAttempt(): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'ended',
    outcome: null,
    briefDigest: BRIEF_DIGEST,
    briefPackagePath: '.lane/brief-package',
    sessionId: 'session-example-1',
    completionReceipt: {
      attemptId: 'attempt-example-1',
      sessionId: 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function runRecord(): LaneRunRecord {
  const result = LaneRun.create({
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
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function collectKey(retry: number | null = null, attemptOrdinal: number | null = 1): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'collect', seatIndex: 0, attemptOrdinal, head12: null, retry,
  });
  if (!built.ok) {
    throw new Error('fixture must build a collect key');
  }
  return built.key;
}

type ManifestServe =
  | { readonly mode: 'throw' }
  | { readonly mode: 'null' }
  | { readonly mode: 'serve'; readonly prose: string; readonly manifest: string };

const GOOD: ManifestServe = { mode: 'serve', prose: PROSE, manifest: GOOD_MANIFEST };

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  readonly collectRequests: CollectAttemptArtifactsRequest[];
  readonly reads: { count: number };
  serve: ManifestServe;
  collectAnswer: (request: CollectAttemptArtifactsRequest) => Promise<CollectAttemptArtifactsResult>;
}

async function makeHarness(initial: ManifestServe): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const collectRequests: CollectAttemptArtifactsRequest[] = [];
  const reads = { count: 0 };
  let next = 0;
  const harness: Harness = {
    runRepo,
    runJournal,
    collectRequests,
    reads,
    serve: initial,
    collectAnswer: async (request) => {
      const existing = await attemptRepo.findAttemptById(request.attemptId);
      await attemptRepo.saveAttempt({
        ...(existing ?? endedAttempt()),
        revision: (existing?.revision ?? 0) + 1,
        state: 'collected',
        artifacts: COLLECTED_ARTIFACTS,
        updatedAtIso: LATER,
      });
      return { outcome: 'collected', artifacts: COLLECTED_ARTIFACTS };
    },
    deps: undefined as unknown as AdvanceLaneRunDependencies,
  };
  const serveRead = (pick: (serve: Extract<ManifestServe, { mode: 'serve' }>) => string) => async (): Promise<string | null> => {
    reads.count += 1;
    if (harness.serve.mode === 'throw') {
      throw new Error('read failed');
    }
    return harness.serve.mode === 'null' ? null : pick(harness.serve);
  };
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    isProxy: types.isProxy,
    artifactPort: {
      readBriefManifest: serveRead((serve) => serve.manifest),
      readBriefFile: serveRead((serve) => serve.prose),
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'active' }) as never },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    newUlid: () => {
      const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
      next += 1;
      return id;
    },
    collectAttemptArtifacts: {
      collectAttemptArtifacts: async (request) => {
        collectRequests.push(request);
        return harness.collectAnswer(request);
      },
    },
    commitEditOnlyAttempt: {
      commitEditOnlyAttempt: async () => ({ outcome: 'committed', headCommit: COMMIT, alreadyCommitted: false }),
    },
  };
  (harness as { deps: AdvanceLaneRunDependencies }).deps = deps;
  expect((await runRepo.create(runRecord())).outcome).toBe('saved');
  expect((await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: '2026-10-27T10:05:00.000Z', nowIso: NOW })).outcome).toBe('saved');
  await attemptRepo.saveAttempt(endedAttempt());
  const conducted = await runJournal.append(laneRunConductEntry(deps.newUlid(), RUN_ID, 'collecting' as LaneRunStateValue, NOW));
  expect(conducted.outcome).toBe('appended');
  return harness;
}

function advance(harness: Harness, nowIso: string = LATER) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso,
  });
}

async function resumeWith(
  harness: Harness,
  journal: LaneRunJournalPort = harness.runJournal,
  withProxyDetector = true,
) {
  const saved = await harness.runRepo.get(RUN_ID);
  const resume = new ResumeLaneRunUseCase({
    runRepo: harness.runRepo,
    runJournal: journal,
    newUlid: harness.deps.newUlid,
    ...(withProxyDetector ? { isProxy: types.isProxy } : {}),
  });
  const requested = await resume.requestResume({
    runId: RUN_ID, via: 'cli', expectedRevision: saved?.revision, entryId: harness.deps.newUlid(), nowIso: RESUME_AT,
  });
  expect(requested.outcome).toBe('resume-recorded');
  return resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: RESUME_AT });
}

async function collectEntries(harness: Harness): Promise<readonly LaneRunJournalEntryRecord[]> {
  return (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.key !== null && entry.key.includes('/collect/'));
}

async function refusalDetail(harness: Harness, key: string): Promise<string | null | undefined> {
  const result = (await harness.runJournal.listForKey(key)).find((entry) => entry.kind === 'result');
  return result === undefined ? undefined : result.detail;
}

const WAITING_UNREADABLE = { outcome: 'waiting', reason: 'manifest-unreadable' } as const;

/** RSTPARK1b: the two bounded transient waits before an unreadable manifest refuses. */
async function waitOutUnreadable(harness: Harness): Promise<void> {
  expect(await advance(harness)).toEqual(WAITING_UNREADABLE);
  expect(await advance(harness)).toEqual(WAITING_UNREADABLE);
}

const PARKED_COLLECT = { outcome: 'parked', reason: 'step-refused', qualifier: 'collect' } as const;

describe('collect refusal and resume', () => {
  it('a throwing manifest read returns cause threw and journals collect-refused with detail manifest-unreadable', async () => {
    const harness = await makeHarness({ mode: 'throw' });
    const classified = await classifyCollectManifestRead(endedAttempt(), harness.deps.artifactPort);
    expect(classified).toEqual({ kind: 'manifest-unreadable', cause: 'threw' });
    await waitOutUnreadable(harness);
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(), result: 'refused', reasonCode: 'collect-refused',
    });
    expect(await refusalDetail(harness, collectKey())).toBe('manifest-unreadable');
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('a null manifest read returns cause null and journals collect-refused with detail manifest-unreadable', async () => {
    const harness = await makeHarness({ mode: 'null' });
    const classified = await classifyCollectManifestRead(endedAttempt(), harness.deps.artifactPort);
    expect(classified).toEqual({ kind: 'manifest-unreadable', cause: 'null' });
    await waitOutUnreadable(harness);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', result: 'refused', reasonCode: 'collect-refused' });
    expect(await refusalDetail(harness, collectKey())).toBe('manifest-unreadable');
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('resume after a transient collect refusal re-reads the manifest and collects', async () => {
    for (const mode of ['null', 'throw'] as const) {
      const harness = await makeHarness({ mode });
      await waitOutUnreadable(harness);
      expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', result: 'refused' });
      expect(await refusalDetail(harness, collectKey())).toBe('manifest-unreadable');
      expect(harness.collectRequests).toHaveLength(0);
      // Without a resume the stored refusal is replayed and nothing is read again.
      expect(await advance(harness)).toEqual(PARKED_COLLECT);
      const readsWhileParked = harness.reads.count;
      expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
      expect(harness.reads.count).toBe(readsWhileParked);

      harness.serve = GOOD;
      const applied = await resumeWith(harness);
      expect(applied).toMatchObject({ outcome: 'resumed', to: 'collecting' });
      expect(await advance(harness, AFTER)).toEqual({
        outcome: 'acted', step: 'collect', key: collectKey(1), result: 'completed', reasonCode: 'collected',
      });
      expect(harness.collectRequests).toHaveLength(1);
      expect((await harness.runJournal.listForKey(collectKey(1))).some((entry) => entry.kind === 'intent')).toBe(true);
    }
  });

  it('resume after a permanent digest mismatch refuses again and does not collect', async () => {
    const harness = await makeHarness({ mode: 'serve', prose: PROSE, manifest: OTHER_MANIFEST });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', result: 'refused', reasonCode: 'collect-refused' });
    expect(await refusalDetail(harness, collectKey())).toBe('digest-mismatch');
    expect(await advance(harness)).toEqual(PARKED_COLLECT);
    const readsBeforeResume = harness.reads.count;

    // The manifest becomes readable and correct, but the recorded refusal was a mismatch: no retry is minted.
    harness.serve = GOOD;
    expect(await resumeWith(harness)).toMatchObject({ outcome: 'resumed', to: 'collecting' });
    expect(await advance(harness, AFTER)).toEqual(PARKED_COLLECT);
    expect((await collectEntries(harness)).some((entry) => entry.key === collectKey(1))).toBe(false);
    expect(harness.collectRequests).toHaveLength(0);
    expect(harness.reads.count).toBe(readsBeforeResume);
  });

  it('a second advance after a journaled collect refusal parks and does not read the manifest again', async () => {
    const harness = await makeHarness({ mode: 'null' });
    await waitOutUnreadable(harness);
    await advance(harness);
    const reads = harness.reads.count;
    expect(reads).toBeGreaterThan(0);
    expect(await advance(harness)).toEqual(PARKED_COLLECT);
    expect(harness.reads.count).toBe(reads);
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('a second advance after a journaled collected result does not call the collector', async () => {
    const harness = await makeHarness(GOOD);
    // The collector answers collected without saving the attempt, so it stays ended.
    harness.collectAnswer = async () => ({ outcome: 'collected', artifacts: COLLECTED_ARTIFACTS });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', result: 'completed', reasonCode: 'collected' });
    expect(harness.collectRequests).toHaveLength(1);
    await advance(harness);
    await advance(harness);
    expect(harness.collectRequests).toHaveLength(1);
  });

  it('a readable manifest that is not a JSON object journals collect-refused with a null detail and resume does not mint', async () => {
    for (const bytes of ['[1,2]', '"text"', '{not json']) {
      const attemptDigest = simpleDeterministicHexDigest(PROSE + '\n' + bytes);
      const harness = await makeHarness({ mode: 'serve', prose: PROSE, manifest: bytes });
      const attemptRepo = harness.deps.attemptRepo;
      await attemptRepo.saveAttempt({ ...endedAttempt(), revision: 1, briefDigest: attemptDigest });
      expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', result: 'refused', reasonCode: 'collect-refused' });
      expect(await refusalDetail(harness, collectKey())).toBeNull();
      expect(await advance(harness)).toEqual(PARKED_COLLECT);
      harness.serve = GOOD;
      await attemptRepo.saveAttempt({ ...endedAttempt(), revision: 2, briefDigest: BRIEF_DIGEST });
      expect(await resumeWith(harness)).toMatchObject({ outcome: 'resumed', to: 'collecting' });
      expect(await advance(harness, AFTER)).toEqual(PARKED_COLLECT);
      expect((await collectEntries(harness)).some((entry) => entry.key === collectKey(1))).toBe(false);
      expect(harness.collectRequests).toHaveLength(0);
    }
  });

  it('a collector refusal journals collect-refused with a null detail and resume does not mint', async () => {
    const harness = await makeHarness(GOOD);
    harness.collectAnswer = async () => ({ outcome: 'refused', reason: 'collector said no' }) as never;
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', result: 'refused', reasonCode: 'collect-refused' });
    expect(harness.collectRequests).toHaveLength(1);
    expect(await refusalDetail(harness, collectKey())).toBeNull();
    expect(await advance(harness)).toEqual(PARKED_COLLECT);
    expect(await resumeWith(harness)).toMatchObject({ outcome: 'resumed', to: 'collecting' });
    expect(await advance(harness, AFTER)).toEqual(PARKED_COLLECT);
    expect((await collectEntries(harness)).some((entry) => entry.key === collectKey(1))).toBe(false);
    expect(harness.collectRequests).toHaveLength(1);
  });

  it('a resume without a proxy detector mints nothing and replays the stored refusal', async () => {
    const harness = await makeHarness({ mode: 'null' });
    await waitOutUnreadable(harness);
    await advance(harness);
    await advance(harness);
    harness.serve = GOOD;
    expect(await resumeWith(harness, harness.runJournal, false)).toMatchObject({ outcome: 'resumed', to: 'collecting' });
    expect(await advance(harness, AFTER)).toEqual(PARKED_COLLECT);
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('a duplicate-key answer on the collect retry intent still resumes, and a failed conduct append after a successful mint returns journal-refused', async () => {
    // Duplicate-key on the mint: the resume still conducts and returns resumed.
    const dup = await makeHarness({ mode: 'null' });
    await waitOutUnreadable(dup);
    await advance(dup);
    await advance(dup);
    dup.serve = GOOD;
    const dupJournal: LaneRunJournalPort = Object.create(dup.runJournal) as LaneRunJournalPort;
    let duplicateHits = 0;
    (dupJournal as { append: LaneRunJournalPort['append'] }).append = async (entry, fence) => {
      if (entry.kind === 'intent' && entry.key === collectKey(1)) {
        duplicateHits += 1;
        return { outcome: 'refused', reason: 'duplicate-key', detail: null };
      }
      return dup.runJournal.append(entry, fence);
    };
    expect(await resumeWith(dup, dupJournal)).toMatchObject({ outcome: 'resumed', to: 'collecting' });
    expect(duplicateHits).toBe(1);
    expect((await dup.runJournal.listForKey(collectKey(1))).some((entry) => entry.kind === 'intent')).toBe(false);

    // A failed conduct append after a successful mint refuses and does not conduct.
    const failing = await makeHarness({ mode: 'null' });
    await waitOutUnreadable(failing);
    await advance(failing);
    await advance(failing);
    failing.serve = GOOD;
    const failJournal: LaneRunJournalPort = Object.create(failing.runJournal) as LaneRunJournalPort;
    (failJournal as { append: LaneRunJournalPort['append'] }).append = async (entry, fence) => {
      if (entry.kind === 'conduct' && entry.state === 'collecting') {
        return { outcome: 'refused', reason: 'duplicate-key', detail: 'forced' };
      }
      return failing.runJournal.append(entry, fence);
    };
    const refused = await resumeWith(failing, failJournal);
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    expect((await failing.runRepo.get(RUN_ID))?.parked).not.toBeNull();
    expect((await failing.runJournal.listForKey(collectKey(1))).some((entry) => entry.kind === 'intent')).toBe(true);
    // The parked run still reconciles the minted collect key on the next advance.
    expect(await advance(failing, AFTER)).toMatchObject({
      outcome: 'acted', step: 'collect', key: collectKey(1), result: 'completed', reasonCode: 'collected',
    });
    expect(failing.collectRequests).toHaveLength(1);
  });
});

function intent(key: string, runId: string = RUN_ID): LaneRunJournalEntryRecord {
  return laneRunIntentEntry('01JB0000000000000000000001', runId, key, null, NOW);
}

function result(
  key: string,
  detail: string | null,
  reasonCode: LaneRunResultReasonCode = 'collect-refused',
  outcome: 'refused' | 'completed' | 'ambiguous' = 'refused',
  runId: string = RUN_ID,
): LaneRunJournalEntryRecord {
  return laneRunResultEntry('01JB0000000000000000000002', runId, key, outcome, reasonCode, NOW, detail);
}

const TRANSIENT_JOURNAL = (): LaneRunJournalEntryRecord[] => [intent(collectKey()), result(collectKey(), 'manifest-unreadable')];

const MINT_RETRY1 = { kind: 'mint', key: collectKey(1), retry: 1 } as const;

describe('planCollectManifestRetry', () => {
  const plan = (entries: unknown, runId: unknown = RUN_ID, round: unknown = 0, isProxy: unknown = types.isProxy) =>
    planCollectManifestRetry(entries, runId, round, isProxy);

  it('planCollectManifestRetry mints retry1 only for a manifest-unreadable result', () => {
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
    for (const detail of ['digest-mismatch', null, 'something-else']) {
      expect(plan([intent(collectKey()), result(collectKey(), detail)])).toEqual({ kind: 'none' });
    }
    // The transient refusal of the retry itself mints the next retry.
    expect(plan([...TRANSIENT_JOURNAL(), intent(collectKey(1)), result(collectKey(1), 'manifest-unreadable')])).toEqual({
      kind: 'mint', key: collectKey(2), retry: 2,
    });
  });

  it('an unrecognized detail, missing result, ambiguous or completed result, or another run returns none', () => {
    expect(plan([intent(collectKey()), result(collectKey(), 'manifest-unreadable-ish')])).toEqual({ kind: 'none' });
    expect(plan([intent(collectKey())])).toEqual({ kind: 'none' });
    expect(plan([intent(collectKey()), result(collectKey(), 'manifest-unreadable', 'collect-refused', 'ambiguous')])).toEqual({ kind: 'none' });
    expect(plan([intent(collectKey()), result(collectKey(), 'manifest-unreadable', 'collected', 'completed')])).toEqual({ kind: 'none' });
    const otherRun = 'run-01JB0000000000000000000009';
    expect(plan([intent(collectKey(), otherRun), result(collectKey(), 'manifest-unreadable', 'collect-refused', 'refused', otherRun)])).toEqual({ kind: 'none' });
  });

  it('a legacy collect key with no attempt ordinal returns none', () => {
    const legacy = `${RUN_ID}/r0/collect/0`;
    expect(plan([intent(legacy), result(legacy, 'manifest-unreadable')])).toEqual({ kind: 'none' });
  });

  it('a transient refusal at retry 9 returns none', () => {
    expect(plan([intent(collectKey(9)), result(collectKey(9), 'manifest-unreadable')])).toEqual({ kind: 'none' });
    expect(plan([intent(collectKey(8)), result(collectKey(8), 'manifest-unreadable')])).toEqual({
      kind: 'mint', key: collectKey(9), retry: 9,
    });
  });

  it('an existing unread retry intent returns none', () => {
    expect(plan([...TRANSIENT_JOURNAL(), intent(collectKey(1))])).toEqual({ kind: 'none' });
  });

  it('a non-function isProxy returns none and does not throw', () => {
    for (const bad of [undefined, null, 'x', {}, 1]) {
      expect(planCollectManifestRetry(TRANSIENT_JOURNAL(), RUN_ID, 0, bad)).toEqual({ kind: 'none' });
    }
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
  });

  it('null entries and undefined entries return none', () => {
    expect(plan(null)).toEqual({ kind: 'none' });
    expect(plan(undefined)).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
  });

  it('a non-array entries value returns none', () => {
    expect(plan({ 0: intent(collectKey()), length: 1 })).toEqual({ kind: 'none' });
    expect(plan('entries')).toEqual({ kind: 'none' });
    expect(plan(7)).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
  });

  it('a sparse journal array returns none, and a dense copy of the same entries mints retry1', () => {
    const sparse: LaneRunJournalEntryRecord[] = [];
    sparse[0] = intent(collectKey());
    sparse[2] = result(collectKey(), 'manifest-unreadable');
    expect(plan(sparse)).toEqual({ kind: 'none' });
    expect(plan([sparse[0], sparse[2]])).toEqual(MINT_RETRY1);
  });

  it('a numeric runId returns none and a string round returns none', () => {
    expect(plan(TRANSIENT_JOURNAL(), 12)).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL(), 'not-a-run-id')).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL(), RUN_ID, '0')).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL(), RUN_ID, 3)).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL(), RUN_ID, 0)).toEqual(MINT_RETRY1);
  });

  it('a journal entry with a throwing getter returns none and the getter is not called', () => {
    let called = 0;
    const hostile = { ...result(collectKey(), 'manifest-unreadable') } as Record<string, unknown>;
    Object.defineProperty(hostile, 'detail', {
      enumerable: true,
      get() {
        called += 1;
        throw new Error('getter must not run');
      },
    });
    expect(plan([intent(collectKey()), hostile])).toEqual({ kind: 'none' });
    expect(called).toBe(0);
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
  });

  it('a Proxy wrapping a valid journal returns none, and the same journal without a Proxy mints retry1', () => {
    const valid = TRANSIENT_JOURNAL();
    expect(plan(new Proxy(valid, {}))).toEqual({ kind: 'none' });
    expect(plan([valid[0], new Proxy({ ...valid[1] }, {})])).toEqual({ kind: 'none' });
    expect(plan(valid)).toEqual(MINT_RETRY1);
  });

  it('an array-like object with an enormous length returns none without iterating that length', () => {
    let reads = 0;
    const arrayLike = new Proxy({ 0: intent(collectKey()), length: 1e9 }, {
      get(target, property, receiver) {
        reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(plan(arrayLike)).toEqual({ kind: 'none' });
    expect(reads).toBe(0);
    expect(plan({ 0: intent(collectKey()), length: 1e9 })).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
  });

  it('an enormous array returns none', () => {
    expect(plan(new Array<unknown>(1_000_000))).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
  });

  it('an entry with __proto__, constructor, and prototype still mints retry1 when detail is manifest-unreadable', () => {
    const polluted = JSON.parse(
      JSON.stringify({ ...result(collectKey(), 'manifest-unreadable') }).replace(
        '{',
        '{"__proto__":{"detail":"digest-mismatch"},"constructor":{"x":1},"prototype":{"y":2},',
      ),
    ) as unknown;
    expect(Object.hasOwn(polluted as object, '__proto__')).toBe(true);
    expect(plan([intent(collectKey()), polluted])).toEqual(MINT_RETRY1);
    expect(() => plan([polluted])).not.toThrow();
    expect(plan([intent(collectKey()), result(collectKey(), 'digest-mismatch')])).toEqual({ kind: 'none' });
  });

  it('a journal longer than 4096 entries returns none', () => {
    // The filler sits on a non-collect key, so only the 4096 cap can refuse the journal.
    const built = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'prepare', seatIndex: 0, attemptOrdinal: 1, head12: null, retry: null,
    });
    if (!built.ok) {
      throw new Error('fixture must build a prepare key');
    }
    const filler = (): LaneRunJournalEntryRecord => result(built.key, null, 'prepared', 'completed', RUN_ID);
    const fill = (count: number) => [...TRANSIENT_JOURNAL(), ...Array.from({ length: count }, () => filler())];
    expect(plan(fill(4000))).toEqual(MINT_RETRY1);
    expect(plan(fill(4200))).toEqual({ kind: 'none' });
    expect(plan(TRANSIENT_JOURNAL())).toEqual(MINT_RETRY1);
  });
});

describe('CB26: an ambiguous collect abandoned by a resume takes a fresh key', () => {
  const unknownCommit = async () => ({ outcome: 'unknown', reason: 'host unreadable', step: 'diff', code: 'diff-error' }) as never;
  const committed = async () => ({ outcome: 'committed', headCommit: COMMIT, alreadyCommitted: false }) as never;

  async function parkedAmbiguous(): Promise<Harness> {
    const harness = await makeHarness(GOOD);
    const deps = harness.deps as unknown as { commitEditOnlyAttempt: { commitEditOnlyAttempt: () => Promise<never> } };
    deps.commitEditOnlyAttempt = { commitEditOnlyAttempt: unknownCommit };
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', key: collectKey(), result: 'ambiguous' });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'collect' });
    deps.commitEditOnlyAttempt = { commitEditOnlyAttempt: committed };
    return harness;
  }

  it('resume then advance collects under the retry key and the run proceeds', async () => {
    const harness = await parkedAmbiguous();
    expect(await resumeWith(harness)).toMatchObject({ outcome: 'resumed', to: 'collecting' });
    expect(await advance(harness, AFTER)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(1), result: 'completed', reasonCode: 'collected',
    });
    expect(harness.collectRequests).toHaveLength(1);
    const next = await advance(harness, AFTER);
    expect(next).not.toMatchObject({ outcome: 'refused' });
    expect(next).not.toMatchObject({ step: 'collect' });
  });

  it('a restart between the abandon and the mint, and one after it, compute the same retry key and collect once', async () => {
    const harness = await parkedAmbiguous();
    const retryIntents = async () => (await collectEntries(harness)).filter((entry) => entry.kind === 'intent' && entry.key === collectKey(1));
    // First apply: the abandon result lands, then the mint of the retry intent fails (a crash window).
    const crashing: LaneRunJournalPort = Object.create(harness.runJournal) as LaneRunJournalPort;
    (crashing as { append: LaneRunJournalPort['append'] }).append = async (entry, fence) =>
      entry.kind === 'intent' && entry.key === collectKey(1)
        ? ({ outcome: 'refused', reason: 'journal-refused', detail: null } as never)
        : harness.runJournal.append(entry, fence);
    expect(await resumeWith(harness, crashing)).toMatchObject({ outcome: 'refused', reason: 'journal-refused' });
    expect(await retryIntents()).toHaveLength(0);
    // A fresh resume use case rebuilds its state from the journal and mints the same key.
    const restarted = new ResumeLaneRunUseCase({
      runRepo: harness.runRepo, runJournal: harness.runJournal, newUlid: harness.deps.newUlid, isProxy: types.isProxy,
    });
    expect(await restarted.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: RESUME_AT }))
      .toMatchObject({ outcome: 'resumed', to: 'collecting' });
    expect(await retryIntents()).toHaveLength(1);
    // A fresh advance instance (a restart after the mint) reconciles that key: one collect, no retry2.
    expect(await advance(harness, AFTER)).toMatchObject({ key: collectKey(1), result: 'completed' });
    await advance(harness, AFTER);
    expect(await retryIntents()).toHaveLength(1);
    expect((await collectEntries(harness)).some((entry) => entry.key === collectKey(2))).toBe(false);
    expect(harness.collectRequests).toHaveLength(1);
    // The planner over the final journal mints nothing more.
    expect(planCollectManifestRetry(await harness.runJournal.listForRun(RUN_ID), RUN_ID, 0, types.isProxy)).toEqual({ kind: 'none' });
  });

  /** A harness whose collect intent append is refused with `refusal` while `active.on` holds (for the key `keyOf`). */
  async function spentHarness(refusal: 'duplicate-key' | 'journal-refused', key: string = collectKey()) {
    const harness = await makeHarness(GOOD);
    const active = { on: true };
    const spent: LaneRunJournalPort = Object.create(harness.runJournal) as LaneRunJournalPort;
    (spent as { append: LaneRunJournalPort['append'] }).append = async (entry, fence) =>
      active.on && entry.kind === 'intent' && entry.key === key
        ? ({ outcome: 'refused', reason: refusal, detail: null } as never)
        : harness.runJournal.append(entry, fence);
    (harness.deps as { runJournal: LaneRunJournalPort }).runJournal = spent;
    return { harness, active };
  }

  it('a spent collect key refused duplicate-key on three consecutive passes parks intent-key-spent', async () => {
    const { harness } = await spentHarness('duplicate-key');
    expect(await advance(harness)).toMatchObject({ outcome: 'refused', journalRefusal: 'duplicate-key' });
    expect(await advance(harness)).toMatchObject({ outcome: 'refused', journalRefusal: 'duplicate-key' });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'intent-key-spent', qualifier: null });
    expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).toBe('intent-key-spent');
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('refusals with another reason never park', async () => {
    const { harness } = await spentHarness('journal-refused');
    for (let pass = 0; pass < 5; pass += 1) {
      expect(await advance(harness)).toMatchObject({ outcome: 'refused', journalRefusal: 'journal-refused' });
    }
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
  });

  it('duplicate-key refusals of a key the collect step does not use never park', async () => {
    const { harness } = await spentHarness('duplicate-key', collectKey(1));
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'collect', key: collectKey() });
    for (let pass = 0; pass < 3; pass += 1) {
      await advance(harness);
    }
    expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).not.toBe('intent-key-spent');
  });

  it('a manifest-unreadable wait between duplicate-key refusals breaks the streak', async () => {
    const { harness } = await spentHarness('duplicate-key');
    const dup = { outcome: 'refused', journalRefusal: 'duplicate-key' };
    expect(await advance(harness)).toMatchObject(dup);
    expect(await advance(harness)).toMatchObject(dup);
    // An early return of the collect path: the manifest cannot be read, so the pass waits.
    harness.serve = { mode: 'null' };
    expect(await advance(harness)).toEqual(WAITING_UNREADABLE);
    harness.serve = GOOD;
    expect(await advance(harness)).toMatchObject(dup);
    expect(await advance(harness)).toMatchObject(dup);
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'intent-key-spent', qualifier: null });
  });

  async function resetMarkers(harness: Harness): Promise<number> {
    const entries = (await harness.deps.executionJournal.listJournalEntriesForAttempt('attempt-example-1')) as readonly { detail?: unknown }[];
    return entries.filter((entry) => entry.detail === 'intent-key-spent-reset').length;
  }

  it('quiet passes with no prior refusal write no reset marker', async () => {
    const harness = await makeHarness({ mode: 'null' });
    for (let pass = 0; pass < 50; pass += 1) {
      await advance(harness);
    }
    expect(await resetMarkers(harness)).toBe(0);
  });

  it('one refusal followed by fifty quiet passes writes exactly one reset marker', async () => {
    const { harness, active } = await spentHarness('duplicate-key');
    expect(await advance(harness)).toMatchObject({ outcome: 'refused', journalRefusal: 'duplicate-key' });
    active.on = false;
    harness.serve = { mode: 'null' };
    for (let pass = 0; pass < 50; pass += 1) {
      await advance(harness);
    }
    expect(await resetMarkers(harness)).toBe(1);
  });

  it('non-consecutive refusals do not park: another outcome in between resets the count', async () => {
    const { harness, active } = await spentHarness('duplicate-key');
    const dup = { outcome: 'refused', journalRefusal: 'duplicate-key' };
    expect(await advance(harness)).toMatchObject(dup);
    expect(await advance(harness)).toMatchObject(dup);
    // A pass ending in a different refusal ends the run of duplicate-key refusals.
    const original = (harness.deps.runJournal as { append: LaneRunJournalPort['append'] }).append;
    (harness.deps.runJournal as { append: LaneRunJournalPort['append'] }).append = async (entry, fence) =>
      entry.kind === 'intent' && entry.key === collectKey()
        ? ({ outcome: 'refused', reason: 'journal-refused', detail: null } as never)
        : original(entry, fence);
    expect(await advance(harness)).toMatchObject({ outcome: 'refused', journalRefusal: 'journal-refused' });
    (harness.deps.runJournal as { append: LaneRunJournalPort['append'] }).append = original;
    expect(active.on).toBe(true);
    expect(await advance(harness)).toMatchObject(dup);
    expect(await advance(harness)).toMatchObject(dup);
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'intent-key-spent', qualifier: null });
  });
});
