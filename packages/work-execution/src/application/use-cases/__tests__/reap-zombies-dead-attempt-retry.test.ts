// RMD-27: the bounded retry of a dead-attempt reconcile after `ambiguous`
// results, against the real journal store: repeated `ambiguous` results are
// allowed under one reaper key, the retry budget is three results, and past
// it the repair writes nothing and waits for a person.
//
// An `active` answer is a clear one: the session still works, so it is
// journaled once as an ambiguous result with its own reason code, it does not
// spend the retry budget, and a retry appends nothing.
import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type {
  ExecutionRunnerPort,
  RunnerSessionRef,
  RunnerSessionStatus,
} from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerForAttemptPort } from '../../ports/out/RunnerForAttemptPort.out-port.js';
import type { ReconcileAttemptPort, ReconcileAttemptResult } from '../../ports/in/ReconcileAttemptPort.in-port.js';
import type { ReaperFindingRepositoryPort, ReaperFindingStoreRecord } from '../../ports/out/ReaperFindingRepositoryPort.out-port.js';
import { ReapZombiesUseCase, type ReaperAttentionPort } from '../ReapZombiesUseCase.use-case.js';
import type { ReapZombiesRequest, ReapZombiesResult } from '../../ports/in/ReapZombiesPort.in-port.js';
import { InMemoryReaperFindingRepositoryAdapter } from '../../../infrastructure/adapters/InMemoryReaperFindingRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { REAPER_FINDING_SCHEMA_VERSION } from '../../../domain/reaper-findings.js';

const NOW = '2026-11-06T12:00:00.000Z';
const BEFORE = '2026-11-06T11:00:00.000Z'; // one hour before NOW: not young
const WORKTREE = '/tmp/worktree-example-1';
const COMMIT = 'a'.repeat(40);
const PROJECT = 'proj-1';
const POLICY = { graceMinutes: 5, repairs: { 'dead-attempt': true } };

/** A ULID-shaped id (the O1b-1 pattern): first character 0-7, 26 Crockford characters. */
function ulid(n: number): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let id = '0';
  let value = 1_000_000 + n;
  for (let i = 0; i < 25; i += 1) {
    id += alphabet[value % 32];
    value = Math.floor(value / 32) + i * 7 + n;
  }
  return id;
}

let idCounter = 0;
function newId(): string {
  idCounter += 1;
  return ulid(idCounter);
}

function attemptFixture(id: string, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-a',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'running',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: `ses-${id}`,
    completionReceipt: null,
    artifacts: null,
    runner: null,
    createdAtIso: BEFORE,
    updatedAtIso: BEFORE,
    ...overrides,
  };
}

function receiptFor(attemptId: string): { attemptId: string; sessionId: string; endedAtIso: string; authoritative: boolean; exitStatus: number | null; stoppedByRequest: boolean } {
  return {
    attemptId,
    sessionId: `ses-${attemptId}`,
    endedAtIso: NOW,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
  };
}

/** The runner status that says the session is gone: reachable, worker not running. */
const SESSION_GONE: RunnerSessionStatus = {
  runnerReachable: 'reachable',
  workspacePreparation: 'prepared',
  workerCommand: 'ended',
  completionReceipt: null,
  artifactsCollected: false,
};

/** The runner status that says the session still works. */
const SESSION_ACTIVE: Omit<RunnerSessionStatus, 'settledStart'> = {
  runnerReachable: 'reachable',
  workspacePreparation: 'prepared',
  workerCommand: 'active',
  completionReceipt: null,
  artifactsCollected: false,
};

function makeRunner(): ExecutionRunnerPort {
  return {
    describeCapabilities: () => ({
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    }),
    startSession: () => Promise.reject(new Error('not used')),
    inspectSession: (_session: RunnerSessionRef) => Promise.resolve(SESSION_GONE),
    stopSession: () => Promise.reject(new Error('not used')),
    inspectWorktreeRun: () => Promise.resolve({ state: 'idle' }),
  };
}

function makeReconcile(script: ReconcileAttemptResult[] = []): ReconcileAttemptPort & { calls: string[] } {
  const calls: string[] = [];
  let index = 0;
  return {
    calls,
    reconcileAttempt: (request: { attemptId: string }) => {
      calls.push(request.attemptId);
      const next = script[index] ?? { outcome: 'ended', attempt: attemptFixture(request.attemptId), receipt: receiptFor(request.attemptId) };
      index += 1;
      return Promise.resolve(next);
    },
  };
}

