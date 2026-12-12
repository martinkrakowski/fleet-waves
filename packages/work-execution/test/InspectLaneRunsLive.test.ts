/**
 * `--live` tests for `InspectLaneRunsUseCase`: the whole-run listing projects
 * every run from its journal and, in live-only mode, omits the terminal
 * `stopped` and `merged` runs while keeping every other state. The journal
 * is read by ONE grouped `listForRuns` call carrying every run id when
 * present (projection stays in batches of `DEFAULT_JOURNAL_READ_CONCURRENCY`),
 * else by bounded `listForRun`, the run
 * repository is listed once, and every failure propagates instead of reading
 * as empty.
 */

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../src/domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../src/domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../src/domain/lane-run-journal.js';
import { laneRunConductEntry } from '../src/domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../src/domain/value-objects/LaneRunState.vo.js';
import { isTerminalLaneRunState } from '../src/domain/value-objects/LaneRunState.vo.js';
import { ConductorHaltAdapter } from '../src/infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../src/infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import {
  DEFAULT_JOURNAL_READ_CONCURRENCY,
  InspectLaneRunsUseCase,
  mapWithConcurrency,
} from '../src/application/use-cases/InspectLaneRunsUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';

const BASE_RECORD = {
  version: 1,
  runId: 'run-01JB0000000000000000000000',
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
  schemaVersion: 1,
};

function runIdOf(index: number): string {
  return `run-01JB00000000000000000000${String(index).padStart(2, '0')}`;
}

function runRecord(index: number, overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, runId: runIdOf(index), workOrderId: `wo-${index}`, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function conductEntry(index: number, state: LaneRunStateValue): LaneRunJournalEntryRecord {
  return laneRunConductEntry(`01JB00000000000000000000${String(index).padStart(2, '0')}`, runIdOf(index), state, NOW);
}

/** A scripted run repository: an in-memory list that counts `list()`. */
class CountingRunRepo {
  listCalls = 0;
  constructor(private readonly records: readonly LaneRunRecord[]) {}
  async get(runId: string): Promise<LaneRunRecord | null> {
    return this.records.find((record) => record.runId === runId) ?? null;
  }
  async list(): Promise<readonly LaneRunRecord[]> {
    this.listCalls += 1;
    return this.records;
  }
}

/** A scripted journal: records reads and offers `listForRuns` only when asked. */
class ScriptedJournal {
  readonly listForRunCalls: string[] = [];
  readonly listForRunsBatches: string[][] = [];
  /** Present only when `grouped`; the use case must detect its absence. */
  readonly listForRuns:
    | ((runIds: readonly string[]) => Promise<ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>>)
    | undefined;

  constructor(
    private readonly entries: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
    grouped: boolean,
    private readonly fail: 'listForRuns' | 'listForRun' | null = null,
  ) {
    if (grouped) {
      this.listForRuns = async (runIds: readonly string[]) => {
        if (this.fail === 'listForRuns') {
          throw new Error('journal unreadable');
        }
        this.listForRunsBatches.push([...runIds]);
        return new Map(runIds.map((runId) => [runId, this.entries.get(runId) ?? []]));
      };
    }
  }

  async listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    if (this.fail === 'listForRun') {
      throw new Error('journal unreadable');
    }
    this.listForRunCalls.push(runId);
    return this.entries.get(runId) ?? [];
  }

  async listForKey(): Promise<readonly LaneRunJournalEntryRecord[]> {
    return [];
  }
}

function buildUseCase(
  repo: Pick<CountingRunRepo, 'get' | 'list'>,
  journal: Pick<ScriptedJournal, 'listForRun'> & Partial<Pick<ScriptedJournal, 'listForRuns'>>,
): InspectLaneRunsUseCase {
  return new InspectLaneRunsUseCase({
    runRepo: repo,
    runJournal: journal,
    halt: new ConductorHaltAdapter(),
    driverLease: new ConductorDriverLeaseAdapter(),
  });
}

