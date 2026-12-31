import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { laneRunConductEntry } from '../lane-run-step-facts.js';
import type { CapacityReservationRecord } from '../execution-records.js';
import {
  buildOrchestratorSnapshot,
  orchestratorRunStuck,
  renderOrchestratorSnapshot,
  snapshotHash,
  type OrchestratorSnapshotInput,
} from '../orchestrator-snapshot.js';
import { deriveConductorSchedule } from '../conductor-schedule.js';
import type { ConductorScheduleFacts } from '../conductor-schedule.js';
import { readConductorPassTrace } from '../conductor-pass-trace.js';

const RUN_A = 'run-01JB0000000000000000000000';
const RUN_B = 'run-01JB0000000000000000000001';
const NOW = '2026-10-27T10:00:00.000Z';
const HOST = 'box-one';

/** A runtime-assembled credential-shaped sample (a `jwt` shape), never a literal in source. */
const SECRET_SHAPED_HOST = ['eyJ', 'AAAAAAAAAA', '.', 'BBBBBBBBBB', '.', 'CCCCCCCCCC'].join('');

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: RUN_A,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-a1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    ...overrides,
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function reservation(overrides: Partial<CapacityReservationRecord> = {}): CapacityReservationRecord {
  return {
    id: 'res-1',
    attemptId: 'attempt-b1',
    hostId: 'h1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    hostName: null,
    hostKind: 'opencode',
    transport: 'local',
    sshAlias: null,
    port: null,
    worktreePath: null,
    reservedAtIso: NOW,
    releasedAtIso: null,
    ...overrides,
  };
}

function facts(overrides: Partial<ConductorScheduleFacts> = {}): ConductorScheduleFacts {
  return {
    halt: 'clear',
    driverLease: null,
    runs: [],
    journals: new Map(),
    reservations: [],
    attemptWorkOrderIds: new Map(),
    workOrders: new Map(),
    ...overrides,
  };
}

function fixingRun(runId: string, attemptId: string): LaneRunRecord {
  return runRecord({ runId, attemptIds: [attemptId] });
}

function fixingJournals(runId: string): Map<string, readonly LaneRunJournalEntryRecord[]> {
  return new Map<string, readonly LaneRunJournalEntryRecord[]>([
    [runId, [laneRunConductEntry(`entry-${runId}`, runId, 'fixing', NOW)]],
  ]);
}

