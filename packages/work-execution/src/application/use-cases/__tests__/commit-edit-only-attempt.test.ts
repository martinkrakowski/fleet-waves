/**
 * Unit tests for lane AG-4: the edit-only commit step
 * (`CommitEditOnlyAttemptUseCase`). Fixtures are copied from
 * `seat-plan-dispatch.test.ts` (fakes only: no git, no network, no runner).
 */

import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
} from '../../../domain/execution-records.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type {
  CommitLaneOutputRequest,
  CommitLaneOutputResult,
  WorkspacePort,
} from '../../ports/out/WorkspacePort.out-port.js';
import type { CommandExecutorPort } from '../../ports/out/CommandExecutorPort.out-port.js';
import { WorkspaceAdapter } from '../../../infrastructure/adapters/WorkspaceAdapter.adapter.js';
import {
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
} from '../../../infrastructure/adapters/GitClonePinning.helper.js';
import type {
  LaneDiffCheckPort,
  LaneDiffCheckRequest,
  LaneDiffCheckResult,
} from '../../ports/out/LaneDiffCheckPort.out-port.js';
import { checkLaneDiff, type LaneDiffChangedPath, type LaneDiffFinding } from '../../../domain/lane-diff-check.js';
import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { CommitEditOnlyAttemptUseCase, editOnlyUnknownDetail } from '../CommitEditOnlyAttemptUseCase.use-case.js';
import { readBoundedDenseArray } from '../../../domain/plain-record-reads.js';

// ---------------------------------------------------------------------------
// Fakes (copied from seat-plan-dispatch.test.ts)
// ---------------------------------------------------------------------------

function makeAttemptRepo(): AttemptRepositoryPort & { attempts: Map<string, AttemptRecord> } {
  const attempts = new Map<string, AttemptRecord>();
  return {
    attempts,
    async saveAttempt(record) {
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId) {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId) {
      return [...attempts.values()].filter((attempt) => attempt.workOrderId === workOrderId);
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
}

function makeJournal(): ExecutionJournalPort & { entries: ActionJournalEntryRecord[] } {
  const entries: ActionJournalEntryRecord[] = [];
  return {
    entries,
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId: string) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
  } as unknown as ExecutionJournalPort & { entries: ActionJournalEntryRecord[] };
}

type CommitCall = CommitLaneOutputRequest & { outcomeToReturn?: CommitLaneOutputResult };

type InspectWorktreeRequest = Parameters<WorkspacePort['inspectWorktree']>[0];

function makeWorkspace(
  outcome: CommitLaneOutputResult = { outcome: 'committed', headCommit: HEAD, branchRef: 'refs/heads/lane' },
  inspectWorktree?: ((request: InspectWorktreeRequest) => unknown) | 'missing',
) {
  const calls: CommitCall[] = [];
  const inspectionRequests: InspectWorktreeRequest[] = [];
  const workspace = {
    async inspectWorktree(request: InspectWorktreeRequest): Promise<unknown> {
      inspectionRequests.push(request);
      if (typeof inspectWorktree === 'function') {
        return inspectWorktree(request);
      }
      throw new Error('not used');
    },
    async commitLaneOutput(request: CommitLaneOutputRequest): Promise<CommitLaneOutputResult> {
      calls.push(request);
      return outcome;
    },
  };
  const narrowed: Pick<WorkspacePort, 'commitLaneOutput'> &
    Partial<Pick<WorkspacePort, 'inspectWorktree'>> =
    inspectWorktree === 'missing'
      ? { commitLaneOutput: workspace.commitLaneOutput }
      : {
          commitLaneOutput: workspace.commitLaneOutput,
          inspectWorktree: workspace.inspectWorktree as unknown as WorkspacePort['inspectWorktree'],
        };
  return { workspace: narrowed, calls, inspectionRequests };
}

const HEAD = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';
const PRIOR_HEAD = '0f9e8d7c6b5a4938273615f4e3d2c1b0a9988776';

function briefFiles(manifest: Record<string, unknown>) {
  const prose = '# Frozen brief prose';
  const manifestRaw = JSON.stringify(manifest);
  return { prose, manifestRaw, digest: simpleDeterministicHexDigest(prose + '\n' + manifestRaw) };
}

function frozenManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    allowedPathPrefixes: ['packages/example/'],
    ownedPaths: ['packages/example/'],
    ...overrides,
  };
}

function runnerRecord(overrides: Partial<AttemptRunnerRecord> = {}): AttemptRunnerRecord {
  return {
    kind: 'agy',
    remotePort: null,
    host: null,
    hostName: 'lane-host',
    agent: 'agy-agent',
    model: 'gemini-example-high',
    variant: null,
    ...overrides,
  };
}

function endedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: HEAD,
    state: 'ended',
    outcome: null,
    briefDigest: null,
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: {
      attemptId: 'attempt-1',
      sessionId: 'session-1',
      endedAtIso: '2026-10-15T09:00:00.000Z',
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: null,
    runner: runnerRecord(),
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

interface LaneSetup {
  useCase: CommitEditOnlyAttemptUseCase;
  repo: ReturnType<typeof makeAttemptRepo>;
  journal: ReturnType<typeof makeJournal>;
  commits: CommitCall[];
  inspectionRequests: InspectWorktreeRequest[];
  diffRequests: LaneDiffCheckRequest[];
  setDiffOutcome: (outcome: LaneDiffCheckResult) => void;
}

function makeLane(options: {
  attempt?: AttemptRecord;
  brief?: { prose: string; manifestRaw: string; digest: string };
  briefMissing?: 'prose' | 'manifest';
  editOnlyMode?: 'edit-only' | 'not-edit-only' | 'unknown';
  diffCheckAvailable?: boolean;
  initialDiffOutcome?: LaneDiffCheckResult;
  workspaceOutcome?: CommitLaneOutputResult;
  inspectWorktree?: ((request: InspectWorktreeRequest) => unknown) | 'missing';
  /** When set, the diff port runs the pure `checkLaneDiff` over these changed paths with the request's scope. */
  domainChangedPaths?: LaneDiffChangedPath[];
} = {}): LaneSetup {
  const repo = makeAttemptRepo();
  const journal = makeJournal();
  const { workspace, calls, inspectionRequests } = makeWorkspace(options.workspaceOutcome, options.inspectWorktree);
  const diffRequests: LaneDiffCheckRequest[] = [];
  let diffOutcome: LaneDiffCheckResult =
    options.initialDiffOutcome ?? { outcome: 'clean' };
  const diffPort: LaneDiffCheckPort = {
    async checkLaneDiff(request) {
      diffRequests.push(request);
      if (options.domainChangedPaths !== undefined) {
        const verdict = checkLaneDiff({
          changedPaths: options.domainChangedPaths,
          allowedPathPrefixes: request.allowedPathPrefixes,
          ownedPaths: request.ownedPaths,
          expectedArtifacts: request.expectedArtifacts,
          secretPatterns: LANE_DIFF_SECRET_PATTERNS,
        });
        return verdict.ok ? { outcome: 'clean' } : { outcome: 'findings', findings: verdict.findings };
      }
      return diffOutcome;
    },
  };
  const brief = options.brief ?? briefFiles(frozenManifest());
  const artifactPort: Pick<AttemptArtifactPort, 'readBriefManifest' | 'readBriefFile'> = {
    async readBriefManifest(_worktreePath, manifestPath) {
      if (manifestPath === undefined || !manifestPath.endsWith('-manifest.json')) return null;
      return options.briefMissing === 'manifest' ? null : brief.manifestRaw;
    },
    async readBriefFile(_worktreePath, relativePath) {
      if (relativePath !== '.lane/brief.md') return null;
      return options.briefMissing === 'prose' ? null : brief.prose;
    },
  };
  const attempt =
    options.attempt ??
    endedAttempt({ briefDigest: brief.digest });
  repo.attempts.set(attempt.id, attempt);
  if (attempt.priorAttemptId) {
    repo.attempts.set(attempt.priorAttemptId, {
      ...endedAttempt({
        id: attempt.priorAttemptId,
        artifacts: {
          headCommit: PRIOR_HEAD,
          commitsSinceBase: [],
          collectedArtifactPaths: [],
          notes: 'present',
        },
      }),
      state: 'collected',
      completionReceipt: null,
    });
  }
  const useCase = new CommitEditOnlyAttemptUseCase({
    attemptRepo: repo,
    journal,
    workspace,
    artifactPort,
    laneDiffCheckFor: options.diffCheckAvailable === false
      ? () => null
      : () => diffPort,
    editOnlyModeOf: () => options.editOnlyMode ?? 'edit-only',
  });
  return {
    useCase,
    repo,
    journal,
    commits: calls,
    inspectionRequests,
    diffRequests,
    setDiffOutcome: (outcome) => {
      diffOutcome = outcome;
    },
  };
}

const FINDINGS: readonly LaneDiffFinding[] = [
  { path: 'packages/example/secret.txt', line: 3, rule: 'secret-shape' },
];

// --- SN1 hostile-input helpers -------------------------------------------------

/** A plain-data inspection snapshot as the workspace adapter would report it. */
const inspectionRaw: Record<string, unknown> = {
  worktreePath: '/lanes/attempt-1',
  checkedOutCommit: HEAD,
  matchesBaseCommit: true,
  uncommittedPaths: [],
  untrackedPaths: [],
  residueFromEarlierAttempts: [],
  missingExpectedArtifacts: [],
};

function inspection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...inspectionRaw, ...overrides };
}

