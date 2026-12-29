/**
 * A resumed salvage run starts with a round-0 fix attempt carrying `resumedFromHead` and no prior.
 * Dispatch, edit-only commit and start-head reading all use that head, while live siblings and
 * same-worktree ended siblings still refuse dispatch.
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../../domain/execution-records.js';
import { attemptStartHead } from '../../../../domain/stopped-attempt.js';
import type { DispatchAttemptRequest } from '../../../ports/in/DispatchAttemptPort.in-port.js';
import { simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';
import { DispatchAttemptUseCase } from '../../DispatchAttemptUseCase.use-case.js';
import { CommitEditOnlyAttemptUseCase } from '../../CommitEditOnlyAttemptUseCase.use-case.js';
import { PrepareFixAttemptUseCase, checkFixPriorSettled } from '../../PrepareFixAttemptUseCase.use-case.js';
import type { AttemptRepositoryPort } from '../../../ports/out/AttemptRepositoryPort.out-port.js';

const BASE = '0'.repeat(40);
const RESUMED_HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const EARLIER_HEAD = 'c'.repeat(40);
const WORKTREE = '/lanes/resumed-run';
const EARLIER_WORKTREE = '/lanes/earlier-stopped-run';
const NOW = '2026-10-27T10:00:00.000Z';
const PROSE = '# Frozen brief prose';
const MANIFEST = JSON.stringify({
  modelAssignment: { model: 'example-model', seatTool: 'opencode' },
  independentReviewer: 'reviewer-model',
  allowedPathPrefixes: ['packages/example/'],
  ownedPaths: ['packages/example/'],
});
const DIGEST = simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST);

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-resumed',
    workOrderId: 'wo-1',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: null,
    resumedFromHead: RESUMED_HEAD,
    worktreePath: WORKTREE,
    baseCommit: BASE,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: DIGEST,
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function dispatchRequest(): DispatchAttemptRequest {
  return {
    attemptId: 'attempt-resumed',
    workOrderId: 'wo-1',
    worktreePath: WORKTREE,
    briefPackagePath: '.lane/brief.md',
    briefDigest: DIGEST,
    baseCommit: BASE,
    stepLimit: 40,
    timeLimitSeconds: 3600,
    nowIso: NOW,
  } as DispatchAttemptRequest;
}

/** Prepares the next fix attempt through the real use case and returns the record it saved. */
async function prepareReplacement(
  seeds: readonly AttemptRecord[],
  priorAttemptId: string,
  fixAttemptId: string,
): Promise<AttemptRecord> {
  const byId = new Map(seeds.map((record) => [record.id, record]));
  const attemptRepo: Partial<AttemptRepositoryPort> = {
    async saveAttempt(record) {
      byId.set(record.id, record);
    },
    async findAttemptById(id) {
      return byId.get(id) ?? null;
    },
    async listAttemptsByWorkOrder() {
      return [...byId.values()];
    },
  };
  const useCase = new PrepareFixAttemptUseCase({ attemptRepo: attemptRepo as AttemptRepositoryPort });
  const answer = await useCase.prepareFixAttempt({
    fixAttemptId,
    workOrderId: 'wo-1',
    priorAttemptId,
    numberedFixes: ['1. example fix'],
    briefDigest: DIGEST,
    briefPackagePath: '.lane/brief.md',
    nowIso: NOW,
  });
  expect(answer).not.toMatchObject({ outcome: 'refused' });
  return byId.get(fixAttemptId)!;
}

