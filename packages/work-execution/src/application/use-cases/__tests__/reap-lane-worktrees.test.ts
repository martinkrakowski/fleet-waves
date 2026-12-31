/**
 * Unit tests for EX-2b / C2': the operator-opt-in worktree reap
 * (`ReapLaneWorktreesUseCase`). Fakes cover every rule: a terminal candidate
 * is removed through `inspectWorktreeForRemoval` + `removeWorktree` and
 * journalled with no branch command, each skip reason, a dry run that never
 * calls remove, refusals that are reported while the scan continues, the
 * sealed-manifest gate (`uncollected`, tampered, `--force-unsealed`), the
 * keyed idempotence and crash recovery, the budget guard, and the redaction.
 */

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { runCleanupEntry } from '../../../domain/run-cleanup.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort, ProjectProfileView } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  InspectWorktreeForRemovalRequest,
  InspectWorktreeForRemovalResult,
  RemoveWorktreeRequest,
  RemoveWorktreeResult,
  WorkspacePort,
} from '../../ports/out/WorkspacePort.out-port.js';
import type {
  AuthorizeUnsealedWorktreeRemovalRequest,
  AuthorizeUnsealedWorktreeRemovalResult,
} from '../../ports/out/ActionAuthorizationPort.out-port.js';
import type { ArtifactManifestRemovalCheckResult } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { RunnerForAttemptPort } from '../../ports/out/RunnerForAttemptPort.out-port.js';
import {
  ReapLaneWorktreesDependencies,
  ReapLaneWorktreesUseCase,
  type ReapLaneWorktreesReport,
  unsealedRemovalRequestDigest,
} from '../ReapLaneWorktreesUseCase.use-case.js';

const NOW = '2026-10-31T00:00:00.000Z';
/** A bounded, fixed-vocabulary unknown refusal: `unknown:<code>`, never raw text. */
const UNKNOWN_CODE = /^unknown:[a-z-]+$/;
/** Run ids must satisfy the run-id pattern or the journal reads them as `ready`. */
const RUN_1 = 'run-01JB000000000000000000000A';
const RUN_2 = 'run-01JB000000000000000000000B';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/worktree-example-1';
/** The sealed manifest coordinates a C1 collection recorded on the attempt. */
const MANIFEST_SHA = 'a'.repeat(64);
const MANIFEST_PATH = `.lane/artifacts-manifest-${'a'.repeat(16)}.json`;
const APPROVAL_REFERENCE = 'oq-1:cr-1:grant-1';

const RECORDED_HOST = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: null,
  model: null,
  variant: null,
};

function makeWorkOrder(id: string, overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id,
    projectId: 'project-a',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'repo-1',
    baseCommit: COMMIT,
    ownedPaths: ['src/example.ts'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'merged',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
    ...overrides,
  };
}

function attemptFixture(
  workOrderId: string,
  id: string,
  overrides: Partial<AttemptRecord> = {},
): AttemptRecord {
  return {
    id,
    workOrderId,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: RECORDED_HOST,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

/** The attempt's sealed `CollectedAttemptArtifacts` (C1): a content-addressed manifest. */
function sealedArtifacts(): NonNullable<AttemptRecord['artifacts']> {
  return {
    headCommit: COMMIT,
    commitsSinceBase: [],
    collectedArtifactPaths: ['.lane/notes.md'],
    notes: 'present',
    manifestPath: MANIFEST_PATH,
    manifestSha256: MANIFEST_SHA,
  };
}

function runRecord(
  runId: string,
  workOrderId: string,
  overrides: Partial<LaneRunRecord> = {},
): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
    ...overrides,
  } as LaneRunRecord;
}

function makeProfile(): ProjectProfileView {
  return {
    projectId: 'project-a',
    status: 'active',
    repository: 'https://github.com/acme/example.git',
    clones: {
      'lane-host': { path: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees' },
    },
    gateProcedures: [],
    revision: 1,
  };
}

type JournalFake = Pick<
  ReturnType<typeof makeExecutionJournal>,
  'entries' | 'appendJournalEntry' | 'listJournalEntriesForAttempt' | 'listActiveReservations'
> & { listAllJournalEntries?: () => Promise<unknown> };

function makeExecutionJournal() {
  const entries: ActionJournalEntryRecord[] = [];
  let reservations: CapacityReservationRecord[] = [];
  return {
    entries,
    setReservations(next: CapacityReservationRecord[]) {
      reservations = next;
    },
    async listActiveReservations() {
      return reservations;
    },
    async listJournalEntriesForAttempt(attemptId: string) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
  };
}

/** The clean, unlocked, idle facts `inspectWorktreeForRemoval` answers with. */
type RemovalFacts = Extract<InspectWorktreeForRemovalResult, { outcome: 'inspected' }>['facts'];

function cleanFacts(overrides: Partial<RemovalFacts> = {}): RemovalFacts {
  return {
    path: WORKTREE,
    head: COMMIT,
    branch: `fleet/${RUN_1}`,
    detached: false,
    headOnDefault: true,
    status: { tracked: 0, untracked: 0, unmerged: 0 },
    locked: false,
    inProgressOperations: [],
    processInside: false,
    lastActivity: { iso: NOW, unknown: false },
    sizeBytes: 1024,
    ...overrides,
  };
}

type InspectFake = (
  request: InspectWorktreeForRemovalRequest,
) => Promise<InspectWorktreeForRemovalResult> | InspectWorktreeForRemovalResult;

type RemoveFake = (
  request: RemoveWorktreeRequest,
) => Promise<RemoveWorktreeResult> | RemoveWorktreeResult;

type WorkspaceFake = Pick<WorkspacePort, 'inspectWorktreeForRemoval' | 'removeWorktree' | 'archiveWorktreeHead'> & {
  readonly inspectCalls: InspectWorktreeForRemovalRequest[];
  readonly removeCalls: RemoveWorktreeRequest[];
  readonly archiveCalls: { writeRef: boolean; head: string; runId: string }[];
  /** Replace to change the archive answer; the default is a published HEAD (no ref needed). */
  archive: (writeRef: boolean) => Awaited<ReturnType<NonNullable<WorkspacePort['archiveWorktreeHead']>>>;
  /** Call order across the fake's archive and remove calls. */
  readonly order: string[];
};

function makeWorkspace(
  inspect: InspectFake = () => ({ outcome: 'inspected', facts: cleanFacts() }),
  remove: RemoveFake = () => ({ outcome: 'removed', branchTip: COMMIT }),
): WorkspaceFake {
  const inspectCalls: InspectWorktreeForRemovalRequest[] = [];
  const removeCalls: RemoveWorktreeRequest[] = [];
  const order: string[] = [];
  const fake: WorkspaceFake = {
    inspectCalls,
    removeCalls,
    archiveCalls: [],
    order,
    archive: () => ({ outcome: 'published' }),
    async archiveWorktreeHead(request) {
      fake.archiveCalls.push({ writeRef: request.writeRef, head: request.head, runId: request.runId });
      order.push('archive');
      return fake.archive(request.writeRef);
    },
    async inspectWorktreeForRemoval(request) {
      inspectCalls.push(request);
      return inspect(request);
    },
    async removeWorktree(request) {
      removeCalls.push(request);
      order.push('remove');
      return remove(request);
    },
  };
  return fake;
}

type AttemptArtifactFake =
  | { readonly outcome: 'sealed' | 'missing' | 'unknown' | 'bogus' }
  | { readonly outcome: 'mismatch' };

function makeAttemptArtifact(result: AttemptArtifactFake = { outcome: 'sealed' }) {
  return {
    async checkArtifactManifestForRemoval(_request: unknown): Promise<ArtifactManifestRemovalCheckResult> {
      if (result.outcome === 'mismatch') {
        return { outcome: 'mismatch', mismatches: [{ path: MANIFEST_PATH, kind: 'sha256' }] };
      }
      if (result.outcome === 'unknown') {
        return { outcome: 'unknown', reason: 'artifact-probe-unreadable' };
      }
      return { outcome: result.outcome as 'sealed' | 'missing' } as ArtifactManifestRemovalCheckResult;
    },
  };
}

type AuthorizationFake = {
  readonly calls: AuthorizeUnsealedWorktreeRemovalRequest[];
  authorizeUnsealedWorktreeRemoval(
    request: AuthorizeUnsealedWorktreeRemovalRequest,
  ): Promise<AuthorizeUnsealedWorktreeRemovalResult>;
};

function makeActionAuthorization(
  result: AuthorizeUnsealedWorktreeRemovalResult = {
    outcome: 'approved',
    approvalReference: APPROVAL_REFERENCE,
  },
): AuthorizationFake {
  const calls: AuthorizeUnsealedWorktreeRemovalRequest[] = [];
  return {
    calls,
    async authorizeUnsealedWorktreeRemoval(request) {
      calls.push(request);
      return result;
    },
  };
}

interface Harness {
  readonly useCase: ReapLaneWorktreesUseCase;
  readonly workspace: WorkspaceFake | null;
  readonly journal: JournalFake;
  readonly authorization: AuthorizationFake | null;
  readonly removeCalls: () => RemoveWorktreeRequest[];
  readonly inspectCalls: () => InspectWorktreeForRemovalRequest[];
}

function harness(options: {
  workOrders?: WorkOrderRecord[];
  attempts?: AttemptRecord[];
  runs?: LaneRunRecord[];
  journalStates?: Map<string, string>;
  reservations?: CapacityReservationRecord[];
  profiles?: (ProjectProfileView | null)[];
  inspect?: InspectFake;
  remove?: RemoveFake;
  noWorkspace?: boolean;
  noProfileRead?: boolean;
  noAttemptArtifact?: boolean;
  noActionAuthorization?: boolean;
  attemptArtifact?: AttemptArtifactFake;
  authorization?: AuthorizeUnsealedWorktreeRemovalResult;
  runRepoList?: () => Promise<unknown>;  storeCallTimeoutMs?: number;
  appendJournalEntry?: JournalFake['appendJournalEntry'];
  listAttemptsThrows?: boolean;
  runnerForAttempt?: RunnerForAttemptPort;
  noRunnerForAttempt?: boolean;
  findWorkOrderById?: (id: string) => Promise<unknown>;
  listAttemptsByWorkOrder?: (workOrderId: string) => Promise<unknown>;
  listForRun?: (runId: string) => Promise<unknown>;
  readProjectProfile?: (projectId: string) => Promise<unknown>;
  listActiveReservations?: () => Promise<unknown>;
  listAll?: () => Promise<unknown>;
  graceReap?: ReapLaneWorktreesDependencies['graceReap'];
  laneArchive?: ReapLaneWorktreesDependencies['laneArchive'];
  forgeRead?: unknown;
} = {}): Harness {  const workOrders = new Map((options.workOrders ?? [makeWorkOrder('wo-a')]).map((r) => [r.id, r]));
  const attempts = options.attempts ?? [];
  const runs = options.runs ?? [];
  const journalStates = options.journalStates ?? new Map<string, string>();
  const profiles = options.profiles ?? [makeProfile()];

  const workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'> = {
    async findWorkOrderById(id) {
      if (options.findWorkOrderById !== undefined) {
        return (await options.findWorkOrderById(id)) as WorkOrderRecord | null;
      }
      return workOrders.get(id) ?? null;
    },
  };
  const attemptRepo: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'> = {
    async listAttemptsByWorkOrder(workOrderId) {
      if (options.listAttemptsThrows === true) {
        throw new Error('attempt store unreadable');
      }
      if (options.listAttemptsByWorkOrder !== undefined) {
        return (await options.listAttemptsByWorkOrder(workOrderId)) as AttemptRecord[];
      }
      return attempts.filter((attempt) => attempt.workOrderId === workOrderId);
    },
  };
  const runRepo: Pick<LaneRunRepositoryPort, 'list'> = {
    list: (options.runRepoList ?? (async () => runs)) as () => Promise<readonly LaneRunRecord[]>,
  };
  const runJournal: Pick<LaneRunJournalPort, 'listForRun'> = {
    async listForRun(runId) {
      if (options.listForRun !== undefined) {
        return (await options.listForRun(runId)) as Awaited<ReturnType<LaneRunJournalPort['listForRun']>>;
      }
      const state = journalStates.get(runId);
      return state === undefined
        ? []
        : [laneRunConductEntry('01JB0000000000000000000001', runId, state as LaneRunStateValue, NOW)];
    },
  };
  const journal: JournalFake & { setReservations(next: CapacityReservationRecord[]): void } = makeExecutionJournal();
  journal.setReservations(options.reservations ?? []);
  if (options.listActiveReservations !== undefined) {
    journal.listActiveReservations = options.listActiveReservations as JournalFake['listActiveReservations'];
  }
  if (options.appendJournalEntry !== undefined) {
    journal.appendJournalEntry = options.appendJournalEntry;
  }
  if (options.listAll !== undefined) {
    journal.listAllJournalEntries = options.listAll;
  }

  const profileRead: ProjectProfileReadPort | undefined =
    options.noProfileRead === true
      ? undefined
      : {
          async readProjectProfile(projectId) {
            if (options.readProjectProfile !== undefined) {
              return (await options.readProjectProfile(projectId)) as ProjectProfileView | null;
            }
            return (profiles.find((profile) => profile?.projectId === projectId) ??
              null) as ProjectProfileView | null;
          },
        };
  const workspace =
    options.noWorkspace === true
      ? null
      : makeWorkspace(
          options.inspect ?? (() => ({ outcome: 'inspected', facts: cleanFacts() })),
          options.remove ?? (() => ({ outcome: 'removed', branchTip: COMMIT })),
        );

  const authorization =
    options.noActionAuthorization === true ? null : makeActionAuthorization(options.authorization);

  const runnerForAttempt: RunnerForAttemptPort | undefined =
    options.noRunnerForAttempt === true
      ? undefined
      : (options.runnerForAttempt ?? defaultRunnerForAttempt());

  const useCase = new ReapLaneWorktreesUseCase({
    workOrderRepo,
    attemptRepo,
    runRepo,
    runJournal,
    executionJournal: journal,
    ...(profileRead !== undefined ? { profileRead } : {}),
    ...(workspace !== null ? { workspace } : {}),
    ...(options.noAttemptArtifact === true
      ? {}
      : { attemptArtifact: makeAttemptArtifact(options.attemptArtifact) }),
    ...(authorization !== null ? { actionAuthorization: authorization } : {}),
    ...(runnerForAttempt === undefined
      ? {}
      : ({ runnerForAttempt } as { runnerForAttempt: RunnerForAttemptPort })),
    ...(options.storeCallTimeoutMs !== undefined
      ? { storeCallTimeoutMs: options.storeCallTimeoutMs }
      : {}),
    ...(options.graceReap !== undefined ? { graceReap: options.graceReap } : {}),
    ...(options.forgeRead !== undefined ? { forgeRead: options.forgeRead } : {}),
    laneArchive: 'laneArchive' in options ? options.laneArchive : null,
  } as ReapLaneWorktreesDependencies);
  return {
    useCase,
    workspace,
    journal,
    authorization,
    removeCalls: () => workspace?.removeCalls ?? [],
    inspectCalls: () => workspace?.inspectCalls ?? [],
  };
}

function reap(
  h: Harness,
  request: { dryRun: boolean } & Record<string, unknown>,
): Promise<Extract<ReapLaneWorktreesReport, { outcome: 'reaped' }>> {
  return h.useCase.reapLaneWorktrees(request as never) as Promise<
    Extract<ReapLaneWorktreesReport, { outcome: 'reaped' }>
  >;
}

/** The default fake runner: answers idle so fixtures stay eligible without the option. */
function defaultRunnerForAttempt(): RunnerForAttemptPort {
  return {
    runnerForAttempt: () => ({
      ok: true,
      runner: {
        async inspectWorktreeRun() {
          return { state: 'idle' };
        },
      } as never,
    }),
  };
}

/** One terminal, eligible run: merged journal, merged work order, one collected attempt with a sealed manifest. */
function eligibleSeed(): {
  workOrders: WorkOrderRecord[];
  attempts: AttemptRecord[];
  runs: LaneRunRecord[];
  journalStates: Map<string, string>;
} {
  return {
    workOrders: [makeWorkOrder('wo-a')],
    attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: sealedArtifacts() })],
    runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })],
    journalStates: new Map([[RUN_1, 'merged']]),
  };
}

describe('the archive rule', () => {
  const OLD = '2026-10-20T00:00:00.000Z';
  const withState = (state: 'merged' | 'stopped', activityIso: string) => {
    const h = harness({
      workOrders: [makeWorkOrder('wo-a', { state })],
      attempts: [attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-a', artifacts: sealedArtifacts() })],
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })],
      journalStates: new Map([[RUN_1, state]]),
      inspect: () => ({ outcome: 'inspected', facts: cleanFacts({ lastActivity: { iso: activityIso, unknown: false } }) }),
    });
    return h;
  };

  it('names the ref the archive step actually wrote in the journal, sibling included, and asks against the qualified default ref', async () => {
    const h = withState('merged', NOW);
    const calls: unknown[] = [];
    const original = h.workspace!.archiveWorktreeHead!;
    h.workspace!.archiveWorktreeHead = async (request) => {
      calls.push(request.defaultRef);
      await original.call(h.workspace!, request);
      return { outcome: 'archived', ref: `refs/archive/${RUN_1}.aaaaaaaaaaaa` };
    };
    await reap(h, { dryRun: false, nowIso: NOW });
    expect(calls).toEqual(['refs/remotes/origin/main']);
    expect(JSON.stringify(h.journal)).toContain(`archived refs/archive/${RUN_1}.aaaaaaaaaaaa`);
  });

  it('refuses an archived answer that names no archive ref', async () => {
    const h = withState('merged', NOW);
    h.workspace!.archive = () => ({ outcome: 'archived', ref: 'refs/heads/main' });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'archive-unknown' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('a dry run never asks the archive step to write a ref', async () => {
    const h = withState('merged', NOW);
    h.workspace!.archive = () => ({ outcome: 'archived', ref: 'x' });
    await reap(h, { dryRun: true, nowIso: NOW });
    expect(h.workspace!.archiveCalls.length).toBeGreaterThan(0);
    expect(h.workspace!.archiveCalls.every((call) => call.writeRef === false)).toBe(true);
  });

  it('a merged run with unpublished work is archived before it is removed, and the journal says so', async () => {
    const h = withState('merged', NOW);
    h.workspace!.archive = () => ({ outcome: 'archived', ref: `refs/archive/${RUN_1}` });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.removed.map((e) => e.runId)).toEqual([RUN_1]);
    expect(h.workspace!.order).toEqual(['archive', 'remove']);
    expect(h.workspace!.archiveCalls).toEqual([{ writeRef: true, head: COMMIT, runId: RUN_1 }]);
    expect(JSON.stringify(h.journal)).toContain(`archived refs/archive/${RUN_1}`);
  });

  it('a recently active stopped run with unpublished work is kept and nothing is written', async () => {
    const h = withState('stopped', NOW);
    h.workspace!.archive = (writeRef) => (writeRef ? { outcome: 'archived', ref: 'x' } : { outcome: 'unpublished' });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(h.workspace!.archiveCalls).toEqual([{ writeRef: false, head: COMMIT, runId: RUN_1 }]);
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'unpublished-work-recent' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('a stopped run idle for seven days is archived and removed', async () => {
    const h = withState('stopped', OLD);
    h.workspace!.archive = () => ({ outcome: 'archived', ref: `refs/archive/${RUN_1}` });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(h.workspace!.archiveCalls[0]!.writeRef).toBe(true);
    expect(result.removed.map((e) => e.runId)).toEqual([RUN_1]);
  });

  it('a stopped recent run whose commits are patch-equivalent to main is removed with no ref', async () => {
    const h = withState('stopped', NOW);
    h.workspace!.archive = () => ({ outcome: 'patch-equivalent' });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.removed.map((e) => e.runId)).toEqual([RUN_1]);
    expect(JSON.stringify(h.journal)).not.toContain('archived refs/archive');
  });

  it('a HEAD already on main needs no ref', async () => {
    const h = withState('merged', NOW);
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.removed).toHaveLength(1);
    expect(h.workspace!.archiveCalls[0]!.writeRef).toBe(true);
  });

  it('an archive failure or refusal keeps the worktree and removes nothing', async () => {
    for (const answer of [{ outcome: 'unknown', reason: 'x' }, { outcome: 'refused', reason: 'unknown-commit' }] as const) {
      const h = withState('merged', NOW);
      h.workspace!.archive = () => answer;
      const result = await reap(h, { dryRun: false, nowIso: NOW });
      expect(result.removed).toHaveLength(0);
      expect(result.refused).toHaveLength(1);
      expect(h.removeCalls()).toHaveLength(0);
    }
  });

  it('a workspace that cannot archive refuses not-configured', async () => {
    const h = withState('merged', NOW);
    (h.workspace as { archiveWorktreeHead?: unknown }).archiveWorktreeHead = undefined;
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
  });
});

