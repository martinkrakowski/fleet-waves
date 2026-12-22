/**
 * Unit tests for the edit-only commit's scan answers: only an own data
 * property `outcome` that is exactly `'clean'` or `'findings'` lets the
 * commit go on; every other answer means the check could not run and the
 * commit answers `unknown`. Fakes are copied from
 * `commit-edit-only-attempt.test.ts` (no git, no network, no runner).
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
import type { LaneDiffCheckPort } from '../../ports/out/LaneDiffCheckPort.out-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { CommitEditOnlyAttemptUseCase } from '../CommitEditOnlyAttemptUseCase.use-case.js';

const HEAD = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';

// ---------------------------------------------------------------------------
// Fakes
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

function makeJournal(): { entries: ActionJournalEntryRecord[]; port: ExecutionJournalPort } {
  const entries: ActionJournalEntryRecord[] = [];
  const port = {
    entries,
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId: string) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
  } as unknown as ExecutionJournalPort;
  return { entries, port };
}

interface ScanSetup {
  useCase: CommitEditOnlyAttemptUseCase;
  entries: ActionJournalEntryRecord[];
  commitCalls: CommitLaneOutputRequest[];
  /** The staged-content callback captured from the recorded commit request. */
  verify: () => Promise<'clean' | 'findings' | 'error' | null>;
  /** Change what the diff check answers next (or throw / reject). */
  answer: (answer: unknown) => void;
  rejectNext: () => void;
  throwNext: () => void;
  diffCalls: () => number;
}

/** A proxy whose own-property-descriptor trap throws: the check cannot be read. */
function throwingProxy(): object {
  return new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error('probe trap');
      },
    },
  );
}

function makeLane(): ScanSetup {
  const repo = makeAttemptRepo();
  const journal = makeJournal();

  const commitCalls: CommitLaneOutputRequest[] = [];
  let capturedVerify: (() => Promise<'clean' | 'findings' | 'error'>) | null = null;
  const workspace: Pick<WorkspacePort, 'commitLaneOutput'> = {
    async commitLaneOutput(request: CommitLaneOutputRequest): Promise<CommitLaneOutputResult> {
      commitCalls.push(request);
      capturedVerify = request.verifyStagedContent ?? null;
      return { outcome: 'committed', headCommit: HEAD, branchRef: 'refs/heads/lane' };
    },
  };

  const diffRequests: unknown[] = [];
  let nextAnswer: unknown = { outcome: 'clean' };
  let nextReject = false;
  let nextThrow = false;
  const diffPort: Pick<LaneDiffCheckPort, 'checkLaneDiff'> = {
    async checkLaneDiff(request) {
      diffRequests.push(request);
      if (nextThrow) {
        throw new Error('probe throw');
      }
      if (nextReject) {
        return Promise.reject(new Error('probe rejection')) as never;
      }
      return nextAnswer as never;
    },
  };

  const prose = '# Frozen brief prose';
  const manifestRaw = JSON.stringify({
    allowedPathPrefixes: ['packages/example/'],
    ownedPaths: ['packages/example/'],
  });
  const digest = simpleDeterministicHexDigest(prose + '\n' + manifestRaw);

  const runner: AttemptRunnerRecord = {
    kind: 'agy',
    remotePort: null,
    host: null,
    hostName: 'lane-host',
    agent: 'agy-agent',
    model: 'gemini-example-high',
    variant: null,
  };
  const attempt: AttemptRecord = {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: HEAD,
    state: 'ended',
    outcome: null,
    briefDigest: digest,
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
    runner,
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
  };
  repo.attempts.set(attempt.id, attempt);

  const artifactPort: Pick<AttemptArtifactPort, 'readBriefManifest' | 'readBriefFile'> = {
    async readBriefManifest(_worktreePath, manifestPath) {
      if (manifestPath === undefined || !manifestPath.endsWith('-manifest.json')) return null;
      return manifestRaw;
    },
    async readBriefFile(_worktreePath, relativePath) {
      if (relativePath !== '.lane/brief.md') return null;
      return prose;
    },
  };

  const useCase = new CommitEditOnlyAttemptUseCase({
    attemptRepo: repo,
    journal: journal.port,
    workspace,
    artifactPort,
    laneDiffCheckFor: () => diffPort as LaneDiffCheckPort,
    editOnlyModeOf: () => 'edit-only',
  });

  return {
    useCase,
    entries: journal.entries,
    commitCalls,
    verify: async () => {
      const captured = capturedVerify;
      return captured === null ? null : await captured();
    },
    answer: (value) => {
      nextAnswer = value;
    },
    rejectNext: () => {
      nextReject = true;
    },
    throwNext: () => {
      nextThrow = true;
    },
    diffCalls: () => diffRequests.length,
  };
}

