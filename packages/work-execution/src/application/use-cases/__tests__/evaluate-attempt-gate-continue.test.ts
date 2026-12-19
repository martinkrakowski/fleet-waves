// GRF1: a re-poll of a gate run that is still in flight continues that run instead of
// asking for the next run and refusing itself.

import { describe, expect, it } from 'vitest';

import { RequestAttemptAcceptanceUseCase } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import type { RequestAttemptAcceptanceDependencies } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { gateDetailCode } from '../advance-lane-run/collect-gate.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
  GateJobRecord,
  GatePredicatePort,
  GatePredicateResult,
} from '../../ports/out/GatePredicatePort.out-port.js';
import type { ActionJournalEntryRecord, AttemptRecord } from '../../../domain/execution-records.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const BASE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const NOW = '2026-12-01T08:00:00.000Z';
const PROSE = '# Brief\n';
const SPEC = { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] };
const MANIFEST = JSON.stringify({ baseCommit: BASE, allowedPathPrefixes: ['src'], ownedPaths: ['src'], acceptanceSpec: SPEC }, null, 2);

const ATTEMPT: AttemptRecord = {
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
  briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
  briefPackagePath: '.lane/brief.md',
  sessionId: 'session-1',
  completionReceipt: null,
  artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
  runner: { kind: 'opencode', remotePort: 4166, host: null, agent: null, model: 'm', variant: null },
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

class Attempts implements AttemptRepositoryPort {
  private readonly attempt: AttemptRecord;
  constructor(head: string) {
    this.attempt = { ...ATTEMPT, artifacts: { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'present' } };
  }
  async saveAttempt(): Promise<void> {}
  async findAttemptById(id: string): Promise<AttemptRecord | null> {
    return id === ATTEMPT.id ? this.attempt : null;
  }
  async listAttemptsByWorkOrder(): Promise<readonly AttemptRecord[]> {
    return [this.attempt];
  }
  async listAllAttempts(): Promise<readonly AttemptRecord[]> {
    return [this.attempt];
  }
}

class Journal {
  readonly entries: ActionJournalEntryRecord[] = [];
  async appendJournalEntry(entry: ActionJournalEntryRecord): Promise<void> {
    if (this.entries.some((existing) => existing.id === entry.id)) {
      throw new Error('duplicate ' + entry.id);
    }
    this.entries.push(entry);
  }
  async listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]> {
    return this.entries.filter((entry) => entry.attemptId === attemptId);
  }
}

const PASS: readonly GatePredicateResult[] = [
  { name: 'commit', kind: 'commit', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'ok' },
  { name: 'diff-check', kind: 'diff-check', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'clean' },
  { name: 'command 1: corepack yarn build', kind: 'command', verdict: 'pass', exitCode: 0, durationMs: 600000, detail: 'exit 0' },
];

const JOB: GateJobRecord = {
  jobRef: 'a'.repeat(24) + '-c0',
  host: 'sol',
  startedAtIso: NOW,
  deadlineIso: '2026-12-01T08:30:00.000Z',
  key: 'e'.repeat(64),
};

/** Answers pending a set number of times, then the evaluated results. */
class ScriptedGate implements GatePredicatePort {
  readonly requests: EvaluateGatePredicatesRequest[] = [];
  constructor(private pendingAnswers: number) {}
  async evaluateGatePredicates(request: EvaluateGatePredicatesRequest): Promise<EvaluateGatePredicatesResult> {
    this.requests.push(request);
    if (this.pendingAnswers > 0 && request.jobKey !== undefined) {
      this.pendingAnswers -= 1;
      return { outcome: 'pending', jobs: [JOB] };
    }
    return { outcome: 'evaluated', results: PASS };
  }
}

function useCaseOver(journal: Journal, gate: GatePredicatePort, head: string = HEAD): RequestAttemptAcceptanceUseCase {
  const deps: RequestAttemptAcceptanceDependencies = {
    attemptRepo: new Attempts(head),
    workOrderRepo: {
      async saveWorkOrder() {},
      async findWorkOrderById() {
        return null;
      },
      async listWorkOrdersByProject() {
        return [];
      },
    },
    acceptancePort: {
      async assessHeadAcceptance() {
        throw new Error('not used');
      },
      async assessHeadReceipts() {
        throw new Error('not used');
      },
    },
    artifactPort: {
      async readBriefFile() {
        return PROSE;
      },
      async readBriefManifest() {
        return MANIFEST;
      },
    },
    gatePredicates: gate,
    journal,
    now: () => NOW,
  } as unknown as RequestAttemptAcceptanceDependencies;
  return new RequestAttemptAcceptanceUseCase(deps);
}



const refusedOf = (result: object): unknown => (result as { refused?: unknown }).refused;
const HEAD2 = 'fedcba9876543210fedcba9876543210fedcba98';
const prefix = (head: string, run: number): string =>
  run === 0 ? `attempt-1:accept:${head}:` : `attempt-1:accept:${head}/g${run}:`;
const request = (head: string, gateRun: number) => ({
  attemptId: 'attempt-1',
  candidateHeadSha: head,
  gateRun,
  allowPending: true as const,
});

