// ASYNC-GATE: the gate's detached jobs through EvaluateAttemptGatePort. A pending
// answer journals the jobs and no result; a later call (even from a fresh use
// case over the same journal, as after a restart) polls the same jobs and
// journals the predicate results exactly once.

import { describe, expect, it } from 'vitest';

import { RequestAttemptAcceptanceUseCase } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import type { RequestAttemptAcceptanceDependencies } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { DuplicateJournalEntryError } from '../../ports/out/ExecutionJournalPort.out-port.js';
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
  async saveAttempt(): Promise<void> {}
  async findAttemptById(id: string): Promise<AttemptRecord | null> {
    return id === ATTEMPT.id ? ATTEMPT : null;
  }
  async listAttemptsByWorkOrder(): Promise<readonly AttemptRecord[]> {
    return [ATTEMPT];
  }
  async listAllAttempts(): Promise<readonly AttemptRecord[]> {
    return [ATTEMPT];
  }
}

class Journal {
  readonly entries: ActionJournalEntryRecord[] = [];
  /** When set, appends of gate job records (ids containing ':job:') fail with this error. */
  failJobAppendWith: Error | null = null;
  /** Called with the lock timeout each job append was given. */
  onJobAppend: ((lockTimeoutMs: number | undefined) => void) | null = null;
  /** When set, appends of failure-count entries (ids containing ':recfail:') fail with this error. */
  failRecfailAppendWith: Error | null = null;
  /** When set, listing fails with this error once a job append has been attempted in the pass. */
  failListWith: Error | null = null;
  private jobAppendAttempted = false;
  /** Lock timeouts given to the failure-count appends. */
  readonly recfailTimeouts: (number | undefined)[] = [];
  async appendJournalEntry(
    entry: ActionJournalEntryRecord,
    options?: { readonly lockTimeoutMs?: number },
  ): Promise<void> {
    if (entry.id.includes(':job:')) {
      this.jobAppendAttempted = true;
      this.onJobAppend?.(options?.lockTimeoutMs);
    }
    if (entry.id.includes(':recfail:')) {
      this.recfailTimeouts.push(options?.lockTimeoutMs);
      if (this.failRecfailAppendWith !== null) {
        throw this.failRecfailAppendWith;
      }
    }
    if (this.failJobAppendWith !== null && entry.id.includes(':job:')) {
      throw this.failJobAppendWith;
    }
    if (this.entries.some((existing) => existing.id === entry.id)) {
      throw new DuplicateJournalEntryError(entry.id);
    }
    this.entries.push(entry);
  }
  async listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]> {
    if (this.failListWith !== null && this.jobAppendAttempted) {
      throw this.failListWith;
    }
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

function useCaseOver(
  journal: Journal,
  gate: GatePredicatePort,
  extra: Partial<RequestAttemptAcceptanceDependencies> = {},
): RequestAttemptAcceptanceUseCase {
  const deps: RequestAttemptAcceptanceDependencies = {
    attemptRepo: new Attempts(),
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
    ...extra,
  } as unknown as RequestAttemptAcceptanceDependencies;
  return new RequestAttemptAcceptanceUseCase(deps);
}

const REQUEST = { attemptId: 'attempt-1', candidateHeadSha: HEAD, allowPending: true as const };
const reasonOf = (result: { readonly verdict: string; readonly reason?: string }): string => result.reason ?? '';
const isResult = (entry: ActionJournalEntryRecord): boolean => /:accept:[0-9a-f]+:[1-9]\d*$/.test(entry.id);

describe('evaluateAttemptGate with detached jobs (ASYNC-GATE)', () => {
  it('answers pending without a result, and journals the intent once and the job once', async () => {
    const journal = new Journal();
    const useCase = useCaseOver(journal, new ScriptedGate(2));

    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');

    expect(journal.entries.filter((entry) => entry.id.endsWith(':0') && !entry.id.includes(':progress:'))).toHaveLength(1);
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(1);
    expect(journal.entries.filter(isResult)).toHaveLength(0);
  });

  it('polls the journalled jobs on the next call and journals the results exactly once', async () => {
    const journal = new Journal();
    const gate = new ScriptedGate(1);
    const useCase = useCaseOver(journal, gate);

    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    const done = await useCase.evaluateAttemptGate(REQUEST);

    expect(done.verdict).toBe('passed');
    expect(gate.requests[1]?.knownJobs).toEqual([JOB]);
    expect(gate.requests[1]?.jobKey).toBe(gate.requests[0]?.jobKey);
    expect(journal.entries.filter(isResult)).toHaveLength(3);

    // A further call reads the stored outcome and starts nothing.
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('passed');
    expect(gate.requests).toHaveLength(2);
  });

  it('a restart mid-gate (fresh use case, same journal) yields one result and no second intent', async () => {
    const journal = new Journal();
    const before = useCaseOver(journal, new ScriptedGate(1));
    expect((await before.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');

    const afterGate = new ScriptedGate(0);
    const after = useCaseOver(journal, afterGate);
    expect((await after.evaluateAttemptGate(REQUEST)).verdict).toBe('passed');

    expect(afterGate.requests).toHaveLength(1);
    expect(journal.entries.filter((entry) => entry.id.endsWith(':0') && !entry.id.includes(':progress:'))).toHaveLength(1);
    expect(journal.entries.filter(isResult)).toHaveLength(3);
  });

  it('a restart between starting a job and journalling it continues under the same key (the start is idempotent; polling, not a resume of a finished run)', async () => {
    const journal = new Journal();
    await journal.appendJournalEntry({
      id: `attempt-1:accept:${HEAD}:0`,
      attemptId: 'attempt-1',
      workOrderId: 'wo-1',
      action: 'accept',
      baseCommit: BASE,
      recordedAtIso: NOW,
      sessionId: 'session-1',
      status: 'intent-recorded',
      detail: 'gate: 3 predicates for head ' + HEAD,
    });
    const gate = new ScriptedGate(0);
    const result = await useCaseOver(journal, gate).evaluateAttemptGate(REQUEST);
    expect(result.verdict).toBe('passed');
    expect(gate.requests).toHaveLength(1);
    expect(gate.requests[0]?.knownJobs).toEqual([]);
    expect(journal.entries.filter((entry) => entry.id.endsWith(':0') && !entry.id.includes(':progress:'))).toHaveLength(1);
    expect(journal.entries.filter(isResult)).toHaveLength(3);
  });

  it('a caller that did not opt in still reads an unfinished intent as unknown, as before', async () => {
    const journal = new Journal();
    await journal.appendJournalEntry({
      id: `attempt-1:accept:${HEAD}:0`,
      attemptId: 'attempt-1',
      workOrderId: 'wo-1',
      action: 'accept',
      baseCommit: BASE,
      recordedAtIso: NOW,
      sessionId: 'session-1',
      status: 'intent-recorded',
      detail: 'gate: 3 predicates for head ' + HEAD,
    });
    const gate = new ScriptedGate(0);
    const result = await useCaseOver(journal, gate).evaluateAttemptGate({ attemptId: 'attempt-1', candidateHeadSha: HEAD });
    expect(result.verdict).toBe('unknown');
    expect(gate.requests).toHaveLength(0);
  });

  it('a job record with a lone surrogate in its host fails closed to unknown instead of throwing (H30)', async () => {
    const journal = new Journal();
    const gate: GatePredicatePort = {
      async evaluateGatePredicates() {
        return { outcome: 'pending', jobs: [{ ...JOB, host: 'sol\uD800' }] };
      },
    };
    const result = await useCaseOver(journal, gate).evaluateAttemptGate(REQUEST);
    expect(result.verdict).toBe('unknown');
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(0);
  });

  it('a malformed job record is skipped: the gate continues with the well-formed jobs only', async () => {
    const journal = new Journal();
    const first = useCaseOver(journal, new ScriptedGate(1));
    expect((await first.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    const good = journal.entries.find((entry) => entry.id.includes(':job:'));
    expect(good).toBeDefined();
    for (const [n, detail] of ['{"jobRef":1}', 'only three fields', 'a b c d %E0%A4%A', '', 'a b c d e f'].entries()) {
      await journal.appendJournalEntry({ ...(good as ActionJournalEntryRecord), id: (good as ActionJournalEntryRecord).id + 'bad' + String(n), detail });
    }
    const gate = new ScriptedGate(0);
    expect((await useCaseOver(journal, gate).evaluateAttemptGate(REQUEST)).verdict).toBe('passed');
    expect(gate.requests[0]?.knownJobs).toEqual([JOB]);
  });

  it('journalled jobs accumulate: a job that finished while another is pending is still passed back as known', async () => {
    const journal = new Journal();
    const second: GateJobRecord = { ...JOB, jobRef: 'a'.repeat(24) + '-c1', key: 'd'.repeat(64) };
    const requests: EvaluateGatePredicatesRequest[] = [];
    const answers: EvaluateGatePredicatesResult[] = [
      { outcome: 'pending', jobs: [JOB] },
      // The first job has ended; only the second is still running, so only it is reported.
      { outcome: 'pending', jobs: [second] },
      { outcome: 'evaluated', results: PASS },
    ];
    const gate: GatePredicatePort = {
      async evaluateGatePredicates(request) {
        requests.push(request);
        return answers[requests.length - 1] as EvaluateGatePredicatesResult;
      },
    };
    const useCase = useCaseOver(journal, gate);
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('passed');
    // The third call polls both: the ended job's authenticated result is read again from its directory, never re-run.
    expect(requests[2]?.knownJobs).toEqual([JOB, second]);
  });

  it('never opts a caller in that did not ask: no jobKey is sent and the gate runs to a decided verdict', async () => {
    const journal = new Journal();
    const gate = new ScriptedGate(5);
    const result = await useCaseOver(journal, gate).evaluateAttemptGate({ attemptId: 'attempt-1', candidateHeadSha: HEAD });
    expect(result.verdict).toBe('passed');
    expect(gate.requests[0]?.jobKey).toBeUndefined();
  });

  it('a non-duplicate failure appending a gate job record is not success: the gate stays pending, nothing throws, and the next pass journals it', async () => {
    const journal = new Journal();
    journal.failJobAppendWith = new Error('File lock timeout on journal.json.lock');
    const useCase = useCaseOver(journal, new ScriptedGate(2));

    const first = await useCase.evaluateAttemptGate(REQUEST);
    expect(first.verdict).toBe('pending');
    expect(reasonOf(first)).toContain('could not be written');
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(0);

    journal.failJobAppendWith = null;
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(1);
  });

  it('still swallows a duplicate-entry failure appending a gate job record (an earlier poll already journalled it)', async () => {
    const journal = new Journal();
    const useCase = useCaseOver(journal, new ScriptedGate(2));
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    journal.failJobAppendWith = new DuplicateJournalEntryError('already-there');

    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(1);
  });

  it('an ordinary Error whose message merely resembles a duplicate-entry error is not swallowed (matching is by type): later records are not appended', async () => {
    const jobs = ['1', '2', '3'].map((n) => ({ ...JOB, jobRef: n.repeat(24) + '-c' + n }));
    const gate: GatePredicatePort = {
      async evaluateGatePredicates() {
        return { outcome: 'pending', jobs };
      },
    };
    const journal = new Journal();
    journal.failJobAppendWith = new Error('Duplicate journal entry id: look-alike');
    let attempts = 0;
    journal.onJobAppend = () => {
      attempts += 1;
    };
    const useCase = useCaseOver(journal, gate);

    expect(reasonOf(await useCase.evaluateAttemptGate(REQUEST))).toContain('could not be written');
    expect(attempts).toBe(1);
  });

  it('bounds a batch of three job-record appends by one shared budget; a timeout leaves the gate pending, not thrown', async () => {
    const jobs = ['1', '2', '3'].map((n) => ({ ...JOB, jobRef: n.repeat(24) + '-c' + n }));
    const gate: GatePredicatePort = {
      async evaluateGatePredicates() {
        return { outcome: 'pending', jobs };
      },
    };
    let clockMs = 0;
    const journal = new Journal();
    const given: number[] = [];
    journal.onJobAppend = (lockTimeoutMs) => {
      expect(lockTimeoutMs).toBeDefined();
      given.push(lockTimeoutMs as number);
      // Simulated slow lock acquisition: the wait uses its whole allowance, then times out.
      clockMs += lockTimeoutMs as number;
      journal.failJobAppendWith = new Error('File lock timeout on journal.json.lock');
    };
    const useCase = useCaseOver(journal, gate, { nowMs: () => clockMs });

    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect(given).toEqual([120_000]);
    expect(clockMs).toBeLessThanOrEqual(120_000);
  });

  it('gives later appends only the remaining budget and stops once it is spent', async () => {
    const jobs = ['1', '2', '3'].map((n) => ({ ...JOB, jobRef: n.repeat(24) + '-c' + n }));
    const gate: GatePredicatePort = {
      async evaluateGatePredicates() {
        return { outcome: 'pending', jobs };
      },
    };
    let clockMs = 0;
    const journal = new Journal();
    const given: number[] = [];
    // Each append succeeds but takes 70 s of the budget.
    journal.onJobAppend = (lockTimeoutMs) => {
      given.push(lockTimeoutMs as number);
      clockMs += 70_000;
    };
    const useCase = useCaseOver(journal, gate, { nowMs: () => clockMs });

    const verdict = await useCase.evaluateAttemptGate(REQUEST);
    expect(verdict.verdict).toBe('pending');
    expect(reasonOf(verdict)).toContain('could not be written');
    expect(given).toEqual([120_000, 50_000]);
  });

  it('a clock stepping backward mid-batch never refreshes the budget: total wait stays within 120 s', async () => {
    const jobs = ['1', '2', '3'].map((n) => ({ ...JOB, jobRef: n.repeat(24) + '-c' + n }));
    const gate: GatePredicatePort = {
      async evaluateGatePredicates() {
        return { outcome: 'pending', jobs };
      },
    };
    let clockMs = 1_000_000;
    const journal = new Journal();
    const given: number[] = [];
    let waited = 0;
    journal.onJobAppend = (lockTimeoutMs) => {
      given.push(lockTimeoutMs as number);
      if (given.length === 1) {
        clockMs += 70_000;
        waited += 70_000;
      } else {
        // The wall clock jumps back an hour; the wait itself was 40 s.
        clockMs -= 3_600_000;
        waited += 40_000;
      }
    };
    const useCase = useCaseOver(journal, gate, { nowMs: () => clockMs });

    await useCase.evaluateAttemptGate(REQUEST);
    expect(given).toEqual([120_000, 50_000, 50_000]);
    expect(given[2]).toBeLessThanOrEqual(120_000 - 70_000);
    expect(waited).toBeLessThanOrEqual(150_000);
  });

  it('a slow gate preamble (longer than the append budget) does not count against it: a fast append still records and starts the job', async () => {
    let clockMs = 0;
    let started = 0;
    const gate: GatePredicatePort = {
      async evaluateGatePredicates(request) {
        clockMs += 300_000; // commit, diff and install work before any job starts
        await request.recordJob?.(JOB);
        started += 1;
        return { outcome: 'pending', jobs: [JOB] };
      },
    };
    const journal = new Journal();
    const useCase = useCaseOver(journal, gate, { nowMs: () => clockMs });

    const verdict = await useCase.evaluateAttemptGate(REQUEST);
    expect(verdict.verdict).toBe('pending');
    expect(reasonOf(verdict)).toContain('are running');
    expect(started).toBe(1);
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(1);
  });

  it('a pending answer caused by a failed job-record append says so, not that jobs are running', async () => {
    const gate: GatePredicatePort = {
      async evaluateGatePredicates(request) {
        try {
          await request.recordJob?.(JOB);
        } catch {
          return { outcome: 'pending', jobs: [] };
        }
        return { outcome: 'pending', jobs: [JOB] };
      },
    };
    const journal = new Journal();
    journal.failJobAppendWith = new Error('File lock timeout on journal.json.lock');
    const verdict = await useCaseOver(journal, gate).evaluateAttemptGate(REQUEST);
    expect(reasonOf(verdict)).toContain('could not be written');
    expect(reasonOf(verdict)).not.toContain('are running');
  });

  it('journals each job record before its job starts: when the append fails the job is never started and the gate stays pending', async () => {
    let started = 0;
    const gate: GatePredicatePort = {
      async evaluateGatePredicates(request) {
        try {
          await request.recordJob?.(JOB);
        } catch {
          return { outcome: 'pending', jobs: [] };
        }
        started += 1;
        return { outcome: 'pending', jobs: [JOB] };
      },
    };
    const journal = new Journal();
    journal.failJobAppendWith = new Error('File lock timeout on journal.json.lock');
    const useCase = useCaseOver(journal, gate);

    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect(started).toBe(0);

    journal.failJobAppendWith = null;
    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    expect(started).toBe(1);
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(1);
  });
});

describe('evaluateAttemptGate when gate job records cannot be journalled', () => {
  const PREFIX = 'attempt-1:accept:' + HEAD + ':';
  const alwaysPending: GatePredicatePort = {
    async evaluateGatePredicates() {
      return { outcome: 'pending', jobs: [JOB] };
    },
  };
  const unwritable = (): Journal => {
    const journal = new Journal();
    journal.failJobAppendWith = new Error('File lock timeout on journal.json.lock');
    return journal;
  };
  const failureIds = (journal: Journal): string[] =>
    journal.entries
      .filter((entry) => typeof entry.id === 'string' && entry.id.includes(':recfail:'))
      .map((entry) => entry.id.slice(PREFIX.length));
  const pass = (journal: Journal) => useCaseOver(journal, alwaysPending).evaluateAttemptGate(REQUEST);
  async function verdicts(journal: Journal, count: number): Promise<string[]> {
    const seen: string[] = [];
    for (let index = 0; index < count; index += 1) {
      seen.push((await pass(journal)).verdict);
    }
    return seen;
  }
  const FOUR_PENDING = ['pending', 'pending', 'pending', 'pending'];

  it('passes 1-4 return pending and append recfail entries, and pass 5 returns unknown with recordsUnwritable', async () => {
    const journal = unwritable();
    const useCase = useCaseOver(journal, alwaysPending);

    for (let index = 0; index < 4; index += 1) {
      const verdict = await useCase.evaluateAttemptGate(REQUEST);
      expect(verdict.verdict).toBe('pending');
      expect(reasonOf(verdict)).toContain('could not be written');
    }
    expect(failureIds(journal)).toEqual(['recfail:1:1', 'recfail:2:1', 'recfail:3:1', 'recfail:4:1']);
    expect(await useCase.evaluateAttemptGate(REQUEST)).toEqual({
      verdict: 'unknown',
      reason: 'Unknown: gate job records could not be journalled after repeated attempts; head ' + HEAD,
      recordsUnwritable: true,
    });
    expect(failureIds(journal)).toContain('recfail:5:1');
    expect(journal.recfailTimeouts).toEqual([2_000, 2_000, 2_000, 2_000, 2_000]);
    expect(journal.entries.find((entry) => entry.id.includes(':recfail:'))).toMatchObject({
      action: 'accept',
      status: 'ambiguous',
      detail: 'record-not-written',
    });
  });

  it('continues the count across fresh use cases over the same journal', async () => {
    expect(await verdicts(unwritable(), 5)).toEqual([...FOUR_PENDING, 'unknown']);
  });

  it('counts afresh after the limit answer', async () => {
    const journal = unwritable();
    await verdicts(journal, 5);

    expect(await verdicts(journal, 5)).toEqual([...FOUR_PENDING, 'unknown']);
    expect(failureIds(journal)).toContain('recfail:5:2');
  });

  it('answers unknown again at once when the limit entry could not be appended', async () => {
    const journal = unwritable();
    await verdicts(journal, 4);
    journal.failRecfailAppendWith = new Error('File lock timeout on journal.json.lock');
    expect((await pass(journal)).verdict).toBe('unknown');
    journal.failRecfailAppendWith = null;

    expect((await pass(journal)).verdict).toBe('unknown');
  });

  it('a journalled job record restarts the count and later entries take unused ordinals', async () => {
    const journal = unwritable();
    await verdicts(journal, 2);
    journal.failJobAppendWith = null;
    expect((await pass(journal)).verdict).toBe('pending');
    expect(journal.entries.filter((entry) => entry.id.includes(':job:'))).toHaveLength(1);
    journal.failJobAppendWith = new Error('File lock timeout on journal.json.lock');

    expect(await verdicts(journal, 5)).toEqual([...FOUR_PENDING, 'unknown']);
    expect(failureIds(journal)).toEqual([
      'recfail:1:1', 'recfail:2:1',
      'recfail:1:2', 'recfail:2:2', 'recfail:3:1', 'recfail:4:1', 'recfail:5:1',
    ]);
  });

  it('counts a record refused inside recordJob the same way', async () => {
    const gate: GatePredicatePort = {
      async evaluateGatePredicates(request) {
        try {
          await request.recordJob?.(JOB);
        } catch {
          return { outcome: 'pending', jobs: [] };
        }
        return { outcome: 'pending', jobs: [JOB] };
      },
    };
    const useCase = useCaseOver(unwritable(), gate);
    for (let index = 0; index < 4; index += 1) {
      expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('pending');
    }

    expect((await useCase.evaluateAttemptGate(REQUEST)).verdict).toBe('unknown');
  });

  it('counts a pass that spends the shared append budget the same way', async () => {
    const gate: GatePredicatePort = {
      async evaluateGatePredicates() {
        return { outcome: 'pending', jobs: [JOB, { ...JOB, jobRef: 'b'.repeat(24) + '-c1' }] };
      },
    };
    let clockMs = 0;
    const journal = new Journal();
    journal.onJobAppend = () => {
      clockMs += 120_000;
    };

    await useCaseOver(journal, gate, { nowMs: () => clockMs }).evaluateAttemptGate(REQUEST);

    expect(failureIds(journal)).toEqual(['recfail:1:1']);
  });

  it('a throwing listJournalEntriesForAttempt or failing recfail append still returns pending', async () => {
    const unlistable = unwritable();
    unlistable.failListWith = new Error('journal unreadable');
    expect((await pass(unlistable)).verdict).toBe('pending');

    const unappendable = unwritable();
    unappendable.failRecfailAppendWith = new Error('File lock timeout on journal.json.lock');
    expect(await verdicts(unappendable, 6)).toEqual(Array.from({ length: 6 }, () => 'pending'));
  });

  it('non-string entry ids in the journal are safely ignored without throwing', async () => {
    const journal = unwritable();
    for (const id of [null, undefined, 7]) {
      journal.entries.push({
        id: id as unknown as string,
        attemptId: 'attempt-1',
        workOrderId: 'wo-1',
        action: 'accept',
        baseCommit: BASE,
        recordedAtIso: NOW,
        sessionId: 'session-1',
        status: 'intent-recorded',
        detail: 'unrelated',
      });
    }

    expect(await verdicts(journal, 5)).toEqual([...FOUR_PENDING, 'unknown']);
  });

  it('a pending pass whose records are journalled appends no recfail entry', async () => {
    const journal = new Journal();
    await verdicts(journal, 6);

    expect(failureIds(journal)).toEqual([]);
  });
});