function makeDispatchSetup(
  seeds: readonly AttemptRecord[] = [],
  checkedOut: string = RESUMED_HEAD,
  reservationAttemptId = 'attempt-resumed',
) {
  const attempts = new Map<string, AttemptRecord>(seeds.map((record) => [record.id, record]));
  const entries: ActionJournalEntryRecord[] = [];
  const inspections: { worktreePath: string; baseCommit: string }[] = [];
  const started: string[] = [];
  const reservations: CapacityReservationRecord[] = [
    {
      id: 'res-1',
      attemptId: reservationAttemptId,
      hostId: 'host-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      reservedAtIso: NOW,
      releasedAtIso: null,
    },
  ];
  const workOrder: WorkOrderRecord = {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: BASE,
    ownedPaths: ['packages/example/'],
    policyRevision: 'policy-7',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
  const workOrderRepo = {
    async findWorkOrderById(id: string) {
      return id === workOrder.id ? workOrder : null;
    },
    async saveWorkOrder() {},
    async listWorkOrdersByProject() {
      return [];
    },
  };
  const attemptRepo = {
    async saveAttempt(record: AttemptRecord) {
      attempts.set(record.id, record);
    },
    async findAttemptById(id: string) {
      return attempts.get(id) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId: string) {
      return [...attempts.values()].filter((record) => record.workOrderId === workOrderId);
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
  const journal = {
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(id: string) {
      return entries.filter((entry) => entry.attemptId === id);
    },
    async saveCapacityReservation() {},
    async listActiveReservations() {
      return reservations;
    },
    async releaseCapacityReservation() {
      return false;
    },
    async reserveCapacityAtomically() {
      return { outcome: 'no-free-slot' as const, heldCount: 0, maxSlots: 0 };
    },
  };
  const workspace = {
    async inspectWorktree(request: { worktreePath: string; baseCommit: string }) {
      inspections.push({ worktreePath: request.worktreePath, baseCommit: request.baseCommit });
      return {
        worktreePath: request.worktreePath,
        checkedOutCommit: checkedOut,
        matchesBaseCommit: request.baseCommit === checkedOut,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
        missingExpectedArtifacts: [],
      };
    },
    async readWorktreeFile(_worktreePath: string, relativePath: string) {
      return relativePath.endsWith('-manifest.json') ? MANIFEST : PROSE;
    },
  };
  const runner = {
    describeRunner() {
      return {
        kind: 'opencode' as const,
        hostName: 'lane-host',
        host: null,
        remotePort: 4166,
        agent: null,
        model: null,
        variant: null,
      };
    },
    describeCapabilities() {
      return {
        filesystemScope: 'scoped-worktree' as const,
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
        authoritativeCompletion: true,
        artifactPersistence: true,
      };
    },
    async startSession(request: { attemptId: string }) {
      started.push(request.attemptId);
      return {
        outcome: 'started' as const,
        sessionId: 'session-resumed',
        runner: {
          kind: 'opencode' as const,
          hostName: 'lane-host',
          host: null,
          remotePort: 4166,
          agent: null,
          model: 'example-model',
          variant: null,
        },
      };
    },
    async inspectSession() {
      return { outcome: 'unknown' as const, reason: 'unused' };
    },
    async stopSession() {
      return { outcome: 'stopped' as const };
    },
  };
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo,
    attemptRepo,
    journal,
    workspace,
    runner,
  } as never);
  return { attempts, useCase, inspections, started };
}

function makeEditOnlySetup(seeds: readonly AttemptRecord[]) {
  const attempts = new Map<string, AttemptRecord>(seeds.map((record) => [record.id, record]));
  const entries: ActionJournalEntryRecord[] = [];
  const commitCalls: { expectedHead: string }[] = [];
  const useCase = new CommitEditOnlyAttemptUseCase({
    attemptRepo: {
      async saveAttempt(record: AttemptRecord) {
        attempts.set(record.id, record);
      },
      async findAttemptById(id: string) {
        return attempts.get(id) ?? null;
      },
      async listAttemptsByWorkOrder(id: string) {
        return [...attempts.values()].filter((record) => record.workOrderId === id);
      },
      async listAllAttempts() {
        return [...attempts.values()];
      },
    },
    journal: {
      async appendJournalEntry(entry: ActionJournalEntryRecord) {
        entries.push(entry);
      },
      async listJournalEntriesForAttempt(id: string) {
        return entries.filter((entry) => entry.attemptId === id);
      },
    },
    workspace: {
      async commitLaneOutput(request: { expectedHead: string }) {
        commitCalls.push({ expectedHead: request.expectedHead });
        return { outcome: 'committed', headCommit: OTHER_HEAD, branchRef: 'refs/heads/lane' };
      },
    },
    artifactPort: {
      async readBriefManifest(_worktreePath: string, manifestPath?: string) {
        return manifestPath?.endsWith('-manifest.json') ? MANIFEST : null;
      },
      async readBriefFile(_worktreePath: string, relativePath: string) {
        return relativePath === '.lane/brief.md' ? PROSE : null;
      },
    },
    laneDiffCheckFor: () => ({
      async checkLaneDiff() {
        return { outcome: 'clean' };
      },
    }),
    editOnlyModeOf: () => 'edit-only',
  } as never);
  return { useCase, commitCalls, entries };
}

function endedFix(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return attempt({
    id: 'attempt-resumed',
    state: 'ended',
    sessionId: 'session-resumed',
    completionReceipt: {
      attemptId: 'attempt-resumed',
      sessionId: 'session-resumed',
      endedAtIso: NOW,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    runner: {
      kind: 'agy',
      remotePort: null,
      host: null,
      hostName: 'lane-host',
      agent: 'agy-agent',
      model: 'example-model',
      variant: null,
    },
    ...overrides,
  });
}

describe('resumed fix dispatch on its resumed head', () => {
  it('dispatches a resumed round-0 fix attempt against resumedFromHead even with an ended sibling in another worktree', async () => {
    const setup = makeDispatchSetup([
      attempt(),
      attempt({
        id: 'attempt-earlier-ended',
        state: 'ended',
        worktreePath: EARLIER_WORKTREE,
        artifacts: { headCommit: EARLIER_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' },
      }),
    ]);
    const result = await setup.useCase.dispatchAttempt(dispatchRequest());
    expect(result.outcome).toBe('started');
    expect(setup.inspections).toEqual([{ worktreePath: WORKTREE, baseCommit: RESUMED_HEAD }]);
    expect(setup.started).toEqual(['attempt-resumed']);
  });

  it('refuses resumed fix dispatch when a live sibling exists on the work order', async () => {
    for (const state of ['running', 'dispatching', 'reconciling', 'blocked'] as const) {
      const setup = makeDispatchSetup([
        attempt(),
        attempt({ id: 'attempt-live', state, worktreePath: EARLIER_WORKTREE }),
      ]);
      const result = await setup.useCase.dispatchAttempt(dispatchRequest());
      expect(result).toEqual({
        outcome: 'refused',
        reason: `Attempt attempt-live on the same work order is ${state}; a fix attempt starts only after it is collected or cancelled`,
      });
      expect(setup.inspections).toHaveLength(0);
      expect(setup.started).toHaveLength(0);
    }
  });

  it('refuses resumed fix dispatch when an ended sibling shares the same worktree', async () => {
    const sibling = attempt({ id: 'attempt-same-worktree-ended', state: 'ended', worktreePath: WORKTREE });
    const setup = makeDispatchSetup([attempt(), sibling]);
    const result = await setup.useCase.dispatchAttempt(dispatchRequest());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Attempt attempt-same-worktree-ended on the same work order is ended; a fix attempt starts only after it is collected or cancelled',
    });
    expect(setup.started).toHaveLength(0);

    // A replacement fix keeps the same-worktree ended sibling blocker unless it is normalized.
    const prior = attempt({ id: 'attempt-prior', state: 'cancelled', worktreePath: EARLIER_WORKTREE });
    const repo = {
      async findAttemptById(id: string) {
        return [prior, sibling].find((record) => record.id === id) ?? null;
      },
      async listAttemptsByWorkOrder() {
        return [prior, sibling];
      },
    };
    const check = await checkFixPriorSettled(
      repo as never,
      { fixAttemptId: 'attempt-fix-2', workOrderId: 'wo-1', priorAttemptId: prior.id, worktreePath: WORKTREE },
    );
    expect(check.refusal).toBe(
      'Attempt attempt-same-worktree-ended on the same work order is ended; a fix attempt starts only after it is collected or cancelled',
    );
    // On another worktree the ended, unnormalized sibling is excused.
    const other = await checkFixPriorSettled(
      repo as never,
      { fixAttemptId: 'attempt-fix-2', workOrderId: 'wo-1', priorAttemptId: prior.id, worktreePath: EARLIER_WORKTREE },
    );
    expect(other.refusal).toBeNull();
    // An ended sibling sharing the prior's worktree is excused when it differs from the target.
    const sharedWithPrior = attempt({
      id: 'attempt-prior-worktree-ended',
      state: 'ended',
      worktreePath: EARLIER_WORKTREE,
    });
    const sharedRepo = {
      async findAttemptById(id: string) {
        return [prior, sharedWithPrior].find((record) => record.id === id) ?? null;
      },
      async listAttemptsByWorkOrder() {
        return [prior, sharedWithPrior];
      },
    };
    const excused = await checkFixPriorSettled(
      sharedRepo as never,
      { fixAttemptId: 'attempt-fix-2', workOrderId: 'wo-1', priorAttemptId: prior.id, worktreePath: WORKTREE },
    );
    expect(excused.refusal).toBeNull();
  });

  it('refuses fix dispatch when an ended prior is not collected', async () => {
    const setup = makeDispatchSetup([
      attempt({ state: 'cancelled' }),
      attempt({ id: 'attempt-ended-prior', state: 'ended', worktreePath: WORKTREE }),
      attempt({ id: 'attempt-fix-replacement', priorAttemptId: 'attempt-ended-prior', resumedFromHead: undefined }),
    ]);
    const result = await setup.useCase.dispatchAttempt({
      ...dispatchRequest(),
      attemptId: 'attempt-fix-replacement',
    });
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Prior attempt attempt-ended-prior is ended; a fix attempt starts only after it is collected or cancelled',
    });
    expect(setup.inspections).toHaveLength(0);
    expect(setup.started).toHaveLength(0);
  });

  it('refuses resumed fix dispatch when worktree HEAD differs from resumedFromHead', async () => {
    const setup = makeDispatchSetup([attempt()], OTHER_HEAD);
    const result = await setup.useCase.dispatchAttempt(dispatchRequest());
    expect(result).toEqual({
      outcome: 'refused',
      reason: `Worktree ${WORKTREE} does not match the prior attempt's head (checked out ${OTHER_HEAD})`,
    });
    expect(setup.inspections).toEqual([{ worktreePath: WORKTREE, baseCommit: RESUMED_HEAD }]);
    expect(setup.started).toHaveLength(0);
  });

  it('dispatches a replacement fix attempt on the resumed head after a cancelled prior', async () => {
    const first = attempt({ id: 'attempt-first', state: 'cancelled' });
    const second = await prepareReplacement([first], 'attempt-first', 'attempt-second');
    expect(second).toMatchObject({ priorAttemptId: 'attempt-first', resumedFromHead: RESUMED_HEAD });
    // A second replacement keeps the same start.
    const cancelledSecond: AttemptRecord = { ...second, state: 'cancelled' };
    const third = await prepareReplacement([first, cancelledSecond], 'attempt-second', 'attempt-third');

    for (const seeds of [[first, second], [first, cancelledSecond, third]]) {
      const replacement = seeds.at(-1)!;
      const setup = makeDispatchSetup(seeds, RESUMED_HEAD, replacement.id);
      const result = await setup.useCase.dispatchAttempt({ ...dispatchRequest(), attemptId: replacement.id });
      expect(result).toMatchObject({ outcome: 'started', sessionId: 'session-resumed' });
      expect(setup.inspections).toEqual([{ worktreePath: WORKTREE, baseCommit: RESUMED_HEAD }]);
      expect(setup.started).toEqual([replacement.id]);
      expect(attemptStartHead(replacement, seeds)).toBe(RESUMED_HEAD);
    }
  });

  it('gives a replacement no resumed head when its prior sealed one or never had one', async () => {
    const sealed = attempt({
      id: 'attempt-first',
      state: 'collected',
      artifacts: { headCommit: OTHER_HEAD, commitsSinceBase: [OTHER_HEAD], collectedArtifactPaths: [], notes: 'present' },
    });
    const afterSealed = await prepareReplacement([sealed], 'attempt-first', 'attempt-second');
    expect(Object.hasOwn(afterSealed, 'resumedFromHead')).toBe(false);
    const initial = attempt({ id: 'attempt-first', kind: 'initial', fixNumber: 0, state: 'cancelled' });
    delete (initial as { resumedFromHead?: string }).resumedFromHead;
    const afterInitial = await prepareReplacement([initial], 'attempt-first', 'attempt-second');
    expect(Object.hasOwn(afterInitial, 'resumedFromHead')).toBe(false);
  });

  it('commits an edit-only resumed fix attempt on its resumed head', async () => {
    const lane = makeEditOnlySetup([endedFix()]);
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-resumed', nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'committed', headCommit: OTHER_HEAD });
    expect(lane.commitCalls).toEqual([{ expectedHead: RESUMED_HEAD }]);

    // Without a 40-hex resumed head a fix with no prior still answers `no-prior-attempt`.
    const noHead = makeEditOnlySetup([endedFix({ resumedFromHead: undefined })]);
    const refused = await noHead.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-resumed', nowIso: NOW });
    expect(refused).toMatchObject({ outcome: 'unknown', code: 'no-prior-attempt' });
    expect(noHead.commitCalls).toHaveLength(0);
  });

  it('reads the resumed head as the start of a resumed fix attempt', async () => {
    const resumed = attempt();
    expect(attemptStartHead(resumed, [])).toBe(RESUMED_HEAD);
    expect(attemptStartHead(attempt({ resumedFromHead: undefined }), [])).toBeNull();
    expect(attemptStartHead(attempt({ resumedFromHead: OTHER_HEAD.slice(0, 39) }), [])).toBeNull();
    // A lineage that cannot be read keeps its null answer.
    expect(attemptStartHead(attempt({ priorAttemptId: 'missing-prior', resumedFromHead: RESUMED_HEAD }), [])).toBeNull();
  });

  it('uses the resumed head for a replacement attempt whose cancelled prior has no sealed head', async () => {
    const prior = endedFix({
      id: 'attempt-resumed-prior',
      state: 'cancelled',
      completionReceipt: null,
      worktreePath: WORKTREE,
    });
    const replacement = endedFix({
      id: 'attempt-replacement',
      priorAttemptId: prior.id,
      resumedFromHead: undefined,
    });
    const lane = makeEditOnlySetup([prior, replacement]);
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-replacement', nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'committed' });
    expect(lane.commitCalls).toEqual([{ expectedHead: RESUMED_HEAD }]);

    expect(attemptStartHead(replacement, [prior, replacement])).toBe(RESUMED_HEAD);
    // The replacement's own resumed head takes precedence over the oldest prior's.
    const withOwnHead = endedFix({ id: 'attempt-replacement', priorAttemptId: prior.id, resumedFromHead: OTHER_HEAD });
    expect(attemptStartHead(withOwnHead, [prior, withOwnHead])).toBe(OTHER_HEAD);
  });
});