/** A reconcile that always answers that the session is still working. */
function makeAlwaysActiveReconcile(): ReconcileAttemptPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    reconcileAttempt: (request: { attemptId: string }) => {
      calls.push(request.attemptId);
      return Promise.resolve({
        outcome: 'active',
        attempt: attemptFixture(request.attemptId),
        status: SESSION_ACTIVE,
      });
    },
  };
}

function makeAttemptRepo(attempts: readonly AttemptRecord[] = []): AttemptRepositoryPort & { findCalls: string[] } {
  const findCalls: string[] = [];
  const byId = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  return {
    findCalls,
    saveAttempt: () => Promise.resolve(),
    findAttemptById: (attemptId: string) => {
      findCalls.push(attemptId);
      return Promise.resolve(byId.get(attemptId) ?? null);
    },
    listAttemptsByWorkOrder: () => Promise.resolve([]),
    listAllAttempts: () => Promise.resolve(attempts),
  };
}

function makeAttention(): ReaperAttentionPort {
  return {
    listAttentionItems: () => Promise.resolve({ items: [] }),
    recordAttentionItem: () => Promise.resolve({ outcome: 'raised' }),
    clearAttentionItem: () => Promise.resolve({ outcome: 'cleared' }),
  };
}

const EXECUTION_JOURNAL: Pick<ExecutionJournalPort, 'listActiveReservations' | 'listJournalEntriesForAttempt'> = {
  listActiveReservations: () => Promise.resolve([]),
  listJournalEntriesForAttempt: () => Promise.resolve([]),
};

/** The reaper key of the fixture finding, computable from the seeded id. */
function keyOf(findingId: string): string {
  return `reaper/att-1/dead-attempt@${findingId}`;
}

interface Harness {
  store: InMemoryReaperFindingRepositoryAdapter;
  journal: LaneRunJournalAdapter;
  reconcile: ReconcileAttemptPort & { calls: string[] };
  attemptRepo: AttemptRepositoryPort & { findCalls?: string[] };
}

async function seedOpenFinding(store: ReaperFindingRepositoryPort): Promise<ReaperFindingStoreRecord> {
  const upsert = await store.upsertFinding(
    {
      schemaVersion: REAPER_FINDING_SCHEMA_VERSION,
      kind: 'dead-attempt',
      subject: 'att-1',
      action: 'wait',
      firstSightingIso: BEFORE,
      lastSightingIso: BEFORE,
      sightings: 1,
    },
    newId(),
  );
  if (upsert.outcome !== 'stored') {
    throw new Error('seed failed');
  }
  return upsert.record;
}

async function seedIntent(journal: LaneRunJournalPort, key: string, findingId: string): Promise<void> {
  const appended = await journal.append(intentEntry(key, findingId));
  if (appended.outcome !== 'appended') {
    throw new Error('intent seed failed');
  }
}

function intentEntry(key: string, findingId: string): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: newId(),
    kind: 'intent',
    key,
    runId: null,
    recordedAtIso: BEFORE,
    mode: null,
    expectedRevision: null,
    mintedId: findingId,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

async function seedAmbiguous(journal: LaneRunJournalPort, key: string, reasonCode: string | null = null): Promise<void> {
  const appended = await journal.append({
    version: 1,
    entryId: newId(),
    kind: 'result',
    key,
    runId: null,
    recordedAtIso: BEFORE,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: 'ambiguous',
    reasonCode,
    detail: null,
    grantId: null,
    state: null,
  });
  if (appended.outcome !== 'appended') {
    throw new Error('ambiguous seed failed');
  }
}

function build(harness: Harness): ReapZombiesUseCase {
  const runnerForAttempt: RunnerForAttemptPort = {
    runnerForAttempt: () => ({ ok: true, runner: makeRunner() }),
  };
  return new ReapZombiesUseCase({
    attemptRepo: harness.attemptRepo,
    executionJournal: EXECUTION_JOURNAL,
    runJournal: harness.journal,
    reconcile: harness.reconcile,
    runner: makeRunner(),
    runnerForAttempt,
    attention: makeAttention(),
    reaperFindings: harness.store,
    newId,
    computeDigest: (text: string) => {
      let digest = '';
      for (let i = 0; i < 12; i += 1) {
        digest += ((text.charCodeAt(i % text.length) + i * 7) % 16).toString(16);
      }
      return digest;
    },
  });
}