/** A mixed fixture: two terminal runs and four live runs in several states. */
async function mixedFixture(): Promise<{
  records: LaneRunRecord[];
  entries: Map<string, LaneRunJournalEntryRecord[]>;
}> {
  const states: readonly (LaneRunStateValue | null)[] = ['stopped', 'running', null, 'parked', 'merged', 'awaiting-premerge'];
  const records: LaneRunRecord[] = [];
  const entries = new Map<string, LaneRunJournalEntryRecord[]>();
  for (let index = 0; index < states.length; index += 1) {
    const record = runRecord(index, states[index] === 'parked' ? { parkCount: 1 } : {});
    records.push(record);
    const state = states[index];
    entries.set(record.runId, state === null ? [] : [conductEntry(index, state)]);
  }
  return { records, entries };
}

describe('InspectLaneRuns --live', () => {
  it('omits stopped and merged runs and keeps every other projected state', async () => {
    const { records, entries } = await mixedFixture();
    const repo = new CountingRunRepo(records);
    const journal = new ScriptedJournal(entries, true);
    const result = await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW, live: true });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(result.runs.map((run) => run.state)).toEqual(['running', 'ready', 'parked', 'awaiting-premerge']);
    expect(result.runs.map((run) => run.runId)).toEqual([runIdOf(1), runIdOf(2), runIdOf(3), runIdOf(5)]);
    // `--live` never drops a run whose journal is empty or carries no
    // conduct entry: its projection is `ready`, a non-terminal state.
    expect(isTerminalLaneRunState(result.runs[1]!.state)).toBe(false);
  });

  it('default listing is unchanged on the mixed fixture', async () => {
    const { records, entries } = await mixedFixture();
    const repo = new CountingRunRepo(records);
    const journal = new ScriptedJournal(entries, true);
    const result = await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(result.runs.map((run) => run.state)).toEqual([
      'stopped', 'running', 'ready', 'parked', 'merged', 'awaiting-premerge',
    ]);
    expect(result.halt).toBe('clear');
    expect(result.driver).toBeNull();
    expect(result.crashedStarts).toEqual([]);
    expect(result.crashedStartsIncomplete).toBeUndefined();
  });

  it('calls runRepo.list() once per invocation, not twice', async () => {
    const { records, entries } = await mixedFixture();
    const repo = new CountingRunRepo(records);
    const journal = new ScriptedJournal(entries, true);
    await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW, live: true });
    await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW });
    expect(repo.listCalls).toBe(2);
  });

  it('reads every run through ONE listForRuns call carrying all ids in record order', async () => {
    const records = Array.from({ length: 20 }, (_, index) => runRecord(index));
    const entries = new Map(records.map((record, index) => [record.runId, [conductEntry(index, 'running')]]));
    const repo = new CountingRunRepo(records);
    const journal = new ScriptedJournal(entries, true);
    const result = await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW, live: true });
    expect(journal.listForRunsBatches).toEqual([records.map((record) => record.runId)]);
    expect(journal.listForRunCalls).toEqual([]);
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(result.runs).toHaveLength(records.length);
  });

  it('makes no journal read for zero runs', async () => {
    const repo = new CountingRunRepo([]);
    const journal = new ScriptedJournal(new Map(), true);
    const result = await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW });
    expect(result.outcome).toBe('listed');
    expect(journal.listForRunsBatches).toEqual([]);
    expect(journal.listForRunCalls).toEqual([]);
  });

  it('grouped path equals the per-run fallback on 40 mixed-state runs (live, default, runId)', async () => {
    const states: readonly (LaneRunStateValue | null)[] = ['stopped', 'running', null, 'parked', 'merged', 'awaiting-premerge'];
    const records: LaneRunRecord[] = [];
    const entries = new Map<string, LaneRunJournalEntryRecord[]>();
    for (let index = 0; index < 40; index += 1) {
      const state = states[index % states.length]!;
      const record = runRecord(index, state === 'parked' ? { parkCount: 1 } : {});
      records.push(record);
      entries.set(record.runId, state === null ? [] : [conductEntry(index, state)]);
    }
    const run = async (grouped: boolean, request: { live?: true; runId?: string }) => {
      const journal = new ScriptedJournal(entries, grouped);
      const result = await buildUseCase(new CountingRunRepo(records), journal).inspectLaneRuns({ nowIso: NOW, ...request });
      return { result, journal };
    };
    for (const request of [{ live: true as const }, {}, { runId: records[7]!.runId }]) {
      const viaGroup = await run(true, request);
      const viaRun = await run(false, request);
      expect(viaGroup.result).toEqual(viaRun.result);
      expect(viaGroup.journal.listForRunsBatches).toHaveLength(1);
      expect(viaRun.journal.listForRunCalls.length).toBeGreaterThan(0);
    }
    const all = await run(true, {});
    expect(all.result.outcome === 'listed' && all.result.runs).toHaveLength(40);
  });

  it('falls back to bounded listForRun when listForRuns is absent', async () => {
    const records = Array.from({ length: 20 }, (_, index) => runRecord(index));
    const entries = new Map(records.map((record, index) => [record.runId, [conductEntry(index, 'running')]]));
    const repo = new CountingRunRepo(records);
    const journal = new ScriptedJournal(entries, false);
    const result = await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW, live: true });
    expect(journal.listForRunsBatches).toEqual([]);
    expect(journal.listForRunCalls).toEqual(records.map((record) => record.runId));
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(result.runs).toHaveLength(records.length);
  });

  it('keeps a run whose journal read returns [] as ready', async () => {
    const record = runRecord(0);
    const repo = new CountingRunRepo([record]);
    const journal = new ScriptedJournal(new Map([[record.runId, []]]), true);
    const result = await buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW, live: true });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      throw new Error('expected listed');
    }
    expect(result.runs.map((run) => run.state)).toEqual(['ready']);
  });
});