describe('deriveConductorSchedule waitingHost', () => {
  it('marks a waiting fix round with its full worktree host and clears it when a slot is free', () => {
    const base = facts({
      runs: [fixingRun(RUN_A, 'attempt-a1')],
      journals: fixingJournals(RUN_A),
      reservations: [reservation({ id: 'res-held', attemptId: 'attempt-b1', hostName: HOST, hostId: `${HOST}-h` })],
      attemptWorkOrderIds: new Map([['attempt-b1', 'wo-active']]),
      workOrders: new Map([
        ['wo-example-1', { repository: 'acme/repo', ownedPaths: ['packages/a'] }],
        ['wo-active', { repository: 'other/repo', ownedPaths: ['packages/z'] }],
      ]),
      runHostNames: new Map([[RUN_A, HOST]]),
      hostLaneLimits: new Map([[HOST, 1]]),
    });
    const full = deriveConductorSchedule(base, NOW);
    const row = full.rows[0]!;
    expect(row.placement).toBe('waiting');
    expect(row.state).toBe('fixing');
    expect(row.admissionWait).toBeNull();
    expect(row.waitingHost).toBe(HOST);

    const free = deriveConductorSchedule(
      facts({
        ...base,
        reservations: [reservation({ id: 'res-held', attemptId: 'attempt-b1', hostName: HOST, hostId: `${HOST}-h`, held: false })],
      }),
      NOW,
    );
    expect(free.rows[0]!.waitingHost).toBeNull();
  });

  it('keeps waitingHost null when cap, overlap, non-fixing state, or unknown host limit applies', () => {
    const traceRecord = {
      passId: 'pass-1',
      nowIso: '2026-10-27T09:59:00.000Z',
      holderId: 'driver-x',
      halted: false,
      progressed: true,
      maxActiveRuns: 1,
      passConcurrency: 1,
      dispatchStaggerMs: 1000,
      runs: [],
      attention: [],
    };
    // Cap reached: a second active run beyond the recorded cap.
    const waitingFixing = facts({
      runs: [fixingRun(RUN_A, 'attempt-a1')],
      journals: fixingJournals(RUN_A),
      attemptWorkOrderIds: new Map([['attempt-b1', 'wo-active']]),
      workOrders: new Map([
        ['wo-example-1', { repository: 'acme/repo', ownedPaths: ['packages/a'] }],
        ['wo-active', { repository: 'other/repo', ownedPaths: ['packages/z'] }],
      ]),
      runHostNames: new Map([[RUN_A, HOST]]),
      hostLaneLimits: new Map([[HOST, 4]]),
    });
    const rowsOf = (schedule: ReturnType<typeof deriveConductorSchedule>) => schedule.rows[0]!;

    // A zero-lane host is refused by admission and is never reported as full.
    const full = deriveConductorSchedule(facts({ ...waitingFixing, hostLaneLimits: new Map([[HOST, 0]]) }), NOW);
    expect(rowsOf(full).waitingHost).toBeNull();

    // Cap reached: a second active run beyond the recorded cap.
    const capped = deriveConductorSchedule(
      facts({
        ...waitingFixing,
        runs: [fixingRun(RUN_B, 'attempt-b1'), fixingRun(RUN_A, 'attempt-a1')],
        journals: new Map<string, readonly LaneRunJournalEntryRecord[]>([
          ...fixingJournals(RUN_A).entries(),
          ...fixingJournals(RUN_B).entries(),
        ]),
        reservations: [
          reservation({ id: 'res-b', attemptId: 'attempt-b1', hostName: HOST, hostId: `${HOST}-h`, slotIndex: 0 }),
        ],
        latestTrace: readConductorPassTrace(traceRecord),
      }),
      NOW,
    );
    expect(rowsOf(capped).admissionWait).not.toBeNull();
    expect(rowsOf(capped).waitingHost).toBeNull();

    // Package overlap: the work order is unreadable, so admission waits on overlap.
    const overlap = deriveConductorSchedule(
      facts({ ...waitingFixing, workOrders: new Map() }),
      NOW,
    );
    expect(rowsOf(overlap).admissionWait).toBe('package-overlap');
    expect(rowsOf(overlap).waitingHost).toBeNull();

    // Non-fixing state: a running row never carries a host wait.
    const running = deriveConductorSchedule(
      facts({
        ...waitingFixing,
        reservations: [reservation({ id: 'res-a', attemptId: 'attempt-a1', hostName: HOST, hostId: `${HOST}-h` })],
      }),
      NOW,
    );
    expect(rowsOf(running).placement).toBe('running');
    expect(rowsOf(running).waitingHost).toBeNull();

    // Missing maps and an unknown host limit.
    const noMaps = deriveConductorSchedule(waitingFixing, NOW);
    expect(rowsOf(noMaps).waitingHost).toBeNull();
    const unknownHost = deriveConductorSchedule(
      facts({
        ...waitingFixing,
        runHostNames: new Map([[RUN_A, 'unlisted-host']]),
        hostLaneLimits: new Map([[HOST, 1]]),
      }),
      NOW,
    );
    expect(rowsOf(unknownHost).waitingHost).toBeNull();

    // Invalid limits: negative, non-integer and NaN all refuse.
    for (const limit of [-1, 1.5, Number.NaN]) {
      const invalid = deriveConductorSchedule(
        facts({
          ...waitingFixing,
          reservations: [reservation({ id: 'res-held', attemptId: 'attempt-b1', hostName: HOST, hostId: `${HOST}-h` })],
          hostLaneLimits: new Map([[HOST, limit]]),
        }),
        NOW,
      );
      expect(rowsOf(invalid).waitingHost).toBeNull();
    }

    // Invalid run host name: traversal-shaped and reserved names never surface.
    for (const hostName of ['box..one', 'constructor', 'prototype', '', 'a b']) {
      const invalidName = deriveConductorSchedule(
        facts({
          ...waitingFixing,
          reservations: [reservation({ id: 'res-held', attemptId: 'attempt-b1', hostName: HOST, hostId: `${HOST}-h` })],
          runHostNames: new Map([[RUN_A, hostName]]),
        }),
        NOW,
      );
      expect(rowsOf(invalidName).waitingHost).toBeNull();
    }

    // A held count below the limit is not full.
    const notFull = deriveConductorSchedule(
      facts({
        ...waitingFixing,
        reservations: [reservation({ id: 'res-held', attemptId: 'attempt-b1', hostName: HOST, hostId: `${HOST}-h` })],
      }),
      NOW,
    );
    expect(rowsOf(notFull).waitingHost).toBeNull();
  });

  it('returns null waitingHost for limit 0 and secret-shaped host names', () => {
    const base = facts({
      runs: [fixingRun(RUN_A, 'attempt-a1')],
      journals: fixingJournals(RUN_A),
      reservations: [reservation({ id: 'res-held', attemptId: 'attempt-b1', hostName: HOST, hostId: `${HOST}-h` })],
      attemptWorkOrderIds: new Map([['attempt-b1', 'wo-active']]),
      workOrders: new Map([
        ['wo-example-1', { repository: 'acme/repo', ownedPaths: ['packages/a'] }],
        ['wo-active', { repository: 'other/repo', ownedPaths: ['packages/z'] }],
      ]),
      runHostNames: new Map([[RUN_A, HOST]]),
    });
    const zeroLimit = deriveConductorSchedule(
      facts({ ...base, hostLaneLimits: new Map([[HOST, 0]]) }),
      NOW,
    );
    expect(zeroLimit.rows[0]!.waitingHost).toBeNull();

    const secretHost = deriveConductorSchedule(
      facts({
        ...base,
        reservations: [
          reservation({
            id: 'res-secret',
            attemptId: 'attempt-b1',
            hostName: SECRET_SHAPED_HOST,
            hostId: 'secret-host-id',
          }),
        ],
        runHostNames: new Map([[RUN_A, SECRET_SHAPED_HOST]]),
        hostLaneLimits: new Map([[SECRET_SHAPED_HOST, 1]]),
      }),
      NOW,
    );
    expect(secretHost.rows[0]!.waitingHost).toBeNull();
  });
});

