import { describe, expect, it, vi } from 'vitest';

import type { ActionJournalEntryRecord, AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  SeatHealthLoadResult,
  SeatHealthMark,
  SeatHealthSaveResult,
  SeatHealthState,
} from '../../ports/out/SeatHealthStorePort.out-port.js';
import { RefreshSeatHealthUseCase } from '../RefreshSeatHealthUseCase.use-case.js';

const NOW = '2026-12-01T12:00:00.000Z';
const KEY = 'acme|opencode@host-a';
const REVISION = 7;

const minutesAgo = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

const runnerOf = (extra: Partial<AttemptRunnerRecord> = {}): AttemptRunnerRecord => ({
  kind: 'opencode',
  remotePort: 4096,
  host: 'alias',
  hostName: 'host-a',
  agent: null,
  model: 'acme/one',
  variant: null,
  ...extra,
});

const attempt = (id: string, runner: AttemptRunnerRecord | null = runnerOf(), updatedAtIso = minutesAgo(1)): AttemptRecord =>
  ({ id, runner, updatedAtIso, state: 'cancelled' }) as AttemptRecord;

const refusal = (attemptId: string, minutes: number, extra: Partial<ActionJournalEntryRecord> = {}): ActionJournalEntryRecord => ({
  id: `${attemptId}:dispatch:${minutes}`,
  attemptId,
  workOrderId: 'work-order',
  action: 'dispatch',
  baseCommit: 'a'.repeat(40),
  recordedAtIso: minutesAgo(minutes),
  status: 'refused',
  sessionId: null,
  detail: 'provider-billing',
  ...extra,
});

const mark = (key: string, extra: Partial<SeatHealthMark> = {}): SeatHealthMark => ({
  key,
  markedAtIso: minutesAgo(600),
  code: 'provider-auth',
  lastProbeAtIso: minutesAgo(300),
  ...extra,
});

interface Setup {
  readonly entries?: readonly ActionJournalEntryRecord[];
  readonly attempts?: readonly AttemptRecord[];
  readonly state?: Partial<SeatHealthState>;
  readonly load?: () => Promise<SeatHealthLoadResult>;
  readonly saved?: () => Promise<SeatHealthSaveResult>;
  readonly listAll?: 'per-attempt-only' | 'absent' | 'throws';
  readonly attemptReads?: 'throw';
}

function setUp(setup: Setup) {
  const entries = setup.entries ?? [];
  const attempts = setup.attempts ?? [attempt('one'), attempt('two')];
  const state: SeatHealthState = { version: 1, revision: REVISION, marks: [], cleared: [], ...setup.state };
  const load = vi.fn(setup.load ?? (async (): Promise<SeatHealthLoadResult> => ({ outcome: 'ok', state })));
  const save = vi.fn(async (_revision: number, _next: Pick<SeatHealthState, 'marks' | 'cleared'>): Promise<SeatHealthSaveResult> =>
    setup.saved === undefined ? { outcome: 'saved' } : setup.saved());
  const listJournalEntriesForAttempt = vi.fn(async (id: string) => entries.filter((entry) => entry.attemptId === id));
  const listAllJournalEntries = async () => {
    if (setup.listAll === 'throws') throw new Error('journal');
    return setup.listAll === 'per-attempt-only'
      ? ({ outcome: 'per-attempt-only' } as const)
      : ({ outcome: 'listed', entries } as const);
  };
  const useCase = new RefreshSeatHealthUseCase({
    store: { load, save },
    journal: { listJournalEntriesForAttempt, ...(setup.listAll === 'absent' ? {} : { listAllJournalEntries }) },
    attempts: {
      findAttemptById: async (id) => {
        if (setup.attemptReads === 'throw') throw new Error('attempts');
        return attempts.find((entry) => entry.id === id) ?? null;
      },
      listAllAttempts: async () => attempts,
    },
  });
  return { refresh: (nowIso = NOW) => useCase.refresh({ nowIso }), save, listJournalEntriesForAttempt };
}

const twoRefusals = [refusal('one', 20), refusal('two', 5)];

