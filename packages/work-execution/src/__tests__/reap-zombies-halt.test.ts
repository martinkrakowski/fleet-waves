/**
 * The halt reads of the merged-worktree repair and of the automatic worktree sweep.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';
import { createHash } from 'node:crypto';


import type { ActionJournalEntryRecord, AttemptRecord, CapacityReservationRecord } from '../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../application/ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort, ReleaseCapacityReservationIfUnchangedRequest, ReleaseCapacityReservationIfUnchangedResult } from '../application/ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunJournalEntryRecord } from '../domain/lane-run-journal.js';
import type { LaneRunJournalPort, LaneRunJournalAppendResult } from '../application/ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../application/ports/out/LaneRunRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../application/ports/out/ConductorHaltPort.out-port.js';
import type {
  ExecutionRunnerPort,
  RunnerSessionRef,
  RunnerSessionStatus,
} from '../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerForAttemptPort } from '../application/ports/out/RunnerForAttemptPort.out-port.js';
import type { ReconcileAttemptPort, ReconcileAttemptResult } from '../application/ports/in/ReconcileAttemptPort.in-port.js';
import type { ReaperFindingRepositoryPort, ReaperFindingStoreRecord } from '../application/ports/out/ReaperFindingRepositoryPort.out-port.js';
import type {
  ForgeReadPort,
  ReadPullRequestRequest,
  ReadPullRequestResult,
} from '../application/ports/out/ForgeReadPort.out-port.js';
import type {
  InspectWorktreeForRemovalRequest,
  InspectWorktreeForRemovalResult,
  ListWorktreesRequest,
  ListWorktreesResult,
  ListedWorktree,
  ReadFilesystemSpaceRequest,
  ReadFilesystemSpaceResult,
  RemoveWorktreeRequest,
  RemoveWorktreeResult,
  WorktreeRemovalFacts,
  WorkspacePort,
} from '../application/ports/out/WorkspacePort.out-port.js';
import type {
  ReapZombiesRequest,
} from '../application/ports/in/ReapZombiesPort.in-port.js';
import {
  ReapZombiesUseCase,
  type ReaperAttentionPort,
  type ReaperMergeRecordRead,
  type ReaperProjectProfileView,
  type ReaperProjectProfilesPort,
} from '../application/use-cases/ReapZombiesUseCase.use-case.js';
import { readSweepHaltStatus } from '../application/use-cases/chain-pass-halt.js';
import { InMemoryReaperFindingRepositoryAdapter } from '../infrastructure/adapters/InMemoryReaperFindingRepositoryAdapter.adapter.js';
import { REAPER_FINDING_SCHEMA_VERSION } from '../domain/reaper-findings.js';

const NOW = '2026-11-06T12:00:00.000Z';
const BEFORE = '2026-11-06T11:00:00.000Z'; // one hour before NOW: not young
const WORKTREE = '/tmp/worktree-example-1';
const COMMIT = 'a'.repeat(40);
const PROJECT = 'proj-1';

// KW4a fixtures: one registered clone, its one linked worktree, its host.
const HOST_NAME = 'host-1';
const CLONE = '/srv/clone';
const ROOT = '/srv/clone/.worktrees';
const WT_PATH = '/srv/clone/.worktrees/wt-a';
const OLD = '2026-11-04T12:00:00.000Z'; // over the 24 h retention before NOW: quiet

const POLICY = { graceMinutes: 5, repairs: { 'dead-attempt': true } };

/** A ULID-shaped id (the O1b-1 pattern): first character 0-7, 26 Crockford characters. */
function ulid(n: number): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let id = '0';
  let value = 1_000_000 + n;
  for (let i = 0; i < 25; i += 1) {
    id += alphabet[value % 32];
    value = Math.floor(value / 32) + i * 7 + n;
  }
  return id;
}

let idCounter = 0;
function newId(): string {
  idCounter += 1;
  return ulid(idCounter);
}

function attemptFixture(id: string, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-a',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'running',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: `ses-${id}`,
    completionReceipt: null,
    artifacts: null,
    runner: null,
    createdAtIso: BEFORE,
    updatedAtIso: BEFORE,
    ...overrides,
  };
}

