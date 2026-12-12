/**
 * An unreadable frozen manifest at collect (a read that threw or returned
 * null) is transient: it waits up to twice per collect key, counted in the
 * execution journal, before collect-refused with detail manifest-unreadable.
 * A readable but invalid manifest refuses at once. Every store is in-memory.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { CollectAttemptArtifactsRequest, CollectAttemptArtifactsResult } from '../../ports/in/CollectAttemptArtifactsPort.in-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { UNRESOLVABLE_HOST_ERROR_NAME } from '../advance-lane-run/frozen-manifest.js';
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
  readonly executionJournal: ExecutionJournalAdapter;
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
    executionJournal,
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

function advance(harness: Harness, nowIso: string = LATER, deps: AdvanceLaneRunDependencies = harness.deps) {
  return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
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

const WAITING = { outcome: 'waiting', reason: 'manifest-unreadable' } as const;
const PARKED_COLLECT = { outcome: 'parked', reason: 'step-refused', qualifier: 'collect' } as const;
const ATTEMPT_ID = 'attempt-example-1';

async function waitEntries(harness: Harness) {
  const entries = await harness.executionJournal.listJournalEntriesForAttempt(ATTEMPT_ID);
  return entries.filter((entry) => entry.detail === 'frozen-manifest-unreadable');
}

function withJournal(harness: Harness, journal: unknown): AdvanceLaneRunDependencies {
  return { ...harness.deps, executionJournal: journal as ExecutionJournalPort };
}

/** An execution journal over the harness store with chosen faults. */
function faultyJournal(harness: Harness, fault: 'throw' | 'non-array' | 'no-append' | 'proxy'): ExecutionJournalPort {
  const base = harness.executionJournal;
  const list = async (attemptId: string): Promise<readonly unknown[]> => {
    if (fault === 'throw') {
      throw new Error('journal list failed');
    }
    if (fault === 'non-array') {
      return { length: 0 } as unknown as readonly unknown[];
    }
    if (fault === 'proxy') {
      return new Proxy([...(await base.listJournalEntriesForAttempt(attemptId))], {});
    }
    return base.listJournalEntriesForAttempt(attemptId);
  };
  const wrapped = Object.create(base) as Record<string, unknown>;
  wrapped.listJournalEntriesForAttempt = list;
  if (fault === 'no-append') {
    wrapped.appendJournalEntry = undefined;
  }
  return wrapped as unknown as ExecutionJournalPort;
}