function request(overrides: Partial<ReapZombiesRequest> = {}): ReapZombiesRequest {
  return { projectId: PROJECT, nowIso: NOW, policy: POLICY, ...overrides };
}

async function runPass(harness: Harness, overrides: Partial<ReapZombiesRequest> = {}): Promise<ReapZombiesResult> {
  return await build(harness).reapZombies(request(overrides));
}

async function baseHarness(): Promise<Harness & { findingId: string }> {
  const store = new InMemoryReaperFindingRepositoryAdapter();
  const seeded = await seedOpenFinding(store);
  const harness: Harness = {
    store,
    journal: new LaneRunJournalAdapter(),
    reconcile: makeReconcile(),
    attemptRepo: makeAttemptRepo([attemptFixture('att-1')]),
  };
  return { ...harness, findingId: seeded.findingId };
}

describe('dead-attempt ambiguous retry bound', () => {
  it('retries dead-attempt reconcile after unknown and not-found ambiguous results until it completes', async () => {
    const harness = await baseHarness();
    harness.reconcile = makeReconcile([
      { outcome: 'unknown', attempt: attemptFixture('att-1'), reason: 'runner-unreachable' },
      { outcome: 'not-found', attemptId: 'att-1' },
      { outcome: 'ended', attempt: attemptFixture('att-1'), receipt: receiptFor('att-1') },
    ]);
    const key = keyOf(harness.findingId);

    const first = await runPass(harness);
    expect(first.repairs[0]).toMatchObject({ key, subject: 'att-1', outcome: 'ambiguous' });
    expect(harness.reconcile.calls).toEqual(['att-1']);

    const second = await runPass(harness, { nowIso: '2026-11-06T12:10:00.000Z' });
    expect(second.repairs[0]).toMatchObject({ key, outcome: 'ambiguous' });
    expect(harness.reconcile.calls).toEqual(['att-1', 'att-1']);

    const third = await runPass(harness, { nowIso: '2026-11-06T12:20:00.000Z' });
    expect(third.repairs[0]).toMatchObject({ key, outcome: 'completed' });
    expect(harness.reconcile.calls).toEqual(['att-1', 'att-1', 'att-1']);

    const entries = await harness.journal.listForKey(key);
    expect(entries.map((entry) => entry.kind)).toEqual(['intent', 'result', 'result', 'result']);
    expect(entries.map((entry) => entry.outcome)).toEqual([null, 'ambiguous', 'ambiguous', 'completed']);
    // The finding is closed: a later pass does not act again.
    const fourth = await runPass(harness, { nowIso: '2026-11-06T12:30:00.000Z' });
    expect(fourth.repairs[0]).toMatchObject({ outcome: 'skipped', reasonCode: 'already-repaired' });
    expect(harness.reconcile.calls).toEqual(['att-1', 'att-1', 'att-1']);
  });

  it('stops retrying dead-attempt reconcile after three ambiguous results without further journal writes', async () => {
    const harness = await baseHarness();
    harness.reconcile = makeReconcile([
      { outcome: 'unknown', attempt: attemptFixture('att-1'), reason: 'runner-unreachable' },
      { outcome: 'unknown', attempt: attemptFixture('att-1'), reason: 'runner-unreachable' },
      { outcome: 'not-found', attemptId: 'att-1' },
    ]);
    const key = keyOf(harness.findingId);

    await runPass(harness);
    await runPass(harness, { nowIso: '2026-11-06T12:10:00.000Z' });
    await runPass(harness, { nowIso: '2026-11-06T12:20:00.000Z' });
    expect(harness.reconcile.calls).toEqual(['att-1', 'att-1', 'att-1']);

    const fourth = await runPass(harness, { nowIso: '2026-11-06T12:30:00.000Z' });
    expect(fourth.repairs[0]).toMatchObject({ key, outcome: 'skipped', reasonCode: 'ambiguous-retries-exhausted' });
    const fifth = await runPass(harness, { nowIso: '2026-11-06T12:40:00.000Z' });
    expect(fifth.repairs[0]).toMatchObject({ key, outcome: 'skipped', reasonCode: 'ambiguous-retries-exhausted' });
    // No write per pass once exhausted: one intent, three ambiguous results.
    const entries = await harness.journal.listForKey(key);
    expect(entries).toHaveLength(4);
    expect(entries.filter((entry) => entry.kind === 'intent')).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.outcome === 'ambiguous')).toHaveLength(3);
    // The finding stays open for a person.
    expect(fifth.findings.some((finding) => finding.subject === 'att-1')).toBe(true);
  });

  it('does not retry a dead-attempt intent that has no result or when attempt lookup fails', async () => {
    const crashed = await baseHarness();
    const crashedKey = keyOf(crashed.findingId);
    await seedIntent(crashed.journal, crashedKey, crashed.findingId);
    const crashedResult = await runPass(crashed);
    expect(crashedResult.repairs[0]).toMatchObject({
      key: crashedKey,
      outcome: 'skipped',
      reasonCode: 'intent-without-result',
    });
    expect(crashed.reconcile.calls).toEqual([]);
    expect(crashed.attemptRepo.findCalls ?? []).toEqual(['att-1']);

    const unreadable = await baseHarness();
    const unreadableKey = keyOf(unreadable.findingId);
    await seedIntent(unreadable.journal, unreadableKey, unreadable.findingId);
    await seedAmbiguous(unreadable.journal, unreadableKey);
    const throwingRepo: AttemptRepositoryPort = {
      ...makeAttemptRepo([attemptFixture('att-1')]),
      findAttemptById: () => Promise.reject(new Error('attempt store is broken')),
    };
    unreadable.attemptRepo = throwingRepo;
    const unreadableResult = await runPass(unreadable);
    expect(unreadableResult.unknown).toEqual([
      { subject: 'att-1', kind: 'dead-attempt', reason: 'attempts-unreadable' },
    ]);
    expect(unreadableResult.repairs[0]).toMatchObject({
      key: unreadableKey,
      outcome: 'skipped',
      reasonCode: 'attempts-unreadable',
    });
    expect(unreadable.reconcile.calls).toEqual([]);
    expect(throwingRepo.findAttemptById).toBeDefined();  });

  it('counts a throwing reconcile retry toward the ambiguous retry bound and stops when abandoned', async () => {
    const harness = await baseHarness();
    const key = keyOf(harness.findingId);
    const throwingReconcile: ReconcileAttemptPort & { calls: string[] } = {
      calls: [],
      reconcileAttempt: (req: { attemptId: string }) => {
        throwingReconcile.calls.push(req.attemptId);
        return Promise.reject(new Error('reconcile is broken'));
      },
    };

    // The initial pass reconciles and journals an ambiguous result.
    harness.reconcile = makeReconcile([
      { outcome: 'unknown', attempt: attemptFixture('att-1'), reason: 'runner-unreachable' },
    ]);
    await runPass(harness);
    expect(harness.reconcile.calls).toEqual(['att-1']);

    // A throwing retry still journals its ambiguous result.
    harness.reconcile = throwingReconcile;
    await runPass(harness, { nowIso: '2026-11-06T12:20:00.000Z' });
    expect(throwingReconcile.calls).toEqual(['att-1']);
    let entries = await harness.journal.listForKey(key);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.outcome === 'ambiguous')).toHaveLength(2);
    expect(entries.at(-1)?.reasonCode).toBe('reconcile-unknown');

    // A second throwing retry consumes the last budgeted slot.
    await runPass(harness, { nowIso: '2026-11-06T12:30:00.000Z' });
    expect(throwingReconcile.calls).toEqual(['att-1', 'att-1']);
    entries = await harness.journal.listForKey(key);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.outcome === 'ambiguous')).toHaveLength(3);
    expect(
      entries
        .filter((entry) => entry.kind === 'result')
        .every((entry) => entry.reasonCode === null || entry.reasonCode === 'reconcile-unknown'),
    ).toBe(true);

    // An abandoned pass never retries: nothing is called and nothing is written.
    const abandoned = await runPass(harness, {
      nowIso: '2026-11-06T12:35:00.000Z',
      keepGoing: () => false,
    });
    expect(abandoned).toMatchObject({ outcome: 'refused', reason: 'abandoned' });
    expect(abandoned.repairs).toEqual([]);
    expect(throwingReconcile.calls).toEqual(['att-1', 'att-1']);
    expect((await harness.journal.listForKey(key))).toHaveLength(4);

    // The budget is spent: no further reconcile call, no further write.
    const sixth = await runPass(harness, { nowIso: '2026-11-06T12:40:00.000Z' });
    expect(sixth.repairs[0]).toMatchObject({ outcome: 'skipped', reasonCode: 'ambiguous-retries-exhausted' });
    entries = await harness.journal.listForKey(key);
    expect(entries).toHaveLength(4);
    expect(throwingReconcile.calls).toEqual(['att-1', 'att-1']);
  });
});