/** The runner status that says the session is gone: reachable, worker not running. */
const SESSION_GONE: RunnerSessionStatus = {
  runnerReachable: 'reachable',
  workspacePreparation: 'prepared',
  workerCommand: 'ended',
  completionReceipt: null,
  artifactsCollected: false,
};

function makeRunner(): ExecutionRunnerPort & { inspectCalls: RunnerSessionRef[] } {
  const inspectCalls: RunnerSessionRef[] = [];
  return {
    inspectCalls,
    describeCapabilities: () => ({
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    }),
    startSession: () => Promise.reject(new Error('not used')),
    inspectSession: (session: RunnerSessionRef) => {
      inspectCalls.push(session);
      return Promise.resolve(SESSION_GONE);
    },
    stopSession: () => Promise.reject(new Error('not used')),
    inspectWorktreeRun: () => Promise.resolve({ state: 'idle' }),
  };
}

interface JournalState {
  readonly entries: Map<string, LaneRunJournalEntryRecord[]>;
  appendCalls: LaneRunJournalEntryRecord[];
}

function makeJournal(seed: LaneRunJournalEntryRecord[] = []): LaneRunJournalPort & { state: JournalState } {
  const state: JournalState = {
    entries: new Map<string, LaneRunJournalEntryRecord[]>(),
    appendCalls: [],
  };
  for (const entry of seed) {
    const list = state.entries.get(entry.key ?? '') ?? [];
    list.push(entry);
    state.entries.set(entry.key ?? '', list);
  }
  return {
    state,
    append: (entry: LaneRunJournalEntryRecord): Promise<LaneRunJournalAppendResult> => {
      state.appendCalls.push(entry);
      const list = state.entries.get(entry.key ?? '') ?? [];
      if (entry.kind === 'intent' && list.some((existing) => existing.kind === 'intent')) {
        return Promise.resolve({ outcome: 'refused', reason: 'duplicate-key', detail: null });
      }
      const appended = { ...entry };
      list.push(appended);
      state.entries.set(entry.key ?? '', list);
      return Promise.resolve({ outcome: 'appended', entry: appended });
    },
    listForRun: () => Promise.resolve([]),
    listForKey: (key: string) => Promise.resolve(state.entries.get(key) ?? []),
  };
}

function makeReconcile(script: ReconcileAttemptResult[] = []): ReconcileAttemptPort & { calls: string[] } {
  const calls: string[] = [];
  let index = 0;
  return {
    calls,
    reconcileAttempt: (request: { attemptId: string }) => {
      calls.push(request.attemptId);
      const next = script[index] ?? { outcome: 'ended', attempt: attemptFixture(request.attemptId), receipt: { attemptId: 'att-1', sessionId: 'ses-att-1', endedAtIso: NOW, authoritative: true, exitStatus: 0, stoppedByRequest: false } };
      index += 1;
      return Promise.resolve(next);
    },
  };
}

interface AttentionState {
  recorded: { body: Record<string, unknown>; actor: string }[];
  cleared: { request: Record<string, unknown>; via: string; actor: string }[];
}

function makeAttention(state: AttentionState = { recorded: [], cleared: [] }, items: unknown[] = []): ReaperAttentionPort {
  const seen = new Map<string, number>();
  return {
    listAttentionItems: () => Promise.resolve({ items }),
    recordAttentionItem: (body: unknown, actor: string) => {
      const candidate = body as Record<string, unknown>;
      state.recorded.push({ body: candidate, actor });
      const mapKey = `${String(candidate.projectId)}\u0000${String(candidate.kind)}\u0000${JSON.stringify(candidate.subject)}`;
      const previous = seen.get(mapKey) ?? 0;
      seen.set(mapKey, previous + 1);
      return Promise.resolve({ outcome: previous === 0 ? 'raised' : 'refreshed' });
    },
    clearAttentionItem: (request: unknown, via: string, actor: string) => {
      state.cleared.push({ request: request as Record<string, unknown>, via, actor });
      return Promise.resolve({ outcome: 'cleared' });
    },
  };
}

