/**
 * OWN1b: the strict-descendant adoption of `DispatchAttemptUseCase` reads
 * `ownedPaths` and `expectedArtifacts` from a manifest that is fresh
 * `JSON.parse` output. These tests feed hostile JSON text (wrong types, empty,
 * non-string entries, prototype-polluting names, lists past the cap) and prove
 * a typed refusal that never reaches the diff check or the runner, and that a
 * valid pair is forwarded to both diff scans.
 */
import { describe, expect, it } from 'vitest';

import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type {
  ExecutionRunnerPort,
  RunnerIsolationCapabilities,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  IsStrictDescendantRequest,
  IsStrictDescendantResult,
  WorkspacePort,
  WorktreeInspection,
} from '../../ports/out/WorkspacePort.out-port.js';
import type {
  LaneDiffCheckPort,
  LaneDiffCheckRequest,
  LaneDiffCheckResult,
  LaneDiffCommitRangeRequest,
  LaneDiffCommitRangeResult,
} from '../../ports/out/LaneDiffCheckPort.out-port.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';

const BASE = 'a'.repeat(40);
const DESCENDANT = 'b'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const NOW = '2026-11-20T10:00:00.000Z';
const PROSE = '# Task\n\nImplement the change.\n';

const MANIFEST_JSON = JSON.stringify({
  workOrderId: 'wo-1',
  modelAssignment: { model: 'model-example-1', seatTool: 'opencode' },
  allowedPathPrefixes: ['packages/example/src'],
  ownerDecisionReferences: [],
});

const MANIFEST_DIGEST = simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST_JSON);