describe('RefreshSeatHealthUseCase', () => {
  it('marks a key after two refused dispatches in the window', async () => {
    const kept = mark('other|opencode@host-a');
    const cleared = [{ key: 'third|opencode@host-a', clearedAtIso: minutesAgo(90) }];
    const run = setUp({
      entries: [refusal('two', 5, { detail: 'provider-auth' }), refusal('one', 20)],
      state: { marks: [kept], cleared },
    });
    expect(await run.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
    // The code is that of the newest refusal, whatever the order they are listed in.
    const added = { key: KEY, markedAtIso: NOW, code: 'provider-auth', lastProbeAtIso: null };
    expect(run.save.mock.calls).toEqual([[REVISION, { marks: [kept, added], cleared }]]);
  });

  it.each<[string, readonly ActionJournalEntryRecord[]]>([
    ['one refusal', [refusal('one', 5)]],
    ['a refusal before the window', [refusal('one', 31), refusal('two', 5)]],
    ['a refusal dated after now', [refusal('one', -1), refusal('two', 5)]],
    ['a rate limit', [refusal('one', 6, { detail: 'rate-limit' }), refusal('two', 5)]],
    ['a detail that only contains a code', [refusal('one', 6, { detail: 'provider-billing: text' }), refusal('two', 5)]],
    ['another action', [refusal('one', 6, { action: 'collect' }), refusal('two', 5)]],
    ['another status', [refusal('one', 6, { status: 'completed' }), refusal('two', 5)]],
  ])('does not count %s towards a mark', async (_, entries) => {
    const run = setUp({ entries });
    expect(await run.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(run.save).not.toHaveBeenCalled();
  });

  it('judges each host, provider and tool by its own refusals', async () => {
    const attempts = [
      attempt('one'),
      attempt('two', runnerOf({ hostName: 'host-b' })),
      attempt('three', runnerOf({ model: 'other/one' })),
      attempt('four', runnerOf({ kind: 'agy' })),
    ];
    const run = setUp({ attempts, entries: attempts.map(({ id }) => refusal(id, 5)) });
    expect(await run.refresh()).toEqual({ outcome: 'unchanged', added: [] });
  });

  it('keeps a mark when its refusals age out', async () => {
    const old = mark(KEY);
    const alone = setUp({ entries: [refusal('one', 500), refusal('two', 400)], state: { marks: [old] } });
    expect(await alone.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(alone.save).not.toHaveBeenCalled();
    // Also when another key is added in the same call.
    const other = runnerOf({ model: 'other/one' });
    const beside = setUp({
      entries: twoRefusals,
      attempts: [attempt('one', other), attempt('two', other)],
      state: { marks: [old] },
    });
    expect(await beside.refresh()).toEqual({ outcome: 'marked', added: ['other|opencode@host-a'] });
    expect(beside.save.mock.calls[0]![1].marks[0]).toEqual(old);
  });

  it('leaves an existing mark unchanged', async () => {
    const run = setUp({ entries: twoRefusals, state: { marks: [mark(KEY)] } });
    expect(await run.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(run.save).not.toHaveBeenCalled();
  });

  it('ignores refusals at or before the time the key was cleared', async () => {
    const clearedAt = (minutes: number) => ({ cleared: [{ key: KEY, clearedAtIso: minutesAgo(minutes) }] });
    const entries = [refusal('one', 20), refusal('two', 10), refusal('two', 5)];
    expect(await setUp({ entries, state: clearedAt(10) }).refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(await setUp({ entries, state: clearedAt(11) }).refresh()).toEqual({ outcome: 'marked', added: [KEY] });
  });

  it('reads attempt by attempt when the journal cannot be listed at once', async () => {
    for (const listAll of ['per-attempt-only', 'absent'] as const) {
      const run = setUp({
        listAll,
        entries: twoRefusals,
        attempts: [attempt('one'), attempt('two'), attempt('old', runnerOf(), minutesAgo(31))],
      });
      expect(await run.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
      expect(run.listJournalEntriesForAttempt.mock.calls).toEqual([['one'], ['two']]);
    }
  });

  it('ignores an entry whose attempt names no host or model', async () => {
    const runners = [null, runnerOf({ hostName: null }), runnerOf({ hostName: ' ' }), runnerOf({ model: null }), runnerOf({ model: 'one' })];
    for (const runner of runners) {
      // Both attempts lack it, so a key taken from another field, such as the ssh alias, would be marked.
      const run = setUp({ entries: twoRefusals, attempts: [attempt('one', runner), attempt('two', runner)] });
      expect(await run.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    }
    const missing = setUp({ entries: twoRefusals, attempts: [attempt('two')] });
    expect(await missing.refresh()).toEqual({ outcome: 'unchanged', added: [] });
  });

  it('marks nothing when the time of the call cannot be read', async () => {
    expect(await setUp({ entries: twoRefusals }).refresh('soon')).toEqual({ outcome: 'unchanged', added: [] });
  });

  it('changes nothing when the store is unreadable', async () => {
    const loads: (() => Promise<SeatHealthLoadResult>)[] = [
      async () => ({ outcome: 'unreadable' }),
      async () => ({ outcome: 'unknown-version' }),
      async () => Promise.reject(new Error('store')),
    ];
    for (const load of loads) {
      const run = setUp({ load, entries: twoRefusals });
      expect(await run.refresh()).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
      expect(run.save).not.toHaveBeenCalled();
    }
  });

  it('reports an unreadable journal and marks nothing', async () => {
    for (const setup of [{ listAll: 'throws' }, { attemptReads: 'throw' }] as const) {
      const run = setUp({ ...setup, entries: twoRefusals });
      expect(await run.refresh()).toEqual({ outcome: 'refused', reason: 'journal-unreadable' });
      expect(run.save).not.toHaveBeenCalled();
    }
  });

  it('reports a stale save', async () => {
    const run = setUp({ entries: twoRefusals, saved: async () => ({ outcome: 'refused', reason: 'stale' }) });
    expect(await run.refresh()).toEqual({ outcome: 'refused', reason: 'stale' });
    expect(run.save).toHaveBeenCalledTimes(1);
  });

  it('reports every other failed save as write-failed', async () => {
    const saves: (() => Promise<SeatHealthSaveResult>)[] = [
      async () => ({ outcome: 'refused', reason: 'invalid' }),
      async () => ({ outcome: 'refused', reason: 'unreadable' }),
      async () => ({ outcome: 'refused', reason: 'write-failed' }),
      async () => Promise.reject(new Error('store')),
    ];
    for (const saved of saves) {
      expect(await setUp({ entries: twoRefusals, saved }).refresh()).toEqual({ outcome: 'refused', reason: 'write-failed' });
    }
  });
});