const SNAPSHOT_RUN_ID = `run-${'A'.repeat(26)}`;
const WORK_ORDER_ID = 'wo-example-1';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function snapshotRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: SNAPSHOT_RUN_ID,
    workOrderId: WORK_ORDER_ID,
    state: 'fixing',
    round: 0,
    parkReason: null,
    ownerHold: false,
    prNumber: null,
    minutesInState: 70,
    stageLimitMinutes: 60,
    minutesSinceActivity: 30,
    ...overrides,
  };
}

function snapshotInput(runs: readonly unknown[]): OrchestratorSnapshotInput {
  return {
    takenAt: '2026-12-18T12:00:00.000Z',
    halt: 'clear',
    runs,
    crashedStarts: 0,
    openPrs: [],
    units: [],
    findings: [],
    sourcesUnavailable: [],
  };
}

function build(runs: readonly unknown[]): ReturnType<typeof buildOrchestratorSnapshot> {
  return buildOrchestratorSnapshot(snapshotInput(runs), types.isProxy);
}

describe('orchestrator snapshot waitingHost', () => {
  it('renders waiting-for-host and waiting flag for a fixing run waiting on its worktree host', () => {
    const result = build([snapshotRun({ waitingHost: HOST })]);
    if (!result.ok) {
      throw new Error('fixture must build');
    }
    const run = result.snapshot.runs[0]!;
    expect(run.waitingHost).toBe(HOST);
    expect(run.stuck).toBe('waiting');
    const rendered = renderOrchestratorSnapshot(result.snapshot);
    expect(rendered).toContain(`state=fixing waiting-for-host=${HOST}`);
    expect(rendered).toContain('flag=waiting');
    expect(rendered).not.toContain('flag=OVER');
    // Hash mode inserts the host too: a changed host wait changes the hash.
    const withHash = snapshotHash(result.snapshot, sha256);
    const plainSnapshot = build([snapshotRun()]);
    if (!plainSnapshot.ok || withHash === null) {
      throw new Error('fixture must build and hash');
    }
    expect(withHash).not.toBe(snapshotHash(plainSnapshot.snapshot, sha256));
    const otherHost = build([snapshotRun({ waitingHost: 'box-two' })]);
    if (!otherHost.ok) {
      throw new Error('fixture must build');
    }
    expect(withHash).not.toBe(snapshotHash(otherHost.snapshot, sha256));

    // A run whose host wait is refused renders byte-identically to one without the field.
    const withoutField = build([snapshotRun()]);
    if (!withoutField.ok) {
      throw new Error('fixture must build');
    }
    const plain = renderOrchestratorSnapshot(withoutField.snapshot);
    expect(plain).toContain(`state=fixing`);
    expect(plain).not.toContain('waiting-for-host');
  });

  it('refuses malformed, dot-dot, secret-shaped, or accessor-backed waitingHost on snapshot runs without throwing', () => {
    const refusalCases: readonly unknown[] = [
      7,
      true,
      { value: HOST },
      [HOST],
      { 0: HOST, length: 1 },
      '',
      'box..one',
      'a b',
      SECRET_SHAPED_HOST,
      'x'.repeat(129),
      'constructor',
      'prototype',
      `${SECRET_SHAPED_HOST.slice(0, 10)}..${SECRET_SHAPED_HOST.slice(12)}`,
    ];
    for (const waitingHost of refusalCases) {
      const result = build([snapshotRun({ waitingHost })]);
      if (!result.ok) {
        throw new Error('an optional waitingHost refusal must never fail the build');
      }
      const run = result.snapshot.runs[0]!;
      expect(run.waitingHost).toBeNull();
      expect(result.snapshot.dropped).toBe(1);
      const rendered = renderOrchestratorSnapshot(result.snapshot);
      expect(rendered).not.toContain('waiting-for-host');
      // A fixing run that did not keep a waiting host is never read as waiting.
      expect(rendered).toContain('flag=OVER');
    }

    // Omitted and explicit null change nothing.
    for (const runs of [[snapshotRun()], [snapshotRun({ waitingHost: null })]]) {
      const result = build(runs);
      if (!result.ok) {
        throw new Error('fixture must build');
      }
      expect(result.snapshot.dropped).toBe(0);
      expect(result.snapshot.runs[0]!.waitingHost).toBeNull();
      expect(result.snapshot.runs[0]!.stuck).toBe('over');
    }

    // A non-fixing run never carries a waiting host, even a valid one.
    const running = build([snapshotRun({ state: 'running', waitingHost: HOST })]);
    if (!running.ok) {
      throw new Error('fixture must build');
    }
    expect(running.snapshot.runs[0]!.waitingHost).toBeNull();
    expect(running.snapshot.dropped).toBe(0);

    // A getter-backed waitingHost is refused without invoking the getter.
    let getterCalls = 0;
    const accessorRun: Record<string, unknown> = snapshotRun();
    Object.defineProperty(accessorRun, 'waitingHost', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return HOST;
      },
    });
    const accessor = build([accessorRun]);
    if (!accessor.ok) {
      throw new Error('an accessor-backed optional fact must never fail the build');
    }
    expect(accessor.snapshot.runs[0]!.waitingHost).toBeNull();
    expect(accessor.snapshot.dropped).toBe(1);
    expect(getterCalls).toBe(0);

    // orchestratorRunStuck: a valid host wait reads as waiting; a refused one does not.
    const waitingDecision = orchestratorRunStuck(snapshotRun({ waitingHost: HOST }), types.isProxy);
    expect(waitingDecision).toBe('waiting');
    for (const waitingHost of [SECRET_SHAPED_HOST, 'box..one', 7, { 0: HOST, length: 1 }]) {
      expect(orchestratorRunStuck(snapshotRun({ waitingHost }), types.isProxy)).toBe('over');
    }
    expect(orchestratorRunStuck(snapshotRun(), types.isProxy)).toBe('over');

    // A getter-backed fact never turns the run into waiting and never invokes the getter.
    let stuckGetterCalls = 0;
    const stuckAccessorRun: Record<string, unknown> = snapshotRun({ minutesInState: 70, stageLimitMinutes: 60 });
    Object.defineProperty(stuckAccessorRun, 'waitingHost', {
      enumerable: true,
      get() {
        stuckGetterCalls += 1;
        return HOST;
      },
    });
    expect(orchestratorRunStuck(stuckAccessorRun, types.isProxy)).toBe('over');
    expect(stuckGetterCalls).toBe(0);
  });

  it('reads an explicit undefined waitingHost as an omitted host and counts no dropped fact', () => {
    const result = build([snapshotRun({ waitingHost: undefined })]);
    if (!result.ok) {
      throw new Error('fixture must build');
    }
    // An explicit `undefined` carries no host: it is not a malformed fact, so
    // no field is dropped and the run reads exactly like one without the field.
    expect(result.snapshot.dropped).toBe(0);
    expect(result.snapshot.runs[0]!.waitingHost).toBeNull();
    expect(result.snapshot.runs[0]!.stuck).toBe('over');

    const withoutField = build([snapshotRun()]);
    if (!withoutField.ok) {
      throw new Error('fixture must build');
    }
    const rendered = renderOrchestratorSnapshot(result.snapshot);
    expect(rendered).toBe(renderOrchestratorSnapshot(withoutField.snapshot));
    expect(rendered).not.toContain('waiting-for-host');
    expect(rendered).toContain('flag=OVER');

    // Any other optional field that is there without a value stays a dropped fact.
    const other = build([snapshotRun({ minutesInState: undefined })]);
    expect(other.ok && other.snapshot.dropped).toBe(1);

    // The stuck decision reads the explicit undefined like an omitted host.
    expect(orchestratorRunStuck(snapshotRun({ waitingHost: undefined }), types.isProxy)).toBe('over');
  });
});