describe('idle runs whose attempts ended uncollected or are missing', () => {
  const ID = (n: number) => `01JB00000000000000000000${String(n).padStart(2, '0')}`;
  const isoDaysAgo = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
  const GC = { nowIso: NOW, archiveUncollected: true };
  type Case = {
    state?: 'stopped' | 'merged';
    idleDays?: number;
    attempts?: AttemptRecord[];
    attemptIds?: string[];
    journal?: { state: string; days: number }[];
    reservations?: CapacityReservationRecord[];
    inspect?: InspectFake;
  };
  const ended = (id = 'attempt-1', state: AttemptRecord['state'] = 'ended') =>
    attemptFixture('wo-a', id, { state, artifacts: null });
  const idleSeed = (c: Case = {}) => {
    const state = c.state ?? 'stopped';
    const idleDays = c.idleDays ?? 7;
    const attemptIds = c.attemptIds ?? ['attempt-1'];
    const iso = isoDaysAgo(idleDays);
    const entries = c.journal ?? [{ state, days: idleDays }];
    const h = harness({
      workOrders: [makeWorkOrder('wo-a', { state })],
      attempts: c.attempts ?? [ended()],
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds })],
      ...(c.reservations !== undefined ? { reservations: c.reservations } : {}),
      listForRun: async () =>
        entries.map((entry, index) =>
          laneRunConductEntry(ID(index + 1), RUN_1, entry.state as LaneRunStateValue, isoDaysAgo(entry.days)),
        ),
      inspect: c.inspect ?? (() => ({ outcome: 'inspected', facts: cleanFacts({ lastActivity: { iso, unknown: false } }) })),
    });
    h.workspace!.archive = (writeRef) =>
      writeRef ? { outcome: 'archived', ref: `refs/archive/${RUN_1}` } : { outcome: 'unpublished' };
    return h;
  };

  it('removes a stopped run whose only attempt is ended and idle 7 days, archiving refs/archive/<runId> before the removal, without forceUnsealed and without an owner approval', async () => {
    const h = idleSeed();
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(h.workspace!.order).toEqual(['archive', 'remove']);
    expect(h.workspace!.archiveCalls[0]!.writeRef).toBe(true);
    const text = JSON.stringify(h.journal.entries);
    expect(text).toContain(`archived refs/archive/${RUN_1}`);
    expect(text).not.toContain('approvalRef=');
    expect(h.authorization!.calls).toHaveLength(0);
    expect(h.removeCalls()[0]!.manifest).toEqual({
      kind: 'force-unsealed',
      attemptId: 'attempt-1',
      approvalReference: 'archive-ref',
    });
  });

  it('removes a stopped ended run idle 7 days whose head is already published, with no ref and no owner approval', async () => {
    const h = idleSeed();
    h.workspace!.archive = () => ({ outcome: 'published' });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(h.removeCalls()[0]!.manifest).toMatchObject({ kind: 'force-unsealed', attemptId: 'attempt-1' });
    expect(h.authorization!.calls).toHaveLength(0);
  });

  it('asks for the uncollected manifest while a published, never-collected stopped run is younger than the wait', async () => {
    const h = idleSeed({ idleDays: 6, attempts: [ended('attempt-1', 'collected')] });
    h.workspace!.archive = () => ({ outcome: 'published' });
    await reap(h, { dryRun: false, ...GC });
    expect(h.removeCalls().map((call) => call.manifest.kind)).toEqual(['uncollected']);
  });

  it('refuses the same terminal uncollected run as artifacts not collected when the request does not carry the gc-only archiveUncollected field', async () => {
    const h = idleSeed();
    (h.workspace as { removeWorktree: unknown }).removeWorktree = async (request: RemoveWorktreeRequest) => {
      h.workspace!.removeCalls.push(request);
      return request.manifest.kind === 'uncollected'
        ? { outcome: 'refused', reason: 'artifacts not collected' }
        : { outcome: 'removed', branchTip: COMMIT };
    };
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'artifacts not collected' }]);
    expect(result.removed).toEqual([]);
    expect(h.removeCalls()[0]!.manifest.kind).toBe('uncollected');
    expect(h.authorization!.calls).toHaveLength(0);
    // The archive ref is still written before the refusal, under the run's own id.
    expect(h.workspace!.archiveCalls).toEqual([{ writeRef: true, head: COMMIT, runId: RUN_1 }]);
  });

  it.each([
    ['refused', () => ({ outcome: 'refused', reason: 'unknown-commit' }), 'archive-refused'],
    ['unknown', () => ({ outcome: 'unknown', reason: 'x' }), 'archive-unknown'],
    [
      'throwing',
      () => {
        throw new Error('archive host unreachable');
      },
      'archive-unknown',
    ],
  ] as const)(
    'with archiveUncollected, a terminal run with an uncollected attempt is not removed when the archive step is %s',
    async (_label, answer, reason) => {
      const h = idleSeed();
      h.workspace!.archive = answer as never;
      const result = await reap(h, { dryRun: false, ...GC });
      expect(result.refused).toEqual([{ runId: RUN_1, reason }]);
      expect(result.removed).toEqual([]);
      expect(h.removeCalls()).toHaveLength(0);
      expect(h.authorization!.calls).toHaveLength(0);
    },
  );

  it('skips a stopped run whose ended attempt is idle 6 days as attempt-uncollected and removes nothing', async () => {
    const h = idleSeed({ idleDays: 6 });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'attempt-uncollected' }]);
    expect(h.workspace!.archiveCalls).toHaveLength(0);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('removes a stopped run idle 7 days that lists an attempt id absent from the store next to an ended attempt, and the latest attempt is attempt-1', async () => {
    const h = idleSeed({ attemptIds: ['attempt-1', 'attempt-gone'] });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(h.removeCalls()[0]!.manifest).toMatchObject({ attemptId: 'attempt-1' });
  });

  it.each(['running', 'dispatching', 'reconciling', 'intent-recorded', 'blocked'] as const)(
    'skips a run as attempt-live when an attempt is %s beside an ended one, even idle 30 days',
    async (liveState) => {
      const h = idleSeed({
        idleDays: 30,
        attemptIds: ['attempt-1', 'attempt-2'],
        attempts: [ended('attempt-1'), ended('attempt-2', liveState)],
      });
      const result = await reap(h, { dryRun: false, ...GC });
      expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'attempt-live' }]);
      expect(h.removeCalls()).toHaveLength(0);
    },
  );

  it('skips a run as attempt-missing when an attempt id is absent and another attempt is running, even idle 30 days', async () => {
    const h = idleSeed({
      idleDays: 30,
      attemptIds: ['attempt-1', 'attempt-gone'],
      attempts: [ended('attempt-1', 'running')],
    });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'attempt-missing' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it.each(['parked', 'running'] as const)(
    'never selects a %s run even idle 30 days with an ended attempt, skipping it as run-not-terminal',
    async (journalState) => {
      const h = idleSeed({ idleDays: 30, journal: [{ state: journalState, days: 30 }] });
      const result = await reap(h, { dryRun: false, ...GC });
      expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'run-not-terminal' }]);
      expect(h.workspace!.archiveCalls).toHaveLength(0);
      expect(h.removeCalls()).toHaveLength(0);
    },
  );

  it.each([
    ['dirty', { status: { tracked: 1, untracked: 0, unmerged: 0 } } as Partial<RemovalFacts>, 'dirty'],
    ['branch-mismatch', { branch: 'fleet/other-run' } as Partial<RemovalFacts>, 'branch-mismatch'],
  ])('refuses an idle ended run with a %s worktree, with no archive, no remove and no approval consumed', async (_label, facts, reason) => {
    const iso = isoDaysAgo(7);
    const h = idleSeed({
      inspect: () => ({ outcome: 'inspected', facts: cleanFacts({ lastActivity: { iso, unknown: false }, ...facts }) }),
    });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.refused).toEqual([{ runId: RUN_1, reason }]);
    expect(h.workspace!.archiveCalls).toHaveLength(0);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.authorization!.calls).toHaveLength(0);
  });

  it('a dry run of a 7-day ended run lists it removed with a null branchTip after inspect and an archive call with writeRef false, and calls neither remove nor the authorizer; a 6-day run is skipped as attempt-uncollected', async () => {
    const h = idleSeed();
    const result = await reap(h, { dryRun: true, ...GC });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: null }]);
    expect(h.inspectCalls()).toHaveLength(1);
    expect(h.workspace!.archiveCalls.every((call) => call.writeRef === false)).toBe(true);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.authorization!.calls).toHaveLength(0);
    const young = idleSeed({ idleDays: 6 });
    const youngResult = await reap(young, { dryRun: true, ...GC });
    expect(youngResult.skipped).toEqual([{ runId: RUN_1, reason: 'attempt-uncollected' }]);
    expect(young.inspectCalls()).toHaveLength(0);
  });

  it('skips a run whose attempt ids are all missing from the store as no-recorded-host even idle 7 days', async () => {
    const h = idleSeed({ attempts: [], attemptIds: ['attempt-gone'] });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'no-recorded-host' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  describe('an ended or missing attempt beside a settled one', () => {
    const HOUR = 3_600_000;
    const grace = { graceReap: { graceMs: 72 * HOUR, bundleDir: '/pool/worktree-bundles' } };
    const mixed = (hours: number, extra: Partial<Parameters<typeof harness>[0]> = {}) => {
      const h = harness({
        workOrders: [makeWorkOrder('wo-a', { state: 'stopped' })],
        attempts: [ended('attempt-1', 'collected'), ended('attempt-2')],
        runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1', 'attempt-2'] })],
        listForRun: async () => [
          laneRunConductEntry(ID(1), RUN_1, 'stopped', new Date(Date.parse(NOW) - hours * HOUR).toISOString()),
        ],
        forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [] }) },
        ...grace,
        ...extra,
      });
      h.workspace!.archive = () => ({ outcome: 'unpublished' });
      (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async () => {
        h.workspace!.order.push('bundle');
        return { outcome: 'bundled', path: '/pool/worktree-bundles/x.bundle' };
      };
      return h;
    };

    it('is skipped as attempt-uncollected inside the grace period', async () => {
      const h = mixed(71);
      const result = await reap(h, { dryRun: false, ...GC });
      expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'attempt-uncollected' }]);
      expect(h.removeCalls()).toHaveLength(0);
    });

    it('is removed after the grace period, its commits saved first', async () => {
      const h = mixed(72);
      const result = await reap(h, { dryRun: false, ...GC });
      expect(result.removed.map((entry) => entry.runId)).toEqual([RUN_1]);
      expect(h.workspace!.order).toEqual(['archive', 'bundle', 'remove']);
    });

    it('is removed after the grace period when the attempt beside the settled one is missing', async () => {
      const h = mixed(72, { attempts: [ended('attempt-1', 'cancelled')] });
      expect((await reap(h, { dryRun: false, ...GC })).removed.map((entry) => entry.runId)).toEqual([RUN_1]);
    });

    it('waits seven days when the grace-period reap is off', async () => {
      const off = { graceReap: undefined };
      expect((await reap(mixed(167, off), { dryRun: false, ...GC })).skipped).toEqual([{ runId: RUN_1, reason: 'attempt-uncollected' }]);
      const h = mixed(168, off);
      h.workspace!.archive = () => ({ outcome: 'published' });
      expect((await reap(h, { dryRun: false, ...GC })).removed.map((entry) => entry.runId)).toEqual([RUN_1]);
    });

    it.each([
      [{ tracked: 1, untracked: 0, unmerged: 0 }],
      [{ tracked: 0, untracked: 1, unmerged: 0 }],
    ])('keeps a folder with uncollected edits (%j), however old', async (status) => {
      const h = mixed(5_000, { inspect: () => ({ outcome: 'inspected', facts: cleanFacts({ status }) }) });
      const result = await reap(h, { dryRun: false, ...GC });
      expect(result.refused).toEqual([{ runId: RUN_1, reason: 'dirty' }]);
      expect(h.workspace!.order).toEqual([]);
    });

    it('keeps a run with a live attempt or a held slot, however old', async () => {
      const live = mixed(5_000, {
        attempts: [ended('attempt-1', 'collected'), ended('attempt-2'), ended('attempt-3', 'running')],
        runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1', 'attempt-2', 'attempt-3'] })],
      });
      expect((await reap(live, { dryRun: false, ...GC })).skipped).toEqual([{ runId: RUN_1, reason: 'attempt-live' }]);
      const held = mixed(5_000, {
        reservations: [{ id: 'r1', attemptId: 'attempt-2', hostId: 'h', slotIndex: 0, held: true, seatTool: 'opencode' as const, reservedAtIso: NOW, releasedAtIso: null }],
      });
      expect((await reap(held, { dryRun: false, ...GC })).skipped).toEqual([{ runId: RUN_1, reason: 'slot-held' }]);
      expect([...live.removeCalls(), ...held.removeCalls()]).toEqual([]);
    });
  });

  describe('finished runs whose folder is overdue', () => {
    const listing = (h: Harness, paths: string[], prunable = false) => {
      (h.workspace as unknown as Record<string, unknown>)['listWorktrees'] = async () => ({
        outcome: 'listed',
        // A checkout inside the clone makes the stricter "is it gone" listing unusable, as on the lane hosts.
        worktrees: ['/srv/fleet/clone', '/srv/fleet/clone/.claude/x', ...paths].map((p) => ({ path: p, head: COMMIT, branch: null, locked: false, prunable: p === paths[0] && prunable })),
      });
      return h;
    };
    const dirty: InspectFake = () => ({ outcome: 'inspected', facts: cleanFacts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) });

    it('names a refused, a skipped and a remembered run with its reason', async () => {
      const refusal = await reap(listing(idleSeed({ inspect: dirty }), [WORKTREE]), { dryRun: false, ...GC });
      expect(refusal.overdue).toEqual([{ runId: RUN_1, projectId: 'project-a', reason: 'dirty' }]);
      const skip = await reap(listing(idleSeed({ idleDays: 2 }), [WORKTREE]), { dryRun: true, ...GC });
      expect(skip.overdue).toEqual([{ runId: RUN_1, projectId: 'project-a', reason: 'attempt-uncollected' }]);
      const remembered = await reap(listing(idleSeed(), [WORKTREE]), { dryRun: false, ...GC, skipRunIds: [RUN_1] });
      expect(remembered.overdue).toEqual([{ runId: RUN_1, projectId: 'project-a', reason: 'remembered-refusal' }]);
      expect(remembered.memoSkipped).toBe(1);
    });

    it('leaves out a run that ended less than 24 hours ago, is not finished, was removed, or has no folder', async () => {
      const cases: Harness[] = [
        listing(idleSeed({ idleDays: 0.99 }), [WORKTREE]),
        listing(idleSeed({ journal: [{ state: 'parked', days: 30 }] }), [WORKTREE]),
        listing(idleSeed(), [WORKTREE]),
        listing(idleSeed({ idleDays: 2 }), ['/srv/fleet/worktrees/other']),
        listing(idleSeed({ idleDays: 2 }), [WORKTREE], true),
      ];
      for (const h of cases) {
        expect(await reap(h, { dryRun: false, ...GC })).not.toHaveProperty('overdue');
      }
    });

    it('counts nothing, and changes nothing else, when the clone cannot be listed', async () => {
      const h = idleSeed({ inspect: dirty });
      (h.workspace as unknown as Record<string, unknown>)['listWorktrees'] = async () => { throw new Error('x'); };
      const result = await reap(h, { dryRun: false, ...GC });
      expect(result).not.toHaveProperty('overdue');
      expect(result.refused).toEqual([{ runId: RUN_1, reason: 'dirty' }]);
    });
  });

  it('measures idle from the newest run journal entry, so an old first entry does not make a recently stopped run eligible', async () => {
    const h = idleSeed({
      journal: [
        { state: 'running', days: 20 },
        { state: 'stopped', days: 2 },
      ],
    });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'attempt-uncollected' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('skips as slot-held when a held attempt id is absent from the store, even if an earlier ended attempt is idle 7 days', async () => {
    const h = idleSeed({
      attemptIds: ['attempt-1', 'attempt-held'],
      reservations: [
        { id: 'r1', attemptId: 'attempt-held', hostId: 'h', slotIndex: 0, held: true, seatTool: 'opencode' as const, reservedAtIso: NOW, releasedAtIso: null },
      ],
    });
    const result = await reap(h, { dryRun: false, ...GC });
    expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'slot-held' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });
});

