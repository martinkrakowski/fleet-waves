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

/** The stored marks that fill the cap, the oldest one first. */
const storedMarks = (count: number): SeatHealthMark[] =>
  Array.from({ length: count }, (_, index) =>
    mark(`other|opencode@host-${String(index).padStart(3, '0')}`, { markedAtIso: minutesAgo(600 - index) }),
  );

interface Setup {
  readonly entries?: readonly ActionJournalEntryRecord[];
  readonly attempts?: readonly AttemptRecord[];
  readonly state?: Partial<SeatHealthState>;
  readonly load?: () => Promise<SeatHealthLoadResult>;
  readonly saved?: () => Promise<SeatHealthSaveResult>;
  readonly listAll?: 'per-attempt-only' | 'absent' | 'throws';
  readonly listAttempts?: 'throws';
  readonly attemptReads?: 'throw';
  readonly throwingAttemptIds?: readonly string[];
  readonly throwingJournalAttemptIds?: readonly string[];
}

function setUp(setup: Setup) {
  const entries = setup.entries ?? [];
  const attempts = setup.attempts ?? [attempt('one'), attempt('two')];
  const state: SeatHealthState = { version: 1, revision: REVISION, marks: [], cleared: [], ...setup.state };
  const load = vi.fn(setup.load ?? (async (): Promise<SeatHealthLoadResult> => ({ outcome: 'ok', state })));
  const save = vi.fn(async (_revision: number, _next: Pick<SeatHealthState, 'marks' | 'cleared'>): Promise<SeatHealthSaveResult> =>
    setup.saved === undefined ? { outcome: 'saved' } : setup.saved());
  const listJournalEntriesForAttempt = vi.fn(async (id: string) => {
    if (setup.throwingJournalAttemptIds?.includes(id)) throw new Error('journal');
    return entries.filter((entry) => entry.attemptId === id);
  });
  const listAllJournalEntries = async () => {
    if (setup.listAll === 'throws') throw new Error('journal');
    return setup.listAll === 'per-attempt-only'
      ? ({ outcome: 'per-attempt-only' } as const)
      : ({ outcome: 'listed', entries } as const);
  };
  const findAttemptById = vi.fn(async (id: string): Promise<AttemptRecord | null> => {
    if (setup.attemptReads === 'throw' || setup.throwingAttemptIds?.includes(id)) throw new Error('attempts');
    return attempts.find((entry) => entry.id === id) ?? null;
  });
  const useCase = new RefreshSeatHealthUseCase({
    store: { load, save },
    journal: { listJournalEntriesForAttempt, ...(setup.listAll === 'absent' ? {} : { listAllJournalEntries }) },
    attempts: {
      findAttemptById,
      listAllAttempts: async () => {
        if (setup.listAttempts === 'throws') throw new Error('attempts');
        return attempts;
      },
    },
  });
  return { refresh: (nowIso = NOW) => useCase.refresh({ nowIso }), save, listJournalEntriesForAttempt, findAttemptById };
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

  it('counts a lane that ended on a billing refusal', async () => {
    const run = setUp({
      entries: [
        refusal('one', 20, { action: 'collect', status: 'completed', detail: 'usage read', stopReason: 'payment' }),
        refusal('two', 5, { action: 'collect', status: 'completed', detail: 'usage read', stopReason: 'payment' }),
      ],
    });
    expect(await run.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
    expect(run.save.mock.calls[0]![1].marks).toEqual([
      { key: KEY, markedAtIso: NOW, code: 'provider-billing', lastProbeAtIso: null },
    ]);
  });

  it.each<[string, readonly ActionJournalEntryRecord[]]>([
    ['one refusal', [refusal('one', 5)]],
    ['a refusal before the window', [refusal('one', 31), refusal('two', 5)]],
    ['a refusal dated after now', [refusal('one', -1), refusal('two', 5)]],
    ['a rate limit', [refusal('one', 6, { detail: 'rate-limit' }), refusal('two', 5)]],
    ['a detail that only contains a code', [refusal('one', 6, { detail: 'provider-billing: text' }), refusal('two', 5)]],
    ['another action', [refusal('one', 6, { action: 'collect' }), refusal('two', 5)]],
    ['a collection without a stop reason', [refusal('one', 6, { action: 'collect', status: 'completed' }), refusal('two', 5)]],
    ['a collection with another stop reason', [refusal('one', 6, { action: 'collect', status: 'completed', stopReason: 'rate-limited' }), refusal('two', 5)]],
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

  it('does not mark a key after only one refusal in the window', async () => {
    const clearedAt = (minutes: number) => ({ cleared: [{ key: KEY, clearedAtIso: minutesAgo(minutes) }] });
    // One refusal inside the window, with no second one, never marks the key.
    const single = setUp({ entries: [refusal('one', 5)] });
    expect(await single.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(single.save).not.toHaveBeenCalled();
    // A refusal at or before the clear timestamp does not count towards the
    // two-refusal threshold: with the clear 10 minutes ago, the 10-minute-old
    // refusal is at it and the 5-minute-old one is alone in the window.
    const atClear = setUp({ entries: [refusal('one', 10), refusal('two', 5)], state: clearedAt(10) });
    expect(await atClear.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(atClear.save).not.toHaveBeenCalled();
    // A refusal strictly after the clear timestamp does count: with the clear
    // 10 minutes ago, the 9- and 5-minute-old refusals are both after it.
    const afterClear = setUp({ entries: [refusal('one', 9), refusal('two', 5)], state: clearedAt(10) });
    expect(await afterClear.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
    expect(afterClear.save).toHaveBeenCalledTimes(1);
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

  it('counts a repeated collection of one payment attempt only once', async () => {
    const collected = (attemptId: string, minutes: number) =>
      refusal(attemptId, minutes, { action: 'collect', status: 'completed', detail: 'usage read', stopReason: 'payment' });
    for (const entries of [
      [collected('one', 20), collected('one', 15)],
      // The refused start of the same attempt is no second refusal either.
      [refusal('one', 25), collected('one', 20)],
      // The repeat of a refusal from before the window does not make it a new one.
      [collected('one', 40), collected('one', 6), collected('two', 5)],
    ]) {
      const run = setUp({ entries });
      expect(await run.refresh()).toEqual({ outcome: 'unchanged', added: [] });
      expect(run.save).not.toHaveBeenCalled();
    }
    const other = setUp({ entries: [collected('one', 20), collected('one', 15), collected('two', 5)] });
    expect(await other.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
  });

  it('takes an attempt that no longer exists as a known absence, not as a failed read', async () => {
    const run = setUp({ entries: twoRefusals, attempts: [] });
    expect(await run.refresh()).toEqual({ outcome: 'unchanged', added: [] });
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

  it('saves a new mark when the stored marks are already at the cap', async () => {
    const afterNow = new Date(Date.parse(NOW) + 1000).toISOString();
    const existing = Array.from({ length: 128 }, (_, index) =>
      mark(`other|opencode@host-${String(index).padStart(3, '0')}`, { markedAtIso: afterNow }),
    );
    const run = setUp({ entries: twoRefusals, state: { marks: existing } });
    expect(await run.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
    expect(run.save).toHaveBeenCalledTimes(1);
    const [revision, next] = run.save.mock.calls[0]!;
    expect(revision).toBe(REVISION);
    expect(next.marks).toHaveLength(128);
    expect(next.cleared).toEqual([{ key: 'other|opencode@host-000', clearedAtIso: NOW }]);
    expect(next.marks[0]).toEqual({ key: KEY, markedAtIso: NOW, code: 'provider-billing', lastProbeAtIso: null });
    expect(next.marks.map(({ key }) => key)).toEqual([KEY, ...existing.slice(1).map(({ key }) => key)]);

    const keys = Array.from({ length: 129 }, (_, index) => `p${String(index).padStart(3, '0')}|opencode@host-a`);
    const many = keys.map((_, index) =>
      attempt(`a-${index}`, runnerOf({ model: `p${String(index).padStart(3, '0')}/one` })),
    );
    const manyRun = setUp({ attempts: many, entries: many.flatMap(({ id }) => [refusal(id, 5), refusal(id, 10)]) });
    expect(await manyRun.refresh()).toEqual({ outcome: 'marked', added: keys.slice(1) });
    expect(manyRun.save).toHaveBeenCalledTimes(1);
    expect(manyRun.save.mock.calls[0]![1].marks.map(({ key }) => key)).toEqual(keys.slice(1));
    expect(manyRun.save.mock.calls[0]![1].cleared).toEqual([]);

    const withExisting = setUp({
      attempts: many,
      entries: many.flatMap(({ id }) => [refusal(id, 5), refusal(id, 10)]),
      state: { marks: [mark('other|opencode@host-000', { markedAtIso: afterNow })] },
    });
    expect(await withExisting.refresh()).toEqual({ outcome: 'marked', added: keys.slice(1) });
    expect(withExisting.save).toHaveBeenCalledTimes(1);
    expect(withExisting.save.mock.calls[0]![1].marks.map(({ key }) => key)).toEqual(keys.slice(1));
    expect(withExisting.save.mock.calls[0]![1].cleared).toEqual([
      { key: 'other|opencode@host-000', clearedAtIso: NOW },
    ]);
  });

  it('marks every new key that fits under the cap when stored marks are dropped', async () => {
    const stored = storedMarks(100);
    const keys = Array.from({ length: 129 }, (_, index) => `p${String(index).padStart(3, '0')}|opencode@host-a`);
    const attempts = keys.map((_, index) =>
      attempt(`a-${index}`, runnerOf({ model: `p${String(index).padStart(3, '0')}/one` })),
    );
    const entries = attempts.flatMap(({ id }) => [refusal(id, 5), refusal(id, 10)]);
    const run = setUp({ attempts, entries, state: { marks: stored } });
    // The cap drops the stored marks to make room, but every new key that fits under it is still marked.
    expect(await run.refresh()).toEqual({ outcome: 'marked', added: keys.slice(1) });
    const next = run.save.mock.calls[0]![1];
    expect(next.marks).toHaveLength(128);
    expect(next.marks.map(({ key }) => key)).toEqual(keys.slice(1));
    // Every dropped stored mark is cleared, so the notice of each one closes.
    expect(next.cleared).toEqual(stored.map(({ key }) => ({ key, clearedAtIso: NOW })));
  });

  it('records a stored mark dropped at the cap as cleared at the pass time', async () => {
    const run = setUp({ entries: twoRefusals, state: { marks: storedMarks(128) } });
    expect(await run.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
    const next = run.save.mock.calls[0]![1];
    // The oldest stored mark made room for the new one, so its notice has to close.
    expect(next.cleared).toEqual([{ key: 'other|opencode@host-000', clearedAtIso: NOW }]);
    expect(next.marks).toHaveLength(128);
  });

  it('replaces an older cleared entry of a dropped key instead of repeating the key', async () => {
    const cleared = [
      { key: 'other|opencode@host-000', clearedAtIso: minutesAgo(120) },
      { key: 'third|opencode@host-a', clearedAtIso: minutesAgo(90) },
    ];
    const run = setUp({ entries: twoRefusals, state: { marks: storedMarks(128), cleared } });
    expect(await run.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
    expect(run.save.mock.calls[0]![1].cleared).toEqual([
      { key: 'third|opencode@host-a', clearedAtIso: minutesAgo(90) },
      { key: 'other|opencode@host-000', clearedAtIso: NOW },
    ]);
  });

  it('saves the cleared list unchanged when no stored mark is dropped', async () => {
    const cleared = [
      { key: 'third|opencode@host-a', clearedAtIso: minutesAgo(90) },
      { key: 'fourth|opencode@host-a', clearedAtIso: minutesAgo(60) },
    ];
    const run = setUp({
      entries: twoRefusals,
      state: { marks: [mark('other|opencode@host-a')], cleared },
    });
    expect(await run.refresh()).toEqual({ outcome: 'marked', added: [KEY] });
    expect(run.save.mock.calls[0]![1].cleared).toEqual(cleared);
  });

  it('marks the other keys when one attempt cannot be read', async () => {
    const otherKey = 'other|opencode@host-a';
    const attempts = [attempt('bad'), attempt('good', runnerOf({ model: 'other/one' }))];
    const entries = [refusal('bad', 20), refusal('good', 20), refusal('good', 5)];

    const throwingRead = setUp({ entries, attempts, throwingAttemptIds: ['bad'] });
    expect(await throwingRead.refresh()).toEqual({ outcome: 'marked', added: [otherKey] });
    expect(throwingRead.save).toHaveBeenCalledTimes(1);
    expect(throwingRead.findAttemptById.mock.calls).toEqual([['bad'], ['good']]);

    const throwingJournal = setUp({
      listAll: 'per-attempt-only',
      entries,
      attempts,
      throwingJournalAttemptIds: ['bad'],
    });
    expect(await throwingJournal.refresh()).toEqual({ outcome: 'marked', added: [otherKey] });
    expect(throwingJournal.save).toHaveBeenCalledTimes(1);

    // One unreadable attempt next to one readable one stays unchanged, not unreadable.
    const alone = setUp({ entries: [refusal('bad', 20), refusal('good', 5)], attempts, throwingAttemptIds: ['bad'] });
    expect(await alone.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(alone.save).not.toHaveBeenCalled();
    const aloneJournal = setUp({
      listAll: 'per-attempt-only',
      entries: [refusal('bad', 20)],
      attempts,
      throwingJournalAttemptIds: ['bad'],
    });
    expect(await aloneJournal.refresh()).toEqual({ outcome: 'unchanged', added: [] });
    expect(aloneJournal.save).not.toHaveBeenCalled();
    expect(aloneJournal.findAttemptById).not.toHaveBeenCalled();
  });

  it('reports an unreadable journal and marks nothing', async () => {
    const setups: Setup[] = [
      { listAll: 'throws' },
      { attemptReads: 'throw' },
      { listAll: 'per-attempt-only', listAttempts: 'throws' },
      { listAll: 'per-attempt-only', throwingJournalAttemptIds: ['one', 'two'] },
      { listAll: 'absent', throwingJournalAttemptIds: ['one', 'two'] },
    ];
    for (const setup of setups) {
      const run = setUp({ ...setup, entries: twoRefusals });
      expect(await run.refresh(), JSON.stringify(setup)).toEqual({ outcome: 'refused', reason: 'journal-unreadable' });
      expect(run.save, JSON.stringify(setup)).not.toHaveBeenCalled();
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
