// TUI data-layer tests — P9.
import { describe, expect, it } from 'vitest';

import type { ListLaneRunsResult, OwnerTodoList, WatchLaneRunResult } from '@fleet/work-execution';

import { createTuiDataSource, type TuiListRuns, type TuiListTodo } from './data.js';
import { todoText } from './todo.js';

const NOW = '2026-11-03T10:04:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';

const LISTED_RESULT: Extract<ListLaneRunsResult, { readonly outcome: 'listed' }> = {
  outcome: 'listed' as const,
  schedule: {
    observedAtIso: NOW,
    halt: 'clear' as const,
    driverLeaseLapsed: null,
    rows: [
      {
        runId: RUN_ID,
        baseBranch: 'main',
        workOrderId: 'wo-acme-repo',
        tier: 2,
        state: 'running',
        round: 0,
        revision: 1,
        stopMode: null,
        stopRequestedAtIso: null,
        placement: 'running',
        pendingStep: null,
        park: null,
        leaseLapsed: false,
        packageKeys: ['packages/a/x.ts'],
        workOrderUnreadable: false,
        overlapsWith: [],
        slot: { hostName: 'sol', slotIndex: 0 },
        admissionWait: null,
      },
    ],
    queues: [{ baseBranch: 'main', runIds: [RUN_ID] }],
    hosts: [{ hostName: 'sol', slots: [{ slotIndex: 0, runId: RUN_ID }] }],
    admission: { active: 1, inFlight: 0, maxActiveRuns: null },
    caps: null,
    trace: 'none' as const,
  },
  sessionStarts: [],
  truncated: false,
};

describe('createTuiDataSource', () => {
  it('maps a rejected listing to one not-read line with the reason', async () => {
    const listRuns: TuiListRuns = async () => ({
      outcome: 'rejected',
      reason: 'invalid-request',
    });
    const source = createTuiDataSource(listRuns);
    await expect(source.listRuns(NOW)).resolves.toEqual({ ok: false, rows: ['lane runs not read: invalid-request'] });
  });

  it('maps a throwing listing to one not-read line', async () => {
    const listRuns: TuiListRuns = async () => {
      throw new Error('store unreadable');
    };
    const source = createTuiDataSource(listRuns);
    await expect(source.listRuns(NOW)).resolves.toEqual({ ok: false, rows: ['lane runs not read'] });
  });

  it('maps a listed result to the scheduleText rows', async () => {
    const listRuns: TuiListRuns = async () => LISTED_RESULT;
    const source = createTuiDataSource(listRuns);
    const { rows } = await source.listRuns(NOW);
    expect(rows).toHaveLength(3);
    expect(rows.join('\n')).toContain(RUN_ID);
    expect(rows[0]).toBe('halt clear · driver none · admission 1 active + 0 in flight / cap not recorded');
  });

  it('reports whether the listing was read beside its lines', async () => {
    const read = (listRuns: TuiListRuns) => createTuiDataSource(listRuns).listRuns(NOW);
    const listed = await read(async () => LISTED_RESULT);
    const rejected = await read(async () => ({ outcome: 'rejected', reason: 'invalid-request' }));
    const thrown = await read(async () => {
      throw new Error('store unreadable');
    });
    expect(listed.ok).toBe(true);
    expect(listed.rows).toHaveLength(3);
    expect(rejected).toEqual({ ok: false, rows: ['lane runs not read: invalid-request'] });
    expect(thrown).toEqual({ ok: false, rows: ['lane runs not read'] });
  });
});

const TODO_LIST: OwnerTodoList = {
  schemaVersion: 1,
  readAtIso: NOW,
  sources: [],
  complete: true,
  counts: { total: 0, gating: 0, yours: 0, clearsItself: 0 },
  parksWithoutItem: 0,
  entries: [],
};

const listRuns: TuiListRuns = async () => LISTED_RESULT;

