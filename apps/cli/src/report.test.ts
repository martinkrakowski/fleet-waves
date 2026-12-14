import { describe, expect, it } from 'vitest';
import type {
  LaneRunJournalEntryRecord,
  LaneRunRecord,
  LaneUsageLogReadResult,
  LaneUsageLogRow,
} from '@fleet/work-execution';

import { reportCommand } from './report.js';
import type { FleetCliRuntime } from './composition.js';
import type { CliIo } from './index.js';

interface MockAttentionItem {
  readonly item: {
    readonly kind: 'conductor-park';
    readonly subject: {
      readonly kind: 'run';
      readonly ref: string;
    };
    readonly firstRaisedAtIso: string;
  };
}

function createMockIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text: string) => {
        stdout.push(text);
      },
      stderr: (text: string) => {
        stderr.push(text);
      },
    },
    stdout,
    stderr,
  };
}

function createReportRuntime(
  runs: readonly { readonly runId: string }[],
  entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
  items: readonly MockAttentionItem[] = [],
): FleetCliRuntime {
  return {
    conductor: {
      laneRunRepository: {
        list: async () => runs,
      },
      laneRunJournal: {
        listForRuns: async (_runIds: readonly string[]) => entriesByRun,
      },
    },
    coordination: {
      listAttentionItems: {
        listAttentionItems: async () => ({ items }),
      },
    },
    execution: {
      laneUsageLog: {
        read: async (): Promise<LaneUsageLogReadResult> => ({ outcome: 'read', rows: [] }),
      },
    },
  } as unknown as FleetCliRuntime;
}

function makeUsageRow(overrides: Partial<LaneUsageLogRow> = {}): LaneUsageLogRow {
  return {
    schemaVersion: 1,
    attemptId: 'a1',
    workOrderId: 'wo1',
    runId: 'run-1',
    worktreeName: null,
    kind: 'initial',
    fixNumber: 0,
    outcome: null,
    stopReason: null,
    runnerKind: 'opencode',
    billing: 'metered',
    seatRole: 'first-pass',
    model: 'model-a',
    agent: 'agent-a',
    source: 'opencode-db',
    steps: 1,
    wallSeconds: 300,
    runnerMinutes: 5,
    tokensInput: 10,
    tokensOutput: 5,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    costUsd: 7,
    costBasis: 'metered',
    recordedAtIso: '2026-10-15T10:00:00.000Z',
    reason: null,
    ...overrides,
  };
}

function makeRun(runId: string, overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId: 'wo1',
    tier: 1,
    seatPlanRef: 'a'.repeat(64),
    cursors: {},
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 0,
    runPolicyRevision: 'rev-1',
    ...overrides,
  } as unknown as LaneRunRecord;
}

function conductEntry(
  runId: string,
  state: 'merged' | 'stopped' | 'parked',
  entryId: string,
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: '2026-10-15T11:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state,
  };
}

interface LaneUsageRuntimeOptions {
  readonly rows?: readonly LaneUsageLogRow[];
  readonly usageResult?: LaneUsageLogReadResult;
  readonly usageThrows?: boolean;
  readonly runs?: readonly LaneRunRecord[];
  readonly runsThrows?: boolean;
  readonly entriesByRun?: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly journalThrows?: boolean;
  readonly counters?: { usage: number; runs: number; journal: number };
}

function createLaneUsageRuntime(options: LaneUsageRuntimeOptions): FleetCliRuntime {
  return {
    execution: {
      laneUsageLog: {
        read: async (): Promise<LaneUsageLogReadResult> => {
          if (options.counters !== undefined) {
            options.counters.usage += 1;
          }
          if (options.usageThrows === true) {
            throw new Error('unreadable');
          }
          return options.usageResult ?? { outcome: 'read', rows: options.rows ?? [] };
        },
      },
    },
    conductor: {
      laneRunRepository: {
        list: async () => {
          if (options.counters !== undefined) {
            options.counters.runs += 1;
          }
          if (options.runsThrows === true) {
            throw new Error('unreadable');
          }
          return options.runs ?? [];
        },
      },
      laneRunJournal: {
        listForRuns: async () => {
          if (options.counters !== undefined) {
            options.counters.journal += 1;
          }
          if (options.journalThrows === true) {
            throw new Error('unreadable');
          }
          return options.entriesByRun ?? new Map();
        },
      },
    },
  } as unknown as FleetCliRuntime;
}