describe('ReapLaneWorktreesUseCase', () => {
  it('removes a terminal candidate through inspect + remove, journals its branchTip, and issues no branch command', async () => {
    const h = harness(eligibleSeed());
    const result = await reap(h, { dryRun: false });
    expect(result).toEqual({
      outcome: 'reaped',
      dryRun: false,
      removed: [{ runId: RUN_1, branchTip: COMMIT }],
      alreadyRemoved: [],
      refused: [],
      skipped: [],
      journalFailed: [],
    });
    // The removal is gated on the sealed manifest coordinates and re-checked
    // against the facts the inspection read.
    expect(h.removeCalls()).toHaveLength(1);
    expect(h.removeCalls()[0]).toEqual({
      repositoryRoot: '/srv/fleet/clone',
      worktreeRoot: '/srv/fleet/worktrees',
      worktreePath: WORKTREE,
      expectedHead: COMMIT,
      expectedBranch: `fleet/${RUN_1}`,
      expectedLastActivityIso: NOW,
      recordedHost: RECORDED_HOST,
      manifest: {
        kind: 'sealed',
        attemptId: 'attempt-1',
        manifestPath: MANIFEST_PATH,
        expectedManifestSha256: MANIFEST_SHA,
      },
    });
    expect(h.removeCalls()[0]!.recordedHost).toEqual(RECORDED_HOST);
    // The removal is journalled on the latest attempt: kept branch tip, no path.
    expect(h.journal.entries).toHaveLength(1);
    expect(h.journal.entries[0]).toMatchObject({
      attemptId: 'attempt-1',
      workOrderId: 'wo-a',
      action: 'collect',
      status: 'completed',
      sessionId: null,
      detail: expect.stringContaining(`fleet/${RUN_1} kept at ${COMMIT}`),
    });
    expect(h.journal.entries[0]!.id).toBe('attempt-1:collect:1');
    expect(h.journal.entries[0]!.detail).not.toContain(WORKTREE);
  });

  it('reports already-removed when the worktree is no longer a linked worktree', async () => {
    const h = harness({
      ...eligibleSeed(),
      inspect: () => ({ outcome: 'refused', reason: 'not-a-linked-worktree' }),
    });
    const result = await reap(h, { dryRun: false });
    expect(result).toEqual({
      outcome: 'reaped',
      dryRun: false,
      removed: [],
      alreadyRemoved: [{ runId: RUN_1 }],
      refused: [],
      skipped: [],
      journalFailed: [],
    });
    expect(h.journal.entries).toHaveLength(0);
  });

  it.each([['no dryRun', {}], ['a non-boolean dryRun', { dryRun: 'false' }], ['a null input', null]])(
    'an execute with %s is a dry run and removes nothing',
    async (_label, input) => {
      const h = harness(eligibleSeed());
      const result = await h.useCase.execute(input);
      expect(result).toMatchObject({ outcome: 'reaped', dryRun: true });
      expect(h.removeCalls()).toHaveLength(0);
      expect(h.journal.entries).toHaveLength(0);
    },
  );

  it('a dry run never calls remove and lists a removable candidate with a null tip', async () => {
    const h = harness(eligibleSeed());
    const result = await reap(h, { dryRun: true });
    expect(result).toEqual({
      outcome: 'reaped',
      dryRun: true,
      removed: [{ runId: RUN_1, branchTip: null }],
      alreadyRemoved: [],
      refused: [],
      skipped: [],
      journalFailed: [],
    });
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.journal.entries).toHaveLength(0);
  });

  it.each(([
    ['non-terminal run', { journalStates: new Map([[RUN_1, 'running']]) }, 'run-not-terminal'],
    ['active work order', { workOrders: [makeWorkOrder('wo-a', { state: 'approved' })] }, 'work-order-active'],
    ['missing work order', { workOrders: [] }, 'work-order-active'],
    ['live attempt', { attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'running' })] }, 'attempt-live'],
    ['missing attempt record', { attempts: [] }, 'attempt-missing'],
    ['dispatching attempt', { attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'dispatching' })] }, 'attempt-live'],
    ['reconciling attempt', { attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'reconciling' })] }, 'attempt-live'],
    ['blocked attempt', { attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'blocked' })] }, 'attempt-live'],
    ['intent-recorded attempt', { attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'intent-recorded' })] }, 'attempt-live'],
    ['ended uncollected attempt', { attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'ended' })] }, 'attempt-uncollected'],
    [
      'ended attempt beside a collected attempt',
      {
        runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1', 'attempt-2'] })],
        attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'collected', artifacts: sealedArtifacts() }), attemptFixture('wo-a', 'attempt-2', { state: 'ended' })],
      },
      'attempt-uncollected',
    ],
    [
      'running attempt beside an ended attempt',
      {
        runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1', 'attempt-2'] })],
        attempts: [attemptFixture('wo-a', 'attempt-1', { state: 'running' }), attemptFixture('wo-a', 'attempt-2', { state: 'ended' })],
      },
      'attempt-live',
    ],
    ['held slot', { reservations: [{ id: 'r1', attemptId: 'attempt-1', hostId: 'h', slotIndex: 0, held: true, seatTool: 'opencode' as const, reservedAtIso: NOW, releasedAtIso: null }] }, 'slot-held'],
    ['no recorded host', { attempts: [attemptFixture('wo-a', 'attempt-1', { runner: { ...RECORDED_HOST, hostName: null } })] }, 'no-recorded-host'],
    ['no clone for host', { profiles: [{ ...makeProfile(), clones: {} }] }, 'no-clone'],
    ['missing profile', { profiles: [null] }, 'no-clone'],
  ] as [string, Partial<ReturnType<typeof eligibleSeed>> & Record<string, unknown>, string][]).map(([label, seed, reason]) => [label, reason, seed] as const))('skips a %s with %s', async (_label, reason, seed) => {
    const h = harness({ ...eligibleSeed(), ...seed });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result).toEqual({
      outcome: 'reaped',
      dryRun: false,
      removed: [],
      alreadyRemoved: [],
      refused: [],
      skipped: [{ runId: RUN_1, reason }],
      journalFailed: [],
    });
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('reports a dirty refusal and continues the scan', async () => {
    const h = harness({
      workOrders: [makeWorkOrder('wo-a')],
      attempts: [
        attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-1', artifacts: sealedArtifacts() }),
        attemptFixture('wo-a', 'attempt-2', { worktreePath: '/tmp/wt-2', artifacts: sealedArtifacts() }),
      ],
      runs: [
        runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] }),
        runRecord(RUN_2, 'wo-a', { attemptIds: ['attempt-2'] }),
      ],
      journalStates: new Map([[RUN_1, 'merged'], [RUN_2, 'merged']]),
      inspect: (request) => ({
        outcome: 'inspected',
        facts: cleanFacts({
          path: request.worktreePath,
          branch:
            request.worktreePath === '/tmp/wt-1' ? `fleet/${RUN_1}` : `fleet/${RUN_2}`,
        }),
      }),
      remove: () => ({ outcome: 'refused', reason: 'dirty' }),
    });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([
      { runId: RUN_1, reason: 'dirty' },
      { runId: RUN_2, reason: 'dirty' },
    ]);
    expect(result.removed).toEqual([]);
    expect(h.removeCalls()).toHaveLength(2);
  });

  it('reports an unknown removal as refused and exits the result with it', async () => {
    const h = harness({
      ...eligibleSeed(),
      remove: () => ({ outcome: 'unknown', reason: 'the remove did not report an exit code' }),
    });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
    expect(h.journal.entries).toHaveLength(0);
  });

  it('refuses not-configured when the workspace dependency is missing', async () => {
    const h = harness({ ...eligibleSeed(), noWorkspace: true });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
    expect(result.skipped).toEqual([]);
  });

  it('refuses not-configured when the profile read dependency is missing', async () => {
    const h = harness({ ...eligibleSeed(), noProfileRead: true });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
  });

  it('sorts every list by runId in code-unit order', async () => {
    const runC = 'run-01JB000000000000000000000C';
    const runD = 'run-01JB000000000000000000000D';
    const attempts = [
      attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-a', artifacts: sealedArtifacts() }),
      attemptFixture('wo-a', 'attempt-2', { worktreePath: '/tmp/wt-b', artifacts: sealedArtifacts() }),
      attemptFixture('wo-a', 'attempt-3', { worktreePath: '/tmp/wt-c', artifacts: sealedArtifacts() }),
      attemptFixture('wo-a', 'attempt-4', { worktreePath: '/tmp/wt-d', artifacts: sealedArtifacts() }),
    ];
    const h = harness({
      workOrders: [makeWorkOrder('wo-a')],
      attempts,
      runs: [
        runRecord(RUN_2, 'wo-a', { attemptIds: ['attempt-2'] }),
        runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] }),
        runRecord(runC, 'wo-a', { attemptIds: ['attempt-3'] }),
        runRecord(runD, 'wo-a', { attemptIds: ['attempt-4'] }),
      ],
      journalStates: new Map([
        [RUN_1, 'merged'],
        [RUN_2, 'merged'],
        [runC, 'merged'],
        [runD, 'merged'],
      ]),
    });
    // Outcomes differ per worktree path, so every list has an entry: RUN_1
    // and C removed, RUN_2 already-removed, D refused dirty.
    h.workspace!.removeWorktree = async (request) => {
      if (request.worktreePath === '/tmp/wt-d') {
        return { outcome: 'refused', reason: 'dirty' };
      }
      return { outcome: 'removed', branchTip: COMMIT };
    };
    const branchByPath = new Map<string, string>([
      ['/tmp/wt-a', `fleet/${RUN_1}`],
      ['/tmp/wt-c', `fleet/${runC}`],
      ['/tmp/wt-d', `fleet/${runD}`],
    ]);
    h.workspace!.inspectWorktreeForRemoval = async (request) => {
      if (request.worktreePath === '/tmp/wt-b') {
        return { outcome: 'refused', reason: 'not-a-linked-worktree' };
      }
      return {
        outcome: 'inspected',
        facts: cleanFacts({ branch: branchByPath.get(request.worktreePath) ?? null }),
      };
    };
    const result = await reap(h, { dryRun: false });
    expect(result.removed.map((entry) => entry.runId)).toEqual([RUN_1, runC]);
    expect(result.alreadyRemoved.map((entry) => entry.runId)).toEqual([RUN_2]);
    expect(result.refused.map((entry) => entry.runId)).toEqual([runD]);
    expect(result.skipped).toEqual([]);
  });

  it('stops after maxRemovals so a scheduled sweep stays bounded, and refuses an invalid bound', async () => {
    const runC = 'run-01JB000000000000000000000C';
    const attempts = [
      attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-a', artifacts: sealedArtifacts() }),
      attemptFixture('wo-a', 'attempt-2', { worktreePath: '/tmp/wt-b', artifacts: sealedArtifacts() }),
      attemptFixture('wo-a', 'attempt-3', { worktreePath: '/tmp/wt-c', artifacts: sealedArtifacts() }),
    ];
    const branchByPath = new Map<string, string>([
      ['/tmp/wt-a', `fleet/${RUN_1}`],
      ['/tmp/wt-b', `fleet/${RUN_2}`],
      ['/tmp/wt-c', `fleet/${runC}`],
    ]);
    const build = () => {
      const h = harness({
        workOrders: [makeWorkOrder('wo-a')],
        attempts,
        runs: [
          runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] }),
          runRecord(RUN_2, 'wo-a', { attemptIds: ['attempt-2'] }),
          runRecord(runC, 'wo-a', { attemptIds: ['attempt-3'] }),
        ],
        journalStates: new Map([
          [RUN_1, 'merged'],
          [RUN_2, 'merged'],
          [runC, 'merged'],
        ]),
      });
      h.workspace!.removeWorktree = async () => ({ outcome: 'removed', branchTip: COMMIT });
      h.workspace!.inspectWorktreeForRemoval = async (request) => ({
        outcome: 'inspected',
        facts: cleanFacts({ branch: branchByPath.get(request.worktreePath) ?? null }),
      });
      return h;
    };
    const bounded = await reap(build(), { dryRun: false, maxRemovals: 2 });
    expect(bounded.removed).toHaveLength(2);
    // A second pass finishes the rest: the bound defers, it never skips.
    const dry = await reap(build(), { dryRun: true, maxRemovals: 1 });
    expect(dry.removed).toHaveLength(1);
    // Runs a previous sweep refused are passed over, so they cannot starve the rest.
    const skipped = await reap(build(), { dryRun: true, skipRunIds: [RUN_1, RUN_2] });
    expect(skipped.removed.map((e) => e.runId)).toEqual([runC]);
    // GCU4: memo skips are counted apart from the evaluated skips, so the summary can tell them apart.
    expect(skipped.memoSkipped).toBe(2);
    expect(dry.memoSkipped).toBeUndefined();
    // A deadline already past starts no run; a bad deadline is refused.
    const late = await reap(build(), { dryRun: true, deadlineAtMs: Date.now() - 1 });
    expect(late.removed).toHaveLength(0);
    await expect(
      build().useCase.reapLaneWorktrees({ dryRun: true, deadlineAtMs: 'x' as never }),
    ).resolves.toEqual({ outcome: 'refused', reason: 'invalid-request' });
    for (const bad of [0, -1, 1.5, 1001, '2']) {
      await expect(
        build().useCase.reapLaneWorktrees({ dryRun: true, maxRemovals: bad as never }),
      ).resolves.toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
  });

  it('reports a failed post-removal journal append per removal and continues the scan', async () => {
    const h = harness({
      workOrders: [makeWorkOrder('wo-a')],
      attempts: [
        attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-1', artifacts: sealedArtifacts() }),
        attemptFixture('wo-a', 'attempt-2', { worktreePath: '/tmp/wt-2', artifacts: sealedArtifacts() }),
      ],
      runs: [
        runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] }),
        runRecord(RUN_2, 'wo-a', { attemptIds: ['attempt-2'] }),
      ],
      journalStates: new Map([
        [RUN_1, 'merged'],
        [RUN_2, 'merged'],
      ]),
      inspect: (request) => ({
        outcome: 'inspected',
        facts: cleanFacts({
          path: request.worktreePath,
          branch:
            request.worktreePath === '/tmp/wt-1' ? `fleet/${RUN_1}` : `fleet/${RUN_2}`,
        }),
      }),
    });
    // The primary completed append throws for every removal; RUN_2's fallback
    // ambiguous append throws too, yet the scan still finishes.
    const originalAppend = h.journal.appendJournalEntry;
    h.journal.appendJournalEntry = async (entry) => {
      if (entry.status === 'completed' || entry.attemptId === 'attempt-2') {
        throw new Error('journal write failed');
      }
      await originalAppend(entry);
    };
    const result = await reap(h, { dryRun: false });
    expect(result.removed).toEqual([
      { runId: RUN_1, branchTip: COMMIT },
      { runId: RUN_2, branchTip: COMMIT },
    ]);
    expect(result.journalFailed).toEqual([
      { runId: RUN_1, attemptId: 'attempt-1', branchTip: COMMIT, reason: 'journal write failed' },
      { runId: RUN_2, attemptId: 'attempt-2', branchTip: COMMIT, reason: 'journal write failed' },
    ]);
    // The best-effort ambiguous fallback records RUN_1's failure reason; RUN_2's
    // fallback also threw, so no ambiguous entry exists for it.
    const ambiguous = h.journal.entries.filter((entry) => entry.status === 'ambiguous');
    expect(ambiguous).toHaveLength(1);
    expect(ambiguous[0]).toMatchObject({
      attemptId: 'attempt-1',
      workOrderId: 'wo-a',
      action: 'collect',
      status: 'ambiguous',
      sessionId: null,
    });
    expect(ambiguous[0]!.detail).toContain('journal write failed');
  });

  // --- C2': the sealed-manifest gate and --force-unsealed -------------------

  it('refuses an uncollected candidate with artifacts not collected and keeps the worktree', async () => {
    const h = harness({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
      remove: () => ({ outcome: 'refused', reason: 'artifacts not collected' }),
    });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'artifacts not collected' }]);
    expect(result.removed).toEqual([]);
    expect(h.journal.entries).toHaveLength(0);
  });

  it('refuses a tampered candidate with artifacts changed since collection and keeps the worktree', async () => {
    const h = harness({
      ...eligibleSeed(),
      remove: () => ({ outcome: 'refused', reason: 'artifacts changed since collection' }),
    });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'artifacts changed since collection' }]);
    expect(result.removed).toEqual([]);
  });

  it('refuses forceUnsealed without an approval with unapproved-force-unsealed and removes nothing', async () => {
    const h = harness({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
      authorization: { outcome: 'blocked', reason: 'no-scoped-owner-approval' },
    });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'unapproved-force-unsealed' }]);
    expect(result.removed).toEqual([]);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.authorization!.calls).toHaveLength(1);
    // The intent entry was recorded before the ask, so a retry never re-asks
    // blindly; no completed entry exists.
    expect(h.journal.entries.map((entry) => entry.status)).toEqual(['intent-recorded']);
  });

  it('forceUnsealed with an approval removes a clean unlocked idle worktree and records approvalRef in the journal', async () => {
    const h = harness({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
    });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(result.refused).toEqual([]);
    expect(h.removeCalls()).toHaveLength(1);
    expect(h.removeCalls()[0]!.manifest).toEqual({
      kind: 'force-unsealed',
      attemptId: 'attempt-1',
      approvalReference: APPROVAL_REFERENCE,
    });
    const completed = h.journal.entries.find((entry) => entry.status === 'completed');
    expect(completed!.detail).toContain(`approvalRef=${APPROVAL_REFERENCE}`);
    expect(completed!.detail).not.toContain(WORKTREE);
  });

  it.each([
    ['dirty', { status: { tracked: 1, untracked: 0, unmerged: 0 } } as Partial<RemovalFacts>, 'dirty'],
    ['locked', { locked: true } as Partial<RemovalFacts>, 'locked'],
    ['busy', { lastActivity: { iso: null, unknown: true } } as Partial<RemovalFacts>, 'busy'],
  ])('forceUnsealed on a %s worktree refuses without consuming the approval or removing', async (_label, facts, reason) => {
    const h = harness({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
      inspect: () => ({ outcome: 'inspected', facts: cleanFacts(facts) }),
    });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.refused).toEqual([{ runId: RUN_1, reason }]);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.authorization!.calls).toHaveLength(0);
    expect(h.journal.entries).toHaveLength(0);
  });

  it('forceUnsealed on a genuinely sealed worktree verifies the manifest first and removes without consuming an approval', async () => {
    const h = harness({
      ...eligibleSeed(),
      attemptArtifact: { outcome: 'sealed' },
    });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(h.authorization!.calls).toHaveLength(0);
    expect(h.removeCalls()[0]!.manifest).toEqual({
      kind: 'sealed',
      attemptId: 'attempt-1',
      manifestPath: MANIFEST_PATH,
      expectedManifestSha256: MANIFEST_SHA,
    });
  });

  it('forceUnsealed on an unreadable sealed manifest refuses unknown and consumes nothing', async () => {
    const h = harness({
      ...eligibleSeed(),
      attemptArtifact: { outcome: 'unknown' },
    });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.authorization!.calls).toHaveLength(0);
  });

  it('forceUnsealed on a tampered sealed manifest falls through to the unsealed authorization and removes', async () => {
    const h = harness({
      ...eligibleSeed(),
      attemptArtifact: { outcome: 'mismatch' },
    });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(h.authorization!.calls).toHaveLength(1);
    expect(h.removeCalls()[0]!.manifest).toEqual({
      kind: 'force-unsealed',
      attemptId: 'attempt-1',
      approvalReference: APPROVAL_REFERENCE,
    });
  });

  it('forceUnsealed without the attempt-artifact dependency refuses unknown for a sealed coordinate', async () => {
    const h = harness({ ...eligibleSeed(), noAttemptArtifact: true });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('forceUnsealed without the authorization dependency refuses not-configured', async () => {
    const h = harness({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
      noActionAuthorization: true,
    });
    const result = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  // --- Runtime input guards -------------------------------------------------

  it('returns invalid-request without throwing on non-object requests, non-boolean forceUnsealed, invalid nowIso, sparse store arrays, and throwing getters', async () => {
    const h = harness(eligibleSeed());
    const throwingGetter = {
      get dryRun(): boolean {
        throw new Error('getter exploded');
      },
    };
    for (const bad of [
      { forceUnsealed: 'yes' },
      { forceUnsealed: 1 },
      { nowIso: 'not-a-date' },
      { nowIso: '2026-02-30T00:00:00.000Z' },
      throwingGetter,
    ]) {
      await expect(h.useCase.reapLaneWorktrees(bad as never)).resolves.toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    await expect(h.useCase.reapLaneWorktrees(null as never)).resolves.toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    await expect(h.useCase.reapLaneWorktrees(7 as never)).resolves.toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    await expect(h.useCase.execute(7 as never)).resolves.toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('reports store-unreadable when the top-level run store throws, returns a non-array, or the journal read fails', async () => {
    const throwing = harness({
      ...eligibleSeed(),
      runRepoList: async () => {
        throw new Error('store unreadable');
      },
    });
    await expect(reap(throwing, { dryRun: false })).resolves.toEqual({
      outcome: 'unknown',
      reason: 'store-unreadable',
    });
    const nonArray = harness({
      ...eligibleSeed(),
      runRepoList: async () => ({ not: 'an array' }),
    });
    await expect(reap(nonArray, { dryRun: false })).resolves.toEqual({
      outcome: 'unknown',
      reason: 'store-unreadable',
    });
    const holey = harness({
      ...eligibleSeed(),
      runs: (() => {
        const sparse: LaneRunRecord[] = [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })];
        sparse.length = 2;
        return sparse;
      })(),
    });
    const holeyResult = await reap(holey, { dryRun: false });
    expect(holeyResult.outcome).toBe('reaped');
    expect(holeyResult.removed.map((entry) => entry.runId)).toEqual([RUN_1]);
  });

  it('reports per-run unknown when repository or journal reads throw, never treating unreadable state as empty or skipped', async () => {
    const h = harness({ ...eligibleSeed(), listAttemptsThrows: true });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
    expect(result.skipped).toEqual([]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('cuts short an exceeded outbound call via storeCallTimeoutMs, refuses unknown, and completes cleanly on the next pass', async () => {
    // First pass: the top-level run read hangs past the budget and the whole
    // scan refuses unknown without removing anything.
    let hang = true;
    const hung = harness({
      workOrders: [makeWorkOrder('wo-a')],
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: sealedArtifacts() })],
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })],
      journalStates: new Map([[RUN_1, 'merged']]),
      storeCallTimeoutMs: 25,
      runRepoList: async () => {
        if (hang) {
          await new Promise(() => {
            /* never settles */
          });
        }
        return [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })];
      },
    });
    const first = await hung.useCase.reapLaneWorktrees({ dryRun: false } as never);
    expect(first).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
    expect(hung.removeCalls()).toHaveLength(0);
    // Next pass: the store answers and the reap completes cleanly.
    hang = false;
    const second = (await hung.useCase.reapLaneWorktrees({ dryRun: false } as never)) as Extract<
      ReapLaneWorktreesReport,
      { outcome: 'reaped' }
    >;
    expect(second.outcome).toBe('reaped');
    expect(second.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
  });

  it('is idempotent on repeat reap and recovers from a crash between unsealed-removal intent and worktree removal', async () => {
    const seed = eligibleSeed();
    const h = harness({
      ...seed,
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
    });
    // First pass removes.
    const first = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(first.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    // A repeat reap sees the completed removal journal entry and reports
    // alreadyRemoved without re-removing and without failing artifacts not
    // collected — even though the attempt has no sealed manifest at all.
    const second = await reap(h, { dryRun: false, forceUnsealed: true });
    expect(second.alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(second.removed).toEqual([]);
    expect(h.removeCalls()).toHaveLength(1);
    // Crash recovery: a crash between the intent entry and the removal leaves
    // the intent in the journal; the retry consumes the approval and removes
    // once, without a second intent entry.
    const crashed = harness({
      ...seed,
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
      journalStates: new Map([[RUN_1, 'merged']]),
    });
    const intentId = 'attempt-1:collect:reap-unsealed-intent:' + RUN_1;
    await crashed.journal.appendJournalEntry({
      id: intentId,
      attemptId: 'attempt-1',
      workOrderId: 'wo-a',
      action: 'collect',
      baseCommit: COMMIT,
      recordedAtIso: NOW,
      status: 'intent-recorded',
      sessionId: null,
      detail:
        `Authorizing unsealed worktree removal for attempt attempt-1 on branch fleet/${RUN_1}; ` +
        `requestDigest=${unsealedRemovalRequestDigest({
          attemptId: 'attempt-1',
          expectedHeadSha: COMMIT,
          projectId: 'project-a',
          repositoryRoot: '/srv/fleet/clone',
          runId: RUN_1,
          worktreePath: WORKTREE,
          worktreeRoot: '/srv/fleet/worktrees',
        })}`,
    });
    const recovered = await reap(crashed, { dryRun: false, forceUnsealed: true });
    expect(recovered.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(crashed.journal.entries.filter((entry) => entry.id === intentId)).toHaveLength(1);
  });

  it('refuses invalid-request on missing or wrong-typed dryRun in reapLaneWorktrees while keeping execute defaults', async () => {
    let storeReads = 0;
    const h = harness({
      ...eligibleSeed(),
      runRepoList: async () => {
        storeReads += 1;
        return [];
      },
    });
    for (const bad of [{}, { dryRun: 'false' }, { dryRun: 0 }, { dryRun: undefined }, { dryRun: null }]) {
      await expect(h.useCase.reapLaneWorktrees(bad as never)).resolves.toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(storeReads).toBe(0);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.journal.entries).toHaveLength(0);

    // `execute` keeps its pinned defaults: only an explicit `dryRun: false` removes.
    const defaults = harness(eligibleSeed());
    await expect(defaults.useCase.execute({ dryRun: 'false' })).resolves.toMatchObject({
      outcome: 'reaped',
      dryRun: true,
    });
    await expect(defaults.useCase.execute(undefined)).resolves.toMatchObject({ outcome: 'reaped', dryRun: true });
    const throwingGetter = {
      get dryRun(): boolean {
        throw new Error('getter exploded');
      },
    };
    for (const bad of [7, 'x', [], { forceUnsealed: 'yes' }, { nowIso: 'nope' }, throwingGetter]) {
      await expect(defaults.useCase.execute(bad)).resolves.toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(defaults.removeCalls()).toHaveLength(0);
    await expect(defaults.useCase.execute({ dryRun: false })).resolves.toMatchObject({
      outcome: 'reaped',
      dryRun: false,
      removed: [{ runId: RUN_1, branchTip: COMMIT }],
    });
  });

  it('verifies the worktree runner is idle before consuming a force-unsealed approval or removing', async () => {
    const runnerCalls: unknown[] = [];
    const runnerFor = (
      answer: () => Promise<unknown>,
    ): RunnerForAttemptPort => ({
      runnerForAttempt: () => ({
        ok: true,
        runner: {
          async inspectWorktreeRun(this: unknown, ref: unknown) {
            runnerCalls.push(ref);
            return answer();
          },
        } as never,
      }),
    });
    const unsealedSeed = () => ({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
    });

    const running = harness({
      ...unsealedSeed(),
      runnerForAttempt: runnerFor(async () => ({ state: 'running', sessionId: 'ses_active1' })),
    });
    const busy = await reap(running, { dryRun: false, forceUnsealed: true });
    expect(busy.refused).toEqual([{ runId: RUN_1, reason: 'busy' }]);
    expect(busy.removed).toEqual([]);
    expect(running.authorization!.calls).toHaveLength(0);
    expect(running.removeCalls()).toHaveLength(0);
    expect(running.journal.entries).toHaveLength(0);
    expect(runnerCalls[0]).toEqual({ attemptId: 'attempt-1', worktreePath: WORKTREE, runner: RECORDED_HOST });

    const unprovable: [string, RunnerForAttemptPort][] = [
      ['state unknown', runnerFor(async () => ({ state: 'unknown', reason: 'runner unreachable' }))],
      ['an unexpected state', runnerFor(async () => ({ state: 'sleeping' }))],
      ['a non-object answer', runnerFor(async () => 'idle')],
      [
        'a rejected inspect',
        runnerFor(async () => {
          throw new Error('inspect failed');
        }),
      ],
      ['a host-missing selection', { runnerForAttempt: () => ({ ok: false, reason: 'host-missing' }) }],
      [
        'a throwing selection',
        {
          runnerForAttempt: () => {
            throw new Error('resolver exploded');
          },
        },
      ],
      ['a runner without inspectWorktreeRun', { runnerForAttempt: () => ({ ok: true, runner: {} as never }) }],
    ];
    for (const [label, runnerForAttempt] of unprovable) {
      const h = harness({ ...unsealedSeed(), runnerForAttempt });
      const result = await reap(h, { dryRun: false, forceUnsealed: true });
      expect(result.refused, label).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
      expect(result.removed, label).toEqual([]);
      expect(h.authorization!.calls, label).toHaveLength(0);
      expect(h.removeCalls(), label).toHaveLength(0);
      expect(h.journal.entries, label).toHaveLength(0);
    }

    // A sealed removal without `forceUnsealed` is guarded too.
    const sealedBusy = harness({
      ...eligibleSeed(),
      runnerForAttempt: runnerFor(async () => ({ state: 'running', sessionId: 'ses_active1' })),
    });
    const sealedResult = await reap(sealedBusy, { dryRun: false });
    expect(sealedResult.refused).toEqual([{ runId: RUN_1, reason: 'busy' }]);
    expect(sealedBusy.removeCalls()).toHaveLength(0);

    // A runner that hangs past the budget is unknown, never idle.
    const hung = harness({
      ...unsealedSeed(),
      storeCallTimeoutMs: 25,
      runnerForAttempt: runnerFor(
        () =>
          new Promise(() => {
            /* never settles */
          }),
      ),
    });
    const hungResult = await reap(hung, { dryRun: false, forceUnsealed: true });
    expect(hungResult.refused).toEqual([{ runId: RUN_1, reason: 'unknown:runner-liveness' }]);
    expect(hung.removeCalls()).toHaveLength(0);

    const idle = harness({
      ...unsealedSeed(),
      runnerForAttempt: runnerFor(async () => ({ state: 'idle' })),
    });
    const removed = await reap(idle, { dryRun: false, forceUnsealed: true });
    expect(removed.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(removed.refused).toEqual([]);
    expect(idle.authorization!.calls).toHaveLength(1);
    expect(idle.removeCalls()).toHaveLength(1);
  });

  it('records the full request digest on a force-unsealed intent and refuses intent-digest-mismatch before any write when retried with a changed id or coordinate', async () => {
    const unsealedSeed = () => ({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
    });
    // First pass: the intent is written, then the authorization crashes.
    const first = harness(unsealedSeed());
    first.authorization!.authorizeUnsealedWorktreeRemoval = async () => {
      throw new Error('crashed after the intent was recorded');
    };
    const crashedResult = await reap(first, { dryRun: false, forceUnsealed: true });
    expect(crashedResult.refused).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
    expect(first.journal.entries).toHaveLength(1);
    const intent = first.journal.entries[0]!;
    expect(intent).toMatchObject({ status: 'intent-recorded', action: 'collect' });
    const digest = /requestDigest=([0-9a-f]{64})$/.exec(intent.detail ?? '')?.[1];
    expect(digest).toBe(
      unsealedRemovalRequestDigest({
        attemptId: 'attempt-1',
        expectedHeadSha: COMMIT,
        projectId: 'project-a',
        repositoryRoot: '/srv/fleet/clone',
        runId: RUN_1,
        worktreePath: WORKTREE,
        worktreeRoot: '/srv/fleet/worktrees',
      }),
    );
    expect(intent.detail).not.toContain(WORKTREE);
    expect(intent.detail).not.toContain('/srv/fleet');

    const otherHead = 'b'.repeat(40);
    const otherPath = '/tmp/worktree-example-other';
    const variants: [string, string, Parameters<typeof harness>[0]][] = [
      [
        'runId',
        RUN_2,
        {
          runs: [runRecord(RUN_2, 'wo-a', { attemptIds: ['attempt-1'] })],
          journalStates: new Map([[RUN_2, 'merged']]),
          inspect: () => ({
            outcome: 'inspected',
            facts: cleanFacts({ branch: `fleet/${RUN_2}` }),
          }),
        },
      ],
      [
        'projectId',
        RUN_1,
        {
          workOrders: [makeWorkOrder('wo-a', { projectId: 'project-b' })],
          profiles: [{ ...makeProfile(), projectId: 'project-b' }],
        },
      ],
      [
        'expectedHeadSha',
        RUN_1,
        {
          inspect: () => ({ outcome: 'inspected', facts: cleanFacts({ head: otherHead }) }),
        },
      ],
      [
        'worktreePath',
        RUN_1,
        {
          attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null, worktreePath: otherPath })],
          inspect: () => ({ outcome: 'inspected', facts: cleanFacts({ path: otherPath }) }),
        },
      ],
    ];
    for (const [label, runId, overrides] of variants) {
      const retry = harness({ ...unsealedSeed(), ...overrides });
      retry.journal.entries.push(...first.journal.entries);
      const result = await reap(retry, { dryRun: false, forceUnsealed: true });
      expect(result.refused, label).toEqual([{ runId, reason: 'intent-digest-mismatch' }]);
      expect(result.removed, label).toEqual([]);
      expect(retry.journal.entries, label).toHaveLength(1);
      expect(retry.authorization!.calls, label).toHaveLength(0);
      expect(retry.removeCalls(), label).toHaveLength(0);
    }

    // A prior intent that carries no digest at all, or a second intent entry, is a mismatch too.
    const legacy = harness(unsealedSeed());
    await legacy.journal.appendJournalEntry({
      ...intent,
      detail: `Authorizing unsealed worktree removal for attempt attempt-1 on branch fleet/${RUN_1}`,
    });
    const legacyResult = await reap(legacy, { dryRun: false, forceUnsealed: true });
    expect(legacyResult.refused).toEqual([{ runId: RUN_1, reason: 'intent-digest-mismatch' }]);
    expect(legacy.journal.entries).toHaveLength(1);
    expect(legacy.authorization!.calls).toHaveLength(0);

    const doubled = harness(unsealedSeed());
    await doubled.journal.appendJournalEntry(intent);
    await doubled.journal.appendJournalEntry({ ...intent, id: `attempt-1:collect:reap-unsealed-intent:${RUN_2}` });
    const doubledResult = await reap(doubled, { dryRun: false, forceUnsealed: true });
    expect(doubledResult.refused).toEqual([{ runId: RUN_1, reason: 'intent-digest-mismatch' }]);
    expect(doubled.journal.entries).toHaveLength(2);
    expect(doubled.removeCalls()).toHaveLength(0);

    // The same request retried unchanged still completes, keeping the one intent entry.
    const same = harness(unsealedSeed());
    same.journal.entries.push(intent);
    const completed = await reap(same, { dryRun: false, forceUnsealed: true });
    expect(completed.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(same.journal.entries.map((entry) => entry.status)).toEqual(['intent-recorded', 'completed']);
    expect(same.journal.entries[1]!.id).toBe('attempt-1:collect:1');
  });

  it('redacts secret-shaped and path-containing errors and omits worktree paths from journal entries and results', async () => {
    // Synthetic secret shapes are split across template expressions so this
    // test file itself never carries a secret-shaped literal.
    const secret = `gh${'p_'}${'x'.repeat(30)}`;
    const withSecret = harness({
      ...eligibleSeed(),
      appendJournalEntry: async () => {
        throw new Error(`failed near ${secret}`);
      },
    });
    const secretResult = await reap(withSecret, { dryRun: false });
    expect(secretResult.journalFailed[0]!.reason).toBe('journal-append-failed (redacted)');

    const withPath = harness({
      ...eligibleSeed(),
      appendJournalEntry: async () => {
        throw new Error(`cannot write /srv/fleet/state/journal.json`);
      },
    });
    const pathResult = await reap(withPath, { dryRun: false });
    expect(pathResult.journalFailed[0]!.reason).toBe('journal-append-failed (redacted)');

    // A clean failure message still reads through.
    const clean = harness({
      ...eligibleSeed(),
      appendJournalEntry: async () => {
        throw new Error('journal write failed');
      },
    });
    const cleanResult = await reap(clean, { dryRun: false });
    expect(cleanResult.journalFailed[0]!.reason).toBe('journal write failed');
  });

  it('never references removeLaneWorktree: only the two reaper use cases call removeWorktree among implemented use cases', async () => {
    // Composition guard (C2'): no non-reaper use case in the work-execution
    // application layer may call `removeWorktree`, and nobody may call
    // `removeLaneWorktree`. The two reaper use cases (
    // ReapLaneWorktreesUseCase and ReapZombiesUseCase) must keep the
    // `removeWorktree` reference.
    const useCaseDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
    );
    const offenders: string[] = [];
    const visit = (dir: string): void => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          visit(full);
          continue;
        }
        if (!name.endsWith('.use-case.ts')) {
          continue;
        }
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('.removeLaneWorktree')) {
          offenders.push(`${name} (removeLaneWorktree)`);
        }
        const referencesRemoveWorktree = text.includes('.removeWorktree');
        const allowedRemoveWorktreeCallers =
          name.startsWith('ReapLaneWorktrees') ||
          name.startsWith('ReapZombies') ||
          // parked-run release after a verified push and patch (owner decision 2026-12-11; third remover, reviewed)
          name.startsWith('ReleaseParkedWorktrees') ||
          // lane repositories only, with a closed record and the work received; worktrees go by removeOrphanWorktree
          name.startsWith('ReapOrphanWorktrees');
        if (referencesRemoveWorktree && !allowedRemoveWorktreeCallers) {
          offenders.push(`${name} (removeWorktree)`);
        }
        if (!referencesRemoveWorktree && allowedRemoveWorktreeCallers) {
          offenders.push(`${name} (missing removeWorktree)`);
        }
      }
    };
    visit(useCaseDir);
    expect(offenders).toEqual([]);
  });

  it('refuses not-configured when runnerForAttempt is absent at runtime (untyped caller), removing nothing', async () => {
    const h = harness({ ...eligibleSeed(), noRunnerForAttempt: true });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
    expect(result.removed).toEqual([]);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.authorization?.calls).toEqual([]);
    expect(h.journal.entries).toHaveLength(0);
  });

  it('refuses not-configured when runnerForAttempt is a non-object without the method (untyped caller)', async () => {
    const bogus = {} as unknown as RunnerForAttemptPort;
    const h = harness({ ...eligibleSeed(), runnerForAttempt: bogus });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
    expect(result.removed).toEqual([]);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.authorization?.calls).toEqual([]);
    expect(h.journal.entries).toHaveLength(0);
  });

  // --- C2q: a malformed record fails closed per run --------------------------

  type HarnessOptions = NonNullable<Parameters<typeof harness>[0]>;

  const WT_1 = '/tmp/wt-1';
  const WT_2 = '/tmp/wt-2';

  const pairInspect: InspectFake = (request) => ({
    outcome: 'inspected',
    facts: cleanFacts({
      path: request.worktreePath,
      branch: request.worktreePath === WT_1 ? `fleet/${RUN_1}` : `fleet/${RUN_2}`,
    }),
  });

  /** RUN_1 on `wo-a` and RUN_2 on `wo-b`, both terminal; the second attempt is sealed unless given. */
  function pairSeed(second?: AttemptRecord): HarnessOptions {
    return {
      workOrders: [makeWorkOrder('wo-a'), makeWorkOrder('wo-b')],
      attempts: [
        attemptFixture('wo-a', 'attempt-1', { worktreePath: WT_1, artifacts: sealedArtifacts() }),
        second ?? attemptFixture('wo-b', 'attempt-2', { worktreePath: WT_2, artifacts: sealedArtifacts() }),
      ],
      runs: [
        runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] }),
        runRecord(RUN_2, 'wo-b', { attemptIds: ['attempt-2'] }),
      ],
      journalStates: new Map([
        [RUN_1, 'merged'],
        [RUN_2, 'merged'],
      ]),
      inspect: pairInspect,
    };
  }

  /** The attempt list per work order, with the given work orders' answers replaced by raw values. */
  const attemptsOverride =
    (seed: HarnessOptions, replaced: Record<string, unknown>) =>
    async (workOrderId: string): Promise<unknown> =>
      Object.hasOwn(replaced, workOrderId)
        ? replaced[workOrderId]
        : (seed.attempts ?? []).filter((attempt) => attempt.workOrderId === workOrderId);

  const withThrowingGetter = (record: object, key: string): unknown => {
    const copy = { ...record };
    Object.defineProperty(copy, key, {
      enumerable: true,
      get(): never {
        throw new Error('getter exploded');
      },
    });
    return copy;
  };

  const omitKey = (record: object, key: string): unknown =>
    Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

  const sparseList = (): unknown[] => {
    const sparse: unknown[] = [];
    sparse.length = 1;
    return sparse;
  };

  it('reaps a valid run and refuses a run whose attempt record is null with record-malformed on both live and dry runs, preserving all five report lists', async () => {
    const seed = pairSeed();
    const nullAttempts = attemptsOverride(seed, { 'wo-b': [null] });

    const live = harness({ ...seed, listAttemptsByWorkOrder: nullAttempts });
    await expect(reap(live, { dryRun: false })).resolves.toEqual({
      outcome: 'reaped',
      dryRun: false,
      removed: [{ runId: RUN_1, branchTip: COMMIT }],
      alreadyRemoved: [],
      refused: [{ runId: RUN_2, reason: 'record-malformed' }],
      skipped: [],
      journalFailed: [],
    });
    expect(live.removeCalls().map((call) => call.worktreePath)).toEqual([WT_1]);
    expect(live.inspectCalls().map((call) => call.worktreePath)).toEqual([WT_1]);

    const dry = harness({ ...seed, listAttemptsByWorkOrder: nullAttempts });
    await expect(reap(dry, { dryRun: true })).resolves.toEqual({
      outcome: 'reaped',
      dryRun: true,
      removed: [{ runId: RUN_1, branchTip: null }],
      alreadyRemoved: [],
      refused: [{ runId: RUN_2, reason: 'record-malformed' }],
      skipped: [],
      journalFailed: [],
    });
    expect(dry.removeCalls()).toHaveLength(0);
    // A dry run inspects (read-only) exactly as a real run does.
    expect(dry.inspectCalls().map((call) => call.worktreePath)).toEqual([WT_1]);

    // All five buckets are populated in one pass, each sorted by run id.
    const ids = ['A', 'B', 'C', 'D', 'E', 'F'].map((suffix) => `run-01JB${'0'.repeat(21)}${suffix}`);
    const wtOf = (index: number): string => `/tmp/wt-${index + 1}`;
    const branchByPath = new Map(ids.map((id, index) => [wtOf(index), `fleet/${id}`]));
    const six: HarnessOptions = {
      workOrders: ids.map((_, index) => makeWorkOrder(`wo-${index + 1}`)),
      attempts: ids.map((_, index) =>
        attemptFixture(`wo-${index + 1}`, `attempt-${index + 1}`, {
          worktreePath: wtOf(index),
          artifacts: sealedArtifacts(),
        }),
      ),
      runs: ids.map((id, index) => runRecord(id, `wo-${index + 1}`, { attemptIds: [`attempt-${index + 1}`] })),
      journalStates: new Map(ids.map((id, index) => [id, index === 3 ? 'running' : 'merged'])),
      inspect: (request) =>
        request.worktreePath === wtOf(2)
          ? { outcome: 'refused', reason: 'not-a-linked-worktree' }
          : {
              outcome: 'inspected',
              facts: cleanFacts({ path: request.worktreePath, branch: branchByPath.get(request.worktreePath) ?? null }),
            },
      remove: (request) =>
        request.worktreePath === wtOf(4)
          ? { outcome: 'refused', reason: 'dirty' }
          : { outcome: 'removed', branchTip: COMMIT },
    };
    const h = harness({
      ...six,
      listAttemptsByWorkOrder: attemptsOverride(six, { 'wo-6': [null] }),
      appendJournalEntry: async (entry) => {
        if (entry.attemptId === 'attempt-2') {
          throw new Error('journal write failed');
        }
      },
    });
    await expect(reap(h, { dryRun: false })).resolves.toEqual({
      outcome: 'reaped',
      dryRun: false,
      removed: [
        { runId: ids[0], branchTip: COMMIT },
        { runId: ids[1], branchTip: COMMIT },
      ],
      alreadyRemoved: [{ runId: ids[2] }],
      refused: [
        { runId: ids[4], reason: 'dirty' },
        { runId: ids[5], reason: 'record-malformed' },
      ],
      skipped: [{ runId: ids[3], reason: 'run-not-terminal' }],
      journalFailed: [{ runId: ids[1], attemptId: 'attempt-2', branchTip: COMMIT, reason: 'journal write failed' }],
    });
    expect(h.removeCalls().map((call) => call.worktreePath)).toEqual([wtOf(0), wtOf(1), wtOf(4)]);
  });

  it('refuses not-configured with forceUnsealed on unsealed artifacts when runnerForAttempt is absent or malformed at runtime, consuming no approval and removing nothing', async () => {
    const unsealed = (): HarnessOptions => ({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
    });
    const variants: [string, Partial<HarnessOptions>][] = [
      ['an absent port', { noRunnerForAttempt: true }],
      ['an object without the method', { runnerForAttempt: {} as unknown as RunnerForAttemptPort }],
      ['a string', { runnerForAttempt: 'not-a-port' as unknown as RunnerForAttemptPort }],
    ];
    for (const [label, variant] of variants) {
      const h = harness({ ...unsealed(), ...variant });
      const result = await reap(h, { dryRun: false, forceUnsealed: true });
      expect(result.refused, label).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
      expect(result.removed, label).toEqual([]);
      expect(h.removeCalls(), label).toHaveLength(0);
      expect(h.authorization!.calls, label).toHaveLength(0);
      expect(h.journal.entries, label).toHaveLength(0);
    }
  });

  it('refuses record-malformed per run without throwing on missing or wrong-typed fields, sparse arrays, unknown enum values, malformed manifest coordinates, and throwing getters across attempt, work-order, run, journal, and profile records, never treating a malformed record as idle or sealed', async () => {
    // RUN_2's attempt is unsealed, so any accidental read as idle, uncollected
    // or sealed would reach the authorization or the removal.
    const valid2 = attemptFixture('wo-b', 'attempt-2', { worktreePath: WT_2, artifacts: null });
    const seed = pairSeed(valid2);
    const validRun2 = runRecord(RUN_2, 'wo-b', { attemptIds: ['attempt-2'] });
    const conductEntry = (runId: string) => laneRunConductEntry('01JB0000000000000000000001', runId, 'merged', NOW);
    const forAttempt2 = (list: unknown): ((h: Harness) => void) => {
      return (h) => {
        const original = h.journal.listJournalEntriesForAttempt;
        h.journal.listJournalEntriesForAttempt = async (attemptId: string) =>
          attemptId === 'attempt-2' ? (list as never) : original(attemptId);
      };
    };

    const attemptLists: [string, unknown][] = [
      ['a sparse attempt list', sparseList()],
      ['a null sibling', [valid2, null]],
      ['a duplicated attempt id', [valid2, valid2]],
      ['a missing worktreePath', [omitKey(valid2, 'worktreePath')]],
      ['a numeric worktreePath', [{ ...valid2, worktreePath: 42 }]],
      ['a relative worktreePath', [{ ...valid2, worktreePath: 'relative/wt' }]],
      ['an unknown attempt state', [{ ...valid2, state: 'sleeping' }]],
      ['an unknown attempt outcome', [{ ...valid2, outcome: 'exploded' }]],
      ['a malformed runner', [{ ...valid2, runner: { hostName: 5 } }]],
      ['a throwing id', [withThrowingGetter(valid2, 'id')]],
      ['a throwing state', [withThrowingGetter(valid2, 'state')]],
      ['a throwing artifacts', [withThrowingGetter(valid2, 'artifacts')]],
      ['a throwing runner', [withThrowingGetter(valid2, 'runner')]],
      ['corrupt artifacts', [{ ...valid2, artifacts: 'corrupt' }]],
      [
        'a bad manifestPath',
        [
          {
            ...valid2,
            artifacts: {
              headCommit: COMMIT,
              commitsSinceBase: [],
              collectedArtifactPaths: [],
              notes: 'present',
              manifestPath: 'bad-path',
            },
          },
        ],
      ],
      ['a mismatched manifestSha256', [{ ...valid2, artifacts: { ...sealedArtifacts(), manifestSha256: 'b'.repeat(64) } }]],
      [
        'a partial manifest coordinate',
        [{ ...valid2, artifacts: { ...sealedArtifacts(), manifestPath: undefined } }],
      ],
    ];
    const cases: [string, Partial<HarnessOptions>, ((h: Harness) => void)?][] = attemptLists.map(
      ([label, list]) => [label, { listAttemptsByWorkOrder: attemptsOverride(seed, { 'wo-b': list }) }],
    );

    const workOrderCase = (label: string, bad: unknown): void => {
      cases.push([
        label,
        { findWorkOrderById: async (id) => (id === 'wo-b' ? bad : makeWorkOrder(id)) },
      ]);
    };
    workOrderCase('an unknown work-order state', { ...makeWorkOrder('wo-b'), state: 'archived' });
    workOrderCase('a throwing work-order state', withThrowingGetter(makeWorkOrder('wo-b'), 'state'));
    workOrderCase('a work order without a projectId', omitKey(makeWorkOrder('wo-b'), 'projectId'));
    workOrderCase('a work order with another id', makeWorkOrder('wo-other'));
    workOrderCase('a work order with a sparse ownedPaths', { ...makeWorkOrder('wo-b'), ownedPaths: sparseList() });
    workOrderCase('a work order that is not a record', 'merged');

    const runCase = (label: string, bad: unknown): void => {
      cases.push([label, { runs: [seed.runs![0]!, bad as LaneRunRecord] }]);
    };
    runCase('a run with a non-array attemptIds', { ...validRun2, attemptIds: 'not-an-array' });
    runCase('a run with a throwing workOrderId', withThrowingGetter(validRun2, 'workOrderId'));
    runCase('a run with an unknown tier', { ...validRun2, tier: 99 });

    const runJournalCase = (label: string, list: unknown): void => {
      cases.push([
        label,
        { listForRun: async (runId) => (runId === RUN_2 ? list : [conductEntry(runId)]) },
      ]);
    };
    runJournalCase('a null run-journal entry', [null]);
    runJournalCase('a throwing run-journal entry', [withThrowingGetter(conductEntry(RUN_2), 'kind')]);
    runJournalCase('a sparse run journal', sparseList());

    const profileCase = (label: string, bad: unknown): void => {
      cases.push([
        label,
        {
          workOrders: [makeWorkOrder('wo-a'), makeWorkOrder('wo-b', { projectId: 'project-b' })],
          readProjectProfile: async (projectId) => (projectId === 'project-b' ? bad : makeProfile()),
        },
      ]);
    };
    profileCase('a profile without clones', {});
    profileCase('a profile with null clones', { ...makeProfile(), projectId: 'project-b', clones: null });
    profileCase('a profile with a numeric clone path', {
      ...makeProfile(),
      projectId: 'project-b',
      clones: { 'lane-host': { path: 123, worktreeRoot: '/srv/wt' } },
    });
    profileCase('a profile that is not a record', 'profile');

    cases.push(['a null action-journal entry', {}, forAttempt2([null])]);
    cases.push([
      'a throwing action-journal entry',
      {},
      forAttempt2([withThrowingGetter({ id: 'x', attemptId: 'attempt-2' }, 'id')]),
    ]);
    cases.push(['a sparse action journal', {}, forAttempt2(sparseList())]);

    for (const [label, override, patch] of cases) {
      const h = harness({ ...seed, ...override });
      patch?.(h);
      const result = await reap(h, { dryRun: false, forceUnsealed: true });
      expect(result.removed, label).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
      expect(result.refused, label).toEqual([{ runId: RUN_2, reason: 'record-malformed' }]);
      expect(result.skipped, label).toEqual([]);
      expect(result.alreadyRemoved, label).toEqual([]);
      expect(h.authorization!.calls, label).toHaveLength(0);
      expect(h.removeCalls().map((call) => call.worktreePath), label).toEqual([WT_1]);
      expect(h.journal.entries.every((entry) => entry.attemptId === 'attempt-1'), label).toBe(true);
    }
  });

  it('cuts short a hung per-run store or workspace call via storeCallTimeoutMs, refuses that run as unknown while reaping healthy runs, and completes cleanly on the next pass', async () => {
    const seed = pairSeed();
    let hang = true;
    const h = harness({
      ...seed,
      storeCallTimeoutMs: 25,
      listAttemptsByWorkOrder: async (workOrderId) => {
        if (workOrderId === 'wo-b' && hang) {
          await new Promise(() => {
            /* never settles */
          });
        }
        return (seed.attempts ?? []).filter((attempt) => attempt.workOrderId === workOrderId);
      },
    });
    const first = await reap(h, { dryRun: false });
    expect(first.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(first.refused).toEqual([{ runId: RUN_2, reason: expect.stringMatching(UNKNOWN_CODE) }]);
    expect(h.removeCalls().map((call) => call.worktreePath)).toEqual([WT_1]);

    hang = false;
    const second = await reap(h, { dryRun: false });
    expect(second.alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(second.removed).toEqual([{ runId: RUN_2, branchTip: COMMIT }]);
    expect(second.refused).toEqual([]);
  });

  it('reports store-unreadable on corrupt top-level reservations or unidentifiable run-list entries and unknown on malformed workspace or artifact verdicts, never treating them as idle, sealed, or empty', async () => {
    const corruptReservations: [string, unknown][] = [
      ['a null reservation', [null]],
      ['a non-boolean held', [{ id: 'r1', attemptId: 'attempt-1', held: 'yes' }]],
      ['a sparse reservation list', sparseList()],
      ['a non-array', { held: true }],
    ];
    for (const [label, listed] of corruptReservations) {
      const h = harness({ ...eligibleSeed(), listActiveReservations: async () => listed });
      await expect(reap(h, { dryRun: false }), label).resolves.toEqual({
        outcome: 'unknown',
        reason: 'store-unreadable',
      });
      expect(h.removeCalls(), label).toHaveLength(0);
    }

    const unidentifiable = harness({ ...eligibleSeed(), runRepoList: async () => [null] });
    await expect(reap(unidentifiable, { dryRun: false })).resolves.toEqual({
      outcome: 'unknown',
      reason: 'store-unreadable',
    });
    expect(unidentifiable.removeCalls()).toHaveLength(0);

    const unsealed = (): HarnessOptions => ({
      ...eligibleSeed(),
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })],
    });
    const badInspect: [string, unknown][] = [
      ['null facts', { outcome: 'inspected', facts: null }],
      ['a non-record answer', 'inspected'],
      ['an unknown outcome', { outcome: 'bogus' }],
      ['a refusal with another reason', { outcome: 'refused', reason: 'bogus' }],
      ['a non-hex head', { outcome: 'inspected', facts: cleanFacts({ head: 'not-a-commit' }) }],
      ['a negative count', { outcome: 'inspected', facts: cleanFacts({ status: { tracked: -1, untracked: 0, unmerged: 0 } }) }],
      ['a non-boolean locked', { outcome: 'inspected', facts: { ...cleanFacts(), locked: 'no' } }],
      ['sparse operations', { outcome: 'inspected', facts: { ...cleanFacts(), inProgressOperations: sparseList() } }],
    ];
    for (const [label, answer] of badInspect) {
      const h = harness({ ...unsealed(), inspect: () => answer as never });
      const result = await reap(h, { dryRun: false, forceUnsealed: true });
      expect(result.refused, label).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
      expect(result.removed, label).toEqual([]);
      expect(h.authorization!.calls, label).toHaveLength(0);
      expect(h.removeCalls(), label).toHaveLength(0);
    }

    const bogusVerdict = harness({ ...eligibleSeed(), attemptArtifact: { outcome: 'bogus' } });
    const verdictResult = await reap(bogusVerdict, { dryRun: false, forceUnsealed: true });
    expect(verdictResult.refused).toEqual([{ runId: RUN_1, reason: 'unknown:manifest-verify' }]);
    expect(verdictResult.removed).toEqual([]);
    expect(bogusVerdict.authorization!.calls).toHaveLength(0);
    expect(bogusVerdict.removeCalls()).toHaveLength(0);
    expect(bogusVerdict.journal.entries).toHaveLength(0);

    const badAnswers: [string, unknown][] = [
      ['an unknown outcome', { outcome: 'maybe' }],
      ['a path-shaped reference', { outcome: 'approved', approvalReference: 'a/b' }],
      ['a missing reference', { outcome: 'approved' }],
      ['a non-record answer', 'approved'],
    ];
    for (const [label, answer] of badAnswers) {
      const h = harness({ ...unsealed(), authorization: answer as never });
      const result = await reap(h, { dryRun: false, forceUnsealed: true });
      expect(result.refused, label).toEqual([{ runId: RUN_1, reason: 'unknown:authorization' }]);
      expect(h.removeCalls(), label).toHaveLength(0);
    }

    const badRemovals: [string, unknown][] = [
      ['a removal without a tip', { outcome: 'removed' }],
      ['a removal with a non-hex tip', { outcome: 'removed', branchTip: 'tip' }],
      ['an undeclared refusal', { outcome: 'refused', reason: 'made-up' }],
      ['a partial removal', { outcome: 'partial', detail: 'directory-present' }],
      ['a non-record answer', 'removed'],
    ];
    for (const [label, answer] of badRemovals) {
      const h = harness({ ...eligibleSeed(), remove: () => answer as never });
      const result = await reap(h, { dryRun: false });
      expect(result.refused, label).toEqual([{ runId: RUN_1, reason: 'unknown:remove-answer' }]);
      expect(result.removed, label).toEqual([]);
      expect(h.journal.entries, label).toHaveLength(0);
    }
  });

  it('omits paths and secret-shaped text from record-malformed and unknown refusals', async () => {
    const leakedPath = '/srv/fleet/secret-worktree';
    const tokenA = `gh${'p_'}${'x'.repeat(30)}`;
    const tokenB = `ya${'29.'}${'x'.repeat(24)}`;
    const leaky = `${leakedPath} ${tokenA} ${tokenB}`;
    const valid2 = attemptFixture('wo-b', 'attempt-2', { worktreePath: WT_2, artifacts: null });
    const seed = pairSeed(valid2);
    const cases: [string, Partial<HarnessOptions>][] = [
      [
        'an attempt carrying the leak',
        {
          listAttemptsByWorkOrder: attemptsOverride(seed, {
            'wo-b': [{ ...valid2, id: tokenA, worktreePath: leakedPath, notes: leaky }],
          }),
        },
      ],
      [
        'a work order carrying the leak',
        {
          findWorkOrderById: async (id) =>
            id === 'wo-b' ? { ...makeWorkOrder('wo-b'), projectId: tokenB, repository: leakedPath } : makeWorkOrder(id),
        },
      ],
      [
        'a run record carrying the leak',
        { runs: [seed.runs![0]!, { runId: RUN_2, workOrderId: leaky, attemptIds: [tokenA] } as unknown as LaneRunRecord] },
      ],
      [
        'an attempt store error carrying the leak',
        {
          listAttemptsByWorkOrder: async (workOrderId) => {
            if (workOrderId === 'wo-b') {
              throw new Error(leaky);
            }
            return (seed.attempts ?? []).filter((attempt) => attempt.workOrderId === workOrderId);
          },
        },
      ],
      [
        'a workspace answer carrying the leak',
        {
          inspect: (request) =>
            request.worktreePath === WT_2
              ? ({ outcome: 'unknown', reason: leaky } as never)
              : pairInspect(request),
          remove: () => ({ outcome: 'refused', reason: leaky as never }),
        },
      ],
      ['an authorization answer carrying the leak', { authorization: { outcome: 'approved', approvalReference: leaky } }],
    ];
    for (const [label, override] of cases) {
      const h = harness({ ...seed, ...override });
      const result = await reap(h, { dryRun: false, forceUnsealed: true });
      const text = JSON.stringify(result) + JSON.stringify(h.journal.entries);
      for (const forbidden of [leakedPath, tokenA, tokenB, 'secret-worktree']) {
        expect(text, label).not.toContain(forbidden);
      }
    }
    // The cases above refuse with reason codes only.
    const h = harness({
      ...seed,
      listAttemptsByWorkOrder: attemptsOverride(seed, {
        'wo-b': [{ ...valid2, id: tokenA, worktreePath: leakedPath }],
      }),
    });
    const result = await reap(h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: RUN_2, reason: 'record-malformed' }]);
  });

  it('enforces size bounds on run lists, attempt lists, and attempt journal lists without throwing', async () => {
    const oversized = (): unknown[] => new Array<unknown>(4_097).fill(null);

    const runs = harness({ ...eligibleSeed(), runRepoList: async () => oversized() });
    await expect(reap(runs, { dryRun: false })).resolves.toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(runs.removeCalls()).toHaveLength(0);

    const seed = pairSeed();
    const attempts = harness({
      ...seed,
      listAttemptsByWorkOrder: attemptsOverride(seed, { 'wo-b': oversized() }),
    });
    const attemptsResult = await reap(attempts, { dryRun: false });
    expect(attemptsResult.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(attemptsResult.refused).toEqual([{ runId: RUN_2, reason: 'record-malformed' }]);

    const journal = harness(seed);
    const original = journal.journal.listJournalEntriesForAttempt;
    journal.journal.listJournalEntriesForAttempt = async (attemptId: string) =>
      attemptId === 'attempt-2' ? (oversized() as never) : original(attemptId);
    const journalResult = await reap(journal, { dryRun: false });
    expect(journalResult.removed).toEqual([{ runId: RUN_1, branchTip: COMMIT }]);
    expect(journalResult.refused).toEqual([{ runId: RUN_2, reason: 'record-malformed' }]);
    expect(journal.removeCalls().map((call) => call.worktreePath)).toEqual([WT_1]);
  });
});