function makeAttemptRepo(attempts: readonly AttemptRecord[] = []): AttemptRepositoryPort & { findCalls: string[] } {
  const findCalls: string[] = [];
  const byId = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  return {
    findCalls,
    saveAttempt: () => Promise.resolve(),
    findAttemptById: (attemptId: string) => {
      findCalls.push(attemptId);
      return Promise.resolve(byId.get(attemptId) ?? null);
    },
    listAttemptsByWorkOrder: () => Promise.resolve([]),
    listAllAttempts: () => Promise.resolve(attempts),
  };
}

// ---------------------------------------------------------------------------
// KW4a fakes: the workspace, profile and forge reads of the gathering.
// ---------------------------------------------------------------------------

/** The 12-hex digest the tests use for a subject; matches the D1 shape. */
function testDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/** The subject of the fixture worktree, computable before a pass runs. */
function subjectOfFixtureWorktree(): string {
  return testDigest(`${HOST_NAME}\u0000${PROJECT}\u0000${CLONE}\u0000${WT_PATH}`);
}

/** The host digest of the fixture host (D1). */
function removalFacts(overrides: Partial<WorktreeRemovalFacts> = {}): WorktreeRemovalFacts {
  return {
    path: WT_PATH,
    head: COMMIT,
    branch: 'fleet/merged-branch',
    detached: false,
    headOnDefault: true,
    status: { tracked: 0, untracked: 0, unmerged: 0 },
    locked: false,
    inProgressOperations: [],
    lastActivity: { iso: OLD, unknown: false },
    sizeBytes: 4096,
    ...overrides,
  };
}

function listedWorktree(path: string, overrides: Partial<ListedWorktree> = {}): ListedWorktree {
  return { path, head: COMMIT, branch: 'fleet/branch', locked: false, prunable: false, ...overrides };
}

interface WorkspaceFake {
  /** Every method name called, in order, read or write. */
  calls: string[];
  /** Every request of the read methods (and a repair removal), in order. */
  requests: { list?: ListWorktreesRequest; inspect?: InspectWorktreeForRemovalRequest; space?: ReadFilesystemSpaceRequest; remove?: RemoveWorktreeRequest }[];
  /** The forbidden write methods' call names; must stay empty for a report-only pass. */
  forbidden: string[];
  listWorktreesCount: number;
}

interface WorkspaceOptions {
  /** The listed entries; a sparse array or malformed entries exercise the robustness bar. */
  entries?: readonly (ListedWorktree | null | undefined)[];
  /** The inspection answer, resolved fresh on every read. */
  facts?: () => WorktreeRemovalFacts;
  /** Throwing overrides for each read. */
  throwList?: boolean;
  throwInspect?: boolean;
  throwSpace?: boolean;
  /** Answer overrides: an `unknown` inspection or a filesystem answer. */
  inspectAnswer?: () => InspectWorktreeForRemovalResult;
  spaceAnswer?: (request: ReadFilesystemSpaceRequest) => ReadFilesystemSpaceResult;
  /** KW4b': an explicit `removeWorktree` answer; when set the write is allowed. */
  removeAnswer?: () => RemoveWorktreeResult;
}

/**
 * The read-only workspace fake. Only the three read methods are implemented;
 * the forbidden write methods are recorded if ever called and must stay
 * untouched by a report-only pass.
 */
