// PF2: the conductor pass's phantom-run guard: one batched existence probe per pass, parks only on a
// definite answer, an unanswered probe retries and later asks for attention, never a park.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { WorktreeExistence } from '../../../domain/phantom-run-guard.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { AdvanceLaneRunPort, AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { WorktreeExistenceRequest } from '../../ports/out/WorktreeExistencePort.out-port.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';

const WORK_ORDER_ID = 'wo-fleet-v2-pf2-test';
const ENTERED = '2026-12-02T10:00:00.000Z';
const SOON = '2026-12-02T10:05:00.000Z';
const LATE = '2026-12-02T10:30:00.000Z';
const HOLDER = 'driver-example-1';
const STEM = '01M63WPH4GMF2CA3NQ7JAM4H';

const runId = (n: number): string => 'run-' + STEM.slice(0, 24) + 'S' + '0123456789AB'[n];
const attemptId = (n: number): string => 'attempt-01M64PT1PX2MAZVQDYAYMZ7W' + 'ABCDEFGHJK'[n];

function record(id: string, attempts: readonly string[]): LaneRunRecord {
  const created = LaneRun.create({
    version: 1, runId: id, workOrderId: WORK_ORDER_ID, tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: attempts, prNumber: null,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy:conductor@7844746b0277', schemaVersion: 1,
  });
  if (!created.success) throw new Error('fixture must be a valid LaneRun record');
  return created.value.toRecord();
}

interface Spec {
  readonly n: number;
  readonly state: string;
  /** `null`: the run records no attempt at all. `'unreadable'`: the attempt store throws. */
  readonly placement: 'placed' | 'unplaced' | null | 'unreadable';
}

async function setup(specs: readonly Spec[], answers: () => readonly WorktreeExistence[] | Error, wired = true) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attempts = new Map<string, unknown>();
  const unreadable = new Set<string>();
  let entry = 0;
  for (const spec of specs) {
    const id = runId(spec.n);
    await repo.create(record(id, spec.placement === null ? [] : [attemptId(spec.n)]));
    entry += 1;
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7W' + String(entry).padStart(2, '0'), id, spec.state as never, ENTERED));
    if (spec.placement === 'placed') {
      attempts.set(attemptId(spec.n), { id: attemptId(spec.n), worktreePath: `/w/${spec.n}`, runner: { kind: 'opencode', remotePort: null, host: null, hostName: 'h1', agent: null, model: null, variant: null } });
    } else if (spec.placement === 'unplaced') {
      attempts.set(attemptId(spec.n), { id: attemptId(spec.n), worktreePath: '', runner: null });
    } else if (spec.placement === 'unreadable') {
      unreadable.add(attemptId(spec.n));
    }
  }
  const probes: WorktreeExistenceRequest[][] = [];
  const advanced: AdvanceLaneRunRequest[] = [];
  const advance: AdvanceLaneRunPort = {
    advanceLaneRun: async (request) => {
      advanced.push(request);
      return { outcome: 'waiting', reason: 'lane-running' };
    },
  };
  let now = SOON;
  const useCase = new RunConductorPassUseCase({
    driverLease: new ConductorDriverLeaseAdapter(),
    runRepo: repo,
    runJournal: journal,
    halt: new ConductorHaltAdapter(),
    isProxy: () => false,
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance,
    now: () => now,
    killallHalt: { read: async () => ({ state: 'clear' }) },
    ...(!wired ? {} : { phantomGuard: {
      attemptRepo: {
        findAttemptById: async (id: string) => {
          if (unreadable.has(id)) throw new Error('unreadable');
          return (attempts.get(id) ?? null) as never;
        },
      },
      worktreeExistence: {
        probeExistence: async (requests) => {
          probes.push([...requests]);
          const out = answers();
          if (out instanceof Error) throw out;
          return out;
        },
      },
      graceMinutes: 15,
      maxUnknowns: 3,
    } }),
  });
  const pass = (nowIso: string) => {
    now = nowIso;
    return useCase.runPass({ holderId: HOLDER, nowIso });
  };
  const phantomOf = (n: number): boolean | undefined =>
    advanced.filter((request) => request.runId === runId(n)).map((request) => request.worktreePhantom)[0];
  return { pass, probes, advanced, phantomOf };
}