describe('a live process inside the worktree, on every removal path', () => {
  const HOUR = 3_600_000;
  const at = (hours: number) => new Date(Date.parse(NOW) + hours * HOUR).toISOString();
  type Path = {
    readonly state: 'merged' | 'stopped';
    readonly hours: number;
    readonly request: Record<string, unknown>;
    readonly archive: 'published' | 'archived' | 'unpublished';
    readonly attempts?: readonly AttemptRecord['state'][];
    readonly sealed?: boolean;
    readonly dirty?: boolean;
    readonly steps: readonly string[];
  };
  const GC = { archiveUncollected: true };
  const paths: readonly (readonly [string, Path])[] = [
    ['sealed, published', { state: 'merged', hours: 0, request: {}, archive: 'published', sealed: true, steps: ['archive', 'remove'] }],
    ['stopped, archived after seven days', { state: 'stopped', hours: 200, request: GC, archive: 'archived', steps: ['archive', 'remove'] }],
    ['stopped, bundled after the grace', { state: 'stopped', hours: 73, request: GC, archive: 'unpublished', steps: ['archive', 'bundle', 'remove'] }],
    ['an ended attempt beside a collected one', { state: 'stopped', hours: 73, request: GC, archive: 'unpublished', attempts: ['collected', 'ended'], steps: ['archive', 'bundle', 'remove'] }],
    ['only ended attempts after seven days', { state: 'stopped', hours: 200, request: GC, archive: 'archived', attempts: ['ended'], steps: ['archive', 'remove'] }],
    ['stopped, published, never collected', { state: 'stopped', hours: 73, request: GC, archive: 'published', steps: ['archive', 'remove'] }],
    ['merged, clean', { state: 'merged', hours: 0, request: GC, archive: 'published', steps: ['archive', 'remove'] }],
    ['merged, dirty', { state: 'merged', hours: 0, request: GC, archive: 'published', dirty: true, steps: ['archive', 'save', 'verify', 'reset', 'remove'] }],
    ['forced with an owner approval', { state: 'merged', hours: 0, request: { forceUnsealed: true }, archive: 'published', steps: ['archive', 'remove'] }],
  ];
  /** `inside(n)` is the process fact of the n-th inspection, from 1. */
  const run = async (p: Path, inside: (n: number) => unknown, dryRun = false) => {
    const states = p.attempts ?? ['collected'];
    const ids = states.map((_, index) => `attempt-${String(index + 1)}`);
    let inspections = 0;
    const h = harness({
      workOrders: [makeWorkOrder('wo-a', { state: p.state })],
      attempts: ids.map((id, index) => attemptFixture('wo-a', id, { state: states[index]!, artifacts: p.sealed === true ? sealedArtifacts() : null })),
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ids })],
      journalStates: new Map([[RUN_1, p.state]]),
      graceReap: { graceMs: 72 * HOUR, bundleDir: '/pool/worktree-bundles' },
      forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [] }) },
      inspect: () => {
        inspections += 1;
        const facts = cleanFacts({
          status: { tracked: p.dirty === true && inspections === 1 ? 1 : 0, untracked: 0, unmerged: 0 },
        });
        const answer = inside(inspections);
        return { outcome: 'inspected', facts: { ...facts, processInside: answer } as RemovalFacts };
      },
    });
    const { order } = h.workspace!;
    h.workspace!.archive = () => (p.archive === 'archived' ? { outcome: 'archived', ref: `refs/archive/${RUN_1}` } : { outcome: p.archive });
    const step = (name: string, answer: unknown) => async () => { order.push(name); return answer; };
    Object.assign(h.workspace!, {
      bundleWorktreeHead: step('bundle', { outcome: 'bundled', path: '/pool/worktree-bundles/x.bundle' }),
      preserveWorktreeEdits: step('save', { outcome: 'preserved', patchPath: '/tmp/x.patch', patchBytes: 9 }),
      verifySavedPatch: step('verify', true),
      resetWorktreeToHead: step('reset', { outcome: 'reset', headCommit: COMMIT }),
      removeUntrackedFiles: step('clean', { outcome: 'removed' }),
    });
    const result = await reap(h, { dryRun, nowIso: at(p.hours), ...p.request });
    return { h, order, result };
  };

  it.each(paths)('%s: removed only when no process is inside', async (_name, p) => {
    const free = await run(p, () => false);
    expect(free.result.removed.map((entry) => entry.runId)).toEqual([RUN_1]);
    expect(free.order).toEqual(p.steps);
    for (const [answer, reason] of [[true, 'busy'], [null, 'unknown:process-probe'], [undefined, 'unknown:process-probe'], ['no', 'unknown:process-probe']] as const) {
      const kept = await run(p, () => answer);
      expect(kept.result.refused, String(answer)).toEqual([{ runId: RUN_1, reason }]);
      expect(kept.result.removed).toEqual([]);
      // Nothing is archived, saved, cleaned, approved or removed first.
      expect(kept.order).toEqual([]);
      expect(kept.h.authorization!.calls).toEqual([]);
    }
  });

  it('a dry run does not list a worktree with a process inside', async () => {
    const { result } = await run(paths[0]![1], () => true, true);
    expect(result).toMatchObject({ removed: [], refused: [{ runId: RUN_1, reason: 'busy' }] });
  });

  it('a merged dirty worktree a process entered while it was saved is kept', async () => {
    const { result, order } = await run(paths.find(([name]) => name === 'merged, dirty')![1], (n) => n > 1);
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'busy' }]);
    expect(order).not.toContain('remove');
  });
});

