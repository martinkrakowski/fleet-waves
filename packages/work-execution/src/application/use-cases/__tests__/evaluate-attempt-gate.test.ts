// EvaluateAttemptGatePort tests — the conductor's gate step (K4-2).
/**
 * Covers the standalone gate behind RequestAttemptAcceptanceUseCase's
 * EvaluateAttemptGatePort: a typed verdict (passed, failed, unknown) at the
 * exact collected head, the stored outcome on a second call, and acceptance
 * rejection texts unchanged.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  MAX_JOURNAL_FAILING_FILES,
  RequestAttemptAcceptanceUseCase,
  parseStoredPredicateResult,
} from '../RequestAttemptAcceptanceUseCase.use-case.js';
import type { RequestAttemptAcceptanceDependencies } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { RequestAttemptAcceptanceRequest } from '../../ports/in/RequestAttemptAcceptancePort.in-port.js';
import type {
  AcceptanceAssessmentPort,
  AcceptanceAssessmentRequest,
  AcceptanceAssessmentResult,
} from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { GatePredicatePort } from '../../ports/out/GatePredicatePort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
  GatePredicateResult,
} from '../../ports/out/GatePredicatePort.out-port.js';
import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const BASE_COMMIT = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FIXED_NOW = '2026-10-15T08:00:00.000Z';

function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    ownerDecisionReferences: [],
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/lanes/attempt-1',
    baseCommit: BASE_COMMIT,
    state: 'collected',
    outcome: 'done',
    briefDigest: 'digest-1',
    briefPackagePath: null,
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: {
      headCommit: HEAD_SHA,
      commitsSinceBase: [HEAD_SHA],
      collectedArtifactPaths: [],
      notes: 'present',
    },
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: null,
      agent: null,
      model: 'nvidia/z-ai/glm-5.3',
      variant: null,
    },
    createdAtIso: FIXED_NOW,
    updatedAtIso: FIXED_NOW,
    ...overrides,
  };
}

class InMemoryAttemptRepository implements AttemptRepositoryPort {
  private readonly attempts = new Map<string, AttemptRecord>();

  constructor(records: readonly AttemptRecord[] = []) {
    for (const record of records) {
      this.attempts.set(record.id, record);
    }
  }

  async saveAttempt(record: AttemptRecord): Promise<void> {
    this.attempts.set(record.id, record);
  }

  async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
    return this.attempts.get(attemptId) ?? null;
  }

  async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
    return [...this.attempts.values()].filter((a) => a.workOrderId === workOrderId);
  }

  async listAllAttempts(): Promise<readonly AttemptRecord[]> {
    return [...this.attempts.values()];
  }
}

class FakeAcceptanceAssessment implements AcceptanceAssessmentPort {
  readonly requests: AcceptanceAssessmentRequest[] = [];
  result: AcceptanceAssessmentResult = {
    outcome: 'accepted',
    receiptId: 'receipt-1',
    assessedHeadSha: HEAD_SHA,
  };

  async assessHeadAcceptance(request: AcceptanceAssessmentRequest): Promise<AcceptanceAssessmentResult> {
    this.requests.push(request);
    return this.result;
  }

  async assessHeadReceipts(): Promise<never> {
    throw new Error('assessHeadReceipts is not used by this test');
  }
}

function acceptanceRequest(overrides: Partial<RequestAttemptAcceptanceRequest> = {}): RequestAttemptAcceptanceRequest {
  return {
    attemptId: 'attempt-1',
    candidateHeadSha: HEAD_SHA,
    reviewerModel: 'openrouter/anthropic/claude-sonnet-4.5',
    ...overrides,
  };
}

const PROSE = '# Brief\n';
const SPEC = { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] };
const MANIFEST = JSON.stringify(
  { baseCommit: BASE_COMMIT, allowedPathPrefixes: ['src'], acceptanceSpec: SPEC },
  null,
  2,
);

const ATTEMPT = makeAttempt({
  briefPackagePath: '.lane/brief.md',
  briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
});

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-1',
  projectId: 'project-1',
  taskId: 'task-1',
  laneId: 'lane-1',
  repository: 'repo',
  baseCommit: BASE_COMMIT,
  ownedPaths: ['src'],
  policyRevision: 'policy-7',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: FIXED_NOW,
  updatedAtIso: FIXED_NOW,
};

class InMemoryWorkOrderRepository implements WorkOrderRepositoryPort {
  async saveWorkOrder(): Promise<void> {}

  async findWorkOrderById(id: string): Promise<WorkOrderRecord | null> {
    return id === WORK_ORDER.id ? WORK_ORDER : null;
  }

  async listWorkOrdersByProject(): Promise<readonly WorkOrderRecord[]> {
    return [WORK_ORDER];
  }
}

class InMemoryJournal {
  readonly entries: ActionJournalEntryRecord[] = [];

  async appendJournalEntry(entry: ActionJournalEntryRecord): Promise<void> {
    if (this.entries.some((existing) => existing.id === entry.id)) {
      throw new Error(`Duplicate journal entry id: ${entry.id}`);
    }
    this.entries.push(entry);
  }

  async listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]> {
    return this.entries.filter((entry) => entry.attemptId === attemptId);
  }
}

class FakeArtifactPort {
  readBriefFileCalls = 0;
  prose: string | null = PROSE;
  manifest: string | null = MANIFEST;

  async readBriefFile(
    _worktreePath: string,
    _relativePath: string,
    _recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null> {
    this.readBriefFileCalls += 1;
    return this.prose;
  }

  async readBriefManifest(
    _worktreePath: string,
    _manifestPath?: string,
    _recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null> {
    return this.manifest;
  }
}

class FakeGatePredicatePort implements GatePredicatePort {
  readonly requests: EvaluateGatePredicatesRequest[] = [];

  constructor(
    private readonly result: EvaluateGatePredicatesResult,
    private readonly later: readonly EvaluateGatePredicatesResult[] = [],
  ) {}

  async evaluateGatePredicates(
    request: EvaluateGatePredicatesRequest,
  ): Promise<EvaluateGatePredicatesResult> {
    this.requests.push(request);
    return this.later[this.requests.length - 2] ?? this.result;
  }
}

function makeDeps(options: {
  gate?: FakeGatePredicatePort;
  journal?: InMemoryJournal;
  artifact?: FakeArtifactPort;
  includeJournal?: boolean;
  attempt?: AttemptRecord;
} = {}) {
  const acceptancePort = new FakeAcceptanceAssessment();
  const artifact = options.artifact ?? new FakeArtifactPort();
  const journal = options.journal ?? new InMemoryJournal();
  const attempt = options.attempt ?? ATTEMPT;
  const deps: RequestAttemptAcceptanceDependencies = {
    attemptRepo: new InMemoryAttemptRepository([attempt]),
    workOrderRepo: new InMemoryWorkOrderRepository(),
    acceptancePort,
    artifactPort: artifact,
    ...(options.gate !== undefined ? { gatePredicates: options.gate } : {}),
    ...(options.includeJournal === false ? {} : { journal }),
  };
  return { deps, acceptancePort, artifact, journal, attempt };
}

const PASS_RESULTS: readonly GatePredicateResult[] = [
  {
    name: 'commit',
    kind: 'commit',
    verdict: 'pass',
    exitCode: null,
    durationMs: 1,
    detail: 'head ' + HEAD_SHA + ', 1 commit(s) since the base',
  },
  { name: 'diff-check', kind: 'diff-check', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'clean' },
  {
    name: 'command 1: corepack yarn build',
    kind: 'command',
    verdict: 'pass',
    exitCode: 0,
    durationMs: 1,
    detail: 'exit 0',
  },
];

const EVALUATED_ALL_PASS: EvaluateGatePredicatesResult = { outcome: 'evaluated', results: PASS_RESULTS };

function gateRequest(
  overrides: { attemptId?: string; candidateHeadSha?: string; gateRun?: number } = {},
) {
  return { attemptId: 'attempt-1', candidateHeadSha: HEAD_SHA, ...overrides };
}

describe('evaluateAttemptGate (EvaluateAttemptGatePort)', () => {
  it('returns passed when every predicate passes, and reads the stored outcome on a second call', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const first = await useCase.evaluateAttemptGate(gateRequest());
    expect(first.verdict).toBe('passed');
    if (first.verdict === 'passed') {
      expect(first.results).toEqual(PASS_RESULTS);
    }
    expect(gate.requests).toHaveLength(1);

    const second = await useCase.evaluateAttemptGate(gateRequest());
    expect(second.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(1);
  });

  it('returns failed on a command fail; a later skipped result does not change the verdict', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'fail',
          exitCode: 2,
          durationMs: 1,
          detail: 'exit 2',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result.verdict).toBe('failed');
    if (result.verdict === 'failed') {
      expect(result.reason).toBe(
        'Gate predicate command 1: corepack yarn build fail with exit code 2: exit 2',
      );
      expect(result.results).toHaveLength(3);
      expect(result.results?.[2]).toMatchObject({ verdict: 'fail', exitCode: 2 });
    }
  });

  it('returns unknown when the first non-pass result is a skip with no earlier fail', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        { name: 'commit', kind: 'commit', verdict: 'skipped', exitCode: null, durationMs: 0, detail: 'skipped (commit)' },
        ...PASS_RESULTS.slice(1),
      ],
    });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result.verdict).toBe('unknown');
    expect(result.verdict === 'unknown' && result.reason).toBe(
      'Gate predicate commit skipped: skipped (commit)',
    );
  });

  it('returns unknown on a predicate unknown verdict', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: null,
          durationMs: 1,
          detail: 'could not run',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result.verdict).toBe('unknown');
  });

  it('returns unknown with the unavailable text when the gate port is unavailable', async () => {
    const gate = new FakeGatePredicatePort({ outcome: 'unavailable', reason: 'no runner' });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result).toEqual({
      verdict: 'unknown',
      reason: 'Unknown: gate predicates unavailable: no runner',
    });
  });

  it('returns unknown with the mismatch text when result names do not match the spec', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [PASS_RESULTS[0], PASS_RESULTS[1], { ...PASS_RESULTS[2], name: 'command 9: other' }],
    });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result).toEqual({
      verdict: 'unknown',
      reason: 'Gate predicate results do not match the frozen acceptance spec',
    });
  });

  it('returns unknown when the frozen brief digest changed, without calling the gate port', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const artifact = new FakeArtifactPort();
    artifact.manifest = JSON.stringify(
      { baseCommit: BASE_COMMIT, allowedPathPrefixes: ['src'], acceptanceSpec: SPEC },
      null,
      2,
    ) + '\n';
    const { deps } = makeDeps({ gate, artifact });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result.verdict).toBe('unknown');
    expect(gate.requests).toHaveLength(0);
  });

  it('returns unknown without a gate port call for a wrong head, a missing attempt, a running attempt and no gatePredicates', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const wrongHead = await useCase.evaluateAttemptGate(
      gateRequest({ candidateHeadSha: 'ffffffffffffffffffffffffffffffffffffffff' }),
    );
    expect(wrongHead).toEqual({ verdict: 'unknown', reason: 'Candidate head is not the collected head' });

    const missing = await useCase.evaluateAttemptGate(gateRequest({ attemptId: 'attempt-other' }));
    expect(missing).toEqual({ verdict: 'unknown', reason: 'Attempt not found' });

    const running = new RequestAttemptAcceptanceUseCase(
      makeDeps({ gate, attempt: makeAttempt({ state: 'running', artifacts: null }) }).deps,
    );
    const runningResult = await running.evaluateAttemptGate(gateRequest());
    expect(runningResult).toEqual({ verdict: 'unknown', reason: 'Attempt is not ready for the gate' });

    const unwired = new RequestAttemptAcceptanceUseCase(makeDeps({}).deps);
    const unwiredResult = await unwired.evaluateAttemptGate(gateRequest());
    expect(unwiredResult).toEqual({ verdict: 'unknown', reason: 'Gate predicates are not wired' });

    expect(gate.requests).toHaveLength(0);
  });

  it('keeps every acceptance rejection text identical to the typed reason', async () => {
    const failGate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'fail',
          exitCode: 2,
          durationMs: 1,
          detail: 'exit 2',
        },
      ],
    });
    const unavailableGate = new FakeGatePredicatePort({ outcome: 'unavailable', reason: 'no runner' });
    const changedArtifact = new FakeArtifactPort();
    changedArtifact.manifest = MANIFEST + ' ';
    const failDeps = makeDeps({ gate: failGate }).deps;
    const unavailableDeps = makeDeps({ gate: unavailableGate }).deps;
    const changedDeps = makeDeps({ gate: new FakeGatePredicatePort(EVALUATED_ALL_PASS), artifact: changedArtifact }).deps;
    const failUseCase = new RequestAttemptAcceptanceUseCase(failDeps);
    const unavailableUseCase = new RequestAttemptAcceptanceUseCase(unavailableDeps);
    const changedUseCase = new RequestAttemptAcceptanceUseCase(changedDeps);

    const failTyped = await failUseCase.evaluateAttemptGate(gateRequest());
    const failAccepted = await new RequestAttemptAcceptanceUseCase(makeDeps({ gate: failGate }).deps)
      .requestAttemptAcceptance(acceptanceRequest());
    const unavailableTyped = await unavailableUseCase.evaluateAttemptGate(gateRequest());
    const unavailableAccepted = await new RequestAttemptAcceptanceUseCase(
      makeDeps({ gate: unavailableGate }).deps,
    ).requestAttemptAcceptance(acceptanceRequest());
    const changedTyped = await changedUseCase.evaluateAttemptGate(gateRequest());
    const changedAccepted = await new RequestAttemptAcceptanceUseCase(
      makeDeps({ gate: new FakeGatePredicatePort(EVALUATED_ALL_PASS), artifact: changedArtifact }).deps,
    ).requestAttemptAcceptance(acceptanceRequest());

    expect(failAccepted.outcome).toBe('rejected');
    expect(failAccepted.outcome === 'rejected' && failAccepted.reason).toBe(
      failTyped.verdict === 'failed' ? failTyped.reason : '',
    );
    expect(unavailableAccepted.outcome).toBe('rejected');
    expect(unavailableAccepted.outcome === 'rejected' && unavailableAccepted.reason).toBe(
      unavailableTyped.verdict === 'unknown' ? unavailableTyped.reason : '',
    );
    expect(changedAccepted.outcome).toBe('rejected');
    expect(changedAccepted.outcome === 'rejected' && changedAccepted.reason).toBe(
      changedTyped.verdict === 'unknown' ? changedTyped.reason : '',
    );
  });

  it('lets acceptance reuse a stored passed outcome without calling the gate port again', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps, acceptancePort } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const gateResult = await useCase.evaluateAttemptGate(gateRequest());
    expect(gateResult.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(1);

    const acceptance = await useCase.requestAttemptAcceptance(acceptanceRequest());
    expect(acceptance.outcome).toBe('accepted');
    expect(gate.requests).toHaveLength(1);
    expect(acceptancePort.requests).toHaveLength(1);
  });

  it('returns congested when the only non-pass is a gate-slot congestion', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result).toEqual({
      verdict: 'unknown',
      reason:
        'Gate predicate command 1: corepack yarn build unknown with exit code 75: gate slot wait limit reached',
      congested: true,
    });
  });

  it('stays congested when skipped predicates sit beside the congestion (Luna review)', async () => {
    // The adapter skips every predicate after the first non-pass; a skipped
    // result must not hide a congestion from the conductor.
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        {
          name: 'diff-check',
          kind: 'diff-check',
          verdict: 'skipped',
          exitCode: null,
          durationMs: 0,
          detail: 'skipped (commit)',
        },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const result = await new RequestAttemptAcceptanceUseCase(deps).evaluateAttemptGate(gateRequest());
    expect(result).toMatchObject({ verdict: 'unknown', congested: true });
  });

  it('a changed .git folder wins over an earlier fail, and the stored rows give the same answer', async () => {
    const command = { name: 'command 1: corepack yarn build', kind: 'command', exitCode: 75, durationMs: 1 } as const;
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        { ...PASS_RESULTS[0], verdict: 'fail', detail: 'head is not the candidate' },
        PASS_RESULTS[1],
        { ...command, verdict: 'unknown', detail: 'the .git folder of the worktree changed while the command ran', cause: 'git-folder-changed' },
      ],
    });
    const useCase = new RequestAttemptAcceptanceUseCase(makeDeps({ gate }).deps);
    const first = await useCase.evaluateAttemptGate(gateRequest());
    expect(first).toMatchObject({ verdict: 'unknown', gitFolderChanged: 'the .git folder of the worktree changed while the command ran' });
    expect(first).not.toHaveProperty('congested');
    expect(await useCase.evaluateAttemptGate(gateRequest())).toEqual(first);
    expect(gate.requests).toHaveLength(1);
  });

  it('returns failed when a congestion coexists with a fail', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        {
          name: 'diff-check',
          kind: 'diff-check',
          verdict: 'fail',
          exitCode: 1,
          durationMs: 1,
          detail: '1 finding(s): package.json protected-path',
        },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result.verdict).toBe('failed');
    if (result.verdict === 'failed') {
      expect(result.reason).toBe(
        'Gate predicate diff-check fail with exit code 1: 1 finding(s): package.json protected-path',
      );
    }
  });

  it('returns unknown without the congested flag when congestion coexists with another unknown', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        {
          name: 'diff-check',
          kind: 'diff-check',
          verdict: 'unknown',
          exitCode: null,
          durationMs: 1,
          detail: 'diff check error: unsupported-path-characters',
        },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());

    expect(result).toEqual({
      verdict: 'unknown',
      reason: 'Gate predicate diff-check unknown: diff check error: unsupported-path-characters',
    });
  });

  it('writes and reads exactly today ids ids when gateRun is absent', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps, journal } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const first = await useCase.evaluateAttemptGate(gateRequest());
    expect(first.verdict).toBe('passed');
    const second = await useCase.evaluateAttemptGate(gateRequest());
    expect(second.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(1);

    const acceptEntries = journal.entries.filter((entry) => entry.action === 'accept');
    expect(acceptEntries.map((entry) => entry.id)).toEqual([
      `attempt-1:accept:${HEAD_SHA}:0`,
      `attempt-1:accept:${HEAD_SHA}:1`,
      `attempt-1:accept:${HEAD_SHA}:2`,
      `attempt-1:accept:${HEAD_SHA}:3`,
    ]);
  });

  it('re-runs under the /gN prefix after a congested run and never blocks a later run', async () => {
    const journal = new InMemoryJournal();
    const congestedGate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const run0UseCase = new RequestAttemptAcceptanceUseCase(
      makeDeps({ gate: congestedGate, journal }).deps,
    );
    const run0 = await run0UseCase.evaluateAttemptGate(gateRequest());
    expect(run0).toEqual({
      verdict: 'unknown',
      reason:
        'Gate predicate command 1: corepack yarn build unknown with exit code 75: gate slot wait limit reached',
      congested: true,
    });

    const passedGate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const run1UseCase = new RequestAttemptAcceptanceUseCase(
      makeDeps({ gate: passedGate, journal }).deps,
    );
    const run1 = await run1UseCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(run1.verdict).toBe('passed');
    if (run1.verdict === 'passed') {
      expect(run1.results).toEqual(PASS_RESULTS);
    }
    expect(passedGate.requests).toHaveLength(1);

    const run1Ids = journal.entries.filter((entry) => entry.id.includes('/g1')).map((entry) => entry.id);
    expect(run1Ids).toEqual([
      `attempt-1:accept:${HEAD_SHA}/g1:0`,
      `attempt-1:accept:${HEAD_SHA}/g1:1`,
      `attempt-1:accept:${HEAD_SHA}/g1:2`,
      `attempt-1:accept:${HEAD_SHA}/g1:3`,
    ]);

    const run1Again = await run1UseCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(run1Again).toEqual(run1);
    expect(passedGate.requests).toHaveLength(1);

    // KF-30c2: with no gateRun the HIGHEST stored run decides — the retry's
    // passed outcome, never run 0's congestion (the auto-merge read).
    const run0Again = await run1UseCase.evaluateAttemptGate(gateRequest());
    expect(run0Again.verdict).toBe('passed');
    expect(passedGate.requests).toHaveLength(1);
  });

  it('GC2: an explicit run past the stored runs is granted as the highest stored run + 1, never refused for a missing predecessor', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps, journal } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    // Nothing stored: a lane retry index of 3 grants run 0 (stored + 1), and
    // the gate runs once under the plain key instead of refusing forever.
    const granted = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 3 }));
    expect(granted.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(1);
    expect(journal.entries.some((entry) => entry.id.includes('/g3'))).toBe(false);

    // GATERETRY1 (intended behaviour change): a passed run 0 is stored, so run 2
    // clamps to run 1, and the stored pass is REPLAYED (never re-run, never
    // refused): the caller may need it to record receipts again.
    const replayed2 = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(replayed2).toEqual(granted);

    expect(gate.requests).toHaveLength(1);
    expect(journal.entries.every((entry) => !entry.id.includes('/g'))).toBe(true);
  });

  it('GATERETRY1: gate run 1 after a stored PASSED run 0 replays the stored pass and runs nothing', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps, journal } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const run0 = await useCase.evaluateAttemptGate(gateRequest());
    expect(run0.verdict).toBe('passed');

    const replayed = await useCase.evaluateAttemptGate({ ...gateRequest({ gateRun: 1 }), allowPending: true });
    expect(replayed).toEqual(run0);
    const replayedAgain = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(replayedAgain).toEqual(run0);
    expect(gate.requests).toHaveLength(1);
    expect(journal.entries.every((entry) => !entry.id.includes('/g'))).toBe(true);
  });

  it('GATERETRY1 guard: an unfinished predecessor without allowPending still refuses prior-run-ineligible', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps, journal } = makeDeps({ gate });
    await journal.appendJournalEntry({
      id: `attempt-1:accept:${HEAD_SHA}:0`,
      attemptId: 'attempt-1',
      workOrderId: ATTEMPT.workOrderId,
      action: 'accept',
      baseCommit: ATTEMPT.baseCommit,
      recordedAtIso: '2026-10-10T00:00:00.000Z',
      sessionId: ATTEMPT.sessionId,
      status: 'intent-recorded',
      detail: 'gate: 3 predicates for head ' + HEAD_SHA,
    });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);
    const refused = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(refused.verdict === 'unknown' ? refused.refused : null).toBe('prior-run-ineligible');
    expect(gate.requests).toHaveLength(0);
  });

  it('GATERETRY1: a replayed stored pass keeps the command coverage and exit code the receipts need', async () => {
    const withCoverage: readonly GatePredicateResult[] = [
      PASS_RESULTS[0]!,
      PASS_RESULTS[1]!,
      { ...PASS_RESULTS[2]!, coverage: { ran: true, unitKind: 'tests', units: 7 } },
    ];
    const gate = new FakeGatePredicatePort({ outcome: 'evaluated', results: withCoverage });
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    await useCase.evaluateAttemptGate(gateRequest());
    const replayed = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(replayed.verdict).toBe('passed');
    expect(replayed.verdict === 'passed' ? replayed.results : null).toEqual(withCoverage);
    expect(gate.requests).toHaveLength(1);
  });

  // H30: a first non-pass that is `unknown` and not congestion (a diff-check
  // I/O error, a no-exit-code timeout, an ssh failure) is transient
  // infrastructure. It must not seal the head: an explicit run n grants a re-run.
  const UNKNOWN_NOT_CONGESTED: EvaluateGatePredicatesResult = {
    outcome: 'evaluated',
    results: [
      PASS_RESULTS[0],
      { name: 'diff-check', kind: 'diff-check', verdict: 'unknown', exitCode: null, durationMs: 1, detail: 'I/O error' },
      {
        name: 'command 1: corepack yarn build',
        kind: 'command',
        verdict: 'skipped',
        exitCode: null,
        durationMs: 0,
        detail: 'skipped (diff-check)',
      },
    ],
  };

  it('re-runs the gate as run 1 after a stored non-congested UNKNOWN run 0 (H30)', async () => {
    const gate = new FakeGatePredicatePort(UNKNOWN_NOT_CONGESTED, [EVALUATED_ALL_PASS]);
    const { deps, journal } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const run0 = await useCase.evaluateAttemptGate(gateRequest());
    expect(run0.verdict).toBe('unknown');
    expect(run0.verdict === 'unknown' && run0.congested).toBeUndefined();

    const run1 = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(run1.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(2);
    expect(journal.entries.some((entry) => entry.id.includes('/g1'))).toBe(true);

    // The omitted run now reads the highest stored run: the retry's pass.
    const latest = await useCase.evaluateAttemptGate(gateRequest());
    expect(latest.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(2);
  });

  it('does not re-run after a FAILED run 0 and a FAILED run 1 on the same head (H30)', async () => {
    const failing: EvaluateGatePredicatesResult = {
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        { name: 'diff-check', kind: 'diff-check', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'bad diff' },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'skipped',
          exitCode: null,
          durationMs: 0,
          detail: 'skipped (diff-check)',
        },
      ],
    };
    const gate = new FakeGatePredicatePort(failing);
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    expect((await useCase.evaluateAttemptGate(gateRequest())).verdict).toBe('failed');
    // The one failed-run retry of GD1 runs; a further run is refused.
    expect((await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }))).verdict).toBe('failed');
    const refused = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(refused.verdict).toBe('unknown');
    expect(gate.requests).toHaveLength(2);
  });

  it('fail, then unknown, then fail on one head: no run is granted after the second failure (H30)', async () => {
    const failing: EvaluateGatePredicatesResult = {
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        { name: 'diff-check', kind: 'diff-check', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'bad diff' },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'skipped',
          exitCode: null,
          durationMs: 0,
          detail: 'skipped (diff-check)',
        },
      ],
    };
    // run 0 fails; run 1 is unknown; run 2 fails again.
    const gate = new FakeGatePredicatePort(failing, [UNKNOWN_NOT_CONGESTED, failing]);
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    expect((await useCase.evaluateAttemptGate(gateRequest())).verdict).toBe('failed');
    expect((await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }))).verdict).toBe('unknown');
    expect((await useCase.evaluateAttemptGate(gateRequest({ gateRun: 2 }))).verdict).toBe('failed');
    // Two failed runs now exist at this head: a third is refused, so unknowns in between
    // never extend the failed-run allowance beyond GD1's one retry.
    const refused = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 3 }));
    expect(refused.verdict).toBe('unknown');
    expect(gate.requests).toHaveLength(3);
  });

  it('respects the run cap on repeated unknown runs and refuses run 10 (H30)', async () => {
    const gate = new FakeGatePredicatePort(UNKNOWN_NOT_CONGESTED);
    const { deps } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    expect((await useCase.evaluateAttemptGate(gateRequest())).verdict).toBe('unknown');
    for (let run = 1; run <= 9; run += 1) {
      const verdict = await useCase.evaluateAttemptGate(gateRequest({ gateRun: run }));
      expect(verdict.verdict).toBe('unknown');
    }
    expect(gate.requests).toHaveLength(10);
    const beyond = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 10 }));
    expect(beyond).toEqual({ verdict: 'unknown', reason: 'Unknown: gate run 10 is out of range' });
    expect(gate.requests).toHaveLength(10);
  });

  // GD1: a stored FAILED run 0 grants its one retry run — the gate runs once
  // under /g1, and a second call with the same run reads the stored /g1
  // verdict instead of re-running the predicates.
  it('runs gate run 1 once after a stored FAILED run 0 and replays its stored verdict', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        {
          name: 'diff-check',
          kind: 'diff-check',
          verdict: 'fail',
          exitCode: 1,
          durationMs: 1,
          detail: 'bad diff',
        },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'skipped',
          exitCode: null,
          durationMs: 0,
          detail: 'skipped (diff-check)',
        },
      ],
    });
    const { deps, journal } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const run0 = await useCase.evaluateAttemptGate(gateRequest());
    expect(run0.verdict).toBe('failed');

    const retry = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(retry.verdict).toBe('failed');
    expect(gate.requests).toHaveLength(2);
    expect(journal.entries.some((entry) => entry.id.includes('/g1'))).toBe(true);

    const replay = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(replay).toEqual(retry);
    expect(gate.requests).toHaveLength(2);

    // GD1 round 2: the failed retry does not authorize a further run — a
    // failed prior run grants only the one retry (run 1), so gateRun 2 is
    // refused without running anything.
    const refused2 = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(refused2).toEqual({
      verdict: 'unknown',
      reason:
        'Unknown: gate run 2 requires a stored congested, unknown or failed gate run 1 for head ' + HEAD_SHA,
      refused: 'failures-exhausted',
    });
    expect(gate.requests).toHaveLength(2);
    expect(journal.entries.some((entry) => entry.id.includes('/g2'))).toBe(false);
  });

  it('accepts retry 2 after a congested run 0 and a failed run 1, and replays it idempotently', async () => {
    const journal = new InMemoryJournal();
    const congested = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const failing = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        { name: 'diff-check', kind: 'diff-check', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'bad diff' },
        PASS_RESULTS[2],
      ],
    });
    const passing = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const run0 = await new RequestAttemptAcceptanceUseCase(makeDeps({ gate: congested, journal }).deps)
      .evaluateAttemptGate(gateRequest());
    expect(run0).toMatchObject({ verdict: 'unknown', congested: true });
    const run1 = await new RequestAttemptAcceptanceUseCase(makeDeps({ gate: failing, journal }).deps)
      .evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(run1.verdict).toBe('failed');
    const useCase2 = new RequestAttemptAcceptanceUseCase(makeDeps({ gate: passing, journal }).deps);
    const run2 = await useCase2.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(run2.verdict).toBe('passed');
    expect(passing.requests).toHaveLength(1);
    const replay = await useCase2.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(replay).toEqual(run2);
    expect(passing.requests).toHaveLength(1);
  });

  it('refuses retry 2 after a failed run 0 and a failed run 1 (only one gate-failed retry)', async () => {
    const journal = new InMemoryJournal();
    const failing = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        { name: 'diff-check', kind: 'diff-check', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'bad diff' },
        PASS_RESULTS[2],
      ],
    });
    const useCase = new RequestAttemptAcceptanceUseCase(makeDeps({ gate: failing, journal }).deps);
    expect((await useCase.evaluateAttemptGate(gateRequest())).verdict).toBe('failed');
    expect((await useCase.evaluateAttemptGate(gateRequest({ gateRun: 1 }))).verdict).toBe('failed');
    const refused = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(refused.verdict).toBe('unknown');
    expect(failing.requests).toHaveLength(2);
    expect(journal.entries.some((entry) => entry.id.includes('/g2'))).toBe(false);
  });

  it('refuses gate run 2 after a stored CONGESTED run 0 because run 1 is not stored', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const { deps, journal } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const run0 = await useCase.evaluateAttemptGate(gateRequest());
    expect(run0).toMatchObject({ verdict: 'unknown', congested: true });

    // GC2: run 2 is requested but only run 0 is stored, so the granted run is
    // stored + 1 = run 1 (a congested run 0 grants it); run 2 never journals.
    const granted = await useCase.evaluateAttemptGate(gateRequest({ gateRun: 2 }));
    expect(granted).toMatchObject({ verdict: 'unknown', congested: true });
    expect(gate.requests).toHaveLength(2);
    expect(journal.entries.some((entry) => entry.id.includes('/g1'))).toBe(true);
    expect(journal.entries.every((entry) => !entry.id.includes('/g2'))).toBe(true);
  });

  it('returns the highest stored run outcome across several retries when gateRun is omitted', async () => {
    const journal = new InMemoryJournal();
    const congestedGate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        PASS_RESULTS[1],
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'unknown',
          exitCode: 75,
          durationMs: 1,
          detail: 'gate slot wait limit reached',
          cause: 'gate-slot-wait-limit',
        },
      ],
    });
    const congested = new RequestAttemptAcceptanceUseCase(makeDeps({ gate: congestedGate, journal }).deps);
    const run0 = await congested.evaluateAttemptGate(gateRequest());
    expect(run0).toMatchObject({ verdict: 'unknown', congested: true });

    const failedGate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        {
          name: 'diff-check',
          kind: 'diff-check',
          verdict: 'fail',
          exitCode: 1,
          durationMs: 1,
          detail: 'bad diff',
        },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'skipped',
          exitCode: null,
          durationMs: 0,
          detail: 'skipped (diff-check)',
        },
      ],
    });
    const failedRun = new RequestAttemptAcceptanceUseCase(makeDeps({ gate: failedGate, journal }).deps);
    const run1 = await failedRun.evaluateAttemptGate(gateRequest({ gateRun: 1 }));
    expect(run1.verdict).toBe('failed');

    // Run 1 is stored last: the omitted run reads its failed outcome, never
    // run 0's congestion.
    const latest = await failedRun.evaluateAttemptGate(gateRequest());
    expect(latest.verdict).toBe('failed');
    expect(latest.verdict === 'failed' && latest.reason).toBe(
      'Gate predicate diff-check fail with exit code 1: bad diff',
    );
    expect(journal.entries.some((entry) => entry.id.endsWith('/g1:0'))).toBe(true);
  });

  it('round-trips cause through a stored predicate entry and leaves old entries unchanged', () => {
    const congestedEntry: ActionJournalEntryRecord = {
      id: `attempt-1:accept:${HEAD_SHA}:3`,
      attemptId: 'attempt-1',
      workOrderId: 'wo-1',
      action: 'accept',
      baseCommit: BASE_COMMIT,
      recordedAtIso: FIXED_NOW,
      sessionId: 'session-1',
      status: 'ambiguous',
      detail: JSON.stringify({
        predicate: 'command 1: corepack yarn build',
        kind: 'command',
        verdict: 'unknown',
        exitCode: 75,
        durationMs: 1,
        detail: 'gate slot wait limit reached',
        cause: 'gate-slot-wait-limit',
      }),
    };
    expect(parseStoredPredicateResult(congestedEntry)).toMatchObject({
      name: 'command 1: corepack yarn build',
      kind: 'command',
      verdict: 'unknown',
      exitCode: 75,
      cause: 'gate-slot-wait-limit',
    });

    const oldEntry: ActionJournalEntryRecord = {
      ...congestedEntry,
      detail: JSON.stringify({
        predicate: 'command 1: corepack yarn build',
        kind: 'command',
        verdict: 'unknown',
        exitCode: null,
        durationMs: 1,
        detail: 'no exit code',
      }),
    };
    const parsed = parseStoredPredicateResult(oldEntry);
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('cause');
  });

  it('returns unknown and runs nothing for out-of-range gateRun values', async () => {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const { deps, journal } = makeDeps({ gate });
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    for (const gateRun of [0, 10, 1.5]) {
      const result = await useCase.evaluateAttemptGate(gateRequest({ gateRun }));
      expect(result.verdict).toBe('unknown');
      expect(result.verdict === 'unknown' && result.congested).toBeUndefined();
    }
    expect(gate.requests).toHaveLength(0);
    expect(journal.entries).toHaveLength(0);
  });

  it('decides by the first non-pass in declared order, not by a later result (KS3)', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        {
          name: 'diff-check',
          kind: 'diff-check',
          verdict: 'unknown',
          exitCode: null,
          durationMs: 1,
          detail: 'diff check error: unsupported-path-characters',
        },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'fail',
          exitCode: 1,
          durationMs: 1,
          detail: 'exit 1',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const result = await new RequestAttemptAcceptanceUseCase(deps).evaluateAttemptGate(gateRequest());
    expect(result).toEqual({
      verdict: 'unknown',
      reason: 'Gate predicate diff-check unknown: diff check error: unsupported-path-characters',
    });
  });

  it('a skipped result never hides the real non-pass beside it (KS3)', async () => {
    const gate = new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        PASS_RESULTS[0],
        {
          name: 'diff-check',
          kind: 'diff-check',
          verdict: 'skipped',
          exitCode: null,
          durationMs: 0,
          detail: 'skipped (commit)',
        },
        {
          name: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'fail',
          exitCode: 2,
          durationMs: 1,
          detail: 'exit 2',
        },
      ],
    });
    const { deps } = makeDeps({ gate });
    const result = await new RequestAttemptAcceptanceUseCase(deps).evaluateAttemptGate(gateRequest());
    expect(result.verdict).toBe('failed');
  });
});

describe('evaluateAttemptGate owned paths and expected artifacts (OWN1b)', () => {
  function manifestWith(extra: Record<string, unknown>): string {
    return JSON.stringify(
      { baseCommit: BASE_COMMIT, allowedPathPrefixes: ['src'], acceptanceSpec: SPEC, ...extra },
      null,
      2,
    );
  }

  function gateFor(manifest: string) {
    const gate = new FakeGatePredicatePort(EVALUATED_ALL_PASS);
    const artifact = new FakeArtifactPort();
    artifact.manifest = manifest;
    const attempt = makeAttempt({
      briefPackagePath: '.lane/brief.md',
      briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + manifest),
    });
    const { deps } = makeDeps({ gate, artifact, attempt });
    return { gate, useCase: new RequestAttemptAcceptanceUseCase(deps) };
  }

  it('forwards ownedPaths and expectedArtifacts to the gate port when the manifest declares them, and omits them when it does not', async () => {
    const declared = gateFor(manifestWith({ ownedPaths: ['src'], expectedArtifacts: ['src/out.ts'] }));
    expect((await declared.useCase.evaluateAttemptGate(gateRequest())).verdict).toBe('passed');
    expect(declared.gate.requests[0]).toMatchObject({
      ownedPaths: ['src'],
      expectedArtifacts: ['src/out.ts'],
    });

    const absent = gateFor(MANIFEST);
    expect((await absent.useCase.evaluateAttemptGate(gateRequest())).verdict).toBe('passed');
    expect(absent.gate.requests[0]).not.toHaveProperty('ownedPaths');
    expect(absent.gate.requests[0]).not.toHaveProperty('expectedArtifacts');
  });

  it('returns unknown without calling the gate port when manifest ownedPaths is empty or malformed', async () => {
    const malformed: readonly unknown[] = [
      [],
      null,
      'src',
      { 0: 'src' },
      ['src', 7],
      [''],
      ['constructor'],
      Array.from({ length: 4097 }, () => 'src'),
    ];

    for (const value of malformed) {
      const { gate, useCase } = gateFor(manifestWith({ ownedPaths: value }));
      const result = await useCase.evaluateAttemptGate(gateRequest());
      expect(result.verdict, JSON.stringify(value).slice(0, 40)).toBe('unknown');
      expect(result.verdict === 'unknown' && result.reason).toContain("'ownedPaths'");
      expect(gate.requests, JSON.stringify(value).slice(0, 40)).toHaveLength(0);
    }
  });

  it('returns unknown without calling the gate port when manifest expectedArtifacts is malformed', async () => {
    const malformed: readonly unknown[] = [
      null,
      'src/out.ts',
      { 0: 'src/out.ts' },
      [7],
      [''],
      ['prototype'],
      Array.from({ length: 4097 }, () => 'src/out.ts'),
    ];

    for (const value of malformed) {
      const { gate, useCase } = gateFor(manifestWith({ ownedPaths: ['src'], expectedArtifacts: value }));
      const result = await useCase.evaluateAttemptGate(gateRequest());
      expect(result.verdict, JSON.stringify(value).slice(0, 40)).toBe('unknown');
      expect(result.verdict === 'unknown' && result.reason).toContain("'expectedArtifacts'");
      expect(gate.requests, JSON.stringify(value).slice(0, 40)).toHaveLength(0);
    }
  });

  it('returns unknown without calling the gate port when a parsed manifest carries a sparse ownedPaths or expectedArtifacts array', async () => {
    const sparseOwned: unknown[] = ['src'];
    sparseOwned[2] = 'src';
    const sparseExpected: unknown[] = ['src/out.ts'];
    sparseExpected[2] = 'src/out.ts';
    const cases: readonly { field: string; extra: Record<string, unknown> }[] = [
      { field: 'ownedPaths', extra: { ownedPaths: sparseOwned } },
      { field: 'expectedArtifacts', extra: { ownedPaths: ['src'], expectedArtifacts: sparseExpected } },
    ];
    const text = manifestWith({ ownedPaths: ['src'] });
    const originalParse = JSON.parse;

    for (const { field, extra } of cases) {
      const parsed = { baseCommit: BASE_COMMIT, allowedPathPrefixes: ['src'], acceptanceSpec: SPEC, ...extra };
      const { gate, useCase } = gateFor(text);
      const spy = vi
        .spyOn(JSON, 'parse')
        .mockImplementation((input: string, reviver?: Parameters<typeof JSON.parse>[1]) =>
          input === text ? parsed : originalParse(input, reviver),
        );
      let result: Awaited<ReturnType<typeof useCase.evaluateAttemptGate>>;
      try {
        result = await useCase.evaluateAttemptGate(gateRequest());
      } finally {
        spy.mockRestore();
      }
      expect(result.verdict, field).toBe('unknown');
      expect(result.verdict === 'unknown' && result.reason).toContain(`'${field}'`);
      expect(gate.requests, field).toHaveLength(0);
    }
  });
});

describe('evaluateAttemptGate failingFiles journal (GT2a)', () => {
  const COMMAND_NAME = 'command 1: corepack yarn build';

  function gateWithFailingFiles(failingFiles: readonly string[]): FakeGatePredicatePort {
    return new FakeGatePredicatePort({
      outcome: 'evaluated',
      results: [
        ...PASS_RESULTS.slice(0, 2),
        {
          name: COMMAND_NAME,
          kind: 'command',
          verdict: 'fail',
          exitCode: 1,
          durationMs: 1,
          detail: 'exit 1',
          failingFile: failingFiles[0] ?? null,
          failingFiles,
        },
      ],
    });
  }

  function storedCommand(entries: readonly ActionJournalEntryRecord[]): GatePredicateResult | null | undefined {
    return entries.map((entry) => parseStoredPredicateResult(entry)).find((result) => result?.name === COMMAND_NAME);
  }

  it('round-trips every failing file through the journal write and parseStoredPredicateResult', async () => {
    const files = ['packages/work-execution/src/a.ts', 'packages/work-execution/src/b.ts'];
    const { deps, journal } = makeDeps({ gate: gateWithFailingFiles(files) });
    const result = await new RequestAttemptAcceptanceUseCase(deps).evaluateAttemptGate(gateRequest());
    expect(result.verdict).toBe('failed');

    const stored = storedCommand(journal.entries);
    expect(stored).toMatchObject({ verdict: 'fail', failingFile: files[0], failingFiles: files });
    expect(stored).not.toHaveProperty('failingFilesTruncated');
  });

  it('caps failingFiles at MAX_JOURNAL_FAILING_FILES with truncated flag and ignores malformed stored failingFiles', async () => {
    const many = Array.from({ length: MAX_JOURNAL_FAILING_FILES + 5 }, (_, index) => `packages/work-execution/src/f${index}.ts`);
    const { deps, journal } = makeDeps({ gate: gateWithFailingFiles(many) });
    await new RequestAttemptAcceptanceUseCase(deps).evaluateAttemptGate(gateRequest());

    const entry = journal.entries.find((candidate) => parseStoredPredicateResult(candidate)?.name === COMMAND_NAME);
    expect(entry).toBeDefined();
    const detail = JSON.parse(entry?.detail as string) as Record<string, unknown>;
    expect(detail.failingFiles).toEqual(many.slice(0, MAX_JOURNAL_FAILING_FILES));
    expect(detail.truncated).toBe(true);
    expect(storedCommand(journal.entries)).toMatchObject({
      failingFiles: many.slice(0, MAX_JOURNAL_FAILING_FILES),
      failingFilesTruncated: true,
    });

    const base = { predicate: COMMAND_NAME, kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'exit 1' };
    const withFiles = (failingFiles: unknown) =>
      ({ ...entry, detail: JSON.stringify({ ...base, failingFiles }) }) as ActionJournalEntryRecord;

    const nonArray = parseStoredPredicateResult(withFiles('packages/work-execution/src/a.ts'));
    expect(nonArray).not.toBeNull();
    expect(nonArray).not.toHaveProperty('failingFiles');
    expect(nonArray).not.toHaveProperty('failingFilesTruncated');

    const mixed = parseStoredPredicateResult(
      withFiles([
        '/home/someone/abs.ts',
        42,
        'packages/work-execution/src/ok.ts',
        'packages/work-execution/src/ok.ts',
        '../../escape.ts',
      ]),
    );
    expect(mixed).toMatchObject({ failingFiles: ['packages/work-execution/src/ok.ts'] });
    expect(mixed).not.toHaveProperty('failingFilesTruncated');
  });
});

describe('evaluateAttemptGate output-tail archiving (GD2)', () => {
  const FAIL_WITH_TAIL: readonly GatePredicateResult[] = [
    ...PASS_RESULTS.slice(0, 2),
    {
      name: 'command 1: corepack yarn build',
      kind: 'command',
      verdict: 'fail',
      exitCode: 1,
      durationMs: 1,
      detail: 'exit 1',
      outputTail: 'error: build failed',
    },
  ];

  class FakeArchive {
    readonly archived: { artifactId: string; content: string; candidateHeadSha: string }[] = [];
    constructor(
      private readonly behaviour: 'ok' | 'throw' | 'malformed' = 'ok',
      private readonly store: Map<string, string> = new Map(),
    ) {}

    async archiveEvidence(request: { artifactId: string; candidateHeadSha: string; content: string }) {
      this.archived.push({ ...request });
      if (this.behaviour === 'throw') {
        throw new Error('archive unavailable');
      }
      if (this.behaviour === 'malformed') {
        return { evidenceRef: 'not-an-evidence-ref', digest: '0'.repeat(64) };
      }
      const ref = `evidence://${request.artifactId}@${'a'.repeat(64)}`;
      this.store.set(ref, request.content);
      return { evidenceRef: ref, digest: 'a'.repeat(64) };
    }

    async readArchivedEvidence(evidenceRef: string): Promise<string | null> {
      return this.store.get(evidenceRef) ?? null;
    }
  }

  function failingGate(): FakeGatePredicatePort {
    return new FakeGatePredicatePort({ outcome: 'evaluated', results: FAIL_WITH_TAIL });
  }

  it('archives a failing command tail and journals only the evidence reference', async () => {
    const archive = new FakeArchive();
    const { deps, journal } = makeDeps({ gate: failingGate() });
    (deps as { evidenceArchive?: unknown }).evidenceArchive = archive;
    const useCase = new RequestAttemptAcceptanceUseCase(deps);

    const result = await useCase.evaluateAttemptGate(gateRequest());
    expect(result.verdict).toBe('failed');
    expect(archive.archived).toHaveLength(1);
    expect(archive.archived[0]).toMatchObject({
      artifactId: `attempt-1:accept:${HEAD_SHA}:3:output-tail`,
      candidateHeadSha: HEAD_SHA,
      content: 'error: build failed',
    });
    const details = journal.entries.map((entry) => entry.detail);
    const withRef = details.filter((detail) => typeof detail === 'string' && detail.includes('outputEvidenceRef'));
    expect(withRef).toHaveLength(1);
    expect(withRef[0]).toContain('evidence://');
    expect(withRef[0]).not.toContain('build failed');
    const stored = parseStoredPredicateResult(journal.entries[3]);
    expect(stored?.outputEvidenceRef).toMatch(/^evidence:\/\//);
  });

  it('journals without a reference when no archive is wired', async () => {
    const { journal } = makeDeps({ gate: failingGate() });
    const useCase = new RequestAttemptAcceptanceUseCase(makeDeps({ gate: failingGate() }).deps);
    const result = await useCase.evaluateAttemptGate(gateRequest());
    expect(result.verdict).toBe('failed');
    for (const entry of journal.entries) {
      expect(typeof entry.detail !== 'string' || !entry.detail.includes('outputEvidenceRef')).toBe(true);
    }
  });

  it('still journals the failure when the archive throws or returns malformed data', async () => {
    for (const behaviour of ['throw', 'malformed'] as const) {
      const archive = new FakeArchive(behaviour);
      const { deps, journal } = makeDeps({ gate: failingGate() });
      (deps as { evidenceArchive?: unknown }).evidenceArchive = archive;
      const result = await new RequestAttemptAcceptanceUseCase(deps).evaluateAttemptGate(gateRequest());
      expect(result.verdict).toBe('failed');
      for (const entry of journal.entries) {
        expect(typeof entry.detail !== 'string' || !entry.detail.includes('outputEvidenceRef')).toBe(true);
      }
    }
  });

  it('keeps existing journalled entries identical when they carry no outputEvidenceRef', () => {
    const entryWith = (outputEvidenceRef?: string) =>
      ({
        id: 'x',
        attemptId: 'attempt-1',
        workOrderId: 'wo-1',
        action: 'accept',
        baseCommit: BASE_COMMIT,
        recordedAtIso: FIXED_NOW,
        sessionId: null,
        status: 'refused',
        detail: JSON.stringify({
          predicate: 'command 1: corepack yarn build',
          kind: 'command',
          verdict: 'fail',
          exitCode: 1,
          durationMs: 1,
          detail: 'exit 1',
          ...(outputEvidenceRef === undefined ? {} : { outputEvidenceRef }),
        }),
      }) as Parameters<typeof parseStoredPredicateResult>[0];
    const withoutRef = parseStoredPredicateResult(entryWith());
    expect(withoutRef).not.toHaveProperty('outputEvidenceRef');
    expect(parseStoredPredicateResult(entryWith('garbage'))).not.toHaveProperty('outputEvidenceRef');
    expect(parseStoredPredicateResult(entryWith(`evidence://${'x'.repeat(600)}`))).not.toHaveProperty(
      'outputEvidenceRef',
    );
    expect(parseStoredPredicateResult(entryWith('evidence://dir/file@' + 'a'.repeat(64)))).toEqual(
      expect.objectContaining({ outputEvidenceRef: 'evidence://dir/file@' + 'a'.repeat(64) }),
    );
  });

  it('returns null for a null, undefined, non-object or throwing-detail record instead of throwing', () => {
    // A stored journal row is untrusted input: a missing record and a record
    // whose `detail` accessor throws are both ignored as null (O(1) guards;
    // the JSON parse stays bounded by the stored detail's length).
    expect(parseStoredPredicateResult(null as unknown as ActionJournalEntryRecord)).toBeNull();
    expect(parseStoredPredicateResult(undefined as unknown as ActionJournalEntryRecord)).toBeNull();
    expect(parseStoredPredicateResult(42 as unknown as ActionJournalEntryRecord)).toBeNull();
    expect(parseStoredPredicateResult([1, 2, 3] as unknown as ActionJournalEntryRecord)).toBeNull();
    const throwingDetail = {
      get detail(): string {
        throw new Error('hostile detail getter must be ignored, never thrown');
      },
    };
    expect(parseStoredPredicateResult(throwingDetail as unknown as ActionJournalEntryRecord)).toBeNull();
  });
});
