import { describe, expect, it } from 'vitest';

import type { CapacityReservationRecord } from '../../../domain/execution-records.js';
import type { HostPressureReading } from '../../../domain/host-pressure-reading.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunPremergeKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { MAX_ORPHAN_RESERVATION_SCAN, MAX_RUN_SCAN } from '../../../domain/orphan-reservations.js';
import { RECEIPT_CARRY_MAX_PATHS } from '../../../domain/receipt-carry.js';
import type { RecordHostThrottleShadowRequest } from '../../ports/in/RecordHostThrottleShadowPort.in-port.js';
import type { HostPressureRequest } from '../../ports/out/HostPressurePort.out-port.js';
import type {
  HostThrottleShadowAppendResult,
  HostThrottleShadowRow,
  HostThrottleShadowSignals,
} from '../../ports/out/HostThrottleShadowJournalPort.out-port.js';
import { RecordHostThrottleShadowUseCase } from '../RecordHostThrottleShadowUseCase.use-case.js';

const NOW = '2026-12-21T12:00:00.000Z';
const runIdOf = (index: number): string => `run-01JB${String(index).padStart(22, 'B')}`;
const serialize = (value: unknown): string => JSON.stringify(value);

/** Append a raw JSON key to a serialized object, for reserved-key hostilities JSON.stringify drops. */
const withRawKey = (json: string, rawPair: string): string => `${json.slice(0, -1)},${rawPair}}`;

/** Append a raw JSON key inside the single object of a serialized one-element array. */
const withRawKeyInElement = (json: string, rawPair: string): string => `[${withRawKey(json.slice(1, -1), rawPair)}]`;

interface FakeTimer {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
}

/** A deterministic timer and clock: nothing waits on the wall clock and no real sleep is used. */
class FakeTimers {
  now = 0;
  private nextId = 1;
  private timers: FakeTimer[] = [];

  readonly set = (callback: () => void, delayMs: number): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.push({ id, at: this.now + delayMs, callback });
    return id;
  };

  readonly clear = (handle: unknown): void => {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  };

  readonly pending = (): number => this.timers.length;

  readonly fire = (): void => {
    const due = this.timers.filter((timer) => timer.at <= this.now);
    this.timers = this.timers.filter((timer) => timer.at > this.now);
    for (const timer of due) {
      timer.callback();
    }
  };
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 32; index += 1) {
    await Promise.resolve();
  }
};

function fullReading(paths: readonly string[] = ['/wt-host-a', '/']): HostPressureReading {
  return {
    psi: {
      cpu: { someAvg10: 1, fullAvg10: 2, someAvg300: 3, fullAvg300: 4 },
      memory: { someAvg10: 5, fullAvg10: 6, someAvg300: 7, fullAvg300: 8 },
      io: { someAvg10: 9, fullAvg10: 10, someAvg300: 11, fullAvg300: 12 },
    },
    memAvailableBytes: 1_000_000_000,
    freeBytesByPath: Object.fromEntries(paths.map((path) => [path, path === '/' ? 2_000_000_000 : 3_000_000_000])),
    btrfsCommitStats: { commits: 13, lastCommitMs: 14, maxCommitMs: 15 },
    gateSlot: { heldSlots: 2, queueDepth: 3, oldestWaitSeconds: 4 },
  };
}

function unknownReading(paths: readonly string[] = ['/wt-host-a', '/']): HostPressureReading {
  const unknownPsi = { someAvg10: 'unknown', fullAvg10: 'unknown', someAvg300: 'unknown', fullAvg300: 'unknown' } as const;
  return {
    psi: { cpu: unknownPsi, memory: unknownPsi, io: unknownPsi },
    memAvailableBytes: 'unknown',
    freeBytesByPath: Object.fromEntries(paths.map((path) => [path, 'unknown' as const])),
    btrfsCommitStats: 'unknown',
    gateSlot: { heldSlots: 'unknown', queueDepth: 'unknown', oldestWaitSeconds: 'unknown' },
  };
}

function pressure(hostName: string): HostPressureRequest {
  return { paths: [`/wt-${hostName}`, '/'] };
}

function request(hostNames: readonly string[], deadlineMs?: number): RecordHostThrottleShadowRequest {
  return {
    hosts: hostNames.map((hostName) => ({ hostName, configuredMaxLanes: 14, pressure: pressure(hostName) })),
    nowIso: NOW,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  };
}

