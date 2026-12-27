import { describe, expect, it } from 'vitest';

import type { CapacityReservationRecord } from '../../../domain/execution-records.js';
import type { HostPressureReading } from '../../../domain/host-pressure-reading.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { MAX_ORPHAN_RESERVATION_SCAN, MAX_RUN_SCAN } from '../../../domain/orphan-reservations.js';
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
const withRawKeyInElement = (json: string, rawPair: string): string =>
  `[${json.slice(1, -1)},${rawPair}]`;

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

function freeBytesFor(paths: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const path of paths) {
    out[path] = path === '/' ? 2_000_000_000 : 3_000_000_000;
  }
  return out;
}

function fullReading(paths: readonly string[] = ['/wt-host-a', '/']): HostPressureReading {
  return {
    psi: {
      cpu: { someAvg10: 1, fullAvg10: 2, someAvg300: 3, fullAvg300: 4 },
      memory: { someAvg10: 5, fullAvg10: 6, someAvg300: 7, fullAvg300: 8 },
      io: { someAvg10: 9, fullAvg10: 10, someAvg300: 11, fullAvg300: 12 },
    },
    memAvailableBytes: 1_000_000_000,
    freeBytesByPath: freeBytesFor(paths),
    btrfsCommitStats: { commits: 13, lastCommitMs: 14, maxCommitMs: 15 },
    gateSlot: { heldSlots: 2, queueDepth: 3, oldestWaitSeconds: 4 },
  };
}

function unknownReading(paths: readonly string[] = ['/wt-host-a', '/']): HostPressureReading {
  const unknownPsi = { someAvg10: 'unknown', fullAvg10: 'unknown', someAvg300: 'unknown', fullAvg300: 'unknown' } as const;
  const unknownByPath: Record<string, 'unknown'> = {};
  for (const path of paths) {
    unknownByPath[path] = 'unknown';
  }
  return {
    psi: { cpu: unknownPsi, memory: unknownPsi, io: unknownPsi },
    memAvailableBytes: 'unknown',
    freeBytesByPath: unknownByPath,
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
    seatPlanRef: 'ref',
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
    entryId: `01JB000000000000000000C0${state.length}`,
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
  readonly factsThrow?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const timers = options.timers ?? new FakeTimers();
  const attemptedRows: HostThrottleShadowRow[] = [];
  const rows: HostThrottleShadowRow[] = [];
  const writes = { reservations: 0, runs: 0, runJournal: 0, attempts: 0 };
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
      if (result.outcome === 'appended') {
        rows.push(row);
      }
      return result;
    },
  };
  const executionJournal = {
    listActiveReservations: async (): Promise<string | Uint8Array> => {
      if (options.factsThrow === true) {
        throw new Error('reservations unreadable');
      }
      if (options.reservationsImpl !== undefined) {
        return options.reservationsImpl();
      }
      return serialize(options.reservations ?? []);
    },
    saveCapacityReservation: async (): Promise<void> => {
      writes.reservations += 1;
    },
    releaseCapacityReservation: async (): Promise<boolean> => {
      writes.reservations += 1;
      return false;
    },
  };
  const laneRunRepo = {
    list: async (): Promise<string | Uint8Array> => {
      if (options.factsThrow === true) {
        throw new Error('runs unreadable');
      }
      if (options.runsImpl !== undefined) {
        return options.runsImpl();
      }
      return serialize(options.runs ?? []);
    },
    save: async (): Promise<void> => {
      writes.runs += 1;
    },
  };
  const runJournal = {
    listForRun: async (runId: string): Promise<string | Uint8Array> => {
      journalReads.push(runId);
      if (options.entriesImpl !== undefined) {
        return options.entriesImpl(runId);
      }
      const state = options.statesByRun?.get(runId) ?? 'running';
      return serialize([conduct(runId, state)]);
    },
    append: async (): Promise<void> => {
      writes.runJournal += 1;
    },
  };
  const attemptRepo = {
    findAttemptById: async (): Promise<null> => null,
    saveAttempt: async (): Promise<void> => {
      writes.attempts += 1;
    },
  };
  const deps = {
    hostPressure,
    journal,
    executionJournal,
    laneRunRepo,
    runJournal,
    attemptRepo,
    setTimer: timers.set,
    clearTimer: timers.clear,
    nowMs: (): number => timers.now,
  };
  return { useCase: new RecordHostThrottleShadowUseCase(deps), attemptedRows, rows, writes, journalReads, timers };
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