describe('dead-attempt active answer', () => {
  it('keeps reconciling a dead attempt past three active answers and completes it when the session ends', async () => {
    const harness = await baseHarness();
    harness.reconcile = makeReconcile([
      { outcome: 'active', attempt: attemptFixture('att-1'), status: SESSION_ACTIVE },
      { outcome: 'active', attempt: attemptFixture('att-1'), status: SESSION_ACTIVE },
      { outcome: 'active', attempt: attemptFixture('att-1'), status: SESSION_ACTIVE },
      { outcome: 'active', attempt: attemptFixture('att-1'), status: SESSION_ACTIVE },
    ]);
    const key = keyOf(harness.findingId);

    // The first act journals the active answer and stays ambiguous.
    const first = await runPass(harness);
    expect(first.repairs[0]).toMatchObject({ key, outcome: 'ambiguous', reasonCode: 'attempt-active' });

    // Three more active answers do not spend the retry budget.
    for (const minute of ['10', '20', '30']) {
      const pass = await runPass(harness, { nowIso: `2026-11-06T12:${minute}:00.000Z` });
      expect(pass.repairs[0]).toMatchObject({ key, outcome: 'ambiguous', reasonCode: 'attempt-active' });
    }
    expect(harness.reconcile.calls).toEqual(['att-1', 'att-1', 'att-1', 'att-1']);

    // The session ends: the repair completes on the next pass.
    const fifth = await runPass(harness, { nowIso: '2026-11-06T12:40:00.000Z' });
    expect(fifth.repairs[0]).toMatchObject({ key, outcome: 'completed' });
    expect(harness.reconcile.calls).toHaveLength(5);

    const entries = await harness.journal.listForKey(key);
    expect(entries.map((entry) => entry.kind)).toEqual(['intent', 'result', 'result']);
    expect(entries.map((entry) => entry.outcome)).toEqual([null, 'ambiguous', 'completed']);
    expect(entries[1]?.reasonCode).toBe('attempt-active');
  });

  it('writes one intent and one result however often the answer is active', async () => {
    const harness = await baseHarness();
    harness.reconcile = makeAlwaysActiveReconcile();
    const key = keyOf(harness.findingId);

    await runPass(harness);
    await runPass(harness, { nowIso: '2026-11-06T12:10:00.000Z' });
    await runPass(harness, { nowIso: '2026-11-06T12:20:00.000Z' });

    // Every pass reconciles, but only the first one journals its answer.
    expect(harness.reconcile.calls).toEqual(['att-1', 'att-1', 'att-1']);
    const entries = await harness.journal.listForKey(key);
    expect(entries.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    expect(entries[1]).toMatchObject({ outcome: 'ambiguous', reasonCode: 'attempt-active' });
  });

  it('still stops after three ambiguous answers that are not active', async () => {
    const harness = await baseHarness();
    const key = keyOf(harness.findingId);
    // An earlier active answer is not a spent retry: the other answers are.
    await seedIntent(harness.journal, key, harness.findingId);
    await seedAmbiguous(harness.journal, key, 'attempt-active');
    harness.reconcile = makeReconcile([
      { outcome: 'unknown', attempt: attemptFixture('att-1'), reason: 'runner-unreachable' },
      { outcome: 'unknown', attempt: attemptFixture('att-1'), reason: 'runner-unreachable' },
      { outcome: 'not-found', attemptId: 'att-1' },
    ]);

    await runPass(harness);
    await runPass(harness, { nowIso: '2026-11-06T12:10:00.000Z' });
    await runPass(harness, { nowIso: '2026-11-06T12:20:00.000Z' });
    expect(harness.reconcile.calls).toEqual(['att-1', 'att-1', 'att-1']);

    const fourth = await runPass(harness, { nowIso: '2026-11-06T12:30:00.000Z' });
    expect(fourth.repairs[0]).toMatchObject({ key, outcome: 'skipped', reasonCode: 'ambiguous-retries-exhausted' });

    const entries = await harness.journal.listForKey(key);
    const ambiguous = entries.filter((entry) => entry.kind === 'result' && entry.outcome === 'ambiguous');
    expect(ambiguous).toHaveLength(4);
    expect(ambiguous.filter((entry) => entry.reasonCode === 'attempt-active')).toHaveLength(1);
    // The budget counted the three answers that are not active.
    expect(ambiguous.filter((entry) => entry.reasonCode !== 'attempt-active')).toHaveLength(3);
  });
});