function reservation(attemptId: string, hostName: string): CapacityReservationRecord {
  return {
    id: `res-${attemptId}`,
    attemptId,
    hostId: 'local',
    hostName,
    slotIndex: 0,
    held: true,
    seatTool: null,
    reservedAtIso: NOW,
    releasedAtIso: null,
  };
}

function run(runId: string, attemptIds: readonly string[]): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId: 'wo-1',
    tier: 1,
    seatPlanRef: 'e'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [...attemptIds],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
  };
}

function conduct(runId: string, state: string): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: `01JB${String(state.length).padStart(22, '0')}`,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: state as LaneRunJournalEntryRecord['state'],
  };
}

interface HarnessOptions {
  readonly readImpl?: (probe: HostPressureRequest) => Promise<string | Uint8Array>;
  readonly reservations?: readonly CapacityReservationRecord[];
  readonly reservationsImpl?: () => Promise<string | Uint8Array>;
  readonly runs?: readonly LaneRunRecord[];
  readonly runsImpl?: () => Promise<string | Uint8Array>;
  readonly statesByRun?: ReadonlyMap<string, string>;
  readonly entriesImpl?: (runId: string) => Promise<string | Uint8Array>;
  readonly appendImpl?: (row: HostThrottleShadowRow) => Promise<HostThrottleShadowAppendResult>;
  readonly timers?: FakeTimers;
}

function harness(options: HarnessOptions = {}) {
  const timers = options.timers ?? new FakeTimers();
  const attemptedRows: HostThrottleShadowRow[] = [];
  const rows: HostThrottleShadowRow[] = [];
  const journalReads: string[] = [];

  const hostPressure = {
    readHostPressure:
      options.readImpl ??
      (async (probe: HostPressureRequest): Promise<string | Uint8Array> =>
        serialize({ outcome: 'ok', reading: fullReading(probe.paths) })),
  };
  const journal = {
    append: async (row: HostThrottleShadowRow): Promise<HostThrottleShadowAppendResult> => {
      attemptedRows.push(row);
      const result: HostThrottleShadowAppendResult =
        options.appendImpl === undefined ? { outcome: 'appended' } : await options.appendImpl(row);
      if (result?.outcome === 'appended') {
        rows.push(row);
      }
      return result;
    },
  };
  const executionJournal = {
    listActiveReservations: options.reservationsImpl ?? (async () => serialize(options.reservations ?? [])),
  };
  const laneRunRepo = { list: options.runsImpl ?? (async () => serialize(options.runs ?? [])) };
  const runJournal = {
    listForRun: async (runId: string): Promise<string | Uint8Array> => {
      journalReads.push(runId);
      if (options.entriesImpl !== undefined) {
        return options.entriesImpl(runId);
      }
      const state = options.statesByRun?.get(runId) ?? 'running';
      return serialize([conduct(runId, state)]);
    },
  };
  const deps = {
    hostPressure,
    journal,
    executionJournal,
    laneRunRepo,
    runJournal,
    setTimer: timers.set,
    clearTimer: timers.clear,
    nowMs: (): number => timers.now,
  };
  return { useCase: new RecordHostThrottleShadowUseCase(deps), attemptedRows, rows, journalReads, timers };
}

const exactSignals: HostThrottleShadowSignals = {
  memAvailableBytes: 1_000_000_000,
  psiCpuSome10: 1,
  psiCpuSome300: 3,
  psiCpuFull10: 2,
  psiCpuFull300: 4,
  psiMemorySome10: 5,
  psiMemorySome300: 7,
  psiMemoryFull10: 6,
  psiMemoryFull300: 8,
  psiIoSome10: 9,
  psiIoSome300: 11,
  psiIoFull10: 10,
  psiIoFull300: 12,
  worktreeFreeBytes: 3_000_000_000,
  rootFreeBytes: 2_000_000_000,
  btrfsCommitMs: 14,
  gateQueueDepth: 3,
  gateWaitMs: 4_000,
  gateHeldSlots: 2,
};