describe('the clone listing shortcut namespace guard', () => {
  const CLONE = '/srv/fleet/clone';
  const ROOT = '/srv/fleet/worktrees';
  const RECORDED = `${ROOT}/wt-1`;
  const GONE_TIP = 'unknown (worktree already gone)';

  const listed = (...paths: string[]) => ({
    outcome: 'listed' as const,
    worktrees: paths.map((path) => ({ path, head: COMMIT, branch: null, locked: false, prunable: false })),
  });

  function listingHarness(listing: () => unknown, options: Parameters<typeof harness>[0] = {}) {
    const h = harness({
      workOrders: [makeWorkOrder('wo-a')],
      attempts: [attemptFixture('wo-a', 'attempt-1', { worktreePath: RECORDED, artifacts: sealedArtifacts() })],
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })],
      journalStates: new Map([[RUN_1, 'merged']]),
      inspect: () => ({ outcome: 'unknown', reason: 'probe unreadable' }) as InspectWorktreeForRemovalResult,
      ...options,
    });
    (h.workspace as { listWorktrees?: unknown }).listWorktrees = async () => listing();
    return h;
  }

  it('falls through to inspection when listing holds physical path and run records symlinked logical path', async () => {
    const cases: Record<string, unknown> = {
      'symlinked worktree root': listed(CLONE, `/phys/worktrees/other`, `/phys/worktrees/wt-9`),
      'mixed listing with one physical entry outside the root': listed(CLONE, `${ROOT}/other`, '/phys/worktrees/wt-1'),
      'symlinked clone path': listed('/phys/clone', `${ROOT}/other`),
    };
    for (const [label, listing] of Object.entries(cases)) {
      const h = listingHarness(() => listing);
      const result = await reap(h, { dryRun: false });
      expect(result.alreadyRemoved, label).toEqual([]);
      expect(result.refused, label).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
      expect(h.journal.entries, label).toEqual([]);
      expect(h.inspectCalls(), label).toHaveLength(1);
    }
  });

  it('falls through to inspection when the recorded path is outside the worktree root', async () => {
    const h = listingHarness(() => listed(CLONE, `${ROOT}/other`), {
      attempts: [attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/elsewhere', artifacts: sealedArtifacts() })],
    });
    const result = await reap(h, { dryRun: false });
    expect(result.alreadyRemoved).toEqual([]);
    expect(h.journal.entries).toEqual([]);
    expect(h.inspectCalls()).toHaveLength(1);
  });

  it('still takes the shortcut on a plain-root listing miss', async () => {
    const h = listingHarness(() => listed(CLONE, `${ROOT}/other`));
    const result = await reap(h, { dryRun: false });
    expect(result.alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(result.refused).toEqual([]);
    expect(result.journalFailed).toEqual([]);
    expect(h.inspectCalls()).toEqual([]);
    expect(h.journal.entries).toHaveLength(1);
    expect(h.journal.entries[0]).toMatchObject({ attemptId: 'attempt-1', status: 'completed', action: 'collect' });
    expect(h.journal.entries[0]!.detail).toContain(GONE_TIP);
    expect(h.journal.entries[0]!.detail).not.toContain(RECORDED);
  });

  it('does not declare a listed worktree gone', async () => {
    const h = listingHarness(() => listed(CLONE, RECORDED));
    const result = await reap(h, { dryRun: false });
    expect(result.alreadyRemoved).toEqual([]);
    expect(h.inspectCalls()).toHaveLength(1);
  });

  it('falls through to inspection when listWorktrees throws', async () => {
    const h = listingHarness(() => {
      throw new Error('list failed');
    });
    const result = await reap(h, { dryRun: false });
    expect(result.alreadyRemoved).toEqual([]);
    expect(h.inspectCalls()).toHaveLength(1);
    expect(h.journal.entries).toEqual([]);
  });

  it('falls through to inspection when listWorktrees returns a malformed or unavailable listing', async () => {
    const entry = (overrides: Record<string, unknown>) => ({
      path: `${ROOT}/other`,
      head: COMMIT,
      branch: null,
      locked: false,
      prunable: false,
      ...overrides,
    });
    const sparse: unknown[] = [entry({ path: CLONE }), entry({})];
    sparse.length = 3;
    sparse[2] = sparse[1];
    delete sparse[1];
    const cases: Record<string, unknown> = {
      'not a record': 'listed',
      unknown: { outcome: 'unknown', reason: 'x' },
      'non-array worktrees': { outcome: 'listed', worktrees: 'nope' },
      empty: { outcome: 'listed', worktrees: [] },
      sparse: { outcome: 'listed', worktrees: sparse },
      'non-boolean prunable': { outcome: 'listed', worktrees: [entry({ path: CLONE }), entry({ prunable: 'no' })] },
      'relative path': { outcome: 'listed', worktrees: [entry({ path: CLONE }), entry({ path: 'wt/other' })] },
    };
    for (const [label, listing] of Object.entries(cases)) {
      const h = listingHarness(() => listing);
      const result = await reap(h, { dryRun: false });
      expect(result.alreadyRemoved, label).toEqual([]);
      expect(h.inspectCalls(), label).toHaveLength(1);
      expect(h.journal.entries, label).toEqual([]);
    }
  });

  it('records journalFailed when journal append fails on a plain-root listing miss', async () => {
    const h = listingHarness(() => listed(CLONE, `${ROOT}/other`));
    h.journal.appendJournalEntry = async () => {
      throw new Error('journal write failed');
    };
    const result = await reap(h, { dryRun: false });
    expect(result.alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(result.journalFailed).toEqual([
      { runId: RUN_1, attemptId: 'attempt-1', branchTip: GONE_TIP, reason: 'journal write failed' },
    ]);
    expect(h.inspectCalls()).toEqual([]);
  });
});

describe('whole-journal read once per sweep', () => {
  interface Counted {
    h: Harness;
    listAllCalls: () => number;
    perAttemptCalls: () => number;
    appended: () => string[];
  }

  /** A harness whose journal reads are counted; `listAll` defaults to answering every entry. */
  function counted(
    options: Parameters<typeof harness>[0] = {},
    listAll?: ((entries: ActionJournalEntryRecord[]) => Promise<unknown>) | null,
  ): Counted {
    let listAllCount = 0;
    let perAttemptCount = 0;
    const self: { h?: Harness } = {};
    const answer =
      listAll === null
        ? undefined
        : async (): Promise<unknown> => {
            listAllCount += 1;
            const entries = [...(self.h as Harness).journal.entries];
            return listAll === undefined ? { outcome: 'listed', entries } : listAll(entries);
          };
    const h = harness({ ...options, ...(answer !== undefined ? { listAll: answer } : {}) });
    self.h = h;
    const original = h.journal.listJournalEntriesForAttempt.bind(h.journal);
    h.journal.listJournalEntriesForAttempt = async (attemptId: string) => {
      perAttemptCount += 1;
      return original(attemptId);
    };
    return {
      h,
      listAllCalls: () => listAllCount,
      perAttemptCalls: () => perAttemptCount,
      appended: () => h.journal.entries.map((entry) => entry.id),
    };
  }

  /** `count` merged, collected runs with one attempt each. */
  function manyRuns(count: number) {
    const ids = Array.from({ length: count }, (_, i) => `run-01JB00000000000000000000${String(i).padStart(2, '0')}`);
    return {
      workOrders: [makeWorkOrder('wo-a')],
      attempts: ids.map((_, i) =>
        attemptFixture('wo-a', `attempt-${i + 1}`, { worktreePath: `/tmp/wt-${i + 1}`, artifacts: sealedArtifacts() }),
      ),
      runs: ids.map((id, i) => runRecord(id, 'wo-a', { attemptIds: [`attempt-${i + 1}`] })),
      journalStates: new Map(ids.map((id) => [id, 'merged'] as const)),
      ids,
    };
  }

  /** Two runs that share `attempt-1`; the inspect fake names each run's branch in turn. */
  function sharedAttemptSeed() {
    let inspected = 0;
    return {
      workOrders: [makeWorkOrder('wo-a')],
      attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: sealedArtifacts() })],
      runs: [
        runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] }),
        runRecord(RUN_2, 'wo-a', { attemptIds: ['attempt-1'] }),
      ],
      journalStates: new Map([[RUN_1, 'merged'], [RUN_2, 'merged']]),
      inspect: (): InspectWorktreeForRemovalResult => {
        inspected += 1;
        return { outcome: 'inspected', facts: cleanFacts({ branch: `fleet/${inspected === 1 ? RUN_1 : RUN_2}` }) };
      },
    };
  }

  const refusedSweep = { outcome: 'unknown', reason: 'store-unreadable' };

  it('reads the whole journal exactly once for a sweep of N candidates', async () => {
    const seed = manyRuns(5);
    const c = counted({
      ...seed,
      inspect: (request) => ({
        outcome: 'inspected',
        facts: cleanFacts({
          path: request.worktreePath,
          branch: `fleet/${seed.ids[Number(request.worktreePath.split('-')[1]) - 1]}`,
        }),
      }),
    });
    const result = await reap(c.h, { dryRun: false });
    expect(result.removed).toHaveLength(5);
    expect(c.h.removeCalls()).toHaveLength(5);
    expect(c.listAllCalls()).toBe(1);
    expect(c.perAttemptCalls()).toBe(0);
    expect(c.appended()).toHaveLength(5);
  });

  it('a removal journaled earlier in the same sweep numbers the next entry of the same attempt', async () => {
    const c = counted(sharedAttemptSeed());
    const result = await reap(c.h, { dryRun: false });
    expect(c.h.removeCalls()).toHaveLength(2);
    expect(c.appended()).toEqual(['attempt-1:collect:1', 'attempt-1:collect:2']);
    expect(result.journalFailed).toEqual([]);
    expect(result.removed.map((entry) => entry.runId)).toEqual([RUN_1, RUN_2]);
    expect(c.perAttemptCalls()).toBe(0);
  });

  it('a sweep with no candidates reads the journal zero times', async () => {
    const c = counted({ workOrders: [makeWorkOrder('wo-a')], runs: [], attempts: [] });
    const result = await reap(c.h, { dryRun: false });
    expect(result.removed).toEqual([]);
    expect(c.listAllCalls()).toBe(0);
    expect(c.perAttemptCalls()).toBe(0);
  });

  it('an unreadable whole-journal read refuses the sweep with store-unreadable and removes nothing', async () => {
    const c = counted(eligibleSeed(), async () => {
      throw new Error('journal.json is corrupt');
    });
    const result = await c.h.useCase.reapLaneWorktrees({ dryRun: false } as never);
    expect(result).toEqual(refusedSweep);
    expect(c.listAllCalls()).toBe(1);
    expect(c.h.removeCalls()).toHaveLength(0);
    expect(c.appended()).toEqual([]);
  });

  it('a whole-journal read that times out refuses the sweep', async () => {
    const c = counted({ ...eligibleSeed(), storeCallTimeoutMs: 20 }, () => new Promise<never>(() => {}));
    const result = await c.h.useCase.reapLaneWorktrees({ dryRun: false } as never);
    expect(result).toEqual(refusedSweep);
    expect(c.listAllCalls()).toBe(1);
    expect(c.h.removeCalls()).toHaveLength(0);
  });

  it('a listed answer that is not an array refuses the sweep', async () => {
    const c = counted(eligibleSeed(), async () => ({ outcome: 'listed', entries: { length: 0 } }));
    const result = await c.h.useCase.reapLaneWorktrees({ dryRun: false } as never);
    expect(result).toEqual(refusedSweep);
    expect(c.listAllCalls()).toBe(1);
    expect(c.h.removeCalls()).toHaveLength(0);
  });

  it('an array hole in the whole-journal answer refuses the sweep', async () => {
    // eslint-disable-next-line no-sparse-arrays
    const c = counted(eligibleSeed(), async () => ({ outcome: 'listed', entries: [, ] }));
    const result = await c.h.useCase.reapLaneWorktrees({ dryRun: false } as never);
    expect(result).toEqual(refusedSweep);
    expect(c.listAllCalls()).toBe(1);
    expect(c.h.removeCalls()).toHaveLength(0);
  });

  it('an entry with no string attemptId refuses the sweep', async () => {
    const c = counted(eligibleSeed(), async () => ({ outcome: 'listed', entries: [{ id: 'x:1' }] }));
    const result = await c.h.useCase.reapLaneWorktrees({ dryRun: false } as never);
    expect(result).toEqual(refusedSweep);
    expect(c.listAllCalls()).toBe(1);
    expect(c.h.removeCalls()).toHaveLength(0);
  });

  it('a dry run reads the whole journal once and never per attempt', async () => {
    const c = counted(eligibleSeed());
    const result = await reap(c.h, { dryRun: true });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: null }]);
    expect(c.listAllCalls()).toBe(1);
    expect(c.perAttemptCalls()).toBe(0);
  });

  it('an attempt whose append threw is read per attempt afterwards', async () => {
    const c = counted({
      ...sharedAttemptSeed(),
      appendJournalEntry: async () => {
        throw new Error('append failed');
      },
    });
    const result = await reap(c.h, { dryRun: false });
    expect(c.listAllCalls()).toBe(1);
    // The second candidate reads attempt-1 twice: the idempotence read and the numbering read.
    expect(c.perAttemptCalls()).toBe(2);
    expect(result.journalFailed.map((entry) => entry.runId)).toEqual([RUN_1, RUN_2]);
    expect(result.removed.map((entry) => entry.runId)).toEqual([RUN_1, RUN_2]);
  });

  it('without listAllJournalEntries the sweep reads per attempt and matches the indexed result', async () => {
    const perAttempt = counted(sharedAttemptSeed(), null);
    const indexed = counted(sharedAttemptSeed());
    const a = await reap(perAttempt.h, { dryRun: false, nowIso: NOW });
    const b = await reap(indexed.h, { dryRun: false, nowIso: NOW });
    expect(perAttempt.listAllCalls()).toBe(0);
    expect(perAttempt.perAttemptCalls()).toBe(4);
    expect(indexed.listAllCalls()).toBe(1);
    expect(a).toStrictEqual(b);
    expect(perAttempt.h.journal.entries).toStrictEqual(indexed.h.journal.entries);
    expect(perAttempt.appended()).toEqual(['attempt-1:collect:1', 'attempt-1:collect:2']);
  });

  it('per-attempt-only answers fall back to per-attempt reads and match the indexed result', async () => {
    const fallback = counted(sharedAttemptSeed(), async () => ({ outcome: 'per-attempt-only' }));
    const indexed = counted(sharedAttemptSeed());
    const a = await reap(fallback.h, { dryRun: false, nowIso: NOW });
    const b = await reap(indexed.h, { dryRun: false, nowIso: NOW });
    expect(fallback.listAllCalls()).toBe(1);
    expect(fallback.perAttemptCalls()).toBeGreaterThan(0);
    expect(a).toStrictEqual(b);
    expect(fallback.appended()).toEqual(indexed.appended());
  });

  it('a completed removal marker in the indexed journal reports alreadyRemoved without calling removeWorktree', async () => {
    const c = counted(eligibleSeed());
    c.h.journal.entries.push({
      id: 'attempt-1:collect:1',
      attemptId: 'attempt-1',
      workOrderId: 'wo-a',
      action: 'collect',
      baseCommit: COMMIT,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: `Removed the lane worktree for attempt attempt-1; branch fleet/${RUN_1} kept at ${COMMIT}`,
    });
    const result = await reap(c.h, { dryRun: false });
    expect(result.alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(c.h.removeCalls()).toHaveLength(0);
    expect(c.listAllCalls()).toBe(1);
    expect(c.appended()).toEqual(['attempt-1:collect:1']);
  });

  it("a malformed indexed entry for the candidate's attempt refuses record-malformed", async () => {
    const seed = manyRuns(2);
    const c = counted({
      ...seed,
      inspect: (request) => ({
        outcome: 'inspected',
        facts: cleanFacts({
          path: request.worktreePath,
          branch: `fleet/${seed.ids[Number(request.worktreePath.split('-')[1]) - 1]}`,
        }),
      }),
    });
    c.h.journal.entries.push({ id: 42, attemptId: 'attempt-1' } as unknown as ActionJournalEntryRecord);
    const result = await reap(c.h, { dryRun: false });
    expect(result.refused).toEqual([{ runId: seed.ids[0], reason: 'record-malformed' }]);
    expect(result.removed.map((entry) => entry.runId)).toEqual([seed.ids[1]]);
    expect(c.h.removeCalls()).toHaveLength(1);
    expect(c.listAllCalls()).toBe(1);
  });

  it('a deadline that elapses while the first candidate is evaluated stops the sweep early without reading the journal', async () => {
    const seed = eligibleSeed();
    let elapsed = false;
    const c = counted({
      ...seed,
      findWorkOrderById: async (id) => {
        elapsed = true;
        return seed.workOrders.find((w) => w.id === id) ?? null;
      },
    });
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (elapsed ? 10_000 : 1_000));
    try {
      const result = await reap(c.h, { dryRun: false, deadlineAtMs: 5_000 });
      expect(result.nextCursor).toBeUndefined();
      expect(result.removed).toEqual([]);
      expect(c.h.removeCalls()).toHaveLength(0);
      expect(c.listAllCalls()).toBe(0);
      expect(c.perAttemptCalls()).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a dry run reports what a real run would remove', () => {
  const ROOT = '/srv/fleet/worktrees';
  const withSuffix = (suffix: string) => `${RUN_1.slice(0, -1)}${suffix}`;
  const IDS = { A: withSuffix('A'), B: withSuffix('B'), C: withSuffix('C'), D: withSuffix('D') };
  const pathOf = (key: keyof typeof IDS) => `${ROOT}/wt-${key}`;

  function fixture(options: { attemptArtifacts?: 'sealed' | 'none'; listAll?: () => Promise<unknown> } = {}) {
    const keys = Object.keys(IDS) as (keyof typeof IDS)[];
    const artifacts = options.attemptArtifacts === 'none' ? null : sealedArtifacts();
    const h = harness({
      workOrders: keys.map((k) => makeWorkOrder(`wo-${k}`)),
      attempts: keys.map((k) => attemptFixture(`wo-${k}`, `attempt-${k}`, { worktreePath: pathOf(k), artifacts })),
      runs: keys.map((k) => runRecord(IDS[k], `wo-${k}`, { attemptIds: [`attempt-${k}`] })),
      journalStates: new Map(keys.map((k) => [IDS[k], 'merged'] as const)),
      inspect: (request) => {
        const key = keys.find((k) => pathOf(k) === request.worktreePath) as keyof typeof IDS;
        if (key === 'B') {
          return { outcome: 'refused', reason: 'not-a-linked-worktree' };
        }
        return {
          outcome: 'inspected',
          facts: cleanFacts({
            path: request.worktreePath,
            branch: `fleet/${IDS[key]}`,
            ...(key === 'C' ? { status: { tracked: 1, untracked: 0, unmerged: 0 } } : {}),
          }),
        };
      },
      ...(options.listAll !== undefined ? { listAll: options.listAll } : {}),
    });
    h.journal.entries.push({
      id: 'attempt-A:collect:1',
      attemptId: 'attempt-A',
      workOrderId: 'wo-A',
      action: 'collect',
      baseCommit: COMMIT,
      recordedAtIso: NOW,
      status: 'completed',
      sessionId: null,
      detail: `Removed the lane worktree for attempt attempt-A; branch fleet/${IDS.A} kept at ${COMMIT}`,
    });
    return h;
  }

  it('a dry run over already-removed, missing, dirty and removable runs reports the same removed, alreadyRemoved and refused run ids as a real run', async () => {
    const dry = await reap(fixture(), { dryRun: true, nowIso: NOW });
    const real = await reap(fixture(), { dryRun: false, nowIso: NOW });
    const ids = (r: typeof dry) => ({
      removed: r.removed.map((e) => e.runId),
      alreadyRemoved: r.alreadyRemoved.map((e) => e.runId),
      refused: r.refused,
    });
    expect(ids(dry).removed).toEqual([IDS.D]);
    expect(ids(dry).alreadyRemoved).toEqual([IDS.A, IDS.B]);
    expect(ids(dry).refused).toEqual([{ runId: IDS.C, reason: 'dirty' }]);
    expect(ids(dry)).toEqual(ids(real));
  });

  it('a dry run writes nothing: no journal entry, no removeWorktree call, no archive ref, no approval consumed', async () => {
    const h = fixture();
    const before = h.journal.entries.length;
    await reap(h, { dryRun: true, nowIso: NOW });
    expect(h.journal.entries).toHaveLength(before);
    expect(h.removeCalls()).toEqual([]);
    expect(h.workspace!.archiveCalls.some((call) => call.writeRef)).toBe(false);
    expect(h.authorization!.calls).toEqual([]);
  });

  it('a dry run over a worktree absent from the clone listing reports alreadyRemoved and appends no journal entry, where a real run appends the marker', async () => {
    const build = () => {
      const h = harness({
        ...eligibleSeed(),
        attempts: [attemptFixture('wo-a', 'attempt-1', { worktreePath: `${ROOT}/wt-1`, artifacts: sealedArtifacts() })],
      });
      (h.workspace as { listWorktrees?: unknown }).listWorktrees = async () => ({
        outcome: 'listed',
        worktrees: ['/srv/fleet/clone', `${ROOT}/other`].map((path) => ({ path, head: COMMIT, branch: null, locked: false, prunable: false })),
      });
      return h;
    };
    const dryH = build();
    const dry = await reap(dryH, { dryRun: true, nowIso: NOW });
    const realH = build();
    const real = await reap(realH, { dryRun: false, nowIso: NOW });
    expect(dry.alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(real.alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(dry.journalFailed).toEqual([]);
    expect(dryH.journal.entries).toHaveLength(0);
    expect(realH.journal.entries).toHaveLength(1);
  });

  it('a dry run refuses a stopped, recently active run with unpublished work, as a real run does', async () => {
    const build = () => {
      const h = harness({
        ...eligibleSeed(),
        workOrders: [makeWorkOrder('wo-a', { state: 'stopped' })],
        journalStates: new Map([[RUN_1, 'stopped']]),
      });
      h.workspace!.archive = (writeRef) =>
        writeRef ? { outcome: 'archived', ref: `refs/archive/${RUN_1}` } : { outcome: 'unpublished' };
      return h;
    };
    const dryH = build();
    const dry = await reap(dryH, { dryRun: true, nowIso: NOW });
    const real = await reap(build(), { dryRun: false, nowIso: NOW });
    expect(dry.refused).toEqual([{ runId: RUN_1, reason: 'unpublished-work-recent' }]);
    expect(dry.refused).toEqual(real.refused);
    expect(dry.removed).toEqual([]);
    expect(dryH.workspace!.archiveCalls.some((call) => call.writeRef)).toBe(false);
  });

  it('a dry run with --force-unsealed and an unsealed manifest reports refused unknown and consumes no approval', async () => {
    const h = harness({ ...eligibleSeed(), attempts: [attemptFixture('wo-a', 'attempt-1', { artifacts: null })] });
    const result = await reap(h, { dryRun: true, forceUnsealed: true, nowIso: NOW });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: expect.stringMatching(UNKNOWN_CODE) }]);
    expect(result.removed).toEqual([]);
    expect(h.authorization!.calls).toEqual([]);
    expect(h.removeCalls()).toEqual([]);
  });

  it('a dry run with --force-unsealed and a verified-sealed manifest reports removed', async () => {
    const h = harness(eligibleSeed());
    const result = await reap(h, { dryRun: true, forceUnsealed: true, nowIso: NOW });
    expect(result.removed).toEqual([{ runId: RUN_1, branchTip: null }]);
    expect(h.authorization!.calls).toEqual([]);
  });

  it('a dry run whose whole-journal read fails returns unknown store-unreadable, as a real run does', async () => {
    const failing = async (): Promise<unknown> => {
      throw new Error('journal unreadable');
    };
    const dry = await fixture({ listAll: failing }).useCase.reapLaneWorktrees({ dryRun: true } as never);
    const real = await fixture({ listAll: failing }).useCase.reapLaneWorktrees({ dryRun: false } as never);
    expect(dry).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
    expect(dry).toEqual(real);
  });

  it('a dry run reads the whole execution journal at most once', async () => {
    let calls = 0;
    const h = fixture({
      listAll: async () => {
        calls += 1;
        return { outcome: 'listed', entries: [] };
      },
    });
    await reap(h, { dryRun: true, nowIso: NOW });
    expect(calls).toBe(1);
  });
});


