// Conductor CLI control tests — K7-4.
/**
 * The four record-only subcommands over a file-backed runtime: status lists
 * lane runs with the halt marker and the driver lease, halt sets or lifts
 * the kill switch, stop records a graceful (or forced) stop the driver obeys,
 * resume records a resume of a parked run. Nothing here dispatches: the
 * runtime is built with a `runSubprocess` spy that throws if called.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  LaneRun,
  laneRunConductEntry,
  withFileLock,
  type LaneRunParkRecord,
  type LaneRunRecord,
  type LaneRunJournalEntryRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const RUN_ID_UNKNOWN = 'run-01JB0000000000000000000009';
const NOW = '2026-10-27T10:00:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const ENTRY_1 = '01JB0000000000000000000001';
const HOLDER = 'driver-example-1';

const PARKED: LaneRunParkRecord = {
  reason: 'halted',
  qualifier: null,
  parkedFrom: 'gating',
  questionId: null,
};

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

interface CapturedIo extends CliIo {
  readonly outLines: string[];
  readonly errLines: string[];
}

function captureIo(): CapturedIo {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text: string) => {
      outLines.push(text);
    },
    stderr: (text: string) => {
      errLines.push(text);
    },
  };
}

/** A spy runner: the conductor's record-only controls must never dispatch. */
function throwingRunSubprocess(): never {
  throw new Error('the conductor must never dispatch a subprocess');
}

function makeRuntime(stateDir: string): FleetCliRuntime {
  return createFleetCliRuntime({ stateDir, runSubprocess: throwingRunSubprocess });
}

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'fleet-v2-conductor-test-'));
}

/** Run one CLI invocation and return its exit code and parsed stdout JSON. */
async function runConductor(
  runtime: FleetCliRuntime,
  args: readonly string[],
  /** null runs with no durable state directory. */
  stateDir: string | null = '/state-dir-example',
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const io = captureIo();
  const code = await runCli(
    ['conductor', ...args],
    io,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    stateDir === null ? { now: () => NOW } : { now: () => NOW, stateDir },
  );
  return { code, stdout: io.outLines, stderr: io.errLines };
}

/** One JSON document on stdout. */
function parseDocument(lines: readonly string[]): Record<string, unknown> {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

/** A plain run, revision 1, no lease, no journal entries. */
async function seedPlainRun(
  runtime: FleetCliRuntime,
  overrides: Partial<LaneRunRecord> = {},
): Promise<void> {
  const record = runRecord(overrides);
  expect(await runtime.conductor.laneRunRepository.create(record)).toMatchObject({ outcome: 'saved' });
}

/** A run parked `halted` (parkCount 1) at revision 2, leased by the driver, with its parked conduct. */
async function seedParkedRun(runtime: FleetCliRuntime): Promise<void> {
  await seedPlainRun(runtime);
  expect(
    await runtime.conductor.laneRunRepository.acquireLease(RUN_ID, {
      holderId: HOLDER,
      observedFence: 0,
      leaseUntilIso: LEASE_UNTIL,
      nowIso: NOW,
    }),
  ).toMatchObject({ outcome: 'saved' });
  expect(
    await runtime.conductor.laneRunRepository.save(
      runRecord({
        parked: PARKED,
        parkCount: 1,
        revision: 2,
        lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL },
      }),
      { holderId: HOLDER, fence: 1, nowIso: NOW },
    ),
  ).toMatchObject({ outcome: 'saved' });
  const entry: LaneRunJournalEntryRecord = laneRunConductEntry(ENTRY_1, RUN_ID, 'parked', NOW);
  expect(await runtime.conductor.laneRunJournal.append(entry)).toMatchObject({ outcome: 'appended' });
}