describe('reportCommand', () => {
  const fixedNow = new Date('2026-10-15T12:00:00.000Z');
  const runId = 'run-01HZX000000000000000000000';

  it('selects earliest prepare result by recordedAtIso when appended out of order', async () => {
    // First in append order has later timestamp (10:05), second has earlier (10:00).
    const prepareFirstAppended: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000001',
      kind: 'result',
      key: `${runId}/r0/prepare/0/a1`,
      runId,
      recordedAtIso: '2026-10-15T10:05:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: 'completed',
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    const prepareLaterAppended: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000002',
      kind: 'result',
      key: `${runId}/r0/prepare/0/a1`,
      runId,
      recordedAtIso: '2026-10-15T10:00:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: 'completed',
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    const dispatchIntent: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000003',
      kind: 'intent',
      key: `${runId}/r0/dispatch/0/a1`,
      runId,
      recordedAtIso: '2026-10-15T10:10:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };

    const entriesByRun = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [runId, [prepareFirstAppended, prepareLaterAppended, dispatchIntent]],
    ]);
    const runtime = createReportRuntime([{ runId }], entriesByRun);
    const { io, stdout, stderr } = createMockIo();

    const exitCode = await reportCommand(['weekly'], io, runtime, { now: () => fixedNow });

    expect(exitCode).toBe(0);
    expect(stderr).toEqual([]);
    const doc = JSON.parse(stdout.join(''));
    expect(doc.outcome).toBe('completed');
    expect(doc.admissionWait.status).toBe('measured');
    expect(doc.admissionWait.samples).toBe(1);
    // 10:10:00 minus 10:00:00 = 600,000 ms. If append order were used: 10:10:00 - 10:05:00 = 300,000 ms.
    expect(doc.admissionWait.p95Ms).toBe(600_000);
  });

  it('selects earliest dispatch intent by recordedAtIso when appended out of order', async () => {
    const prepareResult: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000001',
      kind: 'result',
      key: `${runId}/r0/prepare/0/a1`,
      runId,
      recordedAtIso: '2026-10-15T10:00:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: 'completed',
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    // First in append order has later dispatch (10:15), second has earlier (10:10).
    const dispatchFirstAppended: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000002',
      kind: 'intent',
      key: `${runId}/r0/dispatch/0/a1`,
      runId,
      recordedAtIso: '2026-10-15T10:15:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    const dispatchLaterAppended: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000003',
      kind: 'intent',
      key: `${runId}/r0/dispatch/0/a1`,
      runId,
      recordedAtIso: '2026-10-15T10:10:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };

    const entriesByRun = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [runId, [prepareResult, dispatchFirstAppended, dispatchLaterAppended]],
    ]);
    const runtime = createReportRuntime([{ runId }], entriesByRun);
    const { io, stdout } = createMockIo();

    const exitCode = await reportCommand(['weekly'], io, runtime, { now: () => fixedNow });

    expect(exitCode).toBe(0);
    const doc = JSON.parse(stdout.join(''));
    expect(doc.admissionWait.status).toBe('measured');
    expect(doc.admissionWait.samples).toBe(1);
    // 10:10:00 minus 10:00:00 = 600,000 ms. If append order were used: 10:15:00 - 10:00:00 = 900,000 ms.
    expect(doc.admissionWait.p95Ms).toBe(600_000);
  });

  it('selects earliest parked conduct entry by recordedAtIso and does not drop valid sample', async () => {
    // First in append order has timestamp after notice raise (10:15), which would yield negative interval.
    // Second in append order has earlier timestamp (10:00), yielding a valid 600,000 ms interval.
    const parkFirstAppended: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000011',
      kind: 'conduct',
      key: null,
      runId,
      recordedAtIso: '2026-10-15T10:15:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: 'parked',
    };
    const parkLaterAppended: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01HZX000000000000000000012',
      kind: 'conduct',
      key: null,
      runId,
      recordedAtIso: '2026-10-15T10:00:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: 'parked',
    };

    const attentionItem: MockAttentionItem = {
      item: {
        kind: 'conductor-park',
        subject: {
          kind: 'run',
          ref: runId,
        },
        firstRaisedAtIso: '2026-10-15T10:10:00.000Z',
      },
    };

    const entriesByRun = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [runId, [parkFirstAppended, parkLaterAppended]],
    ]);
    const runtime = createReportRuntime([{ runId }], entriesByRun, [attentionItem]);
    const { io, stdout } = createMockIo();

    const exitCode = await reportCommand(['weekly'], io, runtime, { now: () => fixedNow });

    expect(exitCode).toBe(0);
    const doc = JSON.parse(stdout.join(''));
    expect(doc.parkToNotify.status).toBe('measured');
    // Without the fix, 10:15:00 yields negative interval (-5 min) and sample is dropped (samples = 0, p95Ms = null).
    expect(doc.parkToNotify.samples).toBe(1);
    expect(doc.parkToNotify.p95Ms).toBe(600_000);
  });

  it('exits 2 on unknown report subcommand with fixed error message', async () => {
    const runtime = createReportRuntime([], new Map());
    const { io, stderr } = createMockIo();

    const exitCode = await reportCommand(['bogus'], io, runtime, { now: () => fixedNow });

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toBe('Unknown report subcommand\n');
  });
});