function makeWorkspace(options: WorkspaceOptions = {}): WorkspacePort & WorkspaceFake {
  const entries = options.entries ?? [listedWorktree(WT_PATH)];
  const facts = options.facts ?? removalFacts;
  const fake = {
    calls: [],
    requests: [],
    forbidden: [],
    listWorktreesCount: 0,
    listWorktrees: (request: ListWorktreesRequest) => {
      fake.calls.push('listWorktrees');
      fake.requests.push({ list: request });
      fake.listWorktreesCount += 1;
      if (options.throwList) {
        return Promise.reject(new Error('list failed'));
      }
      // Holes and malformed entries are handed over as-is: the pass must skip
      // them without throwing (the robustness bar).
      return Promise.resolve({ outcome: 'listed', worktrees: entries as unknown as readonly ListedWorktree[] } satisfies ListWorktreesResult);
    },
    inspectWorktreeForRemoval: (request: InspectWorktreeForRemovalRequest) => {
      fake.calls.push('inspectWorktreeForRemoval');
      fake.requests.push({ inspect: request });
      if (options.throwInspect) {
        return Promise.reject(new Error('inspect failed'));
      }
      if (options.inspectAnswer !== undefined) {
        return Promise.resolve(options.inspectAnswer());
      }
      return Promise.resolve({ outcome: 'inspected', facts: facts() } satisfies InspectWorktreeForRemovalResult);
    },
    readFilesystemSpace: (request: ReadFilesystemSpaceRequest) => {
      fake.calls.push('readFilesystemSpace');
      fake.requests.push({ space: request });
      if (options.throwSpace) {
        return Promise.reject(new Error('space failed'));
      }
      if (options.spaceAnswer !== undefined) {
        return Promise.resolve(options.spaceAnswer(request));
      }
      return Promise.resolve({ outcome: 'read', freeBytes: 200, totalBytes: 1000 } satisfies ReadFilesystemSpaceResult);
    },
  } as unknown as WorkspacePort & WorkspaceFake;
  if (options.removeAnswer !== undefined) {
    Object.defineProperty(fake, 'removeWorktree', {
      enumerable: true,
      value: (request: RemoveWorktreeRequest) => {
        fake.calls.push('removeWorktree');
        fake.requests.push({ remove: request });
        return Promise.resolve(options.removeAnswer!());
      },
    });
  } else {
    Object.defineProperty(fake, 'removeWorktree', {
      enumerable: true,
      value: () => {
        fake.forbidden.push('removeWorktree');
        return Promise.reject(new Error('a report-only pass must never call a write method'));
      },
    });
  }
  const writes: [keyof WorkspacePort, string][] = [
    ['removeLaneWorktree', 'removeLaneWorktree'],
    ['commitLaneOutput', 'commitLaneOutput'],
    ['resetWorktreeToHead', 'resetWorktreeToHead'],
    ['prepareLaneWorktree', 'prepareLaneWorktree'],
    ['preserveWorktreeEdits', 'preserveWorktreeEdits'],
  ];
  for (const [key, name] of writes) {
    Object.defineProperty(fake, key, {
      enumerable: true,
      value: () => {
        fake.forbidden.push(name);
        return Promise.reject(new Error('a report-only pass must never call a write method'));
      },
    });
  }
  return fake;
}

function profileView(overrides: Partial<ReaperProjectProfileView> = {}): ReaperProjectProfileView {
  return {
    projectId: PROJECT,
    status: 'active',
    defaultBranch: 'main',
    clones: { [HOST_NAME]: { path: CLONE, worktreeRoot: ROOT } },
    ...overrides,
  };
}

function makeProfiles(profiles: readonly ReaperProjectProfileView[]): ReaperProjectProfilesPort & { calls: number } {
  const fake: ReaperProjectProfilesPort & { calls: number } = {
    calls: 0,
    listProjectProfiles: (request: { readonly status?: 'active' | 'retired' }) => {
      fake.calls += 1;
      if (request.status === undefined) {
        return Promise.reject(new Error('status required'));
      }
      return Promise.resolve({ outcome: 'listed', profiles });
    },
  };
  return fake;
}

function mergedPrSnapshot(): ReadPullRequestResult {
  return {
    outcome: 'found',
    pullRequest: {
      number: 1,
      state: 'merged',
      mergeState: 'clean',
      headSha: COMMIT,
      headRef: 'fleet/merged-branch',
      isCrossRepository: false,
      headRepositoryOwner: 'example-owner',      baseRef: 'main',
      mergedAtIso: OLD,
      closedAtIso: null,
      mergeCommitSha: COMMIT,
    },
  };
}

function makeForgeRead(answer: () => ReadPullRequestResult = mergedPrSnapshot, throwRead = false): ForgeReadPort & { requests: ReadPullRequestRequest[] } {
  const fake: ForgeReadPort & { requests: ReadPullRequestRequest[] } = {
    requests: [],
    readPullRequest: (request: ReadPullRequestRequest) => {
      fake.requests.push(request);
      if (throwRead) {
        return Promise.reject(new Error('forge failed'));
      }
      return Promise.resolve(answer());
    },
    listOpenPullRequestsByBase: () => Promise.resolve({ outcome: 'unavailable', reason: 'not used' }),
    isConfigured: () => true,
  };
  return fake;
}

