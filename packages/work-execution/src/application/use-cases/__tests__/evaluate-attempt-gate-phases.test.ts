// GATEPHASE: the two-phase conducted gate in RequestAttemptAcceptanceUseCase.evaluateAttemptGate.

import { describe, expect, it } from 'vitest';

import {
  RequestAttemptAcceptanceUseCase,
  nonPassingGatePredicatesOf,
  parseStoredPredicateResult,
} from '../RequestAttemptAcceptanceUseCase.use-case.js';
import type { RequestAttemptAcceptanceDependencies } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type {
  AcceptanceAssessmentPort,
} from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type {
  CiSuiteResultsPort,
  ReadCiSuiteResultsRequest,
  ReadCiSuiteResultsResult,
} from '../../ports/out/CiSuiteResultsPort.out-port.js';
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

  unrepairable = false;

  async evaluateGatePredicates(request: EvaluateGatePredicatesRequest): Promise<EvaluateGatePredicatesResult> {
    this.requests.push(request);
    const ok = (name: string, kind: GatePredicateResult['kind']): GatePredicateResult => ({
      name, kind, verdict: 'pass', exitCode: kind === 'command' ? 0 : null, durationMs: 1, detail: 'ok',
    });
    const results: GatePredicateResult[] = [ok('commit', 'commit'), ok('diff-check', 'diff-check')];
    request.spec.commands.forEach((command, index) => {
      const name = 'command ' + String(index + 1) + ': ' + command.argv.join(' ');
      const failed = this.failing.has(command.argv.join(' '));
      if (this.unrepairable) {
        results.push({ name, kind: 'command', verdict: 'unknown', exitCode: 127, durationMs: 1, detail: 'x', cause: 'environment-not-installed' });
        return;
      }
      results.push(
        failed
          ? { name, kind: 'command', verdict: 'fail', exitCode: 2, durationMs: 1, detail: 'exit 2', outputTail: 'FAIL daemon.test.ts > starts', failingFiles: ['packages/other/src/daemon.test.ts'] }
          : ok(name, 'command'),
      );
    });
    return { outcome: 'evaluated', results };
  }

  commandsOf(call: number): string[] {
    return this.requests[call]!.spec.commands.map((command) => command.argv.join(' '));
  }
}