describe('the unknown refusal keeps a bounded reason', () => {
  const seed = () => ({ ...eligibleSeed() });
  const codes = async (h: Harness): Promise<string[]> =>
    (await reap(h, { dryRun: false, nowIso: NOW })).refused.map((entry) => entry.reason);

  it('names a throwing inspection unknown:inspect-threw', async () => {
    const h = harness({ ...seed(), inspect: () => { throw new Error('/secret/path boom'); } });
    expect(await codes(h)).toEqual(['unknown:inspect-threw']);
  });

  it.each([
    ['a null answer', null, 'unknown:inspect-malformed'],
    ['an unreadable shape', { outcome: 'inspected', facts: 3 }, 'unknown:inspect-malformed'],
    ['an invalid request', { outcome: 'refused', reason: 'invalid-request' }, 'unknown:inspect-invalid-request'],
    ['another refusal', { outcome: 'refused', reason: 'weird' }, 'unknown:inspect-refused'],
    ['an unrecognised outcome', { outcome: 'weird' }, 'unknown:inspect-outcome'],
    ['an unanswered read', { outcome: 'unknown', reason: 'git status failed' }, 'unknown:inspect-unanswered'],
    ['a read without an exit code', { outcome: 'unknown', reason: 'git worktree list did not report an exit code' }, 'unknown:inspect-unanswered'],
    ['a timed-out read', { outcome: 'unknown', reason: 'git status never answered' }, 'unknown:inspect-timeout'],
    ['a host with no executor', { outcome: 'unknown', reason: 'no executor for the read' }, 'unknown:host-unresolved'],
    ['a host that could not be resolved', { outcome: 'unknown', reason: 'worktree host could not be resolved' }, 'unknown:host-unresolved'],
    ['an unreachable host', { outcome: 'unknown', reason: 'ssh transport unreachable' }, 'unknown:host-unreachable'],
    ['an ssh failure', { outcome: 'unknown', reason: 'ssh connect failed' }, 'unknown:host-unreachable'],
  ])('maps %s to %s without echoing raw text', async (_label, answer, code) => {
    const h = harness({ ...seed(), inspect: () => answer as never });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: code }]);
    expect(JSON.stringify(result)).not.toContain('/home/x');
  });

  it('names unreadable stores unknown:store-read and unknown:profile-read', async () => {
    expect(await codes(harness({ ...seed(), findWorkOrderById: async () => { throw new Error('x'); } }))).toEqual(['unknown:store-read']);
    expect(await codes(harness({ ...seed(), listAttemptsThrows: true }))).toEqual(['unknown:store-read']);
    expect(await codes(harness({ ...seed(), listAttemptsByWorkOrder: async () => 'nope' }))).toEqual(['unknown:store-read']);
    expect(await codes(harness({ ...seed(), readProjectProfile: async () => { throw new Error('x'); } }))).toEqual(['unknown:profile-read']);
  });

  it('names a throwing removal unknown:remove-threw and an unreadable answer unknown:remove-answer', async () => {
    expect(await codes(harness({ ...seed(), remove: () => { throw new Error('x'); } }))).toEqual(['unknown:remove-threw']);
    expect(await codes(harness({ ...seed(), remove: () => ({ outcome: 'unknown', reason: 'x' }) as never }))).toEqual(['unknown:remove-answer']);
  });

  it('names an unreadable runner state unknown:runner-liveness', async () => {
    const runnerForAttempt: RunnerForAttemptPort = {
      runnerForAttempt: () => ({ ok: true, runner: { async inspectWorktreeRun() { return { state: 'unknown', reason: 'r' }; } } as never }),
    };
    expect(await codes(harness({ ...seed(), runnerForAttempt }))).toEqual(['unknown:runner-liveness']);
  });

  it('names an unreadable sealed manifest under force-unsealed unknown:manifest-verify', async () => {
    const h = harness({ ...seed(), attemptArtifact: { outcome: 'unknown' } });
    const result = await reap(h, { dryRun: false, nowIso: NOW, forceUnsealed: true });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'unknown:manifest-verify' }]);
  });

  it('names an unreadable approval unknown:authorization', async () => {
    const h = harness({
      ...seed(),
      attempts: [attemptFixture('wo-a', 'attempt-1')],
      authorization: { outcome: 'weird' } as never,
    });
    const result = await reap(h, { dryRun: false, nowIso: NOW, forceUnsealed: true });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'unknown:authorization' }]);
  });

  it('names an archive call that throws archive-unknown, exactly', async () => {
    const h = harness({ ...seed() });
    h.workspace!.archiveWorktreeHead = () => { throw new Error('x'); };
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'archive-unknown' }]);
  });

  it('names a throw that escapes one run unknown:evaluate-threw and keeps scanning the others', async () => {
    const h = harness({
      workOrders: [makeWorkOrder('wo-a'), makeWorkOrder('wo-b')],
      attempts: [
        attemptFixture('wo-a', 'attempt-1', { artifacts: sealedArtifacts() }),
        attemptFixture('wo-b', 'attempt-2', { worktreePath: '/srv/fleet/worktrees/other', artifacts: sealedArtifacts() }),
      ],
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] }), runRecord(RUN_2, 'wo-b', { attemptIds: ['attempt-2'] })],
      journalStates: new Map([[RUN_1, 'merged'], [RUN_2, 'merged']]),
      inspect: (request) => ({
        outcome: 'inspected',
        facts: cleanFacts({ path: request.worktreePath, branch: request.worktreePath.endsWith('other') ? `fleet/${RUN_2}` : `fleet/${RUN_1}` }),
      }),
    });
    let reads = 0;
    Object.defineProperty(h.workspace!, 'listWorktrees', {
      get() {
        reads += 1;
        if (reads === 1) {
          throw new Error('/secret/path escaped');
        }
        return undefined;
      },
    });
    const result = await reap(h, { dryRun: false, nowIso: NOW });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'unknown:evaluate-threw' }]);
    expect(result.removed.map((entry) => entry.runId)).toEqual([RUN_2]);
    expect(JSON.stringify(result)).not.toContain('/secret/path');
  });
});

