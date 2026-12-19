// `conductor refresh-seat-plan <run>` over a real temporary state directory.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { laneRunConductEntry, type AttemptRecord } from '@fleet/work-execution';
import type { FleetInstallation } from '@fleet/installation';
import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { refreshSeatPlanCommand } from '../conductor-refresh-seat-plan.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-18T10:00:00.000Z';
const RUN = 'run-01JB0000000000000000000000';

function throwingRunSubprocess(): never {
  throw new Error('no subprocess expected');
}

const ATTEMPT = 'attempt-01JB0000000000000000000000';
const ENTRY = '01JB0000000000000000000001';
const LEASE_UNTIL = '2026-12-18T10:05:00.000Z';
const OLD_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'impl-a', model: 'acme/minimax-m3.1-flash', tool: 'opencode' }],
  fix: [{ id: 'impl-b', model: 'acme/argon-4', tool: 'opencode' }],
  review: [{ id: 'rev-old', model: 'old/reviewer' }],
};

function installation(): FleetInstallation {
  return {
    schemaVersion: 2,
    forge: { mode: 'none' },
    seats: [
      { id: 'impl-a', tool: 'opencode', model: 'acme/minimax-m3.1-flash', roles: ['implementer'], costClass: 'paid' },
      { id: 'impl-b', tool: 'opencode', model: 'acme/argon-4', roles: ['implementer'], costClass: 'paid' },
      { id: 'impl-c', tool: 'opencode', model: 'acme/nemotron-4', roles: ['implementer'], costClass: 'paid' },
      { id: 'rev-a', tool: 'opencode', model: 'acme/grok-4.7', roles: ['reviewer'], costClass: 'paid' },
    ],
    chains: {
      implementer: [{ seatId: 'impl-a' }],
      fix: [{ seatId: 'impl-b' }, { seatId: 'impl-c' }],
      reviewer: [{ seatId: 'rev-a' }],
    },
  };
}

function setup(): { runtime: FleetCliRuntime; stateDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-refresh-seat-plan-'));
  return { stateDir, runtime: createFleetCliRuntime({ stateDir, installation: installation(), runSubprocess: throwingRunSubprocess }) };
}

/** A real parked run, its settled attempt and its park entry, in the runtime's own stores. */
async function seedParkedRun(runtime: FleetCliRuntime): Promise<void> {
  const created = await runtime.conductor.laneRunRepository.create({
    version: 1, runId: RUN, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: 0, review: null }, round: 0, attemptIds: [ATTEMPT], prNumber: null,
    parked: { reason: 'fix-seats-exhausted', qualifier: null, parkedFrom: 'fixing', questionId: null },
    parkCount: 1, lease: null, revision: 1, runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  });
  expect(created).toMatchObject({ outcome: 'saved' });
  await runtime.execution.attemptRepository.saveAttempt({
    schemaVersion: 1, id: ATTEMPT, workOrderId: 'wo-example-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
    worktreePath: '/w', baseCommit: 'b'.repeat(40), state: 'collected', revision: 1, outcome: null, briefDigest: null,
    briefPackagePath: null, sessionId: null, completionReceipt: null, artifacts: { headCommit: 'c'.repeat(40) },
    createdAtIso: '2026-12-17T09:00:00.000Z', updatedAtIso: '2026-12-17T09:00:00.000Z', seatPlan: OLD_PLAN,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'impl-a', model: 'acme/minimax-m3.1-flash', tool: 'opencode', variant: null, agent: null },
  } as unknown as AttemptRecord);
  expect(await runtime.conductor.laneRunJournal.append(laneRunConductEntry(ENTRY, RUN, 'parked', NOW))).toMatchObject({ outcome: 'appended' });
}

async function attemptOf(runtime: FleetCliRuntime): Promise<AttemptRecord> {
  const found = await runtime.execution.attemptRepository.findAttemptById(ATTEMPT);
  if (found === null) throw new Error('the seeded attempt must exist');
  return found;
}

async function run(runtime: FleetCliRuntime, stateDir: string | undefined, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
  const code = await refreshSeatPlanCommand(args, io, runtime, { now: () => NOW, ...(stateDir === undefined ? {} : { stateDir }) });
  return { code, out: out.join(''), err: err.join('') };
}

describe('conductor refresh-seat-plan', () => {
  it.each([
    ['no arguments', []],
    ['a malformed run id', ['run-x']],
    ['a flag as the run', ['--yes']],
    ['an extra argument', [RUN, 'extra']],
  ])('%s exits 2 on a usage error', async (_name, args) => {
    const { runtime, stateDir } = setup();
    expect((await run(runtime, stateDir, args)).code).toBe(2);
  });

  it('needs a durable state directory and exits 2 without one', async () => {
    const { runtime } = setup();
    expect((await run(runtime, undefined, [RUN])).code).toBe(2);
  });

  it('exits 1 with not-found for an unknown run and prints one JSON line', async () => {
    const { runtime, stateDir } = setup();
    const result = await run(runtime, stateDir, [RUN]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'not-found', runId: RUN });
    expect(result.out.trim().split('\n')).toHaveLength(1);
  });

  it('refuses on a live driver lease and writes nothing to the run, the attempt or the journal', async () => {
    const { runtime, stateDir } = setup();
    await seedParkedRun(runtime);
    expect(
      await runtime.conductor.driverLease.acquire({ holderId: 'driver-other', observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW }),
    ).toMatchObject({ outcome: 'ok' });
    const journalBefore = (await runtime.conductor.laneRunJournal.listForRun(RUN)).length;
    const runBefore = await runtime.conductor.laneRunRepository.get(RUN);
    expect(runBefore).not.toBeNull();
    const result = await run(runtime, stateDir, [RUN]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'driver-lease-live' });
    const attempt = await attemptOf(runtime);
    expect(attempt.revision).toBe(1);
    expect(attempt.seatPlan).toEqual(OLD_PLAN);
    expect((await runtime.conductor.laneRunJournal.listForRun(RUN)).length).toBe(journalBefore);
    expect(await runtime.conductor.laneRunRepository.get(RUN)).toEqual(runBefore);
  });

  it('refreshes a parked run through the production wiring: exit 0, one JSON line, the attempt holds the new seats', async () => {
    const { runtime, stateDir } = setup();
    await seedParkedRun(runtime);
    const runBefore = await runtime.conductor.laneRunRepository.get(RUN);
    const result = await run(runtime, stateDir, [RUN]);
    expect(result.code).toBe(0);
    expect(await runtime.conductor.laneRunRepository.get(RUN)).toEqual(runBefore);
    expect(result.out.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(result.out)).toMatchObject({ outcome: 'refreshed', runId: RUN, added: ['impl-c'] });
    const attempt = await attemptOf(runtime);
    expect(attempt.revision).toBe(2);
    expect(attempt.updatedAtIso).toBe('2026-12-17T09:00:00.000Z');
    expect(attempt.seatPlan?.fix.map((seat) => seat.id)).toEqual(['impl-b', 'impl-c']);
    expect(attempt.seatPlan?.review.map((seat) => seat.id)).toEqual(['rev-a']);
    const second = await run(runtime, stateDir, [RUN]);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.out)).toEqual({ outcome: 'unchanged', runId: RUN });
  });
});