interface Harness {
  attempts: AttemptRecord[];
  reservations: CapacityReservationRecord[];
  store: InMemoryReaperFindingRepositoryAdapter;
  journal: ReturnType<typeof makeJournal>;
  reconcile: ReturnType<typeof makeReconcile>;
  runner: ReturnType<typeof makeRunner>;
  attention: AttentionState;
  attentionPort: ReaperAttentionPort;
  /** Action-journal entries per attempt, keyed by attempt id. */
  actionJournal?: Map<string, ActionJournalEntryRecord[]>;
  /** A spy planted on the journal under the release name: the reaper must never call it. */
  releaseSpy?: () => unknown;
  attentionItems?: unknown[];
  newIdOverride?: () => string;
  reaperFindings?: ReaperFindingRepositoryPort;
  attemptRepo?: AttemptRepositoryPort;
  runnerForAttempt?: RunnerForAttemptPort;
  /** KW4a: the optional gathering dependencies; absent means the gathering does not run. */
  workspace?: WorkspacePort;
  profiles?: ReaperProjectProfilesPort;
  forgeRead?: ForgeReadPort & { requests: ReadPullRequestRequest[] };
  computeDigest?: (text: string) => string;
  /** KW4b': the optional merged-worktree repair dependencies. */
  reserveCapacity?: ExecutionJournalPort['reserveCapacityAtomically'];
  releaseCapacity?: ExecutionJournalPort['releaseCapacityReservation'];
  runRepo?: Pick<LaneRunRepositoryPort, 'list'>;
  mergeRecordRepo?: ReaperMergeRecordRead;
  halt?: Pick<ConductorHaltPort, 'read'>;
  clockMs?: () => number;
  storeCallTimeoutMs?: number;
  /** KW4ba fix round 2: a scripted `listActiveReservations`; absent means the plain fixture list. */
  listActiveReservations?: () => Promise<unknown>;
  /** KW4ba fix round 3: a scripted fenced release; absent means the port lacks it. */
  fencedRelease?: (
    request: ReleaseCapacityReservationIfUnchangedRequest,
  ) => Promise<ReleaseCapacityReservationIfUnchangedResult>;
}

function build(harness: Harness): ReapZombiesUseCase {
  const attemptRepo = harness.attemptRepo ?? makeAttemptRepo(harness.attempts);
  const executionJournal: Pick<ExecutionJournalPort, 'listActiveReservations' | 'listJournalEntriesForAttempt'> & {
    reserveCapacityAtomically?: ExecutionJournalPort['reserveCapacityAtomically'];
    releaseCapacityReservation?: ExecutionJournalPort['releaseCapacityReservation'];
  } = {
    listActiveReservations: (harness.listActiveReservations ??
      (() => Promise.resolve(harness.reservations))) as ExecutionJournalPort['listActiveReservations'],
    listJournalEntriesForAttempt: (attemptId: string) => {
      const entries = harness.actionJournal?.get(attemptId);
      return Promise.resolve(entries ?? []);
    },
    ...(harness.releaseSpy === undefined ? {} : { releaseCapacityReservationIfUnchanged: harness.releaseSpy }),
    ...(harness.fencedRelease === undefined ? {} : { releaseCapacityReservationIfUnchanged: harness.fencedRelease }),
    ...(harness.reserveCapacity === undefined ? {} : { reserveCapacityAtomically: harness.reserveCapacity }),
    ...(harness.releaseCapacity === undefined ? {} : { releaseCapacityReservation: harness.releaseCapacity }),
  };
  const runnerForAttempt: RunnerForAttemptPort = harness.runnerForAttempt ?? {
    runnerForAttempt: () => {
      const runner = harness.runner;
      return { ok: true, runner };
    },
  };
  return new ReapZombiesUseCase({
    attemptRepo,
    executionJournal,
    runJournal: harness.journal,
    reconcile: harness.reconcile,
    runner: harness.runner,
    runnerForAttempt,
    attention: harness.attentionPort,
    reaperFindings: harness.reaperFindings ?? harness.store,
    newId: harness.newIdOverride ?? newId,
    ...(harness.workspace === undefined ? {} : { workspace: harness.workspace }),
    ...(harness.profiles === undefined ? {} : { profiles: harness.profiles }),
    ...(harness.forgeRead === undefined ? {} : { forgeRead: harness.forgeRead }),
    ...(harness.computeDigest === undefined ? {} : { computeDigest: harness.computeDigest }),
    ...(harness.runRepo === undefined ? {} : { runRepo: harness.runRepo }),
    ...(harness.mergeRecordRepo === undefined ? {} : { mergeRecordRepo: harness.mergeRecordRepo }),
    ...(harness.halt === undefined ? {} : { halt: harness.halt }),
    ...(harness.clockMs === undefined ? {} : { clockMs: harness.clockMs }),
    ...(harness.storeCallTimeoutMs === undefined ? {} : { storeCallTimeoutMs: harness.storeCallTimeoutMs }),
  });
}