describe('mapWithConcurrency', () => {
  it('never exceeds its bound and preserves order', async () => {
    let inFlight = 0;
    let peak = 0;
    const seen: number[] = [];
    const results = await mapWithConcurrency(
      Array.from({ length: 50 }, (_, index) => index),
      16,
      async (item) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        seen.push(item);
        return item * 2;
      },
    );
    expect(peak).toBeLessThanOrEqual(16);
    expect(results).toEqual(Array.from({ length: 50 }, (_, index) => index * 2));
    expect(seen).toEqual(Array.from({ length: 50 }, (_, index) => index));
  });

  it('honours a custom bound below the default', async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency(Array.from({ length: 12 }, (_, index) => index), 3, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return null;
    });
    expect(peak).toBe(3);
  });

  it('clamps invalid concurrency bounds and handles empty input', async () => {
    let calls = 0;
    expect(await mapWithConcurrency([], 16, async () => {
      calls += 1;
      return null;
    })).toEqual([]);
    expect(await mapWithConcurrency([1, 2], 0, async (item) => item)).toEqual([1, 2]);
    expect(await mapWithConcurrency([1, 2], -3, async (item) => item)).toEqual([1, 2]);
    expect(await mapWithConcurrency([1, 2], Number.NaN, async (item) => item)).toEqual([1, 2]);
    expect(await mapWithConcurrency([1, 2], 2.9, async (item) => item)).toEqual([1, 2]);
    expect(calls).toBe(0);
  });
});

describe('failure propagation', () => {
  it('propagates runRepo.list rejection rather than returning empty', async () => {
    const journal = new ScriptedJournal(new Map(), true);
    const useCase = new InspectLaneRunsUseCase({
      runRepo: {
        get: async () => null,
        list: async () => {
          throw new Error('store unreadable');
        },
      },
      runJournal: journal,
      halt: new ConductorHaltAdapter(),
      driverLease: new ConductorDriverLeaseAdapter(),
    });
    await expect(useCase.inspectLaneRuns({ nowIso: NOW, live: true })).rejects.toThrow('store unreadable');
    await expect(useCase.inspectLaneRuns({ nowIso: NOW })).rejects.toThrow('store unreadable');
  });

  it('propagates batched listForRuns rejection rather than returning empty', async () => {
    const record = runRecord(0);
    const repo = new CountingRunRepo([record]);
    const journal = new ScriptedJournal(new Map(), true, 'listForRuns');
    await expect(buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW, live: true })).rejects.toThrow('journal unreadable');
  });

  it('propagates fallback listForRun rejection rather than returning empty', async () => {
    const record = runRecord(0);
    const repo = new CountingRunRepo([record]);
    const journal = new ScriptedJournal(new Map(), false, 'listForRun');
    await expect(buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW, live: true })).rejects.toThrow('journal unreadable');
    await expect(buildUseCase(repo, journal).inspectLaneRuns({ nowIso: NOW })).rejects.toThrow('journal unreadable');
  });
});