/** A blocker-after-round-2 park seeded with no review receipt, so `reviewFindings` is `[]`. */
async function seedBlockerParkedRun(runtime: FleetCliRuntime): Promise<void> {
  await seedPlainRun(runtime);
  expect(
    await runtime.conductor.laneRunRepository.acquireLease(RUN_ID, {
      holderId: HOLDER,
      observedFence: 0,
      leaseUntilIso: LEASE_UNTIL,
      nowIso: NOW,
    }),
  ).toMatchObject({ outcome: 'saved' });
  expect(
    await runtime.conductor.laneRunRepository.save(
      runRecord({
        parked: {
          reason: 'blocker-after-round-2',
          qualifier: null,
          parkedFrom: 'gating',
          questionId: null,
        },
        parkCount: 1,
        revision: 2,
        lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL },
      }),
      { holderId: HOLDER, fence: 1, nowIso: NOW },
    ),
  ).toMatchObject({ outcome: 'saved' });
  const entry: LaneRunJournalEntryRecord = laneRunConductEntry(ENTRY_1, RUN_ID, 'parked', NOW);
  expect(await runtime.conductor.laneRunJournal.append(entry)).toMatchObject({ outcome: 'appended' });
}

describe('fleet-v2 conductor (K7-4)', () => {
  it('status lists the seeded run with the halt marker clear', async () => {
    const runtime = makeRuntime(tempStateDir());
    await seedPlainRun(runtime);
    const result = await runConductor(runtime, ['status']);
    expect(result.code).toBe(0);
    const document = parseDocument(result.stdout);
    expect(document).toMatchObject({ outcome: 'listed', halt: 'clear' });
    const runs = document.runs as readonly Record<string, unknown>[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId: RUN_ID, workOrderId: 'wo-example-1' });
  });

  it('status shows the run base branch, with main for a seeded record without the key (CB1)', async () => {
    const runtime = makeRuntime(tempStateDir());
    await seedPlainRun(runtime, { baseBranch: 'chain/example' });
    const result = await runConductor(runtime, ['status']);
    expect(result.code).toBe(0);
    const runs = (parseDocument(result.stdout).runs as readonly Record<string, unknown>[])[0];
    expect(runs).toMatchObject({ runId: RUN_ID, baseBranch: 'chain/example' });

    const withoutKey = makeRuntime(tempStateDir());
    await seedPlainRun(withoutKey);
    const plain = await runConductor(withoutKey, ['status']);
    expect(plain.code).toBe(0);
    const plainRuns = (parseDocument(plain.stdout).runs as readonly Record<string, unknown>[])[0];
    expect(plainRuns).toMatchObject({ runId: RUN_ID, baseBranch: 'main' });
  });

  it('status carries reviewFindings on a parked run (GB2)', async () => {
    const runtime = makeRuntime(tempStateDir());
    await seedBlockerParkedRun(runtime);
    const result = await runConductor(runtime, ['status', RUN_ID]);
    expect(result.code).toBe(0);
    const document = parseDocument(result.stdout);
    expect(document).toMatchObject({ outcome: 'listed' });
    const runs = document.runs as readonly Record<string, unknown>[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toHaveProperty('reviewFindings');
    expect(runs[0].reviewFindings).toEqual([]);
  });

  it('status lists the reservation a crashed start left held', async () => {
    const runtime = makeRuntime(tempStateDir());
    await runtime.execution.executionJournal.saveCapacityReservation({
      id: 'reservation-crashed-1',
      attemptId: 'attempt-crashed-1',
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: 'lane-host-example',
      workOrderId: 'wo-example-1',
      reservedAtIso: new Date(Date.parse(NOW) - 10 * 60 * 1000).toISOString(),
      releasedAtIso: null,
    });
    const result = await runConductor(runtime, ['status']);
    expect(result.code).toBe(0);
    const document = parseDocument(result.stdout);
    expect(document).toMatchObject({ outcome: 'listed' });
    const crashedStarts = document.crashedStarts as readonly Record<string, unknown>[];
    expect(crashedStarts).toHaveLength(1);
    expect(crashedStarts[0]).toMatchObject({
      attemptId: 'attempt-crashed-1',
      slotIndex: 0,
      hostName: 'lane-host-example',
    });
  });

  it('halt sets and lifts the kill switch; status shows it', async () => {
    const runtime = makeRuntime(tempStateDir());
    await seedPlainRun(runtime);
    const set = await runConductor(runtime, ['halt']);
    expect(set.code).toBe(0);
    expect(parseDocument(set.stdout)).toEqual({
      outcome: 'recorded',
      halted: true,
      changed: true,
      changedAtIso: '2026-10-27T10:00:00.000Z',
    });
    const status = await runConductor(runtime, ['status']);
    expect(status.code).toBe(0);
    expect(parseDocument(status.stdout)).toMatchObject({ halt: 'halted' });
    const lift = await runConductor(runtime, ['halt', '--lift']);
    expect(lift.code).toBe(0);
    expect(parseDocument(lift.stdout)).toEqual({
      outcome: 'recorded',
      halted: false,
      changed: true,
      changedAtIso: '2026-10-27T10:00:00.001Z',
      haltedParkedRuns: 0,
    });
  });

  it('halt on an already halted marker prints changed:false and the stamp of the earlier halt', async () => {
    const runtime = makeRuntime(tempStateDir());
    expect((await runConductor(runtime, ['halt'])).code).toBe(0);
    const again = await runConductor(runtime, ['halt']);
    expect(again.code).toBe(0);
    expect(parseDocument(again.stdout)).toEqual({
      outcome: 'recorded',
      halted: true,
      changed: false,
      changedAtIso: '2026-10-27T10:00:00.000Z',
    });
  });

  it('halt --lift reports the runs parked halted and leaves their records alone', async () => {
    const runtime = makeRuntime(tempStateDir());
    await seedParkedRun(runtime);
    expect((await runConductor(runtime, ['halt'])).code).toBe(0);
    const before = await runtime.conductor.laneRunRepository.get(RUN_ID);
    const lift = await runConductor(runtime, ['halt', '--lift']);
    expect(lift.code).toBe(0);
    expect(parseDocument(lift.stdout)).toEqual({
      outcome: 'recorded',
      halted: false,
      changed: true,
      changedAtIso: '2026-10-27T10:00:00.001Z',
      haltedParkedRuns: 1,
    });
    expect(await runtime.conductor.laneRunRepository.get(RUN_ID)).toEqual(before);
  });

  it('halt --lift returns exit 1 on refused marker write without reading runs', async () => {
    const runtime = makeRuntime(tempStateDir());
    let reads = 0;
    const refusing: FleetCliRuntime = {
      ...runtime,
      conductor: {
        ...runtime.conductor,
        halt: {
          set: async () => ({ outcome: 'refused', reason: 'write-failed' }),
        } as unknown as FleetCliRuntime['conductor']['halt'],
        inspectLaneRuns: {
          inspectLaneRuns: async () => {
            reads += 1;
            throw new Error('x');
          },
        } as unknown as FleetCliRuntime['conductor']['inspectLaneRuns'],
      },
    };
    const lift = await runConductor(refusing, ['halt', '--lift']);
    expect(lift.code).toBe(1);
    expect(parseDocument(lift.stdout)).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(reads).toBe(0);
  });

  it('halt --lift reports haltedParkedRuns null when inspectLaneRuns fails or returns non-array runs', async () => {
    const runtime = makeRuntime(tempStateDir());
    const listings: ReadonlyArray<() => Promise<unknown>> = [
      async () => {
        throw new Error('x');
      },
      async () => ({ outcome: 'not-found', runId: RUN_ID }),
      async () => ({ outcome: 'listed', runs: null }),
      async () => ({ outcome: 'listed', runs: 'none' }),
    ];
    for (const listing of listings) {
      const unlisted: FleetCliRuntime = {
        ...runtime,
        conductor: {
          ...runtime.conductor,
          inspectLaneRuns: {
            inspectLaneRuns: listing,
          } as unknown as FleetCliRuntime['conductor']['inspectLaneRuns'],
        },
      };
      const lift = await runConductor(unlisted, ['halt', '--lift']);
      expect(lift.code).toBe(0);
      expect(parseDocument(lift.stdout)).toMatchObject({ outcome: 'recorded', haltedParkedRuns: null });
    }
  });

  it('stop records graceful, then force; a graceful stop after a force is refused', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    const first = await runConductor(runtime, ['stop', RUN_ID], stateDir);
    expect(first.code).toBe(0);
    expect(parseDocument(first.stdout)).toMatchObject({ outcome: 'stop-recorded', mode: 'graceful' });
    const again = await runConductor(runtime, ['stop', RUN_ID], stateDir);
    expect(again.code).toBe(0);
    expect(parseDocument(again.stdout)).toMatchObject({ outcome: 'already-requested', mode: 'graceful' });
    const forced = await runConductor(runtime, ['stop', RUN_ID, '--force'], stateDir);
    expect(forced.code).toBe(0);
    expect(parseDocument(forced.stdout)).toMatchObject({ outcome: 'stop-recorded', mode: 'force' });
    const afterForce = await runConductor(runtime, ['stop', RUN_ID], stateDir);
    expect(afterForce.code).toBe(1);
    expect(parseDocument(afterForce.stdout)).toMatchObject({ outcome: 'refused', reason: 'stop-already-forced' });
  });

  it('stop refuses a stale revision, a missing run id, a bad revision and an unknown run', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    const stale = await runConductor(runtime, ['stop', RUN_ID, '--revision', '99'], stateDir);
    expect(stale.code).toBe(1);
    expect(parseDocument(stale.stdout)).toMatchObject({ outcome: 'refused', reason: 'stale-revision' });
    const noId = await runConductor(runtime, ['stop']);
    expect(noId.code).toBe(2);
    expect(noId.stderr[0]).toContain('requires a run id');
    const badRevision = await runConductor(runtime, ['stop', RUN_ID, '--revision', 'abc']);
    expect(badRevision.code).toBe(2);
    expect(badRevision.stderr[0]).toContain('--revision');
    const unknown = await runConductor(runtime, ['stop', RUN_ID_UNKNOWN], stateDir);
    expect(unknown.code).toBe(1);
    expect(parseDocument(unknown.stdout)).toMatchObject({ outcome: 'not-found', runId: RUN_ID_UNKNOWN });
  });

  it('resume refuses a non-parked run and records a parked run', async () => {
    const plainDir = tempStateDir();
    const plain = makeRuntime(plainDir);
    await seedPlainRun(plain);
    const notParked = await runConductor(plain, ['resume', RUN_ID], plainDir);
    expect(notParked.code).toBe(1);
    expect(parseDocument(notParked.stdout)).toMatchObject({ outcome: 'refused', reason: 'not-parked' });

    const parkedDir = tempStateDir();
    const parked = makeRuntime(parkedDir);
    await seedParkedRun(parked);
    const resumed = await runConductor(parked, ['resume', RUN_ID], parkedDir);
    expect(resumed.code).toBe(0);
    expect(parseDocument(resumed.stdout)).toMatchObject({
      outcome: 'resume-recorded',
      runId: RUN_ID,
      to: 'gating',
    });
  });

  it('halt, stop and resume without a durable state directory are usage errors; status still reads', async () => {
    const runtime = makeRuntime(tempStateDir());
    await seedParkedRun(runtime);
    for (const args of [['halt'], ['halt', '--lift'], ['stop', RUN_ID], ['resume', RUN_ID]]) {
      const result = await runConductor(runtime, args, null);
      expect(result.code).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(result.stderr.join('')).toContain('needs a durable state directory');
    }
    expect((await runConductor(runtime, ['status'], null)).code).toBe(0);
  });

  it('a flag or run id the subcommand does not take is a usage error, never silently ignored', async () => {
    const runtime = makeRuntime(tempStateDir());
    await seedParkedRun(runtime);
    for (const args of [
      ['stop', RUN_ID, '--lift'],
      ['halt', '--force'],
      ['halt', '--revision', '2'],
      ['halt', RUN_ID],
      ['resume', RUN_ID, '--force'],
      ['status', '--lift'],
    ]) {
      const result = await runConductor(runtime, args);
      expect(result.code).toBe(2);
      expect(result.stdout).toEqual([]);
    }
  });

  it('prints help naming every subcommand and refuses an unknown one', async () => {
    const runtime = makeRuntime(tempStateDir());
    const help = await runConductor(runtime, ['--help']);
    expect(help.code).toBe(0);
    const helpText = help.stdout.join('').replace(/\s+/g, ' ');
    for (const subcommand of ['status', 'halt', 'stop', 'resume']) {
      expect(helpText).toContain(subcommand);
    }
    expect(helpText).toContain('graceful by default');
    expect(helpText).toContain('never stops a running lane');
    const unknown = await runConductor(runtime, ['frob']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr[0]).toContain('Unknown conductor subcommand');
  });

  it('persists the records: a second runtime on the same directory reads the stop and the halt', async () => {
    const stateDir = tempStateDir();
    const first = makeRuntime(stateDir);
    await seedPlainRun(first);
    expect((await runConductor(first, ['halt'])).code).toBe(0);
    expect((await runConductor(first, ['stop', RUN_ID], stateDir)).code).toBe(0);
    const second = makeRuntime(stateDir);
    const status = await runConductor(second, ['status']);
    expect(status.code).toBe(0);
    const document = parseDocument(status.stdout);
    expect(document).toMatchObject({ halt: 'halted' });
    const runs = document.runs as readonly Record<string, unknown>[];
    expect(runs[0]).toMatchObject({ runId: RUN_ID, stopMode: 'graceful' });
  });

  it('dispatches nothing: the runSubprocess spy never throws across the controls', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    expect((await runConductor(runtime, ['status'])).code).toBe(0);
    expect((await runConductor(runtime, ['halt'])).code).toBe(0);
    expect((await runConductor(runtime, ['halt', '--lift'])).code).toBe(0);
    expect((await runConductor(runtime, ['stop', RUN_ID, '--force'], stateDir)).code).toBe(0);
    expect((await runConductor(runtime, ['resume', RUN_ID], stateDir)).code).toBe(1);
    expect((await runConductor(runtime, ['resume', RUN_ID, '--revision', '2'], stateDir)).code).toBe(1);
  });
});