describe('RunConductorPassUseCase phantom-run guard (PF2)', () => {
  it('probes every placed active run once, in ONE batch, and flags only the absent one', async () => {
    const f = await setup(
      [
        { n: 0, state: 'running', placement: 'placed' },
        { n: 1, state: 'gating', placement: 'placed' },
        { n: 2, state: 'collecting', placement: 'placed' },
      ],
      () => ['present', 'absent', 'present'],
    );
    await f.pass(SOON);
    expect(f.probes).toHaveLength(1);
    expect(f.probes[0]!.map((request) => request.worktreePath)).toEqual(['/w/0', '/w/1', '/w/2']);
    expect(f.phantomOf(0)).toBeUndefined();
    expect(f.phantomOf(1)).toBe(true);
    expect(f.phantomOf(2)).toBeUndefined();
  });

  it('probes nothing for runs outside the active states', async () => {
    const f = await setup([{ n: 0, state: 'watching-ci', placement: 'placed' }, { n: 1, state: 'ready', placement: 'placed' }], () => []);
    await f.pass(SOON);
    expect(f.probes).toHaveLength(0);
    expect(f.phantomOf(0)).toBeUndefined();
  });

  it('a run with no recorded worktree is left alone inside the grace window and flagged past it', async () => {
    const f = await setup(
      [{ n: 0, state: 'running', placement: null }, { n: 1, state: 'fixing', placement: 'unplaced' }],
      () => [],
    );
    await f.pass(SOON);
    expect(f.probes).toHaveLength(0);
    expect(f.phantomOf(0)).toBeUndefined();
    expect(f.phantomOf(1)).toBeUndefined();
    await f.pass(LATE);
    const flagged = f.advanced.filter((request) => request.worktreePhantom === true).map((request) => request.runId);
    expect(flagged.sort()).toEqual([runId(0), runId(1)]);
  });

  it('an unanswered probe never flags a run; the attention item comes only after the bound', async () => {
    const f = await setup([{ n: 0, state: 'running', placement: 'placed' }], () => ['unknown']);
    const first = await f.pass(SOON);
    const second = await f.pass(SOON);
    const third = await f.pass(SOON);
    expect(f.advanced.every((request) => request.worktreePhantom === undefined)).toBe(true);
    expect(first).toMatchObject({ outcome: 'completed', attention: [] });
    expect(second).toMatchObject({ outcome: 'completed', attention: [] });
    expect(third).toMatchObject({ outcome: 'completed', attention: [{ runId: runId(0), kind: 'worktree-probe-unknown' }] });
  });

  it('a definite answer resets the unknown count', async () => {
    let call = 0;
    const script: WorktreeExistence[][] = [['unknown'], ['unknown'], ['present'], ['unknown'], ['unknown']];
    const f = await setup([{ n: 0, state: 'running', placement: 'placed' }], () => script[call++]!);
    const results = [];
    for (let i = 0; i < 5; i += 1) results.push(await f.pass(SOON));
    for (const result of results) expect(result).toMatchObject({ attention: [] });
  });

  it('a throwing probe, a short answer and a malformed answer are all unknown and never park', async () => {
    for (const answers of [() => new Error('ssh down'), () => [] as WorktreeExistence[], () => ['absent', 'absent'] as WorktreeExistence[], () => 'absent' as never]) {
      const f = await setup([{ n: 0, state: 'running', placement: 'placed' }], answers);
      await f.pass(SOON);
      expect(f.phantomOf(0)).toBeUndefined();
    }
  });

  it('an attempt that cannot be read is unknown, not a missing worktree, even past the grace window', async () => {
    const f = await setup([{ n: 0, state: 'running', placement: 'unreadable' }], () => []);
    await f.pass(LATE);
    expect(f.phantomOf(0)).toBeUndefined();
    expect(f.probes).toHaveLength(0);
  });

  it('a healthy run is never flagged', async () => {
    const f = await setup([{ n: 0, state: 'gating', placement: 'placed' }], () => ['present']);
    await f.pass(LATE);
    expect(f.phantomOf(0)).toBeUndefined();
  });

  it('is off when the guard is not wired', async () => {
    const f = await setup([{ n: 0, state: 'gating', placement: 'placed' }], () => ['absent'], false);
    await f.pass(LATE);
    expect(f.probes).toHaveLength(0);
    expect(f.phantomOf(0)).toBeUndefined();
  });
});