function request(overrides: Partial<ReapZombiesRequest> = {}): ReapZombiesRequest {
  return { projectId: PROJECT, nowIso: NOW, policy: POLICY, ...overrides };
}

/** Seed one open finding so the next pass reaches the two-sightings repair rule. */
async function seedOpenFinding(
  store: ReaperFindingRepositoryPort,
  subject: string,
  kind: 'dead-attempt' | 'leaked-slot' | 'stale-attention' | 'merged-worktree' | 'disk-pressure' = 'dead-attempt',
): Promise<ReaperFindingStoreRecord> {
  const upsert = await store.upsertFinding(
    {
      schemaVersion: REAPER_FINDING_SCHEMA_VERSION,
      kind,
      subject,
      action: 'wait',
      firstSightingIso: BEFORE,
      lastSightingIso: BEFORE,
      sightings: 1,
      ...(kind === 'merged-worktree' ? { projectId: PROJECT } : {}),
    },
    newId(),
  );
  if (upsert.outcome !== 'stored') {
    throw new Error('seed failed');
  }
  return upsert.record;
}

function baseHarness(overrides: Partial<Harness> = {}): Harness {
  const attention: AttentionState = { recorded: [], cleared: [] };
  return {
    attempts: [],
    reservations: [],
    store: new InMemoryReaperFindingRepositoryAdapter(),
    journal: makeJournal(),
    reconcile: makeReconcile(),
    runner: makeRunner(),
    attention,
    attentionPort: makeAttention(attention, overrides.attentionItems ?? []),
    computeDigest: testDigest,
    ...overrides,
  };
}

/**
 * A base harness with the KW4a gathering wired: one active profile, one clone,
 * one clean merged worktree and a forge that reads a merged PR for its branch.
 */
function gatherHarness(overrides: Partial<Harness> & { workspace?: WorkspacePort } = {}): Harness {
  const base = baseHarness(overrides);
  return {
    ...base,
    workspace: overrides.workspace ?? makeWorkspace(),
    profiles: overrides.profiles ?? makeProfiles([profileView()]),
    forgeRead: overrides.forgeRead ?? makeForgeRead(),
    computeDigest: testDigest,
  };
}


const MERGED_POLICY = { graceMinutes: 5, repairs: { 'merged-worktree': true } as const };
const MANIFEST_SHA = 'a'.repeat(64);
const HALT_RECORD_HALTED = { version: 1, halted: true, changedAtIso: BEFORE };
const HALT_RECORD_CLEAR = { version: 1, halted: false, changedAtIso: BEFORE };

function sealedCollectedAttempt(id: string): AttemptRecord {
  return attemptFixture(id, {
    worktreePath: WT_PATH,
    state: 'collected',
    sessionId: null,
    artifacts: {
      headCommit: COMMIT,
      commitsSinceBase: [],
      collectedArtifactPaths: [],
      notes: 'present',
      manifestPath: `.lane/artifacts-manifest-${MANIFEST_SHA.slice(0, 16)}.json`,
      manifestSha256: MANIFEST_SHA,
    },
  });
}

