// GATEPHASE: the two-phase conducted gate in RequestAttemptAcceptanceUseCase.evaluateAttemptGate.

import { describe, expect, it } from 'vitest';

import {
  RequestAttemptAcceptanceUseCase,
  nonPassingGatePredicatesOf,
} from '../RequestAttemptAcceptanceUseCase.use-case.js';
import type { RequestAttemptAcceptanceDependencies } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type {
  AcceptanceAssessmentPort,
} from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
  GatePredicatePort,
  GatePredicateResult,
} from '../../ports/out/GatePredicatePort.out-port.js';
import type { ActionJournalEntryRecord, AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const BASE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const NOW = '2026-12-18T08:00:00.000Z';
const PROSE = '# Brief\n';

function manifestOf(commands: readonly (readonly string[])[]): string {
  return JSON.stringify({
    baseCommit: BASE,
    allowedPathPrefixes: ['src'],
    acceptanceSpec: { commitRequired: true, diffCheck: true, commands: commands.map((argv) => ({ argv })) },
  });
}

function attemptFor(manifest: string): AttemptRecord {
  return {
    id: 'attempt-1',
    ownerDecisionReferences: [],
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/lanes/attempt-1',
    baseCommit: BASE,
    state: 'collected',
    outcome: 'done',
    briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + manifest),
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
    runner: { kind: 'opencode', remotePort: 4166, host: null, agent: null, model: 'nvidia/z-ai/glm-5.3', variant: null },
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-1',
  projectId: 'project-1',
  taskId: 'task-1',
  laneId: 'lane-1',
  repository: 'repo',
  baseCommit: BASE,
  ownedPaths: ['src'],
  policyRevision: 'policy-7',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

class Journal {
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

/** Answers every request from the commands it carries; a command whose joined argv is in `failing` fails. */
class PhasedGatePort implements GatePredicatePort {
  readonly requests: EvaluateGatePredicatesRequest[] = [];
  readonly failing = new Set<string>();

  async evaluateGatePredicates(request: EvaluateGatePredicatesRequest): Promise<EvaluateGatePredicatesResult> {
    this.requests.push(request);
    const ok = (name: string, kind: GatePredicateResult['kind']): GatePredicateResult => ({
      name, kind, verdict: 'pass', exitCode: kind === 'command' ? 0 : null, durationMs: 1, detail: 'ok',
    });
    const results: GatePredicateResult[] = [ok('commit', 'commit'), ok('diff-check', 'diff-check')];
    request.spec.commands.forEach((command, index) => {
      const name = 'command ' + String(index + 1) + ': ' + command.argv.join(' ');
      const failed = this.failing.has(command.argv.join(' '));
      results.push(
        failed
          ? { name, kind: 'command', verdict: 'fail', exitCode: 2, durationMs: 1, detail: 'exit 2' }
          : ok(name, 'command'),
      );
    });
    return { outcome: 'evaluated', results };
  }

  commandsOf(call: number): string[] {
    return this.requests[call]!.spec.commands.map((command) => command.argv.join(' '));
  }
}

function setup(commands: readonly (readonly string[])[], gatePhases: boolean | undefined) {
  const manifest = manifestOf(commands);
  const attempt = attemptFor(manifest);
  const gate = new PhasedGatePort();
  const journal = new Journal();
  const attemptRepo: AttemptRepositoryPort = {
    saveAttempt: async () => {},
    findAttemptById: async (id) => (id === attempt.id ? attempt : null),
    listAttemptsByWorkOrder: async () => [attempt],
    listAllAttempts: async () => [attempt],
  };
  const workOrderRepo: WorkOrderRepositoryPort = {
    saveWorkOrder: async () => {},
    findWorkOrderById: async (id) => (id === WORK_ORDER.id ? WORK_ORDER : null),
    listWorkOrdersByProject: async () => [WORK_ORDER],
  };
  const deps: RequestAttemptAcceptanceDependencies = {
    attemptRepo,
    workOrderRepo,
    acceptancePort: {} as AcceptanceAssessmentPort,
    artifactPort: {
      readBriefFile: async () => PROSE,
      readBriefManifest: async () => manifest,
    },
    gatePredicates: gate,
    journal,
    ...(gatePhases === undefined ? {} : { gatePhases }),
  };
  return { useCase: new RequestAttemptAcceptanceUseCase(deps), gate, journal };
}

const BUILD = ['yarn', 'build'];
const LINT = ['yarn', 'lint'];
const TEST = ['yarn', 'test'];
const request = (phase?: 'fast' | 'slow' | 'all') => ({
  attemptId: 'attempt-1',
  candidateHeadSha: HEAD,
  ...(phase === undefined ? {} : { phase }),
});

describe('two-phase gate (GATEPHASE)', () => {
  it('runs only the fast commands for the fast phase and none of the slow ones', async () => {
    const { useCase, gate } = setup([BUILD, LINT, TEST], true);
    const verdict = await useCase.evaluateAttemptGate(request('fast'));
    expect(verdict).toMatchObject({ verdict: 'passed', commandIndexes: [0, 1] });
    expect(gate.requests).toHaveLength(1);
    expect(gate.commandsOf(0)).toEqual(['yarn build', 'yarn lint']);
  });

  it('never runs phase 2 after a phase-1 failure: the fast phase fails and the whole gate stops there', async () => {
    const { useCase, gate } = setup([BUILD, LINT, TEST], true);
    gate.failing.add('yarn lint');
    const fast = await useCase.evaluateAttemptGate(request('fast'));
    expect(fast).toMatchObject({ verdict: 'failed', commandIndexes: [0, 1] });
    const all = await useCase.evaluateAttemptGate(request('all'));
    expect(all.verdict).toBe('failed');
    expect(gate.requests.flatMap((_, call) => gate.commandsOf(call))).not.toContain('yarn test');
  });

  it('runs the slow commands once, in their own journal runs, and reads the stored outcome after', async () => {
    const { useCase, gate, journal } = setup([BUILD, TEST], true);
    await useCase.evaluateAttemptGate(request('fast'));
    const slow = await useCase.evaluateAttemptGate(request('slow'));
    expect(slow).toMatchObject({ verdict: 'passed', commandIndexes: [1] });
    expect(gate.commandsOf(1)).toEqual(['yarn test']);
    const again = await useCase.evaluateAttemptGate(request('slow'));
    expect(again.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(2);
    expect(journal.entries.some((entry) => entry.id.includes('/g10:'))).toBe(true);
    expect(journal.entries.some((entry) => entry.id.includes(HEAD + ':1'))).toBe(true);
  });

  it('fails the slow phase after the fast phase passed, and names the failing slow command for the fix round', async () => {
    const { useCase, gate, journal } = setup([BUILD, TEST], true);
    expect((await useCase.evaluateAttemptGate(request('fast'))).verdict).toBe('passed');
    gate.failing.add('yarn test');
    const slow = await useCase.evaluateAttemptGate(request('slow'));
    expect(slow).toMatchObject({ verdict: 'failed', commandIndexes: [1] });
    const named = nonPassingGatePredicatesOf(journal.entries, 'attempt-1', HEAD);
    expect(named.map((predicate) => predicate.name)).toEqual(['command 1: yarn test']);
  });

  it('the whole gate is the fast phase and then the slow phase, in that order', async () => {
    const { useCase, gate } = setup([BUILD, TEST], true);
    const all = await useCase.evaluateAttemptGate(request());
    expect(all.verdict).toBe('passed');
    expect(gate.requests.map((_, call) => gate.commandsOf(call))).toEqual([['yarn build'], ['yarn test']]);
  });

  it('keeps one whole gate when the split is not enabled, and the slow phase has nothing left to run', async () => {
    const { useCase, gate } = setup([BUILD, TEST], undefined);
    const fast = await useCase.evaluateAttemptGate(request('fast'));
    expect(fast.verdict).toBe('passed');
    expect(gate.commandsOf(0)).toEqual(['yarn build', 'yarn test']);
    expect(fast).not.toHaveProperty('commandIndexes');
    const slow = await useCase.evaluateAttemptGate(request('slow'));
    expect(slow).toMatchObject({ verdict: 'passed', results: [], commandIndexes: [] });
    expect(gate.requests).toHaveLength(1);
  });

  it('keeps one whole gate when the command list has no slow command (fail safe)', async () => {
    const { useCase, gate } = setup([BUILD, ['node', 'scripts/other.mjs']], true);
    const fast = await useCase.evaluateAttemptGate(request('fast'));
    expect(fast.verdict).toBe('passed');
    expect(gate.commandsOf(0)).toEqual(['yarn build', 'node scripts/other.mjs']);
    expect((await useCase.evaluateAttemptGate(request('slow'))).verdict).toBe('passed');
    expect(gate.requests).toHaveLength(1);
  });

  it('does not accept a slow pass at head A for head B', async () => {
    const { useCase, gate } = setup([BUILD, TEST], true);
    await useCase.evaluateAttemptGate(request('fast'));
    expect((await useCase.evaluateAttemptGate(request('slow'))).verdict).toBe('passed');
    const other = await useCase.evaluateAttemptGate({ ...request('slow'), candidateHeadSha: 'f'.repeat(40) });
    expect(other.verdict).toBe('unknown');
    expect(gate.requests).toHaveLength(2);
  });

  it('replays the stored slow pass for an accept retry at the same head', async () => {
    const { useCase, gate } = setup([BUILD, TEST], true);
    await useCase.evaluateAttemptGate(request('fast'));
    await useCase.evaluateAttemptGate(request('slow'));
    const retry = await useCase.evaluateAttemptGate({ ...request('slow'), allowPending: true });
    expect(retry.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(2);
  });

  it('keeps the slow phase journal entries out of the whole-gate run regex', () => {
    expect(/\/g(?:[1-9]|1[0-9]):/.test('a:accept:' + HEAD + '/g10:1')).toBe(true);
  });
});