const carry = {
  attemptId: 'a1',
  fromHeadSha: 'a'.repeat(40),
  toHeadSha: 'b'.repeat(40),
  mainParentSha: 'c'.repeat(40),
  mainRangeBaseSha: 'd'.repeat(40),
  changedPaths: ['src/a.ts'],
  decidedAtIso: NOW,
  reason: 'base-merge-clean',
};

const nullSignals: HostThrottleShadowSignals = Object.fromEntries(
  Object.keys(exactSignals).map((key) => [key, null]),
) as unknown as HostThrottleShadowSignals;

/** Start one pass, let it reach the hanging call, then move the clock to `atMs` and fire the due timers. */
async function runUntil(h: ReturnType<typeof harness>, hostNames: readonly string[], atMs = 5_000) {
  const pending = h.useCase.recordHostThrottleShadow(request(hostNames, 5_000));
  await flush();
  expect(h.timers.pending()).toBeGreaterThan(0);
  h.timers.now = atMs;
  h.timers.fire();
  return pending;
}

/** The recorded result, naming only the counts that are not zero. */
const recorded = (counts: object) => ({
  outcome: 'recorded', appended: 0, unavailable: 0, notSampled: 0, appendRefused: 0, appendUnknown: 0, ...counts,
});

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

const okProbe = (): string => serialize({ outcome: 'ok', reading: fullReading() });