function makeAttemptRepo(): AttemptRepositoryPort & {
  attempts: Map<string, AttemptRecord>;
  saved: AttemptRecord[];
} {
  const attempts = new Map<string, AttemptRecord>();
  const saved: AttemptRecord[] = [];
  return {
    attempts,
    saved,
    async saveAttempt(record) {
      saved.push(record);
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
  const reservations = new Map<string, CapacityReservationRecord>();
  return {
    entries,
    async appendJournalEntry(entry) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async saveCapacityReservation(reservation) {
      reservations.set(reservation.id, reservation);
    },
    async listActiveReservations() {
      return [...reservations.values()].filter((reservation) => reservation.held);
    },
    async releaseCapacityReservation(attemptId, releasedAtIso) {
      for (const [id, reservation] of reservations) {
        if (reservation.attemptId === attemptId && reservation.held) {
          reservations.set(id, { ...reservation, held: false, releasedAtIso });
          return true;
        }
      }
      return false;
    },
    async reserveCapacityAtomically() {
      return { outcome: 'no-free-slot', heldCount: 0, maxSlots: 0 };
    },
  };
}

function makeWorkOrderRepo(): WorkOrderRepositoryPort {
  const order: WorkOrderRecord = {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: BASE,
    ownedPaths: ['packages/example/src/**'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
  return {
    async saveWorkOrder() {},
    async findWorkOrderById(workOrderId) {
      return workOrderId === 'wo-1' ? order : null;
    },
    async listWorkOrdersByProject() {
      return [order];
    },
  };
}

type StartSessionCall = Parameters<ExecutionRunnerPort['startSession']>[0];

function makeRunner(describe: () => AttemptRunnerRecord | undefined): {
  port: ExecutionRunnerPort;
  startCalls: StartSessionCall[];
} {
  const capabilities: RunnerIsolationCapabilities = {
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  };
  const startCalls: StartSessionCall[] = [];
  const port: ExecutionRunnerPort = {
    describeCapabilities: () => capabilities,
    describeRunner: describe,
    async startSession(request) {
      startCalls.push(request);
      return { outcome: 'started', sessionId: 'session-1' };
    },
    async inspectSession() {
      throw new Error('inspectSession must never run in these tests');
    },
    async stopSession() {
      throw new Error('stopSession must never run in these tests');
    },
  };
  return { port, startCalls };
}

const OPENCODE_RUNNER_RECORD: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: null,
  hostName: null,
  agent: null,
  model: 'model-example-1',
  variant: null,
};

const AGY_RUNNER_RECORD: AttemptRunnerRecord = {
  kind: 'agy',
  remotePort: null,
  host: null,
  hostName: null,
  agent: null,
  model: null,
  variant: null,
};

interface WorkspaceHarness {
  port: WorkspacePort;
  descendantCalls: IsStrictDescendantRequest[];
}

function makeWorkspace(options: {
  checkedOutCommit?: string;
  uncommittedPaths?: string[];
  untrackedPaths?: string[];
  withIsStrictDescendant?: boolean;
  descendantAnswer?:
    | IsStrictDescendantResult
    | ((request: IsStrictDescendantRequest) => Promise<IsStrictDescendantResult>);
}): WorkspaceHarness {
  const descendantCalls: IsStrictDescendantRequest[] = [];
  const inspection: WorktreeInspection = {
    worktreePath: WORKTREE,
    checkedOutCommit: options.checkedOutCommit ?? BASE,
    matchesBaseCommit: (options.checkedOutCommit ?? BASE) === BASE,
    uncommittedPaths: options.uncommittedPaths ?? [],
    untrackedPaths: options.untrackedPaths ?? [],
    residueFromEarlierAttempts: [],
    missingExpectedArtifacts: [],
  };
  const port: WorkspacePort = {
    async inspectWorktree() {
      return inspection;
    },
    async readWorktreeFile(_worktreePath, relativePath) {
      return relativePath === '.lane/brief-manifest.json' ? MANIFEST_JSON : PROSE;
    },
  };
  if (options.withIsStrictDescendant !== false) {
    port.isStrictDescendant = async (request) => {
      descendantCalls.push(request);
      if (typeof options.descendantAnswer === 'function') {
        return options.descendantAnswer(request);
      }
      return options.descendantAnswer ?? { outcome: 'strict-descendant' };
    };
  }
  return { port, descendantCalls };
}

function makeDiffCheck(
  answer: LaneDiffCheckResult,
  rangeAnswer: LaneDiffCommitRangeResult = { outcome: 'clean' },
): { port: LaneDiffCheckPort; calls: LaneDiffCheckRequest[]; rangeCalls: LaneDiffCommitRangeRequest[] } {
  const calls: LaneDiffCheckRequest[] = [];
  const rangeCalls: LaneDiffCommitRangeRequest[] = [];
  return {
    calls,
    rangeCalls,
    port: {
      async checkLaneDiff(request) {
        calls.push(request);
        return answer;
      },
      async checkLaneDiffCommitRange(request) {
        rangeCalls.push(request);
        return rangeAnswer;
      },
    },
  };
}

function makeSetup(options: {
  workspace: WorkspaceHarness;
  seatTool?: 'opencode' | 'agy';
  laneDiffCheck?: LaneDiffCheckPort;
  laneDiffCheckFor?: (recorded: AttemptRunnerRecord | null) => LaneDiffCheckPort | null;
  policyProtectedPaths?: readonly string[];
}) {
  const attemptRepo = makeAttemptRepo();
  const journal = makeJournal();
  journal.saveCapacityReservation({
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: options.seatTool ?? 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
  const agyRunner = options.seatTool === 'agy' ? makeRunner(() => AGY_RUNNER_RECORD) : undefined;
  const runner = makeRunner(() => (options.seatTool === 'agy' ? AGY_RUNNER_RECORD : OPENCODE_RUNNER_RECORD));
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo: makeWorkOrderRepo(),
    attemptRepo,
    journal,
    workspace: options.workspace.port,
    runner: options.seatTool === 'agy' ? agyRunner!.port : runner.port,
    ...(agyRunner !== undefined ? { agyRunner: agyRunner.port } : {}),
    ...(options.laneDiffCheck !== undefined ? { laneDiffCheck: options.laneDiffCheck } : {}),
    ...(options.laneDiffCheckFor !== undefined ? { laneDiffCheckFor: options.laneDiffCheckFor } : {}),
    ...(options.policyProtectedPaths !== undefined ? { policyProtectedPaths: options.policyProtectedPaths } : {}),
  });
  return { attemptRepo, journal, useCase, startCalls: options.seatTool === 'agy' ? agyRunner!.startCalls : runner.startCalls };
}

function dispatchRequest(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    worktreePath: WORKTREE,
    briefPackagePath: '.lane/brief.md',
    briefDigest: MANIFEST_DIGEST,
    baseCommit: BASE,
    stepLimit: 40,
    timeLimitSeconds: 3600,
    nowIso: NOW,
    ...overrides,
  };
}





function dispatchWith(extra: Record<string, unknown>, diff: ReturnType<typeof makeDiffCheck>) {
  const manifestJson = JSON.stringify({ ...(JSON.parse(MANIFEST_JSON) as Record<string, unknown>), ...extra });
  const workspace = makeWorkspace({ checkedOutCommit: DESCENDANT });
  const port: WorkspacePort = {
    ...workspace.port,
    readWorktreeFile: async (_p, relativePath) => (relativePath === '.lane/brief-manifest.json' ? manifestJson : PROSE),
  };
  const setup = makeSetup({ workspace: { port, descendantCalls: workspace.descendantCalls }, laneDiffCheck: diff.port });
  const digest = simpleDeterministicHexDigest(PROSE + '\n' + manifestJson);
  return { setup, run: () => setup.useCase.dispatchAttempt(dispatchRequest({ briefDigest: digest })) };
}

function hostileText(field: string, valueText: string): Record<string, unknown> {
  // The value is spliced into JSON text, as a brief manifest file would carry it.
  return JSON.parse(`{"${field}": ${valueText}}`) as Record<string, unknown>;
}

describe('DispatchAttemptUseCase adoption reads ownedPaths and expectedArtifacts from hostile manifest JSON (OWN1b)', () => {
  const huge = JSON.stringify(Array.from({ length: 4097 }, () => 'packages/example/src'));
  const hostileOwned = ['[]', 'null', '"packages/example/src"', '{"0":"packages/example/src","length":1}', '[7]', '[""]', '["__proto__"]', '["constructor"]', huge];
  const hostileExpected = ['null', '"out.ts"', '{"0":"out.ts","length":1}', '[7]', '[""]', '["prototype"]', huge];

  it('refuses adoption with a typed refusal, before any diff scan or session, when ownedPaths is malformed', async () => {
    for (const text of hostileOwned) {
      const diff = makeDiffCheck({ outcome: 'clean' });
      const { setup, run } = dispatchWith(hostileText('ownedPaths', text), diff);
      const result = await run();
      expect(result.outcome, text.slice(0, 30)).toBe('refused');
      expect(result.outcome === 'refused' && result.reason, text.slice(0, 30)).toContain("'ownedPaths'");
      expect(diff.calls).toEqual([]);
      expect(diff.rangeCalls).toEqual([]);
      expect(setup.startCalls).toEqual([]);
    }
  });

  it('refuses adoption with a typed refusal, before any diff scan or session, when expectedArtifacts is malformed', async () => {
    for (const text of hostileExpected) {
      const diff = makeDiffCheck({ outcome: 'clean' });
      const { setup, run } = dispatchWith({ ownedPaths: ['packages/example/src'], ...hostileText('expectedArtifacts', text) }, diff);
      const result = await run();
      expect(result.outcome, text.slice(0, 30)).toBe('refused');
      expect(result.outcome === 'refused' && result.reason, text.slice(0, 30)).toContain("'expectedArtifacts'");
      expect(diff.calls).toEqual([]);
      expect(diff.rangeCalls).toEqual([]);
      expect(setup.startCalls).toEqual([]);
    }
  });

  it('forwards a valid ownedPaths and expectedArtifacts to both the final-tree and the commit-range scan, and omits them when absent', async () => {
    const diff = makeDiffCheck({ outcome: 'clean' });
    const { run } = dispatchWith({ ownedPaths: ['packages/example/src'], expectedArtifacts: ['packages/example/src/out.ts'] }, diff);
    expect((await run()).outcome).toBe('started');
    expect(diff.calls[0]).toMatchObject({ ownedPaths: ['packages/example/src'], expectedArtifacts: ['packages/example/src/out.ts'] });
    expect(diff.rangeCalls[0]).toMatchObject({ ownedPaths: ['packages/example/src'], expectedArtifacts: ['packages/example/src/out.ts'] });

    const bare = makeDiffCheck({ outcome: 'clean' });
    expect((await dispatchWith({}, bare).run()).outcome).toBe('started');
    expect(bare.calls[0]).not.toHaveProperty('ownedPaths');
    expect(bare.calls[0]).not.toHaveProperty('expectedArtifacts');
  });
});