async function seedUnknownRun0(journal: Journal, head: string): Promise<void> {
  await journal.appendJournalEntry({
    id: prefix(head, 0) + '0',
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    action: 'accept',
    baseCommit: BASE,
    recordedAtIso: NOW,
    sessionId: 'session-1',
    status: 'intent-recorded',
    detail: 'gate: 3 predicates for head ' + head,
  });
  await journal.appendJournalEntry({
    id: prefix(head, 0) + '1',
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    action: 'accept',
    baseCommit: BASE,
    recordedAtIso: NOW,
    sessionId: 'session-1',
    status: 'ambiguous',
    detail: 'host unreachable',
  });
}

describe('GRF1: an in-flight gate run is continued, not refused', () => {
  it('a re-poll that asks for the next run while run 1 is in flight continues run 1', async () => {
    const journal = new Journal();
    await seedUnknownRun0(journal, HEAD);
    const gate = new ScriptedGate(1);
    const useCase = useCaseOver(journal, gate);

    expect((await useCase.evaluateAttemptGate(request(HEAD, 1))).verdict).toBe('pending');
    const second = await useCase.evaluateAttemptGate(request(HEAD, 2));

    expect(second.verdict).toBe('passed');
    expect(refusedOf(second)).toBeUndefined();
    expect(gate.requests).toHaveLength(2);
    expect(gate.requests[1]?.jobKey).toBe(gate.requests[0]?.jobKey);
    expect(gate.requests[1]?.knownJobs).toEqual([JOB]);
    // No run 2 was ever opened.
    expect(journal.entries.some((entry) => entry.id.startsWith(prefix(HEAD, 2)))).toBe(false);
  });

  it('a head that moved since the in-flight run started does not continue it', async () => {
    const journal = new Journal();
    await seedUnknownRun0(journal, HEAD);
    const first = new ScriptedGate(1);
    expect((await useCaseOver(journal, first, HEAD).evaluateAttemptGate(request(HEAD, 1))).verdict).toBe('pending');

    const moved = new ScriptedGate(1);
    const result = await useCaseOver(journal, moved, HEAD2).evaluateAttemptGate(request(HEAD2, 2));

    expect(result.verdict).toBe('pending');
    // A fresh run for the new head: never the old head's job key or jobs.
    expect(moved.requests[0]?.knownJobs).toEqual([]);
    expect(moved.requests[0]?.jobKey).not.toBe(first.requests[0]?.jobKey);
    expect(journal.entries.some((entry) => entry.id.startsWith(prefix(HEAD2, 0)))).toBe(true);
    expect(journal.entries.some((entry) => entry.id.startsWith(prefix(HEAD, 2)))).toBe(false);
  });

  it('a completed prior run still grants run + 1', async () => {
    const journal = new Journal();
    await seedUnknownRun0(journal, HEAD);
    const gate = new ScriptedGate(0);
    const result = await useCaseOver(journal, gate).evaluateAttemptGate(request(HEAD, 1));
    expect(result.verdict).toBe('passed');
    expect(journal.entries.some((entry) => entry.id.startsWith(prefix(HEAD, 1)))).toBe(true);
  });

  it('a caller that did not opt in still refuses the next run over an in-flight run', async () => {
    const journal = new Journal();
    await seedUnknownRun0(journal, HEAD);
    const useCase = useCaseOver(journal, new ScriptedGate(1));
    expect((await useCase.evaluateAttemptGate(request(HEAD, 1))).verdict).toBe('pending');
    const refused = await useCase.evaluateAttemptGate({ attemptId: 'attempt-1', candidateHeadSha: HEAD, gateRun: 2 });
    expect(refused.verdict).toBe('unknown');
  });

  it('stranded jobs of the continued run resolve as lost (unknown), never a hang or a pass', async () => {
    const journal = new Journal();
    await seedUnknownRun0(journal, HEAD);
    const lostResults: readonly GatePredicateResult[] = [
      PASS[0] as GatePredicateResult,
      PASS[1] as GatePredicateResult,
      { name: 'command 1: corepack yarn build', kind: 'command', verdict: 'unknown', exitCode: null, durationMs: 0, detail: 'gate job host unreachable past its deadline' },
    ];
    let polls = 0;
    const gate: GatePredicatePort = {
      async evaluateGatePredicates() {
        polls += 1;
        return polls === 1 ? { outcome: 'pending', jobs: [JOB] } : { outcome: 'evaluated', results: lostResults };
      },
    };
    const useCase = useCaseOver(journal, gate);
    expect((await useCase.evaluateAttemptGate(request(HEAD, 1))).verdict).toBe('pending');
    const resolved = await useCase.evaluateAttemptGate(request(HEAD, 2));
    expect(resolved.verdict).toBe('unknown');
    expect(refusedOf(resolved)).toBeUndefined();
  });
});

describe('GRF1: the unfinished-intent reason has its own code', () => {
  it('maps the unfinished-intent reason to gate-intent-unfinished, not unclassified', () => {
    const reason = `Unknown: gate evaluation for head ${HEAD} has an unfinished intent in the journal`;
    expect(gateDetailCode({ verdict: 'unknown', reason })).toBe('gate-intent-unfinished');
    expect(gateDetailCode({ verdict: 'unknown', reason: 'something else' })).toBe('gate-reason-unclassified');
  });
});