/** Run one merged-worktree repair pass against the given halt port; `undefined` omits the port. */
async function repairWith(halt: unknown): Promise<{
  repairReason: string | undefined;
  repairOutcome: string | undefined;
  unknown: readonly { subject: string; reason: string; kind?: string }[];
  removed: boolean;
}> {
  const store = new InMemoryReaperFindingRepositoryAdapter();
  await seedOpenFinding(store, subjectOfFixtureWorktree(), 'merged-worktree');
  let removed = false;
  const workspace = makeWorkspace({
    removeAnswer: () => {
      removed = true;
      return { outcome: 'removed', branchTip: COMMIT };
    },
  });
  const harness = gatherHarness({
    store,
    attempts: [sealedCollectedAttempt('att-1')],
    workspace,
    reserveCapacity: async (req) => ({ outcome: 'reserved', reservation: req.record as CapacityReservationRecord }),
    releaseCapacity: async () => true,
    ...(halt === undefined ? {} : { halt: halt as Pick<ConductorHaltPort, 'read'> }),
  });
  const result = await build(harness).reapZombies(request({ policy: MERGED_POLICY }));
  const repair = result.repairs.find((entry) => entry.kind === 'merged-worktree');
  return {
    repairReason: repair?.reasonCode,
    repairOutcome: repair?.outcome,
    unknown: result.unknown.filter((entry) => entry.kind === 'merged-worktree'),
    removed,
  };
}

describe('ReapZombies merged-worktree repair halt reads', () => {
  it('proceeds when no halt port is supplied', async () => {
    const out = await repairWith(undefined);
    expect(out.repairOutcome).toBe('completed');
    expect(out.removed).toBe(true);
  });

  it('proceeds when the halt port answers clear', async () => {
    const out = await repairWith({ read: async () => ({ state: 'clear', record: null }) });
    expect(out.repairOutcome).toBe('completed');
    expect(out.removed).toBe(true);
  });

  it('skips with conductor-halted and removes nothing when the halt port answers halted', async () => {
    const out = await repairWith({ read: async () => ({ state: 'halted', record: null }) });
    expect(out).toMatchObject({ repairOutcome: 'skipped', repairReason: 'conductor-halted', removed: false });
    expect(out.unknown).toEqual([]);
  });

  it.each([
    ['unreadable state', { state: 'unreadable' }],
    ['unknown state word', { state: 'paused' }],
    ['numeric state', { state: 123 }],
    ['missing state', {}],
  ])('skips with halt-unreadable and one unknown entry for an off-contract answer (%s)', async (_name, answer) => {
    const out = await repairWith({ read: async () => answer });
    expect(out).toMatchObject({ repairOutcome: 'skipped', repairReason: 'halt-unreadable', removed: false });
    expect(out.unknown).toEqual([{ subject: subjectOfFixtureWorktree(), kind: 'merged-worktree', reason: 'halt-unreadable' }]);
  });

  it.each([
    ['a throwing read', async () => { throw new Error('read failed'); }],
    ['a null answer', async () => null],
    ['an array answer', async () => []],
    ['a throwing getter', async () => ({ get state(): string { throw new Error('getter'); } })],
  ])('skips with halt-unreadable and removes nothing for %s', async (_name, read) => {
    const out = await repairWith({ read });
    expect(out).toMatchObject({ repairOutcome: 'skipped', repairReason: 'halt-unreadable', removed: false });
  });

  it('skips with halt-unreadable for a Proxy answer when the detector is injected', async () => {
    const store = new InMemoryReaperFindingRepositoryAdapter();
    await seedOpenFinding(store, subjectOfFixtureWorktree(), 'merged-worktree');
    let removed = false;
    const workspace = makeWorkspace({
      removeAnswer: () => {
        removed = true;
        return { outcome: 'removed', branchTip: COMMIT };
      },
    });
    const harness = gatherHarness({
      store,
      attempts: [sealedCollectedAttempt('att-1')],
      workspace,
      reserveCapacity: async (req) => ({ outcome: 'reserved', reservation: req.record as CapacityReservationRecord }),
      releaseCapacity: async () => true,
      halt: { read: async () => new Proxy({ state: 'clear', record: null }, {}) as never },
    });
    const result = await new ReapZombiesUseCase({
      attemptRepo: makeAttemptRepo(harness.attempts),
      executionJournal: {
        listActiveReservations: () => Promise.resolve([]),
        listJournalEntriesForAttempt: () => Promise.resolve([]),
        ...(harness.reserveCapacity === undefined ? {} : { reserveCapacityAtomically: harness.reserveCapacity }),
        ...(harness.releaseCapacity === undefined ? {} : { releaseCapacityReservation: harness.releaseCapacity }),
      },
      runJournal: harness.journal,
      reconcile: harness.reconcile,
      runner: harness.runner,
      runnerForAttempt: { runnerForAttempt: () => ({ ok: true, runner: harness.runner }) },
      attention: harness.attentionPort,
      reaperFindings: harness.store,
      newId,
      workspace,
      profiles: harness.profiles!,
      forgeRead: harness.forgeRead!,
      computeDigest: testDigest,
      halt: harness.halt!,
      isProxy: types.isProxy,
    }).reapZombies(request({ policy: MERGED_POLICY }));
    const repair = result.repairs.find((entry) => entry.kind === 'merged-worktree');
    expect(repair).toMatchObject({ outcome: 'skipped', reasonCode: 'halt-unreadable' });
    expect(removed).toBe(false);
  });

  it('skips with halt-unreadable when the supplied halt port has no callable read', async () => {
    const out = await repairWith({});
    expect(out).toMatchObject({ repairOutcome: 'skipped', repairReason: 'halt-unreadable', removed: false });
  });
});