describe('fleet-v2 conductor stop/resume vs the driver lease (R0b)', () => {
  /**
   * The fixed refusal document of a live (or unreadable) driver lease: the
   * reason only — no run id, no holder id, no fence, no path.
   */
  const LEASE_REFUSAL = `${JSON.stringify({ outcome: 'refused', reason: 'driver-lease-live' })}\n`;

  /**
   * Seed a driver lease in the runtime's state directory (holder
   * `driver-other`). `nowIso` defaults to NOW; the lapsed tests acquire
   * earlier (the window is checked at acquire time) while the deadline stays
   * derived from the clock the command reads.
   */
  async function seedDriverLease(
    runtime: FleetCliRuntime,
    leaseUntilIso: string,
    nowIso: string = NOW,
  ): Promise<void> {
    expect(
      await runtime.conductor.driverLease.acquire({
        holderId: 'driver-other',
        observedFence: 0,
        leaseUntilIso,
        nowIso,
      }),
    ).toMatchObject({ outcome: 'ok' });
  }

  it('stop refuses while a live driver lease is held, echoing no supplied value', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    await seedDriverLease(runtime, LEASE_UNTIL);
    const result = await runConductor(runtime, ['stop', RUN_ID], stateDir);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([LEASE_REFUSAL]);
    expect(result.stderr).toEqual([]);
  });

  it('resume refuses while a live driver lease is held, echoing no supplied value', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedParkedRun(runtime);
    await seedDriverLease(runtime, LEASE_UNTIL);
    const result = await runConductor(runtime, ['resume', RUN_ID], stateDir);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([LEASE_REFUSAL]);
    expect(result.stderr).toEqual([]);
  });

  it('a lapsed driver lease allows stop, and the run journal shows the recorded intent', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    await seedDriverLease(runtime, NOW, new Date(Date.parse(NOW) - 5 * 60 * 1000).toISOString());
    const result = await runConductor(runtime, ['stop', RUN_ID], stateDir);
    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout)).toMatchObject({ outcome: 'stop-recorded', mode: 'graceful' });
    const entries = await runtime.conductor.laneRunJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'intent' && entry.mode === 'graceful')).toBe(true);
  });

  it('a lapsed driver lease allows resume, and the run journal shows the recorded intent', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedParkedRun(runtime);
    await seedDriverLease(runtime, NOW, new Date(Date.parse(NOW) - 5 * 60 * 1000).toISOString());
    const result = await runConductor(runtime, ['resume', RUN_ID], stateDir);
    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout)).toMatchObject({
      outcome: 'resume-recorded',
      runId: RUN_ID,
      to: 'gating',
    });
    const entries = await runtime.conductor.laneRunJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'intent')).toBe(true);
  });

  it('an absent driver lease lets stop and resume behave exactly as before this lane', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    const stop = await runConductor(runtime, ['stop', RUN_ID], stateDir);
    expect(stop.code).toBe(0);
    expect(parseDocument(stop.stdout)).toMatchObject({ outcome: 'stop-recorded', mode: 'graceful' });

    const parkedDir = tempStateDir();
    const parked = makeRuntime(parkedDir);
    await seedParkedRun(parked);
    const resume = await runConductor(parked, ['resume', RUN_ID], parkedDir);
    expect(resume.code).toBe(0);
    expect(parseDocument(resume.stdout)).toMatchObject({ outcome: 'resume-recorded', runId: RUN_ID, to: 'gating' });
  });

  it('an unreadable lease file fails closed: stop refuses with the fixed document only', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    writeFileSync(join(stateDir, 'conductor-driver-lease.json'), 'not valid json bytes');
    const result = await runConductor(runtime, ['stop', RUN_ID], stateDir);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([LEASE_REFUSAL]);
    expect(result.stderr).toEqual([]);
  });

  it('records stop under the driver lease lock, so a lease change cannot slip between the check and the record', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedPlainRun(runtime);
    let releaseLock!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const locker = withFileLock(join(stateDir, 'conductor-driver-lease.json.lock'), async () => {
      lockHeld();
      await released;
    });
    await held;
    let stopDone = false;
    const stopPromise = runConductor(runtime, ['stop', RUN_ID], stateDir).then((result) => {
      stopDone = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(stopDone).toBe(false);
    const entriesWhileLocked = await runtime.conductor.laneRunJournal.listForRun(RUN_ID);
    expect(entriesWhileLocked.some((entry) => entry.kind === 'intent')).toBe(false);
    releaseLock();
    await locker;
    const result = await stopPromise;
    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout)).toMatchObject({ outcome: 'stop-recorded', mode: 'graceful' });
  });

  it('records resume under the driver lease lock, so a lease change cannot slip between the check and the record', async () => {
    const stateDir = tempStateDir();
    const runtime = makeRuntime(stateDir);
    await seedParkedRun(runtime);
    let releaseLock!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const locker = withFileLock(join(stateDir, 'conductor-driver-lease.json.lock'), async () => {
      lockHeld();
      await released;
    });
    await held;
    let resumeDone = false;
    const resumePromise = runConductor(runtime, ['resume', RUN_ID], stateDir).then((result) => {
      resumeDone = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(resumeDone).toBe(false);
    const entriesWhileLocked = await runtime.conductor.laneRunJournal.listForRun(RUN_ID);
    expect(entriesWhileLocked.some((entry) => entry.kind === 'intent')).toBe(false);
    releaseLock();
    await locker;
    const result = await resumePromise;
    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout)).toMatchObject({
      outcome: 'resume-recorded',
      runId: RUN_ID,
      to: 'gating',
    });
  });
});