/** A genuine array with a hole (ownKeys != length + 1), never iterated by the reader. */
function sparsePathArray(): unknown[] {
  const array: unknown[] = new Array(2);
  array[0] = 'packages/example/a.ts';
  return array;
}

/** A genuine array whose length claims more than the cap allows. */
function enormousPathArray(): unknown[] {
  const array: unknown[] = ['packages/example/a.ts'];
  Object.defineProperty(array, 'length', { value: 2 ** 32 - 2 });
  return array;
}

/** A plain object carrying an own enumerable `__proto__` data key. */
function recordWithProtoKey(): Record<string, unknown> {
  const record = inspection({ uncommittedPaths: ['packages/example/a.ts'] });
  Object.defineProperty(record, '__proto__', { value: { inject: true }, enumerable: true });
  return record;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CommitEditOnlyAttemptUseCase', () => {
  it('commits an ended edit-only attempt: committed, expectedHead is the base commit, one collect/completed entry', async () => {
    const lane = makeLane();
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toEqual({
      outcome: 'committed',
      headCommit: HEAD,
      alreadyCommitted: false,
    });
    expect(lane.commits).toHaveLength(1);
    expect(lane.commits[0]!.expectedHead).toBe(HEAD);
    expect(lane.commits[0]!.attemptId).toBe('attempt-1');
    expect(lane.commits[0]!.implementerModel).toBe('gemini-example-high');
    const entries = lane.journal.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.action).toBe('collect');
    expect(entries[0]!.status).toBe('completed');
  });

  it('a fix attempt commits with the prior attempt head as expectedHead', async () => {
    const attempt = endedAttempt({
      id: 'attempt-2',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'attempt-1',
      briefDigest: briefFiles(frozenManifest()).digest,
    });
    const lane = makeLane({ attempt });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
    expect(result.outcome).toBe('committed');
    expect(lane.commits[0]!.expectedHead).toBe(PRIOR_HEAD);
  });

  describe('CB27: a fix attempt whose prior attempt recorded no head', () => {
    const EARLIER_HEAD = '1111111111111111111111111111111111111111';
    function fixLane(baseCommit: string = HEAD) {
      const attempt = endedAttempt({
        id: 'attempt-2',
        kind: 'fix',
        fixNumber: 1,
        priorAttemptId: 'attempt-1',
        baseCommit,
        createdAtIso: '2026-10-15T10:00:00.000Z',
        briefDigest: briefFiles(frozenManifest()).digest,
      });
      const lane = makeLane({ attempt });
      // the refused first pass: collected nothing, no head
      lane.repo.attempts.set('attempt-1', {
        ...endedAttempt({ id: 'attempt-1' }),
        state: 'collected',
        artifacts: null,
      });
      return lane;
    }

    it('bases on the recorded base commit and collects when the first pass was refused', async () => {
      const lane = fixLane();
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result.outcome).toBe('committed');
      expect(lane.commits[0]!.expectedHead).toBe(HEAD);
    });

    const headless = (id: string, priorAttemptId: string | null, extra: Partial<AttemptRecord> = {}): AttemptRecord => ({
      ...endedAttempt({ id, priorAttemptId }),
      state: 'collected',
      artifacts: null,
      ...extra,
    });
    const withHead = (id: string, priorAttemptId: string | null): AttemptRecord =>
      headless(id, priorAttemptId, {
        artifacts: { headCommit: EARLIER_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' },
      });

    it('uses the nearest recorded head along the prior chain (a hop past a headless prior)', async () => {
      const lane = fixLane();
      lane.repo.attempts.set('attempt-1', headless('attempt-1', 'attempt-0'));
      lane.repo.attempts.set('attempt-0', withHead('attempt-0', null));
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result.outcome).toBe('committed');
      expect(lane.commits[0]!.expectedHead).toBe(EARLIER_HEAD);
    });

    it('ignores a same-work-order sibling that is not on the prior chain', async () => {
      const lane = fixLane();
      lane.repo.attempts.set('attempt-0', withHead('attempt-0', null));
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result.outcome).toBe('committed');
      expect(lane.commits[0]!.expectedHead).toBe(HEAD);
    });

    it('parks with no-base-head when the unbroken chain has no head and there is no base commit', async () => {
      const lane = fixLane('');
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result).toMatchObject({ outcome: 'unknown', code: 'no-base-head' });
      expect(lane.commits).toHaveLength(0);
    });

    it('fails closed when the prior attempt record is missing', async () => {
      const lane = fixLane();
      lane.repo.attempts.delete('attempt-1');
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result).toMatchObject({ outcome: 'unknown', code: 'no-prior-head' });
      expect(lane.commits).toHaveLength(0);
    });

    it('fails closed when a deeper record on the chain is missing', async () => {
      const lane = fixLane();
      lane.repo.attempts.set('attempt-1', headless('attempt-1', 'attempt-0'));
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result).toMatchObject({ outcome: 'unknown', code: 'no-prior-head' });
      expect(lane.commits).toHaveLength(0);
    });

    it('fails closed on a foreign work order on the chain', async () => {
      const lane = fixLane();
      lane.repo.attempts.set('attempt-1', headless('attempt-1', null, { workOrderId: 'wo-other' }));
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result).toMatchObject({ outcome: 'unknown', code: 'no-prior-head' });
      expect(lane.commits).toHaveLength(0);
    });

    it('fails closed on a foreign worktree on the chain', async () => {
      const lane = fixLane();
      lane.repo.attempts.set('attempt-1', headless('attempt-1', null, { worktreePath: '/lanes/other' }));
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result).toMatchObject({ outcome: 'unknown', code: 'no-prior-head' });
      expect(lane.commits).toHaveLength(0);
    });

    it('fails closed on a cycle in the chain', async () => {
      const lane = fixLane();
      lane.repo.attempts.set('attempt-1', headless('attempt-1', 'attempt-0'));
      lane.repo.attempts.set('attempt-0', headless('attempt-0', 'attempt-1'));
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result).toMatchObject({ outcome: 'unknown', code: 'no-prior-head' });
      expect(lane.commits).toHaveLength(0);
    });

    it('fails closed when the repository throws', async () => {
      const lane = fixLane();
      const original = lane.repo.findAttemptById.bind(lane.repo);
      lane.repo.findAttemptById = async (id: string) => {
        if (id === 'attempt-1') throw new Error('boom');
        return original(id);
      };
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
      expect(result).toMatchObject({ outcome: 'unknown', code: 'no-prior-head' });
      expect(lane.commits).toHaveLength(0);
    });

    // --- lineage depth, cycle and foreign-link pins ----------------------------------

    const DEEP_HEAD = 'd4'.repeat(20);
    const NO_PRIOR_HEAD_RESULT = {
      outcome: 'unknown',
      reason: 'the prior attempt lineage could not be read',
      step: 'inspect',
      code: 'no-prior-head',
    };
    const NO_PRIOR_HEAD_JOURNAL = [['refused', 'unknown-inspect-no-prior-head']];
    const chainId = (n: number): string => (n === 1 ? 'attempt-1' : `prior-${n}`);
    const headed = (id: string, priorAttemptId: string | null, headCommit: string = DEEP_HEAD): AttemptRecord =>
      headless(id, priorAttemptId, {
        artifacts: { headCommit, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' },
      });
    const asId = (value: unknown): string => value as string;
    const journalOf = (lane: ReturnType<typeof fixLane>) =>
      lane.journal.entries.map((entry) => [entry.status, entry.detail]);
    /** Records every id looked up; `calls[0]` is the fix attempt, `calls.slice(1)` the lineage. */
    const trackLookups = (lane: ReturnType<typeof fixLane>): string[] => {
      const calls: string[] = [];
      const original = lane.repo.findAttemptById.bind(lane.repo);
      lane.repo.findAttemptById = async (id: string) => {
        calls.push(id);
        return original(id);
      };
      return calls;
    };
    const walk = async (lane: ReturnType<typeof fixLane>) =>
      lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-2' });
    const expectNoPriorHead = async (lane: ReturnType<typeof fixLane>): Promise<string[]> => {
      const calls = trackLookups(lane);
      await expect(walk(lane)).resolves.toEqual(NO_PRIOR_HEAD_RESULT);
      expect(lane.commits).toHaveLength(0);
      expect(journalOf(lane)).toEqual(NO_PRIOR_HEAD_JOURNAL);
      return calls;
    };

    const assertDeepHead = (): void => {
      expect(DEEP_HEAD).toHaveLength(40);
      expect([HEAD, PRIOR_HEAD, EARLIER_HEAD]).not.toContain(DEEP_HEAD);
    };

    it('the 63rd prior attempt carrying a headCommit is committed as the dispatch head', async () => {
      assertDeepHead();
      const lane = fixLane();
      for (let n = 1; n <= 62; n += 1) {
        lane.repo.attempts.set(chainId(n), headless(chainId(n), chainId(n + 1)));
      }
      lane.repo.attempts.set('prior-63', headed('prior-63', null));
      const calls = trackLookups(lane);
      const result = await walk(lane);
      expect(calls[0]).toBe('attempt-2');
      expect(calls.slice(1)).toEqual(Array.from({ length: 63 }, (_, index) => chainId(index + 1)));
      expect(calls.at(-1)).toBe('prior-63');
      expect(result.outcome).toBe('committed');
      expect(lane.commits).toHaveLength(1);
      expect(lane.commits[0]!.expectedHead).toBe(DEEP_HEAD);
      expect(lane.commits[0]!.expectedHead).not.toBe(HEAD);
      expect(lane.journal.entries).toHaveLength(1);
      expect(lane.journal.entries[0]!.status).toBe('completed');
    });

    it('the 64th prior attempt is beyond the depth cap and is no-prior-head without using the base commit', async () => {
      assertDeepHead();
      const lane = fixLane();
      for (let n = 1; n <= 63; n += 1) {
        lane.repo.attempts.set(chainId(n), headless(chainId(n), chainId(n + 1)));
      }
      // left in place: a walk one hop too far would load this head
      lane.repo.attempts.set('prior-64', headed('prior-64', null));
      const calls = await expectNoPriorHead(lane);
      expect(calls[0]).toBe('attempt-2');
      expect(calls.slice(1)).toEqual(Array.from({ length: 63 }, (_, index) => chainId(index + 1)));
      expect(calls).not.toContain('prior-64');
    });

    it('a priorAttemptId cycle A to B to A, or a prior pointing at the attempt itself, is no-prior-head', async () => {
      assertDeepHead();
      const cycle = fixLane();
      cycle.repo.attempts.set('attempt-1', headless('attempt-1', 'attempt-b'));
      cycle.repo.attempts.set('attempt-b', headless('attempt-b', 'attempt-1'));
      const cycleCalls = await expectNoPriorHead(cycle);
      expect(cycleCalls.slice(1)).toEqual(['attempt-1', 'attempt-b']);

      const self = fixLane();
      self.repo.attempts.set('attempt-2', { ...self.repo.attempts.get('attempt-2')!, priorAttemptId: 'attempt-2' });
      const selfCalls = await expectNoPriorHead(self);
      expect(selfCalls.slice(1)).toEqual([]);
    });

    it('a foreign work order or foreign worktree link in the lineage chain is no-prior-head', async () => {
      assertDeepHead();
      const order = fixLane();
      order.repo.attempts.set('attempt-1', headless('attempt-1', 'foreign-order'));
      order.repo.attempts.set(
        'foreign-order',
        headless('foreign-order', 'later-order', { workOrderId: 'wo-other' }),
      );
      order.repo.attempts.set('later-order', headed('later-order', null));
      const orderCalls = await expectNoPriorHead(order);
      expect(orderCalls.slice(1)).toEqual(['attempt-1', 'foreign-order']);
      expect(orderCalls).not.toContain('later-order');

      const tree = fixLane();
      tree.repo.attempts.set('attempt-1', headless('attempt-1', 'foreign-tree'));
      tree.repo.attempts.set(
        'foreign-tree',
        headless('foreign-tree', 'later-tree', { worktreePath: '/lanes/other' }),
      );
      tree.repo.attempts.set('later-tree', headed('later-tree', null));
      const treeCalls = await expectNoPriorHead(tree);
      expect(treeCalls.slice(1)).toEqual(['attempt-1', 'foreign-tree']);
      expect(treeCalls).not.toContain('later-tree');
    });

    it('a malformed lineage link is no-prior-head and a non-string headCommit is not a head', async () => {
      assertDeepHead();
      // the fix attempt records no prior attempt: never enters the walk
      for (const prior of [null, undefined, '']) {
        const lane = fixLane();
        lane.repo.attempts.set('attempt-2', {
          ...lane.repo.attempts.get('attempt-2')!,
          priorAttemptId: prior as unknown as null,
        });
        await expect(walk(lane)).resolves.toEqual({
          outcome: 'unknown',
          reason: 'the fix attempt records no prior attempt',
          step: 'inspect',
          code: 'no-prior-attempt',
        });
        expect(lane.commits).toHaveLength(0);
        expect(journalOf(lane)).toEqual([['refused', 'unknown-inspect-no-prior-attempt']]);
      }

      // a prior id that is not a usable key misses once
      const sparse: unknown[] = new Array(2);
      sparse[1] = 'x';
      const lied: unknown[] = ['x'];
      Object.defineProperty(lied, 'length', { value: 2 ** 32 - 2 });
      for (const prior of [1, '', sparse, lied]) {
        const lane = fixLane();
        lane.repo.attempts.set('attempt-1', headless('attempt-1', asId(prior)));
        const calls = await expectNoPriorHead(lane);
        expect(calls).toEqual(['attempt-2', 'attempt-1', prior]);
      }
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        const lane = fixLane();
        lane.repo.attempts.set('attempt-1', headless('attempt-1', key));
        const calls = await expectNoPriorHead(lane);
        expect(calls).toEqual(['attempt-2', 'attempt-1', key]);
      }

      // a very long missing id is one lookup
      const longId = 'x'.repeat(100000);
      const long = fixLane();
      long.repo.attempts.set('attempt-1', headless('attempt-1', longId));
      expect(await expectNoPriorHead(long)).toEqual(['attempt-2', 'attempt-1', longId]);

      // a throwing getter or Proxy on the prior record is caught
      const throwingArtifacts = headless('attempt-1', null);
      Object.defineProperty(throwingArtifacts, 'artifacts', {
        get() {
          throw new Error('artifacts getter');
        },
      });
      const throwingPrior = headless('attempt-1', null);
      Object.defineProperty(throwingPrior, 'priorAttemptId', {
        get() {
          throw new Error('priorAttemptId getter');
        },
      });
      const trapped = new Proxy(headless('attempt-1', null), {
        get() {
          throw new Error('proxy trap');
        },
      });
      for (const record of [throwingArtifacts, throwingPrior, trapped]) {
        const lane = fixLane();
        lane.repo.attempts.set('attempt-1', record);
        await expectNoPriorHead(lane);
      }

      // a getter that yields a fresh missing id is read once
      let reads = 0;
      const fresh = headless('attempt-1', null);
      Object.defineProperty(fresh, 'priorAttemptId', {
        get() {
          reads += 1;
          return `missing-${reads}`;
        },
      });
      const freshLane = fixLane();
      freshLane.repo.attempts.set('attempt-1', fresh);
      const freshCalls = await expectNoPriorHead(freshLane);
      expect(reads).toBe(1);
      expect(freshCalls).toEqual(['attempt-2', 'attempt-1', 'missing-1']);

      // the repository answers undefined for the prior
      const undef = fixLane();
      const undefOriginal = undef.repo.findAttemptById.bind(undef.repo);
      undef.repo.findAttemptById = async (id: string) =>
        id === 'attempt-1' ? (undefined as unknown as null) : undefOriginal(id);
      await expectNoPriorHead(undef);

      // (a) a terminal record whose headCommit is not a head bases on the recorded base commit
      const notHeads: unknown[] = [0, null, ''];
      for (const headCommit of [...notHeads, undefined]) {
        const lane = fixLane();
        const artifacts: Record<string, unknown> = {
          commitsSinceBase: [],
          collectedArtifactPaths: [],
          notes: 'present',
        };
        if (headCommit !== undefined) artifacts.headCommit = headCommit;
        lane.repo.attempts.set(
          'attempt-1',
          headless('attempt-1', null, { artifacts: artifacts as unknown as AttemptRecord['artifacts'] }),
        );
        expect((await walk(lane)).outcome).toBe('committed');
        expect(lane.commits).toHaveLength(1);
        expect(lane.commits[0]!.expectedHead).toBe(HEAD);
      }
      // an undefined prior and an empty headCommit end the walk the same way
      const undefPrior = fixLane();
      undefPrior.repo.attempts.set(
        'attempt-1',
        headed('attempt-1', undefined as unknown as null, ''),
      );
      expect((await walk(undefPrior)).outcome).toBe('committed');
      expect(undefPrior.commits[0]!.expectedHead).toBe(HEAD);

      // (b) the walk continues past intermediate records with a bad headCommit
      const multi = fixLane();
      multi.repo.attempts.set('attempt-1', headed('attempt-1', 'hop-b', 0 as unknown as string));
      multi.repo.attempts.set('hop-b', headed('hop-b', 'hop-c', null as unknown as string));
      multi.repo.attempts.set('hop-c', headed('hop-c', 'hop-d', ''));
      multi.repo.attempts.set('hop-d', headed('hop-d', null));
      const multiCalls = trackLookups(multi);
      expect((await walk(multi)).outcome).toBe('committed');
      expect(multiCalls.slice(1)).toEqual(['attempt-1', 'hop-b', 'hop-c', 'hop-d']);
      expect(multi.commits[0]!.expectedHead).toBe(DEEP_HEAD);

      // wrong primitives on the strict work order and worktree compares
      const wrongOrder = fixLane();
      const orderRecord = headed('attempt-1', null);
      Object.defineProperty(orderRecord, 'workOrderId', { value: 1 });
      wrongOrder.repo.attempts.set('attempt-1', orderRecord);
      await expectNoPriorHead(wrongOrder);

      const wrongTree = fixLane();
      const treeRecord = headed('attempt-1', null);
      Object.defineProperty(treeRecord, 'worktreePath', { value: null });
      wrongTree.repo.attempts.set('attempt-1', treeRecord);
      await expectNoPriorHead(wrongTree);

      // an own enumerable `__proto__` data key is neither read nor a refusal
      const protoLane = fixLane();
      const protoRecord = headed('attempt-1', null);
      Object.defineProperty(protoRecord, '__proto__', {
        value: { workOrderId: 'wo-evil', artifacts: { headCommit: EARLIER_HEAD } },
        enumerable: true,
      });
      protoLane.repo.attempts.set('attempt-1', protoRecord);
      expect((await walk(protoLane)).outcome).toBe('committed');
      expect(protoLane.commits[0]!.expectedHead).toBe(DEEP_HEAD);

      // a non-string base commit on a clean headless chain is not a dispatch head
      const badBase = fixLane();
      const fixRecord = badBase.repo.attempts.get('attempt-2')!;
      Object.defineProperty(fixRecord, 'baseCommit', { value: 1 });
      badBase.repo.attempts.set('attempt-1', headless('attempt-1', null));
      const baseResult = await walk(badBase);
      expect(baseResult).toMatchObject({ outcome: 'unknown', code: 'no-base-head' });
      expect(badBase.commits).toHaveLength(0);
    });
  });

  it('edit-only commits without ever inspecting the worktree', async () => {
    const lane = makeLane();
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result.outcome).toBe('committed');
    expect(lane.inspectionRequests).toHaveLength(0);
  });

  it('not-edit-only with a clean worktree at the dispatch head is not-applicable: inspected once, no commit, no diff, no journal', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => inspection(),
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toEqual({ outcome: 'not-applicable' });
    expect(lane.inspectionRequests).toHaveLength(1);
    expect(lane.inspectionRequests[0]!.worktreePath).toBe('/lanes/attempt-1');
    expect(lane.inspectionRequests[0]!.baseCommit).toBe(HEAD);
    expect(lane.inspectionRequests[0]!.expectedArtifactPaths).toEqual([]);
    expect(lane.inspectionRequests[0]!.recordedHost).toEqual(runnerRecord());
    expect(lane.commits).toHaveLength(0);
    expect(lane.journal.entries).toHaveLength(0);
    expect(lane.diffRequests).toHaveLength(0);
  });

  it('not-edit-only with a moved head is not-applicable', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => inspection({ checkedOutCommit: PRIOR_HEAD }),
    });
    expect(await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toEqual({ outcome: 'not-applicable' });
    expect(lane.commits).toHaveLength(0);
  });

  it('not-edit-only dirty at the dispatch head commits through the same steps', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => inspection({ uncommittedPaths: ['packages/example/a.ts'] }),
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toEqual({ outcome: 'committed', headCommit: HEAD, alreadyCommitted: false });
    expect(lane.commits).toHaveLength(1);
    expect(lane.commits[0]!.expectedHead).toBe(HEAD);
    expect(lane.journal.entries).toHaveLength(1);
    expect(lane.journal.entries[0]!.status).toBe('completed');
  });

  it('an adopted head is the expected head: output left dirty after adoption is committed through the same scan path (SN2)', async () => {
    const ADOPTED = '9'.repeat(40);
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      attempt: endedAttempt({
        briefDigest: briefFiles(frozenManifest()).digest,
        adoptedHeadCommit: ADOPTED,
      }),
      inspectWorktree: () => inspection({ checkedOutCommit: ADOPTED, uncommittedPaths: ['packages/example/a.ts'] }),
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toEqual({ outcome: 'committed', headCommit: HEAD, alreadyCommitted: false });
    expect(lane.inspectionRequests[0]!.baseCommit).toBe(ADOPTED);
    expect(lane.commits).toHaveLength(1);
    expect(lane.commits[0]!.expectedHead).toBe(ADOPTED);
    // The diff check ran before the commit, with the same frozen prefixes.
    expect(lane.diffRequests.length).toBeGreaterThan(0);
    expect(lane.diffRequests[0]!.allowedPathPrefixes).toEqual(['packages/example/']);
  });

  it('an adopted head with a secret-shaped dirty file is refused diff-findings and nothing is committed or removed (SN2)', async () => {
    const ADOPTED = '9'.repeat(40);
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      attempt: endedAttempt({
        briefDigest: briefFiles(frozenManifest()).digest,
        adoptedHeadCommit: ADOPTED,
      }),
      initialDiffOutcome: { outcome: 'findings', findings: FINDINGS },
      inspectWorktree: () => inspection({ checkedOutCommit: ADOPTED, untrackedPaths: ['packages/example/secret.txt'] }),
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'diff-findings' });
    expect(lane.commits).toHaveLength(0);
    expect(lane.journal.entries.map((entry) => entry.status)).toEqual(['refused']);
  });

  it('without a recorded adoption a head that is not the dispatch head stays not-applicable (SN2 contrast)', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => inspection({ checkedOutCommit: '9'.repeat(40), uncommittedPaths: ['packages/example/a.ts'] }),
    });
    expect(await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toEqual({ outcome: 'not-applicable' });
    expect(lane.commits).toHaveLength(0);
  });

  it('not-edit-only with only untracked files commits too', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => inspection({ untrackedPaths: ['packages/example/new.txt'] }),
    });
    expect(await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toMatchObject({ outcome: 'committed' });
    expect(lane.commits).toHaveLength(1);
  });

  it('not-edit-only without a workspace inspectWorktree is unknown and nothing else runs', async () => {
    const lane = makeLane({ editOnlyMode: 'not-edit-only', inspectWorktree: 'missing' });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'the workspace cannot inspect the worktree',
      step: 'inspect',
      code: 'no-inspect-port',
    });
    expect(lane.commits).toHaveLength(0);
    expect(lane.journal.entries.map((entry) => [entry.status, entry.detail])).toEqual([
      ['refused', 'unknown-inspect-no-inspect-port'],
    ]);
    expect(lane.diffRequests).toHaveLength(0);
  });

  it('not-edit-only with a throwing inspectWorktree is unknown', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => {
        throw new Error('boom');
      },
    });
    expect(await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toEqual({
      outcome: 'unknown',
      reason: 'inspecting the worktree failed',
      step: 'inspect',
      code: 'threw',
    });
    expect(lane.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-inspect-threw']);
    expect(lane.commits).toHaveLength(0);
  });

  // Hostile inspection inputs: every malformed shape is `unknown`, never a
  // pass, and no getter ever runs (the snapshot reads property descriptors).
  it.each([
    ['null', null],
    ['a number', 42],
    ['a getter for checkedOutCommit', { ...inspectionRaw, get checkedOutCommit() { return HEAD; } }],
    ['a missing checkedOutCommit', { worktreePath: '/lanes/attempt-1', uncommittedPaths: [], untrackedPaths: [] }],
    ['a sparse uncommittedPaths', sparsePathArray()],
    ['an array-like uncommittedPaths', { length: 1, 0: 'a' }],
    ['an enormous uncommittedPaths length', enormousPathArray()],
    ['a wrong-primitive element', inspection({ uncommittedPaths: [42] })],
    ['an empty-string element', inspection({ untrackedPaths: [''] })],
    ['an own __proto__ key', recordWithProtoKey()],
  ])('not-edit-only refuses a hostile inspection (%s) as malformed unknown', async (_label, value) => {
    const lane = makeLane({ editOnlyMode: 'not-edit-only', inspectWorktree: () => value });
    expect(await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toEqual({
      outcome: 'unknown',
      reason: 'worktree inspection was malformed',
      step: 'inspect',
      code: 'inspection-malformed',
    });
    expect(lane.commits).toHaveLength(0);
    expect(lane.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-inspect-inspection-malformed']);
  });

  it('an unknown mode is unknown and nothing was called', async () => {
    const lane = makeLane({ editOnlyMode: 'unknown' });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'unknown', step: 'inspect', code: 'mode-unknown' });
    expect(lane.commits).toHaveLength(0);
    expect(lane.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-inspect-mode-unknown']);
    expect(lane.diffRequests).toHaveLength(0);
  });

  it('a running attempt and a non-authoritative receipt are refused not-ended', async () => {
    const running = makeLane({
      attempt: endedAttempt({ briefDigest: briefFiles(frozenManifest()).digest, state: 'running' }),
    });
    expect((await running.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).outcome).toBe(
      'refused',
    );
    const unauth = makeLane({
      attempt: endedAttempt({
        briefDigest: briefFiles(frozenManifest()).digest,
        completionReceipt: {
          attemptId: 'attempt-1',
          sessionId: 'session-1',
          endedAtIso: '2026-10-15T09:00:00.000Z',
          authoritative: false,
          exitStatus: 1,
          stoppedByRequest: false,
        },
      }),
    });
    const result = await unauth.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'not-ended' });
  });

  it('a missing frozen brief prose file is unknown, never a refusal or a pass', async () => {
    const lane = makeLane({ briefMissing: 'prose' });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'unknown', step: 'inspect', code: 'brief-missing' });
    expect(lane.commits).toHaveLength(0);
    expect(lane.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-inspect-brief-missing']);
  });

  it('a missing frozen brief manifest is unknown, never a refusal or a pass', async () => {
    const lane = makeLane({ briefMissing: 'manifest' });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'unknown', step: 'inspect', code: 'brief-missing' });
    expect(lane.commits).toHaveLength(0);
  });

  it('a changed prose is refused brief-changed and nothing was committed', async () => {
    const good = briefFiles(frozenManifest());
    const lane = makeLane({
      attempt: endedAttempt({ briefDigest: good.digest }),
      brief: { prose: '# Changed prose', manifestRaw: good.manifestRaw, digest: good.digest },
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'brief-changed' });
    expect(lane.commits).toHaveLength(0);
  });

  it('a manifest without allowedPathPrefixes is refused no-allowed-prefixes', async () => {
    const bad = briefFiles(frozenManifest({ allowedPathPrefixes: [] }));
    const lane = makeLane({
      attempt: endedAttempt({ briefDigest: bad.digest }),
      brief: bad,
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-allowed-prefixes' });
  });

  it('a manifest whose allowedPathPrefixes contains a hole is refused, not skipped', async () => {
    // A sparse array's hole is skipped by `.every()`, so the old check passed
    // a manifest with a missing prefix. JSON has no holes (a hole serializes
    // to `null`, covered by the null-element assertion below), so the hole
    // itself is proved directly on the bounded dense reader the use case now
    // uses: it refuses a genuine sparse array in O(cap), cap 4096, never
    // invoking a getter.
    const sparse: string[] = ['packages/example/', 'packages/other/'];
    delete sparse[1];
    expect(readBoundedDenseArray(sparse, 4096)).toBeNull();
    // The JSON shape of that same hole — a `null` element — is refused by the
    // use case as `no-allowed-prefixes` and the workspace is never called.
    const withNull = briefFiles({ allowedPathPrefixes: ['packages/example/', null] });
    const lane = makeLane({
      attempt: endedAttempt({ briefDigest: withNull.digest }),
      brief: withNull,
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-allowed-prefixes' });
    expect(lane.commits).toHaveLength(0);
  });

  it('a manifest whose allowedPathPrefixes exceeds the cap is refused no-allowed-prefixes, not traversed unbounded', async () => {
    // 4097 dense prefixes is one past PREFIX_CAP (4096): the bounded dense
    // read refuses the length in O(1) before any element is touched, while an
    // uncapped `.every()` would have walked all 4097.
    const manyPrefixes = Array.from(
      { length: 4097 },
      (_, index) => 'packages/example-' + index + '/',
    );
    const capped = briefFiles({ allowedPathPrefixes: manyPrefixes });
    const lane = makeLane({
      attempt: endedAttempt({ briefDigest: capped.digest }),
      brief: capped,
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-allowed-prefixes' });
    expect(lane.commits).toHaveLength(0);
    expect(manyPrefixes).toHaveLength(4097);
  });

  it('refuses no-allowed-prefixes when manifest has no ownedPaths or empty ownedPaths', async () => {
    const malformed: Record<string, unknown>[] = [
      { allowedPathPrefixes: ['packages/example/'] },
      frozenManifest({ ownedPaths: undefined }),
      frozenManifest({ ownedPaths: [] }),
      frozenManifest({ ownedPaths: null }),
      frozenManifest({ ownedPaths: 'packages/example/' }),
      frozenManifest({ ownedPaths: ['packages/example/', 7] }),
      frozenManifest({ ownedPaths: Array.from({ length: 4097 }, () => 'packages/example/') }),
    ];
    for (const manifest of malformed) {
      const bundle = briefFiles(manifest);
      const lane = makeLane({ attempt: endedAttempt({ briefDigest: bundle.digest }), brief: bundle });
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
      expect(result).toEqual({ outcome: 'refused', reason: 'no-allowed-prefixes', findings: [] });
      expect(lane.journal.entries.map((entry) => entry.detail)).toEqual([
        'edit-only commit refused: no-owned-paths',
      ]);
      expect(lane.commits).toHaveLength(0);
      expect(lane.diffRequests).toHaveLength(0);
    }
    // Positive control: the same lane with a valid owned list commits.
    expect((await makeLane().useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).outcome).toBe('committed');
  });

  it('refuses when manifest expectedArtifacts is malformed', async () => {
    const malformed: Record<string, unknown>[] = [
      frozenManifest({ expectedArtifacts: 'packages/example/report.md' }),
      frozenManifest({ expectedArtifacts: null }),
      frozenManifest({ expectedArtifacts: ['packages/example/report.md', 5] }),
      frozenManifest({ expectedArtifacts: [''] }),
      frozenManifest({ expectedArtifacts: Array.from({ length: 4097 }, () => 'packages/example/r.md') }),
    ];
    for (const manifest of malformed) {
      const bundle = briefFiles(manifest);
      const lane = makeLane({ attempt: endedAttempt({ briefDigest: bundle.digest }), brief: bundle });
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
      expect(result).toEqual({ outcome: 'refused', reason: 'no-allowed-prefixes', findings: [] });
      expect(lane.journal.entries.map((entry) => entry.detail)).toEqual([
        'edit-only commit refused: invalid-expected-artifacts',
      ]);
      expect(lane.commits).toHaveLength(0);
    }
    // Positive control: a valid list, and an absent one (defaults to empty), commit.
    const valid = briefFiles(frozenManifest({ expectedArtifacts: ['packages/example/report.md'] }));
    const validLane = makeLane({ attempt: endedAttempt({ briefDigest: valid.digest }), brief: valid });
    expect((await validLane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).outcome).toBe('committed');
    expect((await makeLane().useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).outcome).toBe('committed');
  });

  it('forwards ownedPaths and expectedArtifacts to checkLaneDiff at collect and at the staged re-scan', async () => {
    const bundle = briefFiles(
      frozenManifest({
        ownedPaths: ['packages/example/owned/'],
        expectedArtifacts: ['packages/example/report.md'],
      }),
    );
    const lane = makeLane({ attempt: endedAttempt({ briefDigest: bundle.digest }), brief: bundle });
    await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(lane.diffRequests[0]).toMatchObject({
      ownedPaths: ['packages/example/owned/'],
      expectedArtifacts: ['packages/example/report.md'],
    });
    await lane.commits[0]!.verifyStagedContent!();
    expect(lane.diffRequests[lane.diffRequests.length - 1]).toMatchObject({
      ownedPaths: ['packages/example/owned/'],
      expectedArtifacts: ['packages/example/report.md'],
    });
  });

  it('refuses diff-findings when a changed path is inside allowedPathPrefixes but outside ownedPaths', async () => {
    const narrow = briefFiles(frozenManifest({ ownedPaths: ['packages/example/owned/'] }));
    const outside = makeLane({
      attempt: endedAttempt({ briefDigest: narrow.digest }),
      brief: narrow,
      domainChangedPaths: [{ path: 'packages/example/other.ts', status: 'added' }],
    });
    const refused = await outside.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(refused).toEqual({
      outcome: 'refused',
      reason: 'diff-findings',
      findings: [{ path: 'packages/example/other.ts', rule: 'outside-owned-paths' }],
    });
    expect(outside.commits).toHaveLength(0);
    expect(outside.journal.entries[0]!.detail).toBe(
      'edit-only commit refused: diff-findings (outside-owned-paths@packages/example/other.ts)',
    );
    // Positive control: a path under the owned directory commits in the same lane shape.
    const owned = makeLane({
      attempt: endedAttempt({ briefDigest: narrow.digest }),
      brief: narrow,
      domainChangedPaths: [{ path: 'packages/example/owned/a.ts', status: 'added' }],
    });
    expect((await owned.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).outcome).toBe('committed');
  });

  it('findings are refused diff-findings, the workspace is never called and the journal names the rule and path only (CB8)', async () => {
    const lane = makeLane({ initialDiffOutcome: { outcome: 'findings', findings: FINDINGS } });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({
      outcome: 'refused',
      reason: 'diff-findings',
      findings: FINDINGS,
    });
    expect(lane.commits).toHaveLength(0);
    const entry = lane.journal.entries[0]!;
    expect(entry.status).toBe('refused');
    // CB8: the detail carries the finding's rule and path (never a matched
    // value, never line content), bounded to five findings and 300 chars.
    expect(entry.detail).toBe(
      'edit-only commit refused: diff-findings (secret-shape@packages/example/secret.txt)',
    );
    expect(entry.detail).not.toContain('=');
  });

  it('a token-shaped rule in a hostile finding is written as <rule-omitted>, never journaled verbatim (fix round 1 item 1)', async () => {
    // Built by concatenation: a fixture shaped like a GitHub token
    // (`ghp_` + 20 alphanumerics), never a real token.
    const tokenShapedRule = 'ghp_' + 'abcdefghijklmnopqrst';
    const lane = makeLane({
      initialDiffOutcome: {
        outcome: 'findings',
        findings: [{ path: 'packages/example/secret.txt', line: 3, rule: tokenShapedRule }],
      },
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'refused', reason: 'diff-findings' });
    const entry = lane.journal.entries[0]!;
    expect(entry.detail).toBe(
      'edit-only commit refused: diff-findings (<rule-omitted>@packages/example/secret.txt)',
    );
    expect(entry.detail).not.toContain('ghp');
  });

  it('a diff error and an unreachable diff check are unknown', async () => {
    const errored = makeLane({
      initialDiffOutcome: { outcome: 'error', reason: 'git not available' },
    });
    const result = await errored.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'the lane diff check could not run',
      step: 'diff',
      code: 'diff-error',
    });
    expect(errored.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-diff-diff-error']);

    const unreachable = makeLane({ diffCheckAvailable: false });
    const other = await unreachable.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(other).toMatchObject({ outcome: 'unknown', step: 'diff', code: 'no-diff-check' });
    expect(unreachable.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-diff-no-diff-check']);
  });

  it('already-committed maps to committed with alreadyCommitted true', async () => {
    const lane = makeLane({
      workspaceOutcome: { outcome: 'already-committed', headCommit: HEAD, branchRef: 'refs/heads/lane' },
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toEqual({
      outcome: 'committed',
      headCommit: HEAD,
      alreadyCommitted: true,
    });
  });

  it('nothing-to-commit is passed through and head-moved / detached-head / ref-moved / outside-allowed-paths are refused with that reason', async () => {
    const nothing = makeLane({ workspaceOutcome: { outcome: 'nothing-to-commit' } });
    expect(await nothing.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toEqual({
      outcome: 'nothing-to-commit',
    });

    for (const reason of [
      'head-moved',
      'detached-head',
      'ref-moved',
      'outside-allowed-paths',
      'merge-state-present',
      'staged-content-findings',
    ] as const) {
      const lane = makeLane({ workspaceOutcome: { outcome: 'refused', reason } });
      const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
      expect(result).toMatchObject({ outcome: 'refused', reason, findings: [] });
    }

    const failed = makeLane({
      workspaceOutcome: { outcome: 'error', reason: 'git died' },
    });
    expect(await failed.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toEqual({
      outcome: 'unknown',
      reason: 'the edit-only commit could not complete',
      step: 'commit',
      code: 'commit-error',
    });
    expect(failed.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-commit-commit-error']);
  });

  // CB24: the unknown paths carry a fixed step and code; the underlying error
  // contributes only its own short code, never its message or path.
  it('a throwing inspectWorktree adds only the error code, never its message', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => {
        throw Object.assign(new Error('secret /home/x/path stderr'), { code: 'ECONNRESET' });
      },
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'unknown', step: 'inspect', code: 'threw-econnreset' });
    expect(lane.journal.entries.map((entry) => entry.detail)).toEqual(['unknown-inspect-threw-econnreset']);
    expect(JSON.stringify(lane.journal.entries)).not.toContain('secret');
  });

  it('a hostile error code is ignored', async () => {
    const lane = makeLane({
      editOnlyMode: 'not-edit-only',
      inspectWorktree: () => {
        throw Object.assign(new Error('x'), { code: '/etc/passwd' });
      },
    });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'unknown', code: 'threw' });
  });

  it('a workspace invalid-request refusal is a commit-step unknown with its own code', async () => {
    const lane = makeLane({ workspaceOutcome: { outcome: 'refused', reason: 'invalid-request' } as never });
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(result).toMatchObject({ outcome: 'unknown', step: 'commit', code: 'invalid-request' });
    expect(lane.journal.entries.map((entry) => [entry.status, entry.detail])).toEqual([
      ['refused', 'unknown-commit-invalid-request'],
    ]);
  });

  it('a journal append failure on an unknown path never changes the outcome', async () => {
    const lane = makeLane({ editOnlyMode: 'unknown' });
    lane.journal.appendJournalEntry = async () => {
      throw new Error('journal down');
    };
    expect(await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' })).toMatchObject({
      outcome: 'unknown',
      code: 'mode-unknown',
    });
  });

  it('editOnlyUnknownDetail keeps fixed lowercase tokens within 64 characters', () => {
    expect(editOnlyUnknownDetail('diff', 'diff-error')).toBe('unknown-diff-diff-error');
    expect(editOnlyUnknownDetail(undefined, undefined)).toBe('unknown-unspecified-unspecified');
    expect(editOnlyUnknownDetail('commit', 'Bad Token/x')).toBe('unknown-commit-unspecified');
    expect(editOnlyUnknownDetail('inspect', 'a'.repeat(48)).length).toBeLessThanOrEqual(64);
  });

  it('the workspace fake received the frozen manifest allowedPathPrefixes', async () => {
    const lane = makeLane();
    await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    expect(lane.commits[0]!.allowedPathPrefixes).toEqual(['packages/example/']);
  });

  it('hands the commit a staged-content re-scan that runs the same diff check again and maps its verdict', async () => {
    const lane = makeLane();
    await lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1' });
    const verify = lane.commits[0]!.verifyStagedContent;
    expect(verify).toBeDefined();
    const before = lane.diffRequests.length;
    expect(await verify!()).toBe('clean');
    expect(lane.diffRequests.length).toBe(before + 1);
    expect(lane.diffRequests[before]).toMatchObject({
      worktreePath: '/lanes/attempt-1',
      allowedPathPrefixes: ['packages/example/'],
    });
    lane.setDiffOutcome({ outcome: 'findings', findings: [{ path: 'packages/example/a.ts', line: 1, rule: 'secret' }] } as never);
    expect(await verify!()).toBe('findings');
    lane.setDiffOutcome({ outcome: 'error', reason: 'x' } as never);
    expect(await verify!()).toBe('error');
  });

  it('a missing attempt is refused attempt-missing', async () => {
    const lane = makeLane();
    const result = await lane.useCase.commitEditOnlyAttempt({ attemptId: 'no-such-attempt' });
    expect(result).toEqual({ outcome: 'refused', reason: 'attempt-missing', findings: [] });
  });
});

describe('WorkspaceAdapter.removeUntrackedFiles (SN1)', () => {
  interface RecordedRun {
    readonly argv: readonly string[];
    readonly timeoutMs: number;
  }

  interface ConfigAnswer {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly throws?: boolean;
  }

  const CONFIG_READ = ['config', '-z', '--local', '--includes', '--name-only', '--list'];

  function isConfigRead(argv: readonly string[]): boolean {
    return CONFIG_READ.every((word, index) => argv[argv.length - CONFIG_READ.length + index] === word);
  }

  function fakeExecutor(
    result: { exitCode: number | null; error?: unknown },
    config: ConfigAnswer = { exitCode: 0, stdout: '' },
  ): {
    readonly runs: RecordedRun[];
    readonly port: CommandExecutorPort;
  } {
    const runs: RecordedRun[] = [];
    const port: CommandExecutorPort = {
      async run(argv: readonly string[], options: { timeoutMs: number }) {
        runs.push({ argv, timeoutMs: options.timeoutMs });
        if (isConfigRead(argv)) {
          if (config.throws === true) throw new Error('boom');
          return { exitCode: config.exitCode, stdout: config.stdout, stderr: '' };
        }
        return { exitCode: result.exitCode, stdout: '', stderr: '', error: result.error };
      },
    } as unknown as CommandExecutorPort;
    return { runs, port };
  }

  const HOST = runnerRecord();

  it('removes with git clean -fd on the recorded host executor, inside the 60 s budget', async () => {
    const { runs, port } = fakeExecutor({ exitCode: 0 });
    const adapter = new WorkspaceAdapter({ executor: port, executorForRecordedHost: () => ({ ok: true, executor: port }) });
    const result = await adapter.removeUntrackedFiles({ worktreePath: '/lanes/attempt-1', recordedHost: HOST });
    expect(result).toEqual({ outcome: 'removed' });
    expect(runs).toHaveLength(2);
    expect(isConfigRead(runs[0]!.argv)).toBe(true);
    expect(runs[1]!.timeoutMs).toBe(60_000);
    for (const run of runs) {
      expect(run.argv[0]).toBe('env');
      expect(run.argv).toEqual(expect.arrayContaining([...CLONE_LOCAL_GIT_ENV_VARS]));
      const at = run.argv.indexOf('git');
      expect(run.argv.slice(at, at + 3 + CLONE_GIT_CONFIG_PINS.length)).toEqual([
        'git', '-C', '/lanes/attempt-1', ...CLONE_GIT_CONFIG_PINS,
      ]);
    }
    expect(runs[1]!.argv).toContain('clean');
    expect(runs[1]!.argv).toContain('-fd');
  });

  it('refuses before cleaning when the worktree configuration is untrusted', async () => {
    const { runs, port } = fakeExecutor({ exitCode: 0 }, { exitCode: 0, stdout: 'core.fsmonitor\0' });
    const adapter = new WorkspaceAdapter({ executor: port });
    const result = await adapter.removeUntrackedFiles({ worktreePath: '/lanes/attempt-1' });
    expect(result).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(runs).toHaveLength(1);
    expect(runs.some((run) => run.argv.includes('clean'))).toBe(false);
  });

  it.each([
    ['a failed read', { exitCode: 128, stdout: '' }],
    ['a read without an exit code', { exitCode: null, stdout: '' }],
    ['a throwing read', { exitCode: 0, stdout: '', throws: true }],
  ])('reports an unreadable worktree configuration (%s) as an error and never cleans', async (_label, config) => {
    const { runs, port } = fakeExecutor({ exitCode: 0 }, config);
    const adapter = new WorkspaceAdapter({ executor: port });
    const result = await adapter.removeUntrackedFiles({ worktreePath: '/lanes/attempt-1' });
    expect(result).toEqual({ outcome: 'error', reason: 'worktree configuration could not be read' });
    expect(runs.some((run) => run.argv.includes('clean'))).toBe(false);
  });

  it('a non-zero git exit is a git-refused, not an error', async () => {
    const { runs, port } = fakeExecutor({ exitCode: 128 });
    const adapter = new WorkspaceAdapter({ executor: port });
    const result = await adapter.removeUntrackedFiles({ worktreePath: '/lanes/attempt-1' });
    expect(result).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(runs).toHaveLength(2);
  });

  it('a run without an exit code (a timeout) is an error, never a refusal or a pass', async () => {
    const { port } = fakeExecutor({ exitCode: null });
    const adapter = new WorkspaceAdapter({ executor: port });
    expect(await adapter.removeUntrackedFiles({ worktreePath: '/lanes/attempt-1' })).toMatchObject({ outcome: 'error' });
  });

  it('a run reporting an error is an error', async () => {
    const { port } = fakeExecutor({ exitCode: 0, error: new Error('killed') });
    const adapter = new WorkspaceAdapter({ executor: port });
    expect(await adapter.removeUntrackedFiles({ worktreePath: '/lanes/attempt-1' })).toMatchObject({ outcome: 'error' });
  });

  it.each([
    ['null', null],
    ['a number', 7],
    ['a relative worktree path', { worktreePath: 'relative/path' }],
    ['a getter for worktreePath', { get worktreePath() { return '/lanes/attempt-1'; } }],
    ['a wrong-primitive worktreePath', { worktreePath: 42 }],
  ])('refuses a hostile request (%s) as invalid-request before any command', async (_label, request) => {
    const { runs, port } = fakeExecutor({ exitCode: 0 });
    const adapter = new WorkspaceAdapter({ executor: port });
    const result = await adapter.removeUntrackedFiles(request as never);
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(runs).toHaveLength(0);
  });
});