describe('readSweepHaltStatus', () => {
  const clearPort = { read: async () => ({ state: 'clear', record: null }) };
  const clearKillall = { read: async () => ({ state: 'clear' }) };
  const status = (halt: unknown, killall: unknown) =>
    readSweepHaltStatus(halt as never, killall as never, types.isProxy);

  it('reads clear when both ports are clear', async () => {
    expect(await status(clearPort, clearKillall)).toBe('clear');
  });

  it('reads clear when the conductor record agrees with clear', async () => {
    expect(await status({ read: async () => ({ state: 'clear', record: HALT_RECORD_CLEAR }) }, clearKillall)).toBe('clear');
  });

  it('reads halted when the conductor halt is halted', async () => {
    expect(await status({ read: async () => ({ state: 'halted', record: null }) }, clearKillall)).toBe('halted');
  });

  it('reads halted when the kill-all halt is halted', async () => {
    expect(await status(clearPort, { read: async () => ({ state: 'halted' }) })).toBe('halted');
  });

  it('reads halted when a clear answer carries a halted record', async () => {
    expect(await status({ read: async () => ({ state: 'clear', record: HALT_RECORD_HALTED }) }, clearKillall)).toBe('halted');
  });

  it('reads halt-unreadable when a clear answer carries an invalid record', async () => {
    expect(await status({ read: async () => ({ state: 'clear', record: { version: 1 } }) }, clearKillall)).toBe('halt-unreadable');
  });

  it.each([
    ['an undefined conductor port', undefined, clearKillall],
    ['a null conductor port', null, clearKillall],
    ['an undefined kill-all port', clearPort, undefined],
    ['a null kill-all port', clearPort, null],
    ['a conductor port with no read', {}, clearKillall],
    ['an accessor read', Object.defineProperty({}, 'read', { get: () => async () => ({ state: 'clear', record: null }) }), clearKillall],
    ['a Proxy port', new Proxy(clearPort, {}), clearKillall],
    ['a throwing read', { read: async () => { throw new Error('x'); } }, clearKillall],
    ['an array answer', { read: async () => [] }, clearKillall],
    ['an unreadable conductor state', { read: async () => ({ state: 'unreadable' }) }, clearKillall],
    ['an unreadable kill-all state', clearPort, { read: async () => ({ state: 'unreadable' }) }],
  ])('reads halt-unreadable for %s', async (_name, halt, killall) => {
    expect(await status(halt, killall)).toBe('halt-unreadable');
  });
});