function setup(commands: readonly (readonly string[])[], gatePhases: boolean | undefined, extra: Partial<RequestAttemptAcceptanceDependencies> = {}) {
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
    ...extra,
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

  it.each([
    ['martinkrakowski/fleet-waves', true],
    ['martinkrakowski/other', undefined],
  ])('tells the gate whether %s is the platform repository', async (repository, expected) => {
    const { useCase, gate } = setup([BUILD], true, {
      workOrderRepo: {
        saveWorkOrder: async () => {},
        findWorkOrderById: async () => ({ ...WORK_ORDER, repository }),
        listWorkOrdersByProject: async () => [],
      },
    });
    await useCase.evaluateAttemptGate(request('fast'));
    expect(gate.requests[0]!.platformRepository).toBe(expected);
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

describe('slow phase retry (SLOWGATE)', () => {
  const TEST_BIN = ['yarn', 'test:bin'];
  const retryRequest = (gateRun: number) => ({ ...request('slow'), gateRun, allowPending: true as const });

  it('re-runs only the commands that did not pass, carries the passed ones, and keeps both runs recorded', async () => {
    const { useCase, gate, journal } = setup([BUILD, TEST, TEST_BIN], true);
    expect((await useCase.evaluateAttemptGate(request('fast'))).verdict).toBe('passed');
    gate.failing.add('yarn test');
    const first = await useCase.evaluateAttemptGate(request('slow'));
    expect(first).toMatchObject({ verdict: 'failed', commandIndexes: [1, 2] });
    expect(gate.commandsOf(1)).toEqual(['yarn test', 'yarn test:bin']);

    gate.failing.delete('yarn test');
    const retry = await useCase.evaluateAttemptGate(retryRequest(1));
    expect(retry).toMatchObject({ verdict: 'passed', commandIndexes: [1, 2] });
    expect(gate.commandsOf(2)).toEqual(['yarn test']);
    // The retry run holds every predicate under the phase's own names, and run 0 is untouched.
    const runOf = (run: number) => journal.entries.filter((entry) => entry.id.includes(`/g${run}:`) && /:\d+$/.test(entry.id));
    expect(runOf(11)).toHaveLength(5);
    expect(runOf(10)).toHaveLength(5);
    const names = ((retry as { results?: readonly { name: string }[] }).results ?? []).map((result) => result.name);
    expect(names).toEqual(['commit', 'diff-check', 'command 1: yarn test', 'command 2: yarn test:bin']);
  });

  it('gives no verdict in any run when the packages cannot be repaired, so that no fix round starts', async () => {
    const { useCase, gate } = setup([BUILD, TEST], true);
    await useCase.evaluateAttemptGate(request('fast'));
    gate.unrepairable = true;
    expect((await useCase.evaluateAttemptGate(request('slow'))).verdict).toBe('unknown');
    expect((await useCase.evaluateAttemptGate(retryRequest(1))).verdict).toBe('unknown');
    expect((await useCase.evaluateAttemptGate(retryRequest(2))).verdict).toBe('unknown');
    expect(gate.requests).toHaveLength(4);
  });

  it('never turns a second failure into a pass: the same command failing again stays failed, and no third run is granted', async () => {
    const { useCase, gate } = setup([BUILD, TEST, TEST_BIN], true);
    await useCase.evaluateAttemptGate(request('fast'));
    gate.failing.add('yarn test');
    await useCase.evaluateAttemptGate(request('slow'));
    const retry = await useCase.evaluateAttemptGate(retryRequest(1));
    expect(retry).toMatchObject({ verdict: 'failed' });
    expect(gate.commandsOf(2)).toEqual(['yarn test']);
    const third = await useCase.evaluateAttemptGate(retryRequest(2));
    expect(third.verdict).toBe('unknown');
    expect(gate.requests).toHaveLength(3);
  });

  it('names the failing command of the retry run for the fix round, with the carried pass left out', async () => {
    const { useCase, gate, journal } = setup([BUILD, TEST, TEST_BIN], true);
    await useCase.evaluateAttemptGate(request('fast'));
    gate.failing.add('yarn test');
    await useCase.evaluateAttemptGate(request('slow'));
    await useCase.evaluateAttemptGate(retryRequest(1));
    const named = nonPassingGatePredicatesOf(journal.entries, 'attempt-1', HEAD);
    expect(named.map((predicate) => predicate.name)).toEqual(['command 1: yarn test']);
  });

  it('runs the whole phase again when the run before it cannot be read back', async () => {
    const { useCase, gate, journal } = setup([BUILD, TEST, TEST_BIN], true);
    await useCase.evaluateAttemptGate(request('fast'));
    gate.failing.add('yarn test');
    await useCase.evaluateAttemptGate(request('slow'));
    const index = journal.entries.findIndex((entry) => entry.id.endsWith('/g10:3'));
    journal.entries[index] = { ...journal.entries[index]!, detail: 'not json' };
    gate.failing.delete('yarn test');
    await useCase.evaluateAttemptGate(retryRequest(1));
    expect(gate.commandsOf(2)).toEqual(['yarn test', 'yarn test:bin']);
  });

  it('hands the fix round the failing command, its exit code, its files and the archived tail after the retry fails again', async () => {
    const archived: string[] = [];
    const evidenceArchive = {
      archiveEvidence: async (request: { artifactId: string; content: string }) => {
        archived.push(request.content);
        return { evidenceRef: `evidence://tail-${String(archived.length)}` };
      },
      readArchivedEvidence: async () => null,
    } as unknown as RequestAttemptAcceptanceDependencies['evidenceArchive'];
    const { useCase, gate, journal } = setup([BUILD, TEST, TEST_BIN], true, { evidenceArchive });
    await useCase.evaluateAttemptGate(request('fast'));
    gate.failing.add('yarn test');
    await useCase.evaluateAttemptGate(request('slow'));
    expect(await useCase.evaluateAttemptGate(retryRequest(1))).toMatchObject({ verdict: 'failed' });
    const named = nonPassingGatePredicatesOf(journal.entries, 'attempt-1', HEAD);
    expect(named).toEqual([
      expect.objectContaining({
        name: 'command 1: yarn test',
        exitCode: 2,
        failingFiles: ['packages/other/src/daemon.test.ts'],
        outputEvidenceRef: 'evidence://tail-2',
      }),
    ]);
    expect(archived).toEqual(['FAIL daemon.test.ts > starts', 'FAIL daemon.test.ts > starts']);
  });
});

describe('slow suites taken from CI (slowInCi)', () => {
  const DUPLICATION = ['node', 'scripts/check-duplication.mjs'];
  const COMMANDS = [BUILD, DUPLICATION, TEST];
  const inCi = (phase: 'fast' | 'slow' | 'all', gateRun?: number) => ({
    ...request(phase), slowInCi: true as const, allowPending: true as const, ...(gateRun === undefined ? {} : { gateRun }),
  });
  function ciSetup(answers: ReadCiSuiteResultsResult[], clock: { now: string } = { now: NOW }) {
    const asked: ReadCiSuiteResultsRequest[] = [];
    const ciSuites: CiSuiteResultsPort = {
      readCiSuiteResults: async (asks) => {
        asked.push(asks);
        return answers.length > 1 ? answers.shift()! : answers[0]!;
      },
    };
    return { ...setup(COMMANDS, true, { ciSuites, now: () => clock.now }), asked };
  }
  const PASS: ReadCiSuiteResultsResult = { outcome: 'evaluated', results: [{ verdict: 'pass', detail: 'gate succeeded in CI run 7' }] };
  const PENDING: ReadCiSuiteResultsResult = { outcome: 'pending', reason: 'no gate run at this head' };

  it('keeps every command CI does not cover on the lane host and asks CI for the rest at the exact head', async () => {
    const { useCase, gate, asked } = ciSetup([PASS]);
    expect(await useCase.evaluateAttemptGate(inCi('fast'))).toMatchObject({ verdict: 'passed', commandIndexes: [0, 1] });
    expect(gate.commandsOf(0)).toEqual(['yarn build', 'node scripts/check-duplication.mjs']);
    const slow = await useCase.evaluateAttemptGate(inCi('slow'));
    expect(slow).toMatchObject({ verdict: 'passed', commandIndexes: [2] });
    expect(asked).toEqual([{ headSha: HEAD, suites: [TEST] }]);
    expect(gate.requests).toHaveLength(1);
  });

  it('never reads CI as a slow phase before the fast phase passed at the head', async () => {
    const { useCase, asked } = ciSetup([PASS]);
    expect((await useCase.evaluateAttemptGate(inCi('slow'))).verdict).toBe('unknown');
    expect(asked).toHaveLength(0);
  });

  it('a red CI suite is the same failing predicate a local failure stores', async () => {
    const { useCase, journal } = ciSetup([
      { outcome: 'evaluated', results: [{ verdict: 'fail', detail: 'failed in CI run 7: tests (cli)', outputTail: 'FAIL a', failingFiles: ['apps/cli/src/a.test.ts'] }] },
    ]);
    await useCase.evaluateAttemptGate(inCi('fast'));
    expect(await useCase.evaluateAttemptGate(inCi('slow'))).toMatchObject({ verdict: 'failed', commandIndexes: [2] });
    expect(nonPassingGatePredicatesOf(journal.entries, 'attempt-1', HEAD)).toMatchObject([
      { name: 'command 1: yarn test', verdict: 'fail', exitCode: 1, failingFiles: ['apps/cli/src/a.test.ts'] },
    ]);
  });

  it('a suite that does not apply holds nothing back and is stored as such, never as a pass', async () => {
    const detail = 'suites not applicable, documents only: skipped in CI run 7';
    const { useCase, journal, asked } = ciSetup([{ outcome: 'evaluated', results: [{ verdict: 'not-applicable', detail }] }]);
    await useCase.evaluateAttemptGate(inCi('fast'));
    const command = { name: 'command 1: yarn test', verdict: 'not-applicable', exitCode: null, detail };
    const first = await useCase.evaluateAttemptGate(inCi('slow'));
    expect(first).toMatchObject({ verdict: 'passed', commandIndexes: [2], results: [{ verdict: 'pass' }, { verdict: 'pass' }, command] });
    const stored = journal.entries.filter((entry) => parseStoredPredicateResult(entry)?.name === command.name);
    expect(stored).toMatchObject([{ status: 'completed' }]);
    expect(parseStoredPredicateResult(stored[0]!)).toMatchObject(command);
    // Read back from the journal, it is still the same answer.
    expect(await useCase.evaluateAttemptGate(inCi('slow'))).toMatchObject({ verdict: 'passed', results: [{}, {}, command] });
    expect(asked).toHaveLength(1);
  });

  it('waits for CI, then ends without a verdict at the time limit, and a retry waits afresh', async () => {
    const clock = { now: NOW };
    const { useCase } = ciSetup([PENDING], clock);
    await useCase.evaluateAttemptGate(inCi('fast'));
    expect((await useCase.evaluateAttemptGate(inCi('slow'))).verdict).toBe('pending');
    clock.now = '2026-12-18T08:44:59.000Z';
    expect((await useCase.evaluateAttemptGate(inCi('slow'))).verdict).toBe('pending');
    clock.now = '2026-12-18T08:45:00.000Z';
    expect((await useCase.evaluateAttemptGate(inCi('slow'))).verdict).toBe('unknown');
    expect((await useCase.evaluateAttemptGate(inCi('slow', 1))).verdict).toBe('pending');
  });

  it('is unknown, never a pass, when CI gives another number of results or is not wired', async () => {
    const short = ciSetup([{ outcome: 'evaluated', results: [] }]);
    await short.useCase.evaluateAttemptGate(inCi('fast'));
    expect((await short.useCase.evaluateAttemptGate(inCi('slow'))).verdict).toBe('unknown');
    const unwired = setup(COMMANDS, true);
    await unwired.useCase.evaluateAttemptGate(inCi('fast'));
    expect((await unwired.useCase.evaluateAttemptGate(inCi('slow'))).verdict).toBe('unknown');
  });
});