async function runCommit(lane: ScanSetup): Promise<unknown> {
  return lane.useCase.commitEditOnlyAttempt({ attemptId: 'attempt-1', nowIso: '2026-10-15T09:30:00.000Z' });
}

const UNEXPECTED_FIRST_ANSWERS: Array<() => unknown> = [
  () => null,
  () => undefined,
  () => 'clean',
  () => ({}),
  () => ({ outcome: 'CLEAN' }),
  () => ({ outcome: 1 }),
  () => throwingProxy(),
];

// --- First check -----------------------------------------------------------

describe('CommitEditOnlyAttemptUseCase scan answers', () => {
  it('commits when both checks answer exactly clean', async () => {
    const lane = makeLane();
    const result = await runCommit(lane);
    expect(result).toMatchObject({ outcome: 'committed', headCommit: HEAD });
    expect(lane.commitCalls).toHaveLength(1);
    expect(await lane.verify()).toBe('clean');
  });

  it('answers unknown and commits nothing for each unexpected first answer', async () => {
    for (const makeAnswer of UNEXPECTED_FIRST_ANSWERS) {
      const lane = makeLane();
      lane.answer(makeAnswer());
      const result = await runCommit(lane);
      expect(result).toEqual({
        outcome: 'unknown',
        reason: 'the lane diff check could not run',
        step: 'diff',
        code: 'diff-error',
      });
      expect(lane.commitCalls).toHaveLength(0);
      expect(lane.entries.map((entry) => entry.detail)).toEqual(['unknown-diff-diff-error']);
    }
  });

  it('answers unknown and commits nothing when the first check rejects', async () => {
    const lane = makeLane();
    lane.rejectNext();
    const result = await runCommit(lane);
    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'the lane diff check could not run',
      step: 'diff',
      code: 'diff-error',
    });
    expect(lane.commitCalls).toHaveLength(0);
    expect(lane.entries.map((entry) => entry.detail)).toEqual(['unknown-diff-diff-error']);
  });

  it('never reads an outcome through a getter', async () => {
    let getterRuns = 0;
    const answer: Record<string, unknown> = {};
    Object.defineProperty(answer, 'outcome', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return 'clean';
      },
    });
    const lane = makeLane();
    lane.answer(answer);
    const result = await runCommit(lane);
    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'the lane diff check could not run',
      step: 'diff',
      code: 'diff-error',
    });
    expect(lane.commitCalls).toHaveLength(0);
    expect(getterRuns).toBe(0);
  });

  // --- Second check (the staged-content re-scan) ---------------------------

  it('answers error for each unexpected second answer', async () => {
    for (const makeAnswer of UNEXPECTED_FIRST_ANSWERS) {
      const lane = makeLane();
      await runCommit(lane);
      lane.answer(makeAnswer());
      expect(await lane.verify()).toBe('error');
    }
  });

  it('keeps findings as findings in both checks', async () => {
    const findings = [{ path: 'packages/example/secret.txt', line: 3, rule: 'secret-shape' }];
    const lane = makeLane();
    lane.answer({ outcome: 'findings', findings });
    const result = await runCommit(lane);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'diff-findings', findings });
    expect(lane.commitCalls).toHaveLength(0);

    lane.answer({ outcome: 'clean' });
    await runCommit(lane);
    lane.answer({ outcome: 'findings', findings });
    expect(await lane.verify()).toBe('findings');
  });
});