describe('collect retries an unreadable frozen manifest', () => {
  it('a thrown or null frozen-manifest read at collect waits manifest-unreadable, journals one refused collect entry, and does not call the collector', async () => {
    for (const mode of ['throw', 'null'] as const) {
      const harness = await makeHarness({ mode });
      expect(await advance(harness)).toEqual(WAITING);
      const entries = await waitEntries(harness);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'collect', status: 'refused', detail: 'frozen-manifest-unreadable', attemptId: ATTEMPT_ID,
      });
      expect(harness.collectRequests).toHaveLength(0);
      // An initial wait appends no run-journal intent.
      expect(await collectEntries(harness)).toHaveLength(0);
    }
  });

  it('after one thrown read, a readable manifest at collect collects once', async () => {
    const harness = await makeHarness({ mode: 'throw' });
    expect(await advance(harness)).toEqual(WAITING);
    harness.serve = GOOD;
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(), result: 'completed', reasonCode: 'collected',
    });
    expect(harness.collectRequests).toHaveLength(1);
    expect(await waitEntries(harness)).toHaveLength(1);
  });

  it('two journalled unreadable collect reads stay waiting, and the third unreadable read returns acted collect-refused with detail manifest-unreadable without calling the collector; the next advance parks step-refused collect', async () => {
    const harness = await makeHarness({ mode: 'null' });
    expect(await advance(harness)).toEqual(WAITING);
    expect(await advance(harness)).toEqual(WAITING);
    expect(await waitEntries(harness)).toHaveLength(2);
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(), result: 'refused', reasonCode: 'collect-refused',
    });
    expect(await refusalDetail(harness, collectKey())).toBe('manifest-unreadable');
    expect(harness.collectRequests).toHaveLength(0);
    expect(await waitEntries(harness)).toHaveLength(2);
    expect(await advance(harness)).toEqual(PARKED_COLLECT);
  });

  it('after COLRES1 resumes a parked collect refusal onto retry1, two unreadable reads wait manifest-unreadable for retry1 before a readable manifest collects', async () => {
    const harness = await makeHarness({ mode: 'null' });
    expect(await advance(harness)).toEqual(WAITING);
    expect(await advance(harness)).toEqual(WAITING);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', result: 'refused', reasonCode: 'collect-refused' });
    expect(await advance(harness)).toEqual(PARKED_COLLECT);
    expect(await resumeWith(harness)).toMatchObject({ outcome: 'resumed', to: 'collecting' });
    // The resumed key restarts the bound: two more waits, still unreadable.
    expect(await advance(harness, AFTER)).toEqual(WAITING);
    expect(await advance(harness, AFTER)).toEqual(WAITING);
    const waits = await waitEntries(harness);
    expect(waits.filter((entry) => entry.id.includes(`:collect:${collectKey()}:`))).toHaveLength(2);
    expect(waits.filter((entry) => entry.id.includes(`:collect:${collectKey(1)}:`))).toHaveLength(2);
    expect(harness.collectRequests).toHaveLength(0);
    harness.serve = GOOD;
    expect(await advance(harness, AFTER)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(1), result: 'completed', reasonCode: 'collected',
    });
    expect(harness.collectRequests).toHaveLength(1);
  });

  it('a readable manifest whose digest does not match refuses collect with collect-refused and detail digest-mismatch on the first advance and journals no wait entry', async () => {
    const harness = await makeHarness({ mode: 'serve', prose: PROSE, manifest: OTHER_MANIFEST });
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(), result: 'refused', reasonCode: 'collect-refused',
    });
    expect(await refusalDetail(harness, collectKey())).toBe('digest-mismatch');
    expect(await waitEntries(harness)).toHaveLength(0);
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('a verified manifest whose expectedArtifacts is a string refuses collect with collect-refused on the first advance and journals no wait entry', async () => {
    const manifest = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: 'all' });
    const harness = await makeHarness({ mode: 'serve', prose: PROSE, manifest });
    await harness.deps.attemptRepo.saveAttempt({
      ...endedAttempt(), revision: 1, briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + manifest),
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(), result: 'refused', reasonCode: 'collect-refused',
    });
    expect(await refusalDetail(harness, collectKey())).toBeNull();
    expect(await waitEntries(harness)).toHaveLength(0);
    expect(harness.collectRequests).toHaveLength(0);
  });

  it('an unresolvable recorded host at collect refuses collect-refused with detail manifest-unreadable on the first advance and journals no wait entry', async () => {
    const harness = await makeHarness(GOOD);
    const unresolvable = new Error('unknown host');
    unresolvable.name = UNRESOLVABLE_HOST_ERROR_NAME;
    const deps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      artifactPort: {
        ...harness.deps.artifactPort,
        readBriefFile: async () => {
          throw unresolvable;
        },
      },
    };
    expect(await advance(harness, LATER, deps)).toEqual({
      outcome: 'acted', step: 'collect', key: collectKey(), result: 'refused', reasonCode: 'collect-refused',
    });
    expect(await refusalDetail(harness, collectKey())).toBe('manifest-unreadable');
    expect(await waitEntries(harness)).toHaveLength(0);
  });

  const FAULTS = [
    ['a throwing execution-journal list on an unreadable collect manifest refuses collect-refused on the first advance', 'throw'],
    ['a non-array execution-journal list on an unreadable collect manifest refuses collect-refused on the first advance', 'non-array'],
    ['a missing appendJournalEntry on an unreadable collect manifest refuses collect-refused on the first advance', 'no-append'],
    ['a journal list the snapshot refuses on an unreadable collect manifest refuses collect-refused on the first advance', 'proxy'],
  ] as const;
  for (const [title, fault] of FAULTS) {
    it(title, async () => {
      const harness = await makeHarness({ mode: 'null' });
      expect(await advance(harness, LATER, withJournal(harness, faultyJournal(harness, fault)))).toEqual({
        outcome: 'acted', step: 'collect', key: collectKey(), result: 'refused', reasonCode: 'collect-refused',
      });
      expect(await refusalDetail(harness, collectKey())).toBe('manifest-unreadable');
      expect(await waitEntries(harness)).toHaveLength(0);
      expect(harness.collectRequests).toHaveLength(0);
    });
  }
});