const nullSignals: HostThrottleShadowSignals = Object.fromEntries(
  Object.keys(exactSignals).map((key) => [key, null]),
) as unknown as HostThrottleShadowSignals;

const okProbe = (): string => serialize({ outcome: 'ok', reading: fullReading() });

describe('RecordHostThrottleShadowUseCase', () => {
  it('appends one ok row with the exact signals of a full reading', async () => {
    const h = harness();

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 0 });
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

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 1, appendRefused: 0 });
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].reasonCode).toBe('sample-unavailable');
    expect(h.rows[0].signals).toEqual(nullSignals);
  });

  it('maps every unread field of an ok reading to null, never zero', async () => {
    const h = harness({ readImpl: async () => serialize({ outcome: 'ok', reading: unknownReading() }) });

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].reasonCode).toBe('sample-unavailable');
    expect(h.rows[0].signals).toEqual(nullSignals);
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

    const pending = h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b'], 5_000));
    await flush();
    expect(timers.pending()).toBe(1);

    timers.now = 5_000;
    timers.fire();
    const result = await pending;

    expect(result).toEqual({ outcome: 'recorded', appended: 0, unavailable: 2, appendRefused: 0 });
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);

    // The probe answer arrives after the deadline: it is never turned into a row.
    answerProbe?.(okProbe());
    await flush();
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);
  });

  it('bounds an unanswered facts read by the deadline and appends nothing afterwards', async () => {
    const timers = new FakeTimers();
    const h = harness({
      timers,
      reservationsImpl: () => new Promise<string>(() => undefined),
    });

    const pending = h.useCase.recordHostThrottleShadow(request(['host-a'], 5_000));
    await flush();
    expect(timers.pending()).toBe(1);

    timers.now = 5_000;
    timers.fire();
    const result = await pending;

    expect(result).toEqual({ outcome: 'recorded', appended: 0, unavailable: 1, appendRefused: 0 });
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);
  });

  it('bounds an unanswered run-journal read by the deadline and appends nothing afterwards', async () => {
    const timers = new FakeTimers();
    const r1 = runIdOf(7);
    const h = harness({
      timers,
      reservations: [reservation('d1', 'host-a')],
      runs: [run(r1, ['d1'])],
      entriesImpl: () => new Promise<string>(() => undefined),
    });

    const pending = h.useCase.recordHostThrottleShadow(request(['host-a'], 5_000));
    await flush();
    expect(timers.pending()).toBe(1);

    timers.now = 5_000;
    timers.fire();
    const result = await pending;

    expect(result).toEqual({ outcome: 'recorded', appended: 0, unavailable: 1, appendRefused: 0 });
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);
  });

  it('does not append when the clock reaches the deadline with a completed probe', async () => {
    const timers = new FakeTimers();
    const h = harness({
      timers,
      readImpl: async () => {
        timers.now = 5_000;
        return okProbe();
      },
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a'], 5_000));

    expect(result).toEqual({ outcome: 'recorded', appended: 0, unavailable: 1, appendRefused: 0 });
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);
  });

  it('records a host answered before the deadline and refuses a host that times out', async () => {
    const timers = new FakeTimers();
    const h = harness({
      timers,
      readImpl: async (probe) => {
        if (probe.paths[0] === '/wt-host-b') {
          return new Promise<string>(() => undefined);
        }
        return okProbe();
      },
    });

    const pending = h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b'], 5_000));
    await flush();
    expect(timers.pending()).toBe(1);

    timers.now = 5_000;
    timers.fire();
    const result = await pending;

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 1, appendRefused: 0 });
    expect(h.attemptedRows.map((row) => row.hostName)).toEqual(['host-a']);
    expect(h.rows.map((row) => row.hostName)).toEqual(['host-a']);
  });

  it('counts an append started before the deadline that does not answer in time as appendRefused', async () => {
    const timers = new FakeTimers();
    const h = harness({
      timers,
      appendImpl: () => new Promise<HostThrottleShadowAppendResult>(() => undefined),
    });

    const pending = h.useCase.recordHostThrottleShadow(request(['host-a'], 5_000));
    await flush();
    expect(timers.pending()).toBe(1);

    timers.now = 5_000;
    timers.fire();
    const result = await pending;

    expect(result).toEqual({ outcome: 'recorded', appended: 0, unavailable: 0, appendRefused: 1 });
    expect(h.attemptedRows).toHaveLength(1);
    expect(h.rows).toHaveLength(0);
  });

  it('counts a refused append without retrying it or stopping other hosts', async () => {
    const h = harness({
      appendImpl: async (row) =>
        row.hostName === 'host-a'
          ? { outcome: 'refused', reasonCode: 'store-unreadable' }
          : { outcome: 'appended' },
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b']));

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 1 });
    expect(h.attemptedRows.map((row) => row.hostName)).toEqual(['host-a', 'host-b']);
    expect(h.rows.map((row) => row.hostName)).toEqual(['host-b']);
  });

  it('counts a throwing journal append without letting it escape or stop the other hosts', async () => {
    const h = harness({
      appendImpl: async (row) => {
        if (row.hostName === 'host-a') {
          throw new Error('journal broke');
        }
        return { outcome: 'appended' };
      },
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b']));

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 1 });
    expect(h.attemptedRows).toHaveLength(2);
    expect(h.rows).toHaveLength(1);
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

  it('adds a run holding reservations on two hosts to both hosts counts', async () => {
    const r1 = runIdOf(8);
    const h = harness({
      reservations: [reservation('e1', 'host-a'), reservation('e2', 'host-b')],
      runs: [run(r1, ['e1', 'e2'])],
      statesByRun: new Map([[r1, 'ready']]),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a', 'host-b']));

    const hostA = h.rows.find((row) => row.hostName === 'host-a');
    const hostB = h.rows.find((row) => row.hostName === 'host-b');
    expect(hostA).toMatchObject({ activeRuns: 1, continuingPending: 0, lookAheadGateDemand: 1 });
    expect(hostB).toMatchObject({ activeRuns: 1, continuingPending: 0, lookAheadGateDemand: 1 });
    expect(h.journalReads).toEqual([r1]);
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
        entryId: `01JB000000000000000000E${String(index).padStart(3, '0')}`,
        kind: 'intent' as const,
      })),
      conduct(runIdOf(100), 'gating'),
    ];
    const h = harness({
      reservations,
      runs,
      entriesImpl: async (runId) => serialize(runId === runIdOf(100) ? entries : [conduct(runId, 'ready')]),
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 0 });
    expect(h.rows[0]).toMatchObject({ activeRuns: 2_000, continuingPending: 0, lookAheadGateDemand: 1_999 });
    expect(h.journalReads).toHaveLength(count);
  });

  it('records facts-unavailable for a list above its bound instead of cutting it', async () => {
    const h = harness({
      runs: Array.from({ length: MAX_RUN_SCAN + 1 }, (_, index) => run(runIdOf(index + 100), [])),
    });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 0 });
    expect(h.rows[0].reasonCode).toBe('facts-unavailable');
    expect(h.rows[0].signals).toEqual(exactSignals);
    expect(h.rows[0]).toMatchObject({ activeRuns: 0, continuingPending: 0, lookAheadGateDemand: 0 });
    expect(h.journalReads).toHaveLength(0);
  });

  it('records facts-unavailable for a reservations list above its bound', async () => {
    const h = harness({
      reservations: Array.from({ length: MAX_ORPHAN_RESERVATION_SCAN + 1 }, (_, index) =>
        reservation(`r${index}`, 'host-a'),
      ),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.rows[0].reasonCode).toBe('facts-unavailable');
    expect(h.rows[0].continuingPending).toBe(0);
  });

  it('records facts-unavailable for a run journal above 4096 entries', async () => {
    const r1 = runIdOf(9);
    const h = harness({
      reservations: [reservation('d2', 'host-a')],
      runs: [run(r1, ['d2'])],
      entriesImpl: async (runId) =>
        serialize(Array.from({ length: 4_097 }, () => conduct(runId, 'running'))),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.rows[0].reasonCode).toBe('facts-unavailable');
    expect(h.rows[0].activeRuns).toBe(0);
  });

  it('records facts-unavailable rows when a facts store cannot be read', async () => {
    const h = harness({ factsThrow: true });

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 0 });
    expect(h.rows[0].reasonCode).toBe('facts-unavailable');
    expect(h.rows[0].signals).toEqual(exactSignals);
    expect(h.rows[0]).toMatchObject({ activeRuns: 0, continuingPending: 0, lookAheadGateDemand: 0 });
  });

  it('writes nothing to the run, reservation or attempt dependencies', async () => {
    const r1 = runIdOf(6);
    const h = harness({
      reservations: [reservation('c1', 'host-a')],
      runs: [run(r1, ['c1'])],
      statesByRun: new Map([[r1, 'running']]),
    });

    await h.useCase.recordHostThrottleShadow(request(['host-a']));

    expect(h.writes).toEqual({ reservations: 0, runs: 0, runJournal: 0, attempts: 0 });
  });

  it('refuses an invalid request without blocking a later valid pass', async () => {
    const h = harness();
    const invalid = { ...request(['host-a']), deadlineMs: 0 };

    expect(await h.useCase.recordHostThrottleShadow(invalid)).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-request',
    });
    expect(h.attemptedRows).toHaveLength(0);

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));
    expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 0 });
    expect(h.rows[0].signals).toEqual(exactSignals);
  });

  it('refuses two entries with one host name', async () => {
    const h = harness();
    const duplicate = {
      ...request(['host-a', 'host-b']),
      hosts: [request(['host-a']).hosts[0], request(['host-a']).hosts[0]],
    };

    const result = await h.useCase.recordHostThrottleShadow(duplicate);

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.attemptedRows).toHaveLength(0);
    expect(h.rows).toHaveLength(0);
  });

  it('refuses more than eight hosts without appending anything', async () => {
    const h = harness();

    const result = await h.useCase.recordHostThrottleShadow(
      request(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9']),
    );

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.rows).toHaveLength(0);
  });

  it('refuses a host name with a path character', async () => {
    const h = harness();

    const result = await h.useCase.recordHostThrottleShadow(request(['../etc']));

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.rows).toHaveLength(0);
  });

  it('refuses a relative or traversal probe path', async () => {
    const h = harness();
    const bad = request(['host-a']);
    const hostile = { ...bad, hosts: [{ ...bad.hosts[0], pressure: { paths: ['/wt/../etc'] } }] };

    const result = await h.useCase.recordHostThrottleShadow(hostile as unknown as RecordHostThrottleShadowRequest);

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.rows).toHaveLength(0);
  });

  it('refuses a gate slot count outside 1 to 64', async () => {
    const h = harness();
    const bad = request(['host-a']);
    const hostile = { ...bad, hosts: [{ ...bad.hosts[0], pressure: { paths: ['/'], gateSlotCount: 65 } }] };

    const result = await h.useCase.recordHostThrottleShadow(hostile as unknown as RecordHostThrottleShadowRequest);

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.rows).toHaveLength(0);
  });

  it('refuses a non-array hosts field', async () => {
    const h = harness();
    const malformed = { ...request(['host-a']), hosts: {} } as unknown as RecordHostThrottleShadowRequest;

    const result = await h.useCase.recordHostThrottleShadow(malformed);

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.rows).toHaveLength(0);
  });

  it('refuses an out-of-range deadline', async () => {
    const h = harness();

    const result = await h.useCase.recordHostThrottleShadow(request(['host-a'], 30_001));

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.rows).toHaveLength(0);
  });

  it('refuses a time without a zone', async () => {
    const h = harness();
    const bad = { ...request(['host-a']), nowIso: '2026-12-21T12:00:00' };

    const result = await h.useCase.recordHostThrottleShadow(bad);

    expect(result).toEqual({ outcome: 'refused', reasonCode: 'invalid-request' });
    expect(h.rows).toHaveLength(0);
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

      expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 1, appendRefused: 0 });
      expect(h.rows[0].reasonCode).toBe('sample-unavailable');
      expect(h.rows[0].signals).toEqual(nullSignals);
    });

    const storeCases: readonly (readonly [string, string])[] = [
      ['text that does not parse', '{not json'],
      ['a missing field', serialize([{ held: true }])],
      ['a null', 'null'],
      ['a wrong type', serialize({ held: true })],
      ['an unknown key', serialize([{ ...reservation('a1', 'host-a'), surprise: 1 }])],
      ['a reserved key', withRawKeyInElement(serialize([reservation('a1', 'host-a')]), '"prototype":1')],
      ['an array-like object where an array is declared', serialize({ 0: reservation('a1', 'host-a'), length: 1 })],
    ];

    it.each(storeCases)('records a store answer with %s as facts-unavailable', async (_label, raw) => {
      const h = harness({ reservationsImpl: async () => raw });

      const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 0 });
      expect(h.rows[0].reasonCode).toBe('facts-unavailable');
      expect(h.rows[0].signals).toEqual(exactSignals);
    });

    it('records facts-unavailable for an unknown key in a run record', async () => {
      const h = harness({ runsImpl: async () => serialize([{ ...run(runIdOf(11), []), surprise: 1 }]) });

      await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(h.rows[0].reasonCode).toBe('facts-unavailable');
    });

    it('records facts-unavailable for a reserved key in a run journal entry', async () => {
      const r1 = runIdOf(12);
      const h = harness({
        reservations: [reservation('a2', 'host-a')],
        runs: [run(r1, ['a2'])],
        entriesImpl: async () => withRawKeyInElement(serialize([conduct(r1, 'running')]), '"prototype":1'),
      });

      await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(h.rows[0].reasonCode).toBe('facts-unavailable');
    });

    it('records facts-unavailable for bytes above the bound', async () => {
      const h = harness({ runsImpl: async () => '[' + '"' + 'x'.repeat(12 * 1024 * 1024) + '"]' });

      await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(h.rows[0].reasonCode).toBe('facts-unavailable');
    });
  });

  describe('nested stored records', () => {
    const nestedRunCases: readonly (readonly [string, string, unknown])[] = [
      ['cursors', 'cursors', { 'first-pass': 0, fix: null, review: null, surprise: 0 }],
      [
        'park record',
        'parked',
        { reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'running', questionId: null, surprise: 1 },
      ],
      [
        'park finding',
        'parked',
        {
          reason: 'blocker-after-round-2',
          qualifier: 'none',
          parkedFrom: 'gating',
          questionId: 'q-1',
          findings: [
            { findingId: 'f-1', severity: 'major', summary: 'a finding', filePath: 'src/a.ts', line: 3, surprise: 1 },
          ],
        },
      ],
      ['lease', 'lease', { holderId: 'driver-1', fence: 3, leaseUntilIso: NOW, surprise: 1 }],
      [
        'review transport retry',
        'reviewTransportRetry',
        { step: 'code-review', head12: '0123456789ab', count: 2, nextRetryAtIso: NOW, surprise: 1 },
      ],
      [
        'seat escalation',
        'seatEscalation',
        { seat: 'seat-1', freshSession: true, findings: [], surprise: 1 },
      ],
      ['unreadable CI counter', 'ciUnreadable', { head12: '0123456789ab', count: 2, surprise: 1 }],
    ];

    it.each(nestedRunCases)(
      "records facts-unavailable for an unknown key inside a run record's %s",
      async (_label, field, value) => {
        const h = harness({
          runsImpl: async () => serialize([{ ...run(runIdOf(13), []), [field]: value }]),
        });

        await h.useCase.recordHostThrottleShadow(request(['host-a']));

        expect(h.rows[0].reasonCode).toBe('facts-unavailable');
      },
    );

    const nestedEntryCases: readonly (readonly [string, string, unknown])[] = [
      [
        'carry',
        'carry',
        {
          attemptId: 'a1',
          fromHeadSha: 'a'.repeat(40),
          toHeadSha: 'b'.repeat(40),
          mainParentSha: 'c'.repeat(40),
          mainRangeBaseSha: 'd'.repeat(40),
          changedPaths: ['src/a.ts'],
          decidedAtIso: NOW,
          reason: 'base-merge-clean',
          surprise: 1,
        },
      ],
      [
        'gate failure',
        'gateFailure',
        {
          name: 'command 2: yarn test',
          exitCode: 1,
          cause: null,
          durationMs: 12,
          outputDigest: null,
          outputTail: null,
          surprise: 1,
        },
      ],
    ];

    it.each(nestedEntryCases)(
      "records facts-unavailable for an unknown key inside a run journal entry's %s",
      async (_label, field, value) => {
        const r1 = runIdOf(14);
        const h = harness({
          reservations: [reservation('x2', 'host-a')],
          runs: [run(r1, ['x2'])],
          entriesImpl: async () => serialize([{ ...conduct(r1, 'running'), [field]: value }]),
        });

        await h.useCase.recordHostThrottleShadow(request(['host-a']));

        expect(h.rows[0].reasonCode).toBe('facts-unavailable');
      },
    );

    it('counts a run whose nested records carry their exact keys', async () => {
      const r1 = runIdOf(15);
      const stored = {
        ...run(r1, ['x3']),
        cursors: { 'first-pass': 0, fix: null, review: null },
        parked: {
          reason: 'ambiguous',
          qualifier: 'dispatch',
          parkedFrom: 'running',
          questionId: null,
          findings: [
            { findingId: 'f-1', severity: 'major', summary: 'a finding', filePath: 'src/a.ts', line: 3 },
          ],
          class: 'other',
        },
        lease: { holderId: 'driver-1', fence: 3, leaseUntilIso: NOW },
        reviewTransportRetry: { step: 'code-review', head12: '0123456789ab', count: 2, nextRetryAtIso: NOW },
        seatEscalation: { seat: 'seat-1', freshSession: true, findings: [] },
        ciUnreadable: { head12: '0123456789ab', count: 2 },
      };
      const h = harness({
        reservations: [reservation('x3', 'host-a')],
        runsImpl: async () => serialize([stored]),
        entriesImpl: async () =>
          serialize([
            conduct(r1, 'running'),
            {
              ...conduct(r1, 'running'),
              kind: 'result',
              outcome: 'refused',
              state: null,
              gateFailure: {
                name: 'command 2: yarn test',
                exitCode: 1,
                cause: null,
                durationMs: 12,
                outputDigest: null,
                outputTail: null,
              },
            },
          ]),
      });

      const result = await h.useCase.recordHostThrottleShadow(request(['host-a']));

      expect(result).toEqual({ outcome: 'recorded', appended: 1, unavailable: 0, appendRefused: 0 });
      expect(h.rows[0].reasonCode).toBe('ok');
      expect(h.rows[0]).toMatchObject({ activeRuns: 1, continuingPending: 0, lookAheadGateDemand: 1 });
    });
  });
});