describe('the grace-period reap of a clean, terminal, never-published run', () => {
  const HOUR = 3_600_000;
  const at = (hours: number) => new Date(Date.parse(NOW) + hours * HOUR).toISOString();
  const noPrs = { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [] }) };

  const build = (extra: Partial<Parameters<typeof harness>[0]> = {}, state: 'merged' | 'stopped' = 'stopped') => {
    const h = harness({
      workOrders: [makeWorkOrder('wo-a', { state })],
      attempts: [attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-a', artifacts: sealedArtifacts() })],
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })],
      journalStates: new Map([[RUN_1, state]]),
      graceReap: { graceMs: 72 * HOUR, bundleDir: '/pool/worktree-bundles' },
      forgeRead: noPrs,
      ...extra,
    });
    h.workspace!.archive = () => ({ outcome: 'unpublished' });
    const bundleCalls: { write: boolean; head: string; bundleDir: string }[] = [];
    (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async (request: {
      write: boolean; head: string; bundleDir: string; runId: string;
    }) => {
      bundleCalls.push({ write: request.write, head: request.head, bundleDir: request.bundleDir });
      h.workspace!.order.push('bundle');
      return { outcome: 'bundled', path: `${request.bundleDir}/${request.runId}.bundle` };
    };
    return { h, bundleCalls };
  };

  it('refuses unpublished-work-recent while the grace has not elapsed', async () => {
    const { h, bundleCalls } = build();
    const result = await reap(h, { dryRun: false, nowIso: at(71) });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'unpublished-work-recent' }]);
    expect(bundleCalls).toEqual([]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('bundles, then removes, and journals the bundle path once the grace has elapsed', async () => {
    const { h, bundleCalls } = build();
    const result = await reap(h, { dryRun: false, nowIso: at(73) });
    expect(result.removed.map((entry) => entry.runId)).toEqual([RUN_1]);
    expect(bundleCalls).toEqual([{ write: true, head: COMMIT, bundleDir: '/pool/worktree-bundles' }]);
    expect(h.workspace!.order).toEqual(['archive', 'bundle', 'remove']);
    expect(JSON.stringify(h.journal)).toContain(`bundled /pool/worktree-bundles/${RUN_1}.bundle`);
  });

  it('defaults to 72 hours and <pool root>/../worktree-bundles', async () => {
    const { h, bundleCalls } = build({ graceReap: {} });
    expect((await reap(h, { dryRun: false, nowIso: at(71) })).refused).toHaveLength(1);
    await reap(h, { dryRun: false, nowIso: at(73) });
    expect(bundleCalls).toHaveLength(1);
    expect(bundleCalls[0]!.bundleDir.endsWith('/worktree-bundles')).toBe(true);
    expect(bundleCalls[0]!.bundleDir).not.toContain('..');
  });

  it('a dry run reports it removable and writes no bundle', async () => {
    const { h, bundleCalls } = build();
    const result = await reap(h, { dryRun: true, nowIso: at(73) });
    expect(result.removed.map((entry) => entry.runId)).toEqual([RUN_1]);
    expect(bundleCalls.every((call) => call.write === false)).toBe(true);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('refuses and removes nothing when the bundle fails, is refused or throws', async () => {
    for (const [answer, code] of [
      [{ outcome: 'unknown', reason: 'x' }, 'bundle-failed'],
      [{ outcome: 'unknown', reason: 'fatal: /secret/path' }, 'bundle-failed'],
      [{ outcome: 'unknown', reason: 'not-verified' }, 'bundle-failed:not-verified'],
      [{ outcome: 'refused', reason: 'head-mismatch' }, 'bundle-refused:head-mismatch'],
      [{ outcome: 'bundled', path: 'relative/escape' }, 'bundle-failed'],
    ] as const) {
      const { h } = build();
      (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async () => answer;
      const result = await reap(h, { dryRun: false, nowIso: at(73) });
      expect(result.refused).toEqual([{ runId: RUN_1, reason: code }]);
      expect(h.removeCalls()).toHaveLength(0);
    }
    const { h } = build();
    (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async () => { throw new Error('x'); };
    expect((await reap(h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'bundle-failed' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('names a bundle call that outlasts its budget bundle-failed:timeout and removes nothing', async () => {
    const { h } = build({ storeCallTimeoutMs: 30 });
    (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = () => new Promise(() => undefined);
    expect((await reap(h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'bundle-failed:timeout' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('gives the bundle call more time than one ordinary call', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { h } = build();
      (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = () =>
        new Promise((resolve) => setTimeout(() => resolve({ outcome: 'bundled', path: '/pool/worktree-bundles/x.bundle' }), 45_000));
      const pending = reap(h, { dryRun: false, nowIso: at(73) });
      await vi.advanceTimersByTimeAsync(45_000);
      expect((await pending).removed.map((entry) => entry.runId)).toEqual([RUN_1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still refuses a dirty worktree and never bundles it', async () => {
    const { h, bundleCalls } = build({
      inspect: () => ({ outcome: 'inspected', facts: cleanFacts({ status: { tracked: 1, untracked: 0, unmerged: 0 } }) }),
    });
    const result = await reap(h, { dryRun: false, nowIso: at(73) });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'dirty' }]);
    expect(bundleCalls).toEqual([]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('never qualifies an active or parked run', async () => {
    for (const state of ['running', 'parked']) {
      const { h, bundleCalls } = build({ journalStates: new Map([[RUN_1, state]]) });
      const result = await reap(h, { dryRun: false, nowIso: at(500) });
      expect(result.skipped).toEqual([{ runId: RUN_1, reason: 'run-not-terminal' }]);
      expect(result.refused).toEqual([]);
      expect(bundleCalls).toEqual([]);
      expect(h.removeCalls()).toHaveLength(0);
    }
  });

  it('refuses a run with an open pull request, and an unreadable forge', async () => {
    const open = build({ forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [{ number: 1, headRef: `fleet/${RUN_1}`, baseRef: 'main' }] }) } });
    expect((await reap(open.h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'open-pull-request' }]);
    expect(open.bundleCalls).toEqual([]);
    const down = build({ forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'unavailable', reason: 'x' }) } });
    expect((await reap(down.h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'unknown:forge-read' }]);
    const unparseable = build({ profiles: [{ ...makeProfile(), repository: 'nonsense' }] });
    expect((await reap(unparseable.h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'unknown:forge-repository' }]);
    expect(unparseable.bundleCalls).toEqual([]);
    const none = build({ forgeRead: undefined });
    expect((await reap(none.h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
  });

  it('treats a malformed open-PR row (null, or no headRef) as a possible open pull request and neither bundles nor removes', async () => {
    for (const row of [null, { number: 3, baseRef: 'main' }, { number: 3, headRef: 7, baseRef: 'main' }, 'text']) {
      const { h, bundleCalls } = build({
        forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [{ number: 1, headRef: 'other', baseRef: 'main' }, row] }) },
      });
      const result = await reap(h, { dryRun: false, nowIso: at(73) });
      expect(result.refused, JSON.stringify(row)).toEqual([{ runId: RUN_1, reason: 'unknown:forge-row-malformed' }]);
      expect(bundleCalls).toEqual([]);
      expect(h.removeCalls()).toHaveLength(0);
    }
  });

  it('reads open pull requests of the run own repository, never the adapter default, one call per repository', async () => {
    const seen: unknown[] = [];
    const forgeRead = {
      listOpenPullRequestHeads: async (request: { repository?: { owner: string; repo: string } }) => {
        seen.push(request.repository);
        return {
          outcome: 'listed',
          pullRequests: request.repository?.repo === 'repo-b' ? [{ number: 7, headRef: `fleet/${RUN_1}`, baseRef: 'main' }] : [],
        };
      },
    };
    const profileFor = (repo: string) => ({ ...makeProfile(), repository: `https://github.com/acme/${repo}.git` });
    const a = build({ forgeRead, profiles: [profileFor('repo-a')] });
    expect((await reap(a.h, { dryRun: false, nowIso: at(73) })).removed.map((e) => e.runId)).toEqual([RUN_1]);
    const b = build({ forgeRead, profiles: [profileFor('repo-b')] });
    expect((await reap(b.h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'open-pull-request' }]);
    expect(seen).toEqual([{ owner: 'acme', repo: 'repo-a' }, { owner: 'acme', repo: 'repo-b' }]);
  });

  it('parses the repository strictly: three valid forms accepted, a tree URL or trailing path refused', async () => {
    const outcome = async (repository: string) => {
      const seen: unknown[] = [];
      const forgeRead = { listOpenPullRequestHeads: async (r: { repository?: unknown }) => { seen.push(r.repository); return { outcome: 'listed', pullRequests: [] }; } };
      const { h } = build({ forgeRead, profiles: [{ ...makeProfile(), repository }] });
      const result = await reap(h, { dryRun: false, nowIso: at(73) });
      return { seen, refused: result.refused };
    };
    for (const ok of ['acme/app', 'https://github.com/acme/app', 'https://github.com/acme/app.git', 'git@github.com:acme/app', 'git@github.com:acme/app.git']) {
      expect(await outcome(ok), ok).toEqual({ seen: [{ owner: 'acme', repo: 'app' }], refused: [] });
    }
    for (const bad of [
      'https://github.com/acme/app/tree/team/project',
      'https://github.com/acme/app/',
      'https://github.com/acme/app/extra',
      'https://example.com/acme/app',
      'git@github.com:acme/app/extra.git',
      'acme/app/extra',
      'a/b/c/d',
      'http://github.com/acme/app',
      ' acme/app',
    ]) {
      expect(await outcome(bad), bad).toEqual({ seen: [], refused: [{ runId: RUN_1, reason: 'unknown:forge-repository' }] });
    }
  });

  it('hands the adapter the clone, its worktree root, the pool root and the configured extra roots to protect', async () => {
    const { h } = build({ graceReap: { graceMs: 72 * HOUR, bundleDir: '/pool/worktree-bundles', protectedRoots: ['/srv/extra-root'] } });
    const seen: string[][] = [];
    (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async (request: { protectedRoots: string[] }) => {
      seen.push(request.protectedRoots);
      return { outcome: 'bundled', path: '/pool/worktree-bundles/x.bundle' };
    };
    await reap(h, { dryRun: false, nowIso: at(73) });
    expect(seen).toEqual([['/srv/fleet/clone', '/srv/fleet/worktrees', '/srv/fleet', '/srv/extra-root']]);
  });

  it('refuses a bundle whose directory could not be made as bundle-failed:dir-not-made and removes nothing', async () => {
    const { h } = build();
    (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async () => ({
      outcome: 'unknown',
      reason: 'dir-not-made',
    });
    expect((await reap(h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'bundle-failed:dir-not-made' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('never bundles when the run\'s terminal time cannot be read: the unreadable entry refuses the run first', async () => {
    // The journal reader rejects any timestamp Date.parse cannot read, so the grace step's own null-time refusal is
    // defence in depth; this pins the reachable fail-closed behaviour.
    const { h, bundleCalls } = build({
      listForRun: async () => [laneRunConductEntry('01JB0000000000000000000001', RUN_1, 'stopped', '2026-12-31T23:59:60.000Z')],
    });
    const result = await reap(h, { dryRun: false, nowIso: at(500) });
    expect(result.refused).toEqual([{ runId: RUN_1, reason: 'record-malformed' }]);
    expect(bundleCalls).toEqual([]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('refuses a bundle directory the adapter judges unsafe, with a fixed reason', async () => {
    const { h } = build();
    (h.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async () => ({ outcome: 'refused', reason: 'bundle-dir-unsafe' });
    expect((await reap(h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'bundle-dir-unsafe' }]);
    expect(h.removeCalls()).toHaveLength(0);
  });

  it('is off without the graceReap setting', async () => {
    const off = harness({
      workOrders: [makeWorkOrder('wo-a', { state: 'stopped' })],
      attempts: [attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-a', artifacts: sealedArtifacts() })],
      runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })],
      journalStates: new Map([[RUN_1, 'stopped']]),
    });
    off.workspace!.archive = () => ({ outcome: 'unpublished' });
    const bundleCalls: unknown[] = [];
    (off.workspace as unknown as Record<string, unknown>)['bundleWorktreeHead'] = async (request: unknown) => {
      bundleCalls.push(request);
      return { outcome: 'bundled', path: '/pool/worktree-bundles/x.bundle' };
    };
    expect((await reap(off, { dryRun: false, nowIso: at(500) })).refused).toEqual([{ runId: RUN_1, reason: 'unpublished-work-recent' }]);
    expect(bundleCalls).toEqual([]);
    expect(off.removeCalls()).toHaveLength(0);
  });

  describe('with a lane archive', () => {
    const archived = { outcome: 'archived', location: '/a/b', treeId: COMMIT, existing: false, secretShaped: false } as const;
    const withArchive = (answer: () => unknown, state: 'merged' | 'stopped' = 'stopped', extra: Parameters<typeof build>[0] = {}) => {
      const asked: unknown[] = [];
      const built = build(
        {
          laneArchive: {
            archiveLane: async (request) => {
              asked.push(request);
              built.h.workspace!.order.push('lane-archive');
              return answer() as never;
            },
          },
          ...extra,
        },
        state,
      );
      return { ...built, asked };
    };

    it('saves a stopped run in full between the bundle and the removal, and says so in the journal', async () => {
      const { h, asked } = withArchive(() => archived);
      expect((await reap(h, { dryRun: false, nowIso: at(73) })).removed.map((entry) => entry.runId)).toEqual([RUN_1]);
      expect(h.workspace!.order).toEqual(['archive', 'bundle', 'lane-archive', 'remove']);
      expect(asked).toEqual([
        expect.objectContaining({ runId: RUN_1, attemptId: 'attempt-1', worktreePath: '/tmp/wt-a', expectedHead: COMMIT, parkedReason: null, recordedHost: RECORDED_HOST }),
      ]);
      expect(JSON.stringify(h.journal)).toContain('; lane archived');
    });

    it('keeps a stopped worktree when it was not told whether to archive', async () => {
      const { h } = build({ laneArchive: undefined });
      expect((await reap(h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'not-configured' }]);
      expect(h.removeCalls()).toHaveLength(0);
    });

    it('passes a relative brief path on as recorded', async () => {
      const { h, asked } = withArchive(() => archived, 'stopped', {
        attempts: [attemptFixture('wo-a', 'attempt-1', { worktreePath: '/tmp/wt-a', artifacts: sealedArtifacts(), briefPackagePath: '.lane/brief.md' })],
      });
      await reap(h, { dryRun: false, nowIso: at(73) });
      expect(asked).toMatchObject([{ briefPath: '.lane/brief.md' }]);
    });

    it.each([
      ['refuses', () => ({ outcome: 'refused', reason: 'nested-repository' }), 'lane-archive-refused'],
      ['does not answer', () => ({ outcome: 'unknown', step: 'diff' }), 'lane-archive-unknown'],
      ['answers something else', () => null, 'lane-archive-unknown'],
      ['throws', () => { throw new Error('x'); }, 'lane-archive-unknown'],
    ])('keeps the worktree when the archive %s', async (_label, answer, reason) => {
      const { h } = withArchive(answer);
      expect((await reap(h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason }]);
      expect(h.removeCalls()).toHaveLength(0);
    });

    it('waits one hour instead of 72, and never past a shorter grace', async () => {
      const { h, asked } = withArchive(() => archived);
      expect((await reap(h, { dryRun: false, nowIso: at(0.9) })).refused).toEqual([{ runId: RUN_1, reason: 'unpublished-work-recent' }]);
      expect(asked).toEqual([]);
      expect((await reap(h, { dryRun: false, nowIso: at(1) })).removed).toHaveLength(1);
      // Without the archive's answer the short wait removes nothing.
      const refused = withArchive(() => ({ outcome: 'unknown', step: 'x' }));
      expect((await reap(refused.h, { dryRun: false, nowIso: at(1) })).removed).toHaveLength(0);
    });

    it.each([
      ['every attempt only ended', ['ended']],
      ['one attempt ended beside a settled one', ['ended', 'cancelled']],
    ] as const)('takes a run with %s after the same hour, and leaves it when the owner switched the grace rule off', async (_label, states) => {
      const attempts = states.map((state, index) => attemptFixture('wo-a', `attempt-${String(index + 1)}`, { worktreePath: '/tmp/wt-a', state }));
      const over = (graceReap: ReapLaneWorktreesDependencies['graceReap']) => ({
        attempts,
        runs: [runRecord(RUN_1, 'wo-a', { attemptIds: attempts.map((attempt) => attempt.id) })],
        laneArchive: { archiveLane: async () => archived },
        graceReap,
      });
      const on = build(over({ graceMs: 72 * HOUR, bundleDir: '/pool/worktree-bundles' }));
      expect((await reap(on.h, { dryRun: false, nowIso: at(0.9), archiveUncollected: true })).skipped).toHaveLength(1);
      expect((await reap(on.h, { dryRun: false, nowIso: at(1), archiveUncollected: true })).removed).toHaveLength(1);
      const off = build(over(undefined));
      expect((await reap(off.h, { dryRun: false, nowIso: at(100), archiveUncollected: true })).skipped).toHaveLength(1);
    });

    it.each([
      ['archives', () => archived],
      ['refuses', () => ({ outcome: 'refused', reason: 'nested-repository' })],
    ])('a stopped worktree with uncommitted files is kept as it is when the archive %s: nothing is saved, cleaned or removed', async (_label, answer) => {
      const { h } = withArchive(answer, 'stopped', {
        inspect: () => ({ outcome: 'inspected', facts: cleanFacts({ status: { tracked: 1, untracked: 1, unmerged: 0 } }) }),
      });
      const { order } = h.workspace!;
      const step = (name: string, result: unknown) => async () => { order.push(name); return result; };
      Object.assign(h.workspace!, {
        preserveWorktreeEdits: step('save', { outcome: 'preserved', patchPath: '/tmp/x.patch', patchBytes: 9 }),
        verifySavedPatch: step('verify', true),
        resetWorktreeToHead: step('reset', { outcome: 'reset', headCommit: COMMIT }),
        removeUntrackedFiles: step('clean', { outcome: 'removed' }),
      });
      expect((await reap(h, { dryRun: false, nowIso: at(73) })).refused).toEqual([{ runId: RUN_1, reason: 'dirty' }]);
      expect(order).toEqual([]);
    });

    it('writes no archive for a merged run or on a dry run', async () => {
      const merged = withArchive(() => archived, 'merged');
      merged.h.workspace!.archive = () => ({ outcome: 'published' });
      expect((await reap(merged.h, { dryRun: false, nowIso: at(0), archiveUncollected: true })).removed).toHaveLength(1);
      const dry = withArchive(() => archived);
      expect((await reap(dry.h, { dryRun: true, nowIso: at(73) })).removed).toHaveLength(1);
      expect([...merged.asked, ...dry.asked]).toEqual([]);
    });
  });
});

describe('the final clean-up of a merged run', () => {
  const HOUR = 3_600_000;
  const at = (hours: number) => new Date(Date.parse(NOW) + hours * HOUR).toISOString();
  const seed = (over: Partial<Parameters<typeof harness>[0]> = {}) => ({
    workOrders: [makeWorkOrder('wo-a')],
    attempts: [attemptFixture('wo-a', 'attempt-1')],
    runs: [runRecord(RUN_1, 'wo-a', { attemptIds: ['attempt-1'] })],
    journalStates: new Map([[RUN_1, 'merged']]),
    ...over,
  });
  /** The pass that saw the merge, and the hourly job. */
  const phase = (nowIso = NOW) => ({ dryRun: false, nowIso, archiveUncollected: true, recordCleanup: true, runIds: [RUN_1] });
  const hourly = (nowIso = at(1)) => ({ dryRun: false, nowIso, archiveUncollected: true });
  const factsOf = (h: Harness) =>
    h.journal.entries.filter((entry) => entry.detail?.startsWith('run-cleanup/') === true).map((entry) => entry.detail?.split(' ').slice(2).join(' '));
  const fact = (outcome: Parameters<typeof runCleanupEntry>[1]) =>
    runCleanupEntry({ runId: RUN_1, attempt: { id: 'attempt-1', workOrderId: 'wo-a', baseCommit: COMMIT }, ordinal: 1, nowIso: NOW }, outcome);

  it('writes the intent, removes the worktree, then writes the result; a repeat does neither', async () => {
    const h = harness(seed());
    let factsAtRemoval: unknown;
    const remove = h.workspace!.removeWorktree!;
    h.workspace!.removeWorktree = async (request) => {
      factsAtRemoval = factsOf(h);
      return remove(request);
    };
    expect((await reap(h, phase())).removed.map((entry) => entry.runId)).toEqual([RUN_1]);
    expect(factsAtRemoval).toEqual(['n=1 intent']);
    expect(factsOf(h)).toEqual(['n=1 intent', 'n=1 result=removed']);
    expect((await reap(h, phase())).alreadyRemoved).toHaveLength(1);
    expect(factsOf(h)).toHaveLength(2);
  });

  it('crash before the intent: the hourly job removes the worktree, and records no phase that never began', async () => {
    const h = harness(seed());
    expect((await reap(h, hourly())).removed).toHaveLength(1);
    expect(factsOf(h)).toEqual([]);
  });

  it('crash after the intent, before the removal: the open intent does not block, and the hourly job writes the result', async () => {
    const h = harness(seed());
    h.journal.entries.push(fact(null));
    expect((await reap(h, hourly())).removed).toHaveLength(1);
    expect(factsOf(h)).toEqual(['n=1 intent', 'n=1 result=removed']);
  });

  it('crash after the removal, before the result: the folder is found gone and recorded as already removed', async () => {
    const h = harness(seed({ inspect: () => ({ outcome: 'refused', reason: 'not-a-linked-worktree' }) as never }));
    h.journal.entries.push(fact(null));
    expect((await reap(h, hourly())).alreadyRemoved).toEqual([{ runId: RUN_1 }]);
    expect(h.removeCalls()).toHaveLength(0);
    expect(factsOf(h)).toEqual(['n=1 intent', 'n=1 result=already-removed']);
  });

  it('crash between the removal entry and the result: the same, from the entry alone', async () => {
    const h = harness(seed());
    await reap(h, hourly());
    h.journal.entries.push(fact(null));
    expect((await reap(h, hourly(at(2)))).alreadyRemoved).toHaveLength(1);
    expect(h.removeCalls()).toHaveLength(1);
    expect(factsOf(h).at(-1)).toBe('n=1 result=already-removed');
  });

  it.each([
    ['dirty and not savable', { tracked: 1, untracked: 0, unmerged: 0 }, null, 'not-configured'],
    ['busy', { tracked: 0, untracked: 0, unmerged: 0 }, 'rebase-merge', 'busy'],
  ])('refused because it is %s: the reason is recorded once, the hourly job retries, and after 24 hours it is overdue', async (_label, status, operation, code) => {
    let blocked = true;
    const h = harness(seed({
      inspect: () => ({ outcome: 'inspected', facts: cleanFacts(blocked ? { status, inProgressOperations: operation === null ? [] : [operation] as never } : {}) }),
    }));
    (h.workspace as unknown as Record<string, unknown>)['listWorktrees'] = async () => ({
      outcome: 'listed',
      worktrees: [{ path: '/srv/fleet/clone', prunable: false }, { path: WORKTREE, prunable: false }, { path: '/srv/fleet/worktrees/x', prunable: false }],
    });
    expect((await reap(h, phase())).refused).toEqual([{ runId: RUN_1, reason: code }]);
    const recorded = ['n=1 intent', `n=1 result=${encodeURIComponent(`refused:${code}`)}`];
    expect(factsOf(h)).toEqual(recorded);
    const late = await reap(h, hourly(at(25)));
    expect(late.refused).toHaveLength(1);
    expect(late.overdue).toEqual([{ runId: RUN_1, projectId: 'project-a', reason: code }]);
    expect(factsOf(h)).toEqual(recorded); // the hourly job adds no line an hour
    blocked = false;
    expect((await reap(h, hourly(at(26)))).removed).toHaveLength(1);
  });

  it('host does not answer: refused, recorded, and tried again as a second clean-up', async () => {
    let down = true;
    const h = harness(seed({ inspect: () => { if (down) { throw new Error('ssh'); } return { outcome: 'inspected', facts: cleanFacts() }; } }));
    expect((await reap(h, phase())).refused).toEqual([{ runId: RUN_1, reason: 'unknown:inspect-threw' }]);
    down = false;
    expect((await reap(h, phase(at(1)))).removed).toHaveLength(1);
    expect(factsOf(h)).toEqual(['n=1 intent', 'n=1 result=refused%3Aunknown%3Ainspect-threw', 'n=2 intent', 'n=2 result=removed']);
  });

  it('journal cannot be written: nothing is removed, and the next pass retries', async () => {
    let full = true;
    const written: ActionJournalEntryRecord[] = [];
    const h = harness(seed({ appendJournalEntry: async (entry) => { if (full) { throw new Error('disk'); } written.push(entry); } }));
    expect((await reap(h, phase())).refused).toEqual([{ runId: RUN_1, reason: 'cleanup-unrecorded' }]);
    expect(h.removeCalls()).toHaveLength(0);
    expect(h.inspectCalls()).toHaveLength(0);
    full = false;
    expect((await reap(h, phase())).removed).toHaveLength(1);
    expect(written.map((entry) => entry.status)).toEqual(['intent-recorded', 'completed', 'completed']);
  });

  it('records nothing for a stopped run or on a dry run, and refuses a malformed flag', async () => {
    const stopped = harness(seed({ workOrders: [makeWorkOrder('wo-a', { state: 'stopped' })], journalStates: new Map([[RUN_1, 'stopped']]) }));
    await reap(stopped, phase(at(500)));
    const dry = harness(seed());
    await reap(dry, { ...phase(), dryRun: true });
    expect([...factsOf(stopped), ...factsOf(dry)]).toEqual([]);
    expect(await dry.useCase.reapLaneWorktrees({ ...phase(), recordCleanup: 'yes' } as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });
});