describe('reportCommand lane-usage', () => {
  const fixedNow = new Date('2026-10-15T12:00:00.000Z');

  it('report lane-usage prints JSON cost report and exits 0 when stores are readable', async () => {
    const runtime = createLaneUsageRuntime({
      rows: [makeUsageRow()],
      runs: [makeRun('run-1', { round: 1, parkCount: 2 })],
      entriesByRun: new Map([
        ['run-1', [conductEntry('run-1', 'merged', 'e1')]],
      ]),
    });
    const { io, stdout, stderr } = createMockIo();

    const exitCode = await reportCommand(['lane-usage'], io, runtime, { now: () => fixedNow });

    expect(exitCode).toBe(0);
    expect(stderr).toEqual([]);
    const doc = JSON.parse(stdout.join(''));
    expect(doc.outcome).toBe('completed');
    expect(doc.sources).toEqual({ laneUsageLog: 'read', laneRuns: 'read', runJournal: 'read' });
    expect(doc.schemaVersion).toBe(1);
    expect(doc.windowStartIso).toBe('2026-10-08T12:00:00.000Z');
    expect(doc.windowEndIso).toBe('2026-10-15T12:00:00.000Z');
    expect(doc.rowsTotal).toBe(1);
    expect(doc.lanes).toHaveLength(1);
    expect(doc.lanes[0]).toMatchObject({
      runId: 'run-1',
      tier: 1,
      finalState: 'merged',
      fixRounds: 1,
      parkCount: 2,
      firstPassModel: 'model-a',
      runnerMinutes: 5,
      laneCostUsd: 7,
    });
    expect(doc.totals.runnerMinutes).toBe(5);
    expect(doc.mergedLanes.mergedLaneCount).toBe(1);
    expect(doc.mergedLanes.medianCostUsd).toBe(7);
  });

  it('report lane-usage refuses unreadable usage log or run stores with exit 1', async () => {
    const unreadableLog = createLaneUsageRuntime({
      usageResult: { outcome: 'unreadable', reason: 'store-unreadable' },
      runs: [makeRun('run-1')],
    });
    const throwingLog = createLaneUsageRuntime({ usageThrows: true, runs: [makeRun('run-1')] });
    const throwingRuns = createLaneUsageRuntime({ rows: [makeUsageRow()], runsThrows: true });
    const throwingJournal = createLaneUsageRuntime({ rows: [makeUsageRow()], journalThrows: true });

    for (const runtime of [unreadableLog, throwingLog, throwingRuns, throwingJournal]) {
      const { io, stdout, stderr } = createMockIo();
      const exitCode = await reportCommand(['lane-usage'], io, runtime, { now: () => fixedNow });
      expect(exitCode).toBe(1);
      expect(stderr).toEqual([]);
      const doc = JSON.parse(stdout.join(''));
      expect(doc).toMatchObject({ outcome: 'refused', reason: 'stores-unreadable' });
      expect(doc).not.toHaveProperty('lanes');
      expect(Object.values(doc.sources)).toContain('not-read');
    }
  });

  it('report lane-usage rejects unknown flags, invalid numbers, inverted window, or rate-source without rate with exit 2', async () => {
    const badArgvs: readonly (readonly string[])[] = [
      ['--bogus', 'x'],
      ['--since'],
      ['--since', '2026-10-08T12:00:00.000Z', '--since', '2026-10-09T12:00:00.000Z'],
      ['--since', '2026-10-15'],
      ['--since', '2026-10-16T12:00:00.000Z', '--until', '2026-10-15T12:00:00.000Z'],
      ['--infra-minutes', '-1'],
      ['--infra-usd-per-hour', 'abc'],
      ['--infra-usd-measured', 'NaN'],
      ['--infra-minutes', 'Infinity'],
      ['--infra-rate-source', 'label'],
    ];
    for (const argv of badArgvs) {
      const counters = { usage: 0, runs: 0, journal: 0 };
      const runtime = createLaneUsageRuntime({ rows: [makeUsageRow()], counters });
      const { io, stdout, stderr } = createMockIo();

      const exitCode = await reportCommand(['lane-usage', ...argv], io, runtime, { now: () => fixedNow });

      expect(exitCode).toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr).toHaveLength(1);
      expect(stderr[0]!.endsWith('\n')).toBe(true);
      expect(counters).toEqual({ usage: 0, runs: 0, journal: 0 });
    }
  });
});
