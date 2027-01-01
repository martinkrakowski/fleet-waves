/**
 * The clean-up names nested commits as the reason it keeps a worktree, so a
 * person knows to push the commits or move the repository, while every other
 * cause keeps its own reason and `busy` stays for everything else.
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileView } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  InspectWorktreeForRemovalRequest,
  InspectWorktreeForRemovalResult,
  RemoveWorktreeRequest,
  RemoveWorktreeResult,
  WorkspacePort,
} from '../../ports/out/WorkspacePort.out-port.js';
import {
  ReapLaneWorktreesDependencies,
  ReapLaneWorktreesUseCase,
  type ReapLaneWorktreesReport,
} from '../ReapLaneWorktreesUseCase.use-case.js';

const NOW = '2026-10-31T00:00:00.000Z';
const RUN_ID = 'run-01JB000000000000000000000A';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/worktree-nested-commits';
const MANIFEST_PATH = `.lane/artifacts-manifest-${'a'.repeat(16)}.json`;
const MANIFEST_SHA = 'a'.repeat(64);

const RECORDED_HOST = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: null,
  model: null,
  variant: null,
};

type RemovalFacts = Extract<InspectWorktreeForRemovalResult, { outcome: 'inspected' }>['facts'];

function cleanFacts(overrides: Partial<RemovalFacts> = {}): RemovalFacts {
  return {
    path: WORKTREE,
    head: COMMIT,
    branch: `fleet/${RUN_ID}`,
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

function workOrder(state: WorkOrderRecord['state'] = 'merged'): WorkOrderRecord {
  return {
    id: 'wo-a',
    projectId: 'project-a',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'repo-1',
    baseCommit: COMMIT,
    ownedPaths: ['src/example.ts'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state,
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
  };
}

function attempt(): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-a',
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
    artifacts: {
      headCommit: COMMIT,
      commitsSinceBase: [],
      collectedArtifactPaths: ['.lane/notes.md'],
      notes: 'present',
      manifestPath: MANIFEST_PATH,
      manifestSha256: MANIFEST_SHA,
    },
    runner: RECORDED_HOST,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function runRecord(): LaneRunRecord {
  return {
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-a',
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
  } as LaneRunRecord;
}

function profile(): ProjectProfileView {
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

interface Harness {
  readonly useCase: ReapLaneWorktreesUseCase;
  readonly inspectCalls: InspectWorktreeForRemovalRequest[];
  readonly removeCalls: RemoveWorktreeRequest[];
  readonly archiveCalls: { writeRef: boolean; head: string; runId: string }[];
  readonly preserveCalls: unknown[];
  reap(request?: Record<string, unknown>): Promise<Extract<ReapLaneWorktreesReport, { outcome: 'reaped' }>>;
}

function harness(
  inspect: (request: InspectWorktreeForRemovalRequest) => InspectWorktreeForRemovalResult = () => ({
    outcome: 'inspected',
    facts: cleanFacts(),
  }),
  { merged = true }: { merged?: boolean } = {},
): Harness {
  const terminalState = merged ? 'merged' : 'stopped';
  const inspectCalls: InspectWorktreeForRemovalRequest[] = [];
  const removeCalls: RemoveWorktreeRequest[] = [];
  const archiveCalls: { writeRef: boolean; head: string; runId: string }[] = [];
  const preserveCalls: unknown[] = [];
  const entries: ActionJournalEntryRecord[] = [];

  const workspace: Pick<WorkspacePort, 'inspectWorktreeForRemoval' | 'removeWorktree' | 'archiveWorktreeHead'> = {
    async inspectWorktreeForRemoval(request) {
      inspectCalls.push(request);
      return inspect(request);
    },
    async removeWorktree(request): Promise<RemoveWorktreeResult> {
      removeCalls.push(request);
      return { outcome: 'removed', branchTip: COMMIT };
    },
    async archiveWorktreeHead(request) {
      archiveCalls.push({ writeRef: request.writeRef, head: request.head, runId: request.runId });
      return { outcome: 'published' };
    },
  };

  const useCase = new ReapLaneWorktreesUseCase({
    workOrderRepo: {
      async findWorkOrderById(id: string) {
        return id === 'wo-a' ? workOrder(terminalState) : null;
      },
    } as Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>,
    attemptRepo: {
      async listAttemptsByWorkOrder(id: string) {
        return id === 'wo-a' ? [attempt()] : [];
      },
    } as Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>,
    runRepo: {
      async list() {
        return [runRecord()];
      },
    } as Pick<LaneRunRepositoryPort, 'list'>,
    runJournal: {
      async listForRun(runId: string) {
        return runId === RUN_ID
          ? [laneRunConductEntry('01JB0000000000000000000001', RUN_ID, terminalState, NOW)]
          : [];
      },
    } as Pick<LaneRunJournalPort, 'listForRun'>,
    executionJournal: {
      async listActiveReservations() {
        return [];
      },
      async appendJournalEntry(entry: ActionJournalEntryRecord) {
        entries.push(entry);
      },
      async listJournalEntriesForAttempt(attemptId: string) {
        return entries.filter((entry) => entry.attemptId === attemptId);
      },
      async listAllJournalEntries() {
        return { outcome: 'per-attempt-only' };
      },
    },
    profileRead: {
      async readProjectProfile(projectId: string) {
        return projectId === 'project-a' ? profile() : null;
      },
    },
    workspace: {
      ...workspace,
      async preserveWorktreeEdits(request: unknown) {
        preserveCalls.push(request);
        return { outcome: 'preserved', patchPath: '/tmp/patch', patchBytes: 10 };
      },
    },
    attemptArtifact: {
      async checkArtifactManifestForRemoval() {
        return { outcome: 'sealed' } as never;
      },
    },
    runnerForAttempt: {
      runnerForAttempt: () => ({
        ok: true as const,
        runner: { async inspectWorktreeRun() { return { state: 'idle' as const }; } } as never,
      }),
    },
    laneArchive: null,
  } as ReapLaneWorktreesDependencies);

  return {
    useCase,
    inspectCalls,
    removeCalls,
    archiveCalls,
    preserveCalls,
    reap: (request = {}) =>
      useCase.reapLaneWorktrees({ dryRun: false, nowIso: NOW, ...request } as never) as Promise<
        Extract<ReapLaneWorktreesReport, { outcome: 'reaped' }>
      >,
  };
}

describe('nested commits as a clean-up refusal reason', () => {
  it('names nested commits as the reason a worktree is kept', async () => {
    for (const facts of [
      { inProgressOperations: ['nested-commits'] },
      { inProgressOperations: ['nested-commits', 'nested-commits'] },
      { inProgressOperations: ['nested-commits'], processInside: null },
    ] as Partial<RemovalFacts>[]) {
      const h = harness(() => ({ outcome: 'inspected', facts: cleanFacts(facts) }));
      const result = await h.reap();
      expect(result.refused).toEqual([{ runId: RUN_ID, reason: 'nested-commits' }]);
      expect(result.removed).toEqual([]);
      expect(h.archiveCalls).toEqual([]);
      expect(h.removeCalls).toEqual([]);
    }
  });

  it('names nested commits for a merged run with edits before anything is saved or removed', async () => {
    const h = harness(() => ({
      outcome: 'inspected',
      facts: cleanFacts({
        status: { tracked: 1, untracked: 0, unmerged: 0 },
        inProgressOperations: ['nested-commits'],
      }),
    }));
    const result = await h.reap({ archiveUncollected: true });
    expect(result.refused).toEqual([{ runId: RUN_ID, reason: 'nested-commits' }]);
    expect(result.removed).toEqual([]);
    expect(h.archiveCalls).toEqual([]);
    expect(h.preserveCalls).toEqual([]);
    expect(h.removeCalls).toEqual([]);
  });

  it('keeps the word busy when another cause is there too', async () => {
    for (const facts of [
      { inProgressOperations: ['nested-commits', 'rebase-merge'] },
      { inProgressOperations: ['nested-commits', 42] },
      { inProgressOperations: ['nested-commits'], processInside: true },
      { inProgressOperations: ['nested-commits'], head: null },
      { inProgressOperations: ['nested-commits'], lastActivity: { iso: NOW, unknown: true } },
      { inProgressOperations: ['nested-commits'], lastActivity: { iso: null, unknown: false } },
    ] as Partial<RemovalFacts>[]) {
      const h = harness(() => ({ outcome: 'inspected', facts: cleanFacts(facts) }));
      const result = await h.reap();
      expect(result.refused).toEqual([{ runId: RUN_ID, reason: 'busy' }]);
      expect(result.removed).toEqual([]);
      expect(h.archiveCalls).toEqual([]);
      expect(h.removeCalls).toEqual([]);
    }
  });

  it('keeps the reasons that come before the operations', async () => {
    const cases: readonly { facts: Partial<RemovalFacts>; reason: string; merged: boolean }[] = [
      { facts: { branch: null }, reason: 'detached', merged: true },
      { facts: { branch: 'other-branch' }, reason: 'branch-mismatch', merged: true },
      {
        facts: { status: { tracked: 1, untracked: 0, unmerged: 0 } },
        reason: 'dirty',
        merged: false,
      },
      { facts: { locked: true }, reason: 'locked', merged: true },
    ];
    for (const { facts, reason, merged } of cases) {
      const h = harness(
        () => ({
          outcome: 'inspected',
          facts: cleanFacts({ ...facts, inProgressOperations: ['nested-commits'] }),
        }),
        { merged },
      );
      const result = await h.reap();
      expect(result.refused).toEqual([{ runId: RUN_ID, reason }]);
      expect(result.removed).toEqual([]);
      expect(h.removeCalls).toEqual([]);
    }
  });

  it('removes the worktree on the next pass once the list is empty', async () => {
    let blocked = true;
    const h = harness(() => ({
      outcome: 'inspected',
      facts: cleanFacts(blocked ? { inProgressOperations: ['nested-commits'] } : {}),
    }));
    const first = await h.reap();
    expect(first.refused).toEqual([{ runId: RUN_ID, reason: 'nested-commits' }]);
    expect(h.removeCalls).toHaveLength(0);

    blocked = false;
    const second = await h.reap();
    expect(second.removed).toEqual([{ runId: RUN_ID, branchTip: COMMIT }]);
    expect(h.removeCalls).toHaveLength(1);
  });
});