describe('listTodo', () => {
  it('maps a read to-do list to the todoText lines', async () => {
    const readTodo: TuiListTodo = async () => ({ outcome: 'read', todo: TODO_LIST });
    const source = createTuiDataSource(listRuns, readTodo);
    await expect(source.listTodo(NOW)).resolves.toEqual({
      ok: true,
      rows: todoText(TODO_LIST).split('\n'),
    });
  });

  it('answers to-do not read for a refused or rejected read', async () => {
    const refused = await createTuiDataSource(listRuns, async () => ({
      outcome: 'refused',
      reason: 'invalid-request',
    })).listTodo(NOW);
    expect(refused).toEqual({ ok: false, rows: ['to-do not read'] });

    const rejected = await createTuiDataSource(listRuns, async () => {
      throw new Error('store unreadable');
    }).listTodo(NOW);
    expect(rejected).toEqual({ ok: false, rows: ['to-do not read'] });

    const throwing = createTuiDataSource(listRuns, (() => {
      throw new Error('store unreadable');
    }) as unknown as TuiListTodo);
    await expect(throwing.listTodo(NOW)).resolves.toEqual({ ok: false, rows: ['to-do not read'] });
  });

  it('says the source is not wired', async () => {
    const source = createTuiDataSource(listRuns);
    await expect(source.listTodo(NOW)).resolves.toEqual({
      ok: false,
      rows: ['to-do not read: source not wired'],
    });
  });

  it('still lists runs when only the one-argument form is used', async () => {
    const source = createTuiDataSource(listRuns);
    const runs = await source.listRuns(NOW);
    expect(runs.ok).toBe(true);
    expect(runs.rows).toHaveLength(3);
  });
});

type TuiWatchFailure = { readonly ok: false; readonly reason: string; readonly earliestCursor?: number };

describe('createTuiDataSource watchRun', () => {
  it('createTuiDataSource watchRun strips control characters and maps non-ok outcomes to typed failures', async () => {
    const source = createTuiDataSource(listRuns, undefined, async () => ({
      outcome: 'ok',
      exitCode: 0,
      lines: ['plain line', 'colour \u001b[31mred\u001b[0m', 'bell\u0007 end'],
      nextCursor: 12,
      eof: false,
      redactedCount: 1,
    }));
    const ok = await source.watchRun(RUN_ID, 3);
    expect(ok).toStrictEqual({
      ok: true,
      lines: ['plain line', 'colour  [31mred [0m', 'bell  end'],
      nextCursor: 12,
      eof: false,
      redactedCount: 1,
    });

    // The request names the run and the cursor the caller asked for.
    const seen: unknown[] = [];
    const recording = createTuiDataSource(listRuns, undefined, async (request) => {
      seen.push(request);
      return { outcome: 'ok', exitCode: 0, lines: [], nextCursor: 0, eof: true, redactedCount: 0 };
    });
    await recording.watchRun(RUN_ID, 7);
    expect(seen).toEqual([{ runId: RUN_ID, cursor: 7 }]);
    await recording.watchRun(RUN_ID);
    expect(seen[1]).toEqual({ runId: RUN_ID });

    // Every other outcome is its own refusal, never an empty line list as success.
    const refusals: ReadonlyArray<readonly [WatchLaneRunResult, TuiWatchFailure]> = [
      [
        { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-run-id' },
        { ok: false, reason: 'refused' },
      ],
      [{ outcome: 'not-found', exitCode: 1 }, { ok: false, reason: 'not-found' }],
      [
        { outcome: 'cursor-expired', exitCode: 1, earliestCursor: 4 },
        { ok: false, reason: 'cursor-expired', earliestCursor: 4 },
      ],
      [{ outcome: 'unavailable', exitCode: 1, reason: 'unreadable' }, { ok: false, reason: 'unavailable' }],
      [{ outcome: 'budget-exhausted', exitCode: 1 }, { ok: false, reason: 'budget-exhausted' }],
    ];
    for (const [outcome, expected] of refusals) {
      const failing = createTuiDataSource(listRuns, undefined, async () => outcome);
      const result = await failing.watchRun(RUN_ID);
      expect(result, outcome.outcome).toStrictEqual(expected);
      expect(result.ok).toBe(false);
    }

    // A read that throws is a failed read, never a thrown error.
    const throwing = createTuiDataSource(listRuns, undefined, async () => {
      throw new Error('stream unreadable');
    });
    await expect(throwing.watchRun(RUN_ID)).resolves.toStrictEqual({ ok: false, reason: 'unavailable' });

    // A source that is not wired says so instead of pretending the run is empty.
    await expect(createTuiDataSource(listRuns).watchRun(RUN_ID)).resolves.toStrictEqual({
      ok: false,
      reason: 'source-not-wired',
    });
  });
});