describe('RecordHostThrottleShadowUseCase', () => {
  it('appends one ok row with the exact signals of a full reading', async () => {
    const h = harness();

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual(recorded({ appended: 1 }));
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({
      kind: 'host-throttle-shadow',
      recordedAtIso: NOW,
      hostName: 'host-a',
      configuredMaxLanes: 14,
      activeRuns: 0,
      continuingPending: 0,
      lookAheadGateDemand: 0,
      reasonCode: 'ok',
    });
    expect(h.rows[0].signals).toEqual(exactSignals);
  });

  it('records an unavailable probe as a sample-unavailable row of nulls', async () => {
    const h = harness({ readImpl: async () => serialize({ outcome: 'unavailable', reason: 'command-failed' }) });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual(recorded({ appended: 1, unavailable: 1 }));
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ reasonCode: 'sample-unavailable', signals: nullSignals });
  });

  it('maps every unread field of an ok reading to null, never zero', async () => {
    const h = harness({ readImpl: async () => serialize({ outcome: 'ok', reading: unknownReading() }) });

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ reasonCode: 'sample-unavailable', signals: nullSignals });
  });

  it.each([
    ['memAvailableBytes', '"memAvailableBytes":1000000000', '"memAvailableBytes":'],
    ['worktreeFreeBytes', '"/wt-host-a":3000000000', '"/wt-host-a":'],
    ['btrfsCommitMs', '"lastCommitMs":14', '"lastCommitMs":'],
    ['gateQueueDepth', '"queueDepth":3', '"queueDepth":'],
    ['gateWaitMs', '"oldestWaitSeconds":4', '"oldestWaitSeconds":'],
    ['psiCpuSome10', '"someAvg10":1,', '"someAvg10":'],
  ])('makes only %s null when its value cannot be stored', async (signal, stored, key) => {
    for (const value of ['-0', '9007199254740992', '1e400']) {
      const raw = okProbe().replace(stored, `${key}${value}${stored.endsWith(',') ? ',' : ''}`);
      expect(raw).not.toBe(okProbe());
      const h = harness({ readImpl: async () => raw });

      await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(h.rows[0].signals, value).toEqual({ ...exactSignals, [signal]: null });
      expect(h.rows[0].reasonCode).toBe('ok');
    }
  });

  it('appends nothing after the deadline', async () => {
    const timers = new FakeTimers();
    let answerProbe: ((result: string) => void) | undefined;
    const h = harness({
      timers,
      readImpl: (probe) => {
        if (probe.paths[0] === '/wt-host-b') {
          timers.now = 5_000;
          return Promise.resolve(okProbe());
        }
        return new Promise<string>((resolve) => {
          answerProbe = resolve;
        });
      },
    });

    const result = await runUntil(h, ['host-a', 'host-b']);

    expect(result).toEqual(recorded({ unavailable: 2 }));
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);

    // The probe answer arrives after the deadline: it is never turned into a row.
    answerProbe?.(okProbe());
    await flush();
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);
  });

  const hangingFacts: readonly (readonly [string, HarnessOptions])[] = [
    ['reservation read', { reservationsImpl: never }],
    ['run read', { runsImpl: never }],
    [
      'run-journal read',
      { reservations: [reservation('d1', 'host-a')], runs: [run(runIdOf(7), ['d1'])], entriesImpl: never },
    ],
  ];

  it.each(hangingFacts)('records a facts-unavailable row when a %s uses up its half of the time', async (_l, options) => {
    const h = harness(options);

    expect(await runUntil(h, ['host-a'], 2_500)).toEqual(recorded({ appended: 1 }));
    expect(h.rows[0]).toMatchObject({ reasonCode: 'facts-unavailable', signals: exactSignals });
    expect(h.timers.pending()).toBe(0);
  });

  it.each(hangingFacts)('counts a host as not sampled when a %s uses up all of the time', async (_l, options) => {
    let probes = 0;
    const h = harness({ ...options, readImpl: async () => { probes += 1; return okProbe(); } });

    expect(await runUntil(h, ['host-a'])).toEqual(recorded({ notSampled: 1 }));
    expect(probes).toBe(0);
    expect(h.attemptedRows).toHaveLength(0);
  });

  it('records a host answered before the deadline and counts a late host only as unavailable', async () => {
    const h = harness({
      readImpl: async (probe) => (probe.paths[0] === '/wt-host-b' ? never<string>() : okProbe()),
    });

    const result = await runUntil(h, ['host-a', 'host-b']);

    expect(result).toEqual(recorded({ appended: 1, unavailable: 1 }));
    expect(h.attemptedRows.map((row) => row.hostName)).toEqual(['host-a']);
  });

  it('counts an append that commits after the deadline as unknown, never as refused', async () => {
    let commit: (result: HostThrottleShadowAppendResult) => void = () => undefined;
    const h = harness({ appendImpl: () => new Promise((resolve) => { commit = resolve; }) });

    const result = await runUntil(h, ['host-a']);

    expect(h.rows).toHaveLength(0);
    commit({ outcome: 'appended' });
    await flush();
    expect(h.rows).toHaveLength(1);
    expect(result).toEqual(recorded({ appendUnknown: 1 }));
  });

  it('starts no further append once one append has used up the deadline', async () => {
    const timers = new FakeTimers();
    const h = harness({
      timers,
      appendImpl: async () => {
        timers.now = 5_000;
        return { outcome: 'appended' };
      },
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b'], 5_000));

    expect(result).toEqual(recorded({ appendRefused: 1, appendUnknown: 1 }));
    expect(h.attemptedRows.map((row) => row.hostName)).toEqual(['host-a']);
  });

  it.each<readonly [string, () => Promise<HostThrottleShadowAppendResult>]>([
    ['refused', async () => ({ outcome: 'refused', reasonCode: 'store-unreadable' })],
    ['throwing', async () => { throw new Error('journal broke'); }],
    ['null-answering', async () => null as unknown as HostThrottleShadowAppendResult],
  ])('counts a %s append without retrying it or stopping other hosts', async (_label, answer) => {
    const h = harness({
      appendImpl: async (row) => (row.hostName === 'host-a' ? answer() : { outcome: 'appended' }),
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b']));

    expect(result).toEqual(recorded({ appended: 1, appendRefused: 1 }));
    expect(h.attemptedRows.map((row) => row.hostName)).toEqual(['host-a', 'host-b']);
    expect(h.rows.map((row) => row.hostName)).toEqual(['host-b']);
  });

  it('derives the three counts exactly', async () => {
    const r1 = runIdOf(1);
    const r2 = runIdOf(2);
    const h = harness({
      reservations: [reservation('a1', 'host-a'), reservation('a2', 'host-a'), reservation('a3', 'host-a')],
      runs: [run(r1, ['a1']), run(r2, ['a2'])],
      statesByRun: new Map([
        [r1, 'gating'],
        [r2, 'ready'],
      ]),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b']));

    const hostA = h.rows.find((row) => row.hostName === 'host-a');
    const hostB = h.rows.find((row) => row.hostName === 'host-b');
    expect(hostA).toMatchObject({ activeRuns: 2, continuingPending: 1, lookAheadGateDemand: 1 });
    expect(hostB).toMatchObject({ activeRuns: 0, continuingPending: 0, lookAheadGateDemand: 0 });
    expect(h.journalReads).toEqual([r1, r2]);
  });

  it.each([
    ['two attempts', ['e1', 'e2']],
    ['one attempt', ['e1', 'e1']],
  ])('counts a run holding reservations on two hosts through %s on each host', async (_label, attempts) => {
    const r1 = runIdOf(8);
    const h = harness({
      reservations: [reservation(attempts[0], 'host-a'), reservation(attempts[1], 'host-b')],
      runs: [run(r1, [...new Set(attempts)])],
      statesByRun: new Map([[r1, 'ready']]),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b']));

    expect(h.rows).toHaveLength(2);
    for (const row of h.rows) {
      expect(row).toMatchObject({ activeRuns: 1, continuingPending: 0, lookAheadGateDemand: 1 });
    }
    expect(h.journalReads).toEqual([r1]);
  });

  it.each<readonly [string, object, readonly string[], string, string]>([
    ['a null host and an active run', { hostName: null }, ['u1'], 'running', 'facts-unavailable'],
    ['no host field and an active run', { hostName: undefined }, ['u1'], 'running', 'facts-unavailable'],
    ['an invalid host and an active run', { hostName: '../etc' }, ['u1'], 'running', 'facts-unavailable'],
    ['a null host and no run', { hostName: null }, [], 'running', 'facts-unavailable'],
    ['a null host and a finished run', { hostName: null }, ['u1'], 'merged', 'ok'],
    ['an undeclared seat tool', { seatTool: 'other' }, ['u1'], 'running', 'facts-unavailable'],
    ['an undeclared host kind', { hostKind: 'other' }, ['u1'], 'running', 'facts-unavailable'],
    ['declared kinds', { seatTool: 'agy', hostKind: 'opencode' }, ['u1'], 'running', 'ok'],
  ])('reads a held reservation with %s as known or unknown facts', async (_label, fields, attempts, state, reason) => {
    const r1 = runIdOf(10);
    const h = harness({
      reservations: [{ ...reservation('u1', 'host-a'), ...fields }],
      runs: [run(r1, attempts)],
      statesByRun: new Map([[r1, state]]),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.rows[0].reasonCode).toBe(reason);
  });

  it('reports the facts failure when the probe failed as well', async () => {
    const h = harness({ readImpl: async () => 'null', runsImpl: async () => 'null' });

    expect(await h.useCase.recordHostThrottleShadow(request(['host-a']))).toEqual(recorded({ appended: 1, unavailable: 1 }));
    expect(h.rows[0]).toMatchObject({ reasonCode: 'facts-unavailable', signals: nullSignals });
  });

  it('excludes terminal runs and runs at or after gating from the counts', async () => {
    const r1 = runIdOf(3);
    const r2 = runIdOf(4);
    const r3 = runIdOf(5);
    const h = harness({
      reservations: [reservation('b1', 'host-a'), reservation('b2', 'host-a'), reservation('b3', 'host-a')],
      runs: [run(r1, ['b1']), run(r2, ['b2']), run(r3, ['b3'])],
      statesByRun: new Map([
        [r1, 'merged'],
        [r2, 'brief-check'],
        [r3, 'gating'],
      ]),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.rows[0]).toMatchObject({ activeRuns: 2, continuingPending: 0, lookAheadGateDemand: 0 });
  });

  it('reads exact counts from a store of 2000 runs and a journal of 400 entries', async () => {
    const count = 2_000;
    const reservations = Array.from({ length: count }, (_, index) => reservation(`c${index}`, 'host-a'));
    const runs = Array.from({ length: count }, (_, index) => run(runIdOf(index + 100), [`c${index}`]));
    const entries = [
      ...Array.from({ length: 399 }, (_, index) => ({
        ...conduct(runIdOf(100), 'dispatching'),
        entryId: `01JB${String(index).padStart(22, '0')}`,
      })),
      conduct(runIdOf(100), 'gating'),
    ];
    const h = harness({
      reservations,
      runs,
      entriesImpl: async (runId) => serialize(runId === runIdOf(100) ? entries : [conduct(runId, 'ready')]),
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual(recorded({ appended: 1 }));
    expect(h.rows[0]).toMatchObject({ activeRuns: 2_000, continuingPending: 0, lookAheadGateDemand: 1_999 });
    expect(h.journalReads).toHaveLength(count);
  });

  it('records facts-unavailable for a list above its bound instead of cutting it', async () => {
    const h = harness({
      runs: Array.from({ length: MAX_RUN_SCAN + 1 }, (_, index) => run(runIdOf(index + 100), [])),
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual(recorded({ appended: 1 }));
    expect(h.rows[0]).toMatchObject({ reasonCode: 'facts-unavailable', signals: exactSignals });
    expect(h.rows[0]).toMatchObject({ activeRuns: 0, continuingPending: 0, lookAheadGateDemand: 0 });
    expect(h.journalReads).toHaveLength(0);
  });

  it.each<readonly [string, HarnessOptions]>([
    [
      'reservation list',
      { reservations: Array.from({ length: MAX_ORPHAN_RESERVATION_SCAN + 1 }, (_, i) => reservation(`r${i}`, 'host-a')) },
    ],
    [
      'run journal',
      {
        reservations: [reservation('d2', 'host-a')],
        runs: [run(runIdOf(9), ['d2'])],
        entriesImpl: async (runId) => serialize(Array.from({ length: 4_097 }, () => conduct(runId, 'running'))),
      },
    ],
  ])('records facts-unavailable for a %s above its bound', async (_label, options) => {
    const h = harness(options);

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.rows[0]).toMatchObject({ reasonCode: 'facts-unavailable', activeRuns: 0, continuingPending: 0 });
  });

  it.each<readonly [string, () => Promise<string>]>([
    ['rejects', async () => { throw new Error('store unreadable'); }],
    ['throws at once', () => { throw new Error('store unreadable'); }],
  ])('records facts-unavailable rows when a facts store %s', async (_label, reservationsImpl) => {
    const h = harness({ reservationsImpl });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual(recorded({ appended: 1 }));
    expect(h.rows[0]).toMatchObject({ reasonCode: 'facts-unavailable', signals: exactSignals });
    expect(h.rows[0]).toMatchObject({ activeRuns: 0, continuingPending: 0, lookAheadGateDemand: 0 });
  });

  it('refuses two entries with one host name', async () => {
    const h = harness();

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-a']));

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);
  });

  const hostWith = (overrides: object): unknown => {
    const base = request(['host-a']);
    return { ...base, hosts: [{ ...base.hosts[0], ...overrides }] };
  };

  it.each<readonly [string, unknown]>([
    ['no host', request([])],
    ['more than eight hosts', request(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9'])],
    ['a host name with a path character', request(['../etc'])],
    ['a traversal probe path', hostWith({ pressure: { paths: ['/wt/../etc'] } })],
    ['a relative probe path', hostWith({ pressure: { paths: ['wt'] } })],
    ['a gate slot count of 0', hostWith({ pressure: { paths: ['/'], gateSlotCount: 0 } })],
    ['a gate slot count of 65', hostWith({ pressure: { paths: ['/'], gateSlotCount: 65 } })],
    ['a deadline of 0', request(['host-a'], 0)],
    ['a deadline above 30000', request(['host-a'], 30_001)],
    ['a time without a zone', { ...request(['host-a']), nowIso: '2026-12-21T12:00:00' }],
  ])('refuses %s and reads and appends nothing', async (_label, bad) => {
    let reads = 0;
    const h = harness({
      readImpl: async () => { reads += 1; return okProbe(); },
      reservationsImpl: async () => { reads += 1; return '[]'; },
    });

    const result = await h.useCase.recordHostThrottleShadow(bad as RecordHostThrottleShadowRequest);

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(reads).toBe(0);
    expect(h.attemptedRows).toHaveLength(0);
  });

  it('accepts a host named unknown', async () => {
    const h = harness();

    await h.useCase.recordHostThrottleShadow(request(['unknown']));

    expect(h.rows.map((row) => row.hostName)).toEqual(['unknown']);
  });

  describe('hostile boundary input', () => {
    const requestCases: readonly (readonly [string, string])[] = [
      ['text that does not parse', '{not json'],
      ['a missing field', serialize({ hosts: request(['host-a']).hosts })],
      ['a null', 'null'],
      ['a wrong type', serialize({ ...request(['host-a']), hosts: 42 })],
      ['an unknown key', withRawKey(serialize(request(['host-a'])), '"surprise":1')],
      ['a reserved key', withRawKey(serialize(request(['host-a'])), '"__proto__":{}')],
      ['a reserved __proto__ key holding null', withRawKey(serialize(request(['host-a'])), '"__proto__":null')],
      [
        'an array-like object where an array is declared',
        serialize({ ...request(['host-a']), hosts: { 0: request(['host-a']).hosts[0], length: 1 } }),
      ],
    ];

    it.each(requestCases)('refuses a request with %s as invalid-request', async (_label, raw) => {
      const h = harness();

      const result = await h.useCase.recordHostThrottleShadow(raw as unknown as RecordHostThrottleShadowRequest);

      expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
      expect(h.attemptedRows).toHaveLength(0);
      expect(h.rows).toHaveLength(0);
    });

    const probeCases: readonly (readonly [string, string])[] = [
      ['text that does not parse', '{not json'],
      ['a missing field', serialize({ outcome: 'ok' })],
      ['a null', 'null'],
      ['a wrong type', serialize({ outcome: 'ok', reading: 'wrong' })],
      ['an unknown key', withRawKey(okProbe(), '"surprise":1')],
      ['a reserved key', withRawKey(okProbe(), '"constructor":1')],
      ['a reserved __proto__ key holding null', withRawKey(okProbe(), '"__proto__":null')],
      [
        'an array-like object where an array is declared',
        serialize({
          outcome: 'ok',
          reading: { ...fullReading(), freeBytesByPath: { 0: 1, length: 1 } },
        }),
      ],
    ];

    it.each(probeCases)('records a probe answer with %s as sample-unavailable', async (_label, raw) => {
      const h = harness({ readImpl: async () => raw });

      const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(result).toEqual(recorded({ appended: 1, unavailable: 1 }));
      expect(h.rows[0]).toMatchObject({ reasonCode: 'sample-unavailable', signals: nullSignals });
    });

    const storeCases: readonly (readonly [string, string])[] = [
      ['text that does not parse', '{not json'],
      ['a missing field', serialize([{ held: true }])],
      ['a null', 'null'],
      ['a wrong type', serialize({ held: true })],
      ['an array-like object where an array is declared', serialize({ 0: reservation('a1', 'host-a'), length: 1 })],
    ];

    it.each(storeCases)('records a store answer with %s as facts-unavailable', async (_label, raw) => {
      const h = harness({ reservationsImpl: async () => raw });

      const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(result).toEqual(recorded({ appended: 1 }));
      expect(h.rows[0]).toMatchObject({ reasonCode: 'facts-unavailable', signals: exactSignals });
    });

    const heldRun = runIdOf(12);
    const storesWith = (field: keyof HarnessOptions, raw: string): HarnessOptions => ({
      reservations: [reservation('a2', 'host-a')],
      runs: [run(heldRun, ['a2'])],
      [field]: async () => raw,
    });
    const reasonOf = async (options: HarnessOptions): Promise<string> => {
      const h = harness(options);
      await h.useCase.recordHostThrottleShadow(request(['host-a']));
      return h.rows[0].reasonCode;
    };
    const stores: readonly (readonly [string, keyof HarnessOptions, object])[] = [
      ['reservation', 'reservationsImpl', reservation('a2', 'host-a')],
      ['run', 'runsImpl', run(heldRun, ['a2'])],
      ['run journal entry', 'entriesImpl', conduct(heldRun, 'running')],
    ];

    it.each(stores)('refuses an unknown or reserved key in a stored %s that reads without it', async (_l, field, item) => {
      const clean = serialize([item]);

      expect(await reasonOf(storesWith(field, clean))).toBe('ok');
      for (const pair of ['"surprise":1', '"prototype":1', '"constructor":1', '"__proto__":null', '"__proto__":{}']) {
        const raw = withRawKeyInElement(clean, pair);
        expect(Object.keys((JSON.parse(raw) as object[])[0])).toHaveLength(Object.keys(item).length + 1);
        expect(await reasonOf(storesWith(field, raw)), pair).toBe('facts-unavailable');
      }
    });

    it.each(stores)('reads a stored %s of schema version 1 and refuses version 2', async (_label, field, item) => {
      const versionFields = 'version' in item ? ['version', 'schemaVersion'] : ['schemaVersion'];
      for (const key of versionFields) {
        expect(await reasonOf(storesWith(field, serialize([{ ...item, [key]: 1 }]))), key).toBe('ok');
        expect(await reasonOf(storesWith(field, serialize([{ ...item, [key]: 2 }]))), key).toBe('facts-unavailable');
      }
    });

    const premergeKeyRead = laneRunPremergeKey(heldRun, 0, 'b'.repeat(12));
    const premergeKey = premergeKeyRead.ok ? premergeKeyRead.key : null;
    const inRun = (fields: object): HarnessOptions =>
      storesWith('runsImpl', serialize([{ ...run(heldRun, ['a2']), parkCount: 1, ...fields }]));
    const inEntry = (fields: object): HarnessOptions =>
      storesWith('entriesImpl', serialize([{ ...conduct(heldRun, 'running'), state: null, ...fields }]));

    it('reads a carry of as many changed paths as the carry reader accepts and refuses one more', async () => {
      const carryOf = (count: number): HarnessOptions =>
        inEntry({
          kind: 'intent', key: premergeKey,
          carry: { ...carry, changedPaths: Array.from({ length: count }, (_, index) => `src/${index}.ts`) },
        });

      expect(await reasonOf(carryOf(RECEIPT_CARRY_MAX_PATHS))).toBe('ok');
      expect(await reasonOf(carryOf(RECEIPT_CARRY_MAX_PATHS + 1))).toBe('facts-unavailable');
    });

    const finding = { findingId: 'f-1', severity: 'major', summary: 'a finding', filePath: 'src/a.ts', line: 3 };
    const park = { reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running', questionId: null };
    const retry = { step: 'code-review', head12: '0123456789ab', count: 2, nextRetryAtIso: NOW };
    const gateFailure = {
      name: 'command 2: yarn test', exitCode: 1, cause: null, durationMs: 12, outputDigest: null, outputTail: null,
    };
    it.each<readonly [string, (extra: object) => HarnessOptions]>([
      ['cursors', (extra) => inRun({ cursors: { 'first-pass': 0, fix: null, review: null, ...extra } })],
      ['park record', (extra) => inRun({ parked: { ...park, ...extra } })],
      ['park finding', (extra) => inRun({ parked: { ...park, findings: [{ ...finding, ...extra }] } })],
      ['lease', (extra) => inRun({ lease: { holderId: 'driver-1', fence: 3, leaseUntilIso: NOW, ...extra } })],
      ['review transport retry', (extra) => inRun({ reviewTransportRetry: { ...retry, ...extra } })],
      ['seat escalation', (extra) => inRun({ seatEscalation: { seat: 's-1', freshSession: true, findings: [], ...extra } })],
      ['unreadable CI counter', (extra) => inRun({ ciUnreadable: { head12: '0123456789ab', count: 2, ...extra } })],
      ['carry', (extra) => inEntry({ kind: 'intent', key: premergeKey, carry: { ...carry, ...extra } })],
      [
        'gate failure',
        (extra) =>
          inEntry({
            kind: 'result', key: premergeKey, outcome: 'completed', reasonCode: 'gate-failed',
            gateFailure: { ...gateFailure, ...extra },
          }),
      ],
    ])('reads a nested %s with its exact keys and refuses an unknown key in it', async (_label, build) => {
      expect(await reasonOf(build({}))).toBe('ok');
      expect(await reasonOf(build({ surprise: 1 }))).toBe('facts-unavailable');
    });

    /** The same valid document, padded with white space to exactly `bytes`. */
    const padded = (json: string, bytes: number): string => json.padEnd(bytes, ' ');

    it.each(stores)('reads a stored %s answer of 8 MiB and refuses one byte more', async (_label, field, item) => {
      const limit = 8 * 1024 * 1024;

      expect(await reasonOf(storesWith(field, padded(serialize([item]), limit)))).toBe('ok');
      expect(await reasonOf(storesWith(field, padded(serialize([item]), limit + 1)))).toBe('facts-unavailable');
    });

    it('reads a probe answer of 64 KiB and refuses one byte more', async () => {
      expect(await reasonOf({ readImpl: async () => padded(okProbe(), 65_536) })).toBe('ok');
      expect(await reasonOf({ readImpl: async () => padded(okProbe(), 65_537) })).toBe('sample-unavailable');
    });
  });
});
