import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  ListAttemptJournalUseCase,
  OpencodeSessionEventAdapter,
  parseLaneSessionEvent,
  type ActionJournalEntryRecord,
  type AttemptRecord,
  type LaneSessionEvent,
  type LaneSessionEventPort,
  type ListAttemptJournalPort,
  type ReadLaneSessionEventsRequest,
} from '@fleet/work-execution';
import { createAttemptTailReader, type AttemptTailReaderOptions } from './attempt-tail.js';

const ISO = '2026-12-22T00:00:00.000Z';
const ATTEMPT = { id: 'att-1' } as AttemptRecord;

function entry(overrides: Partial<ActionJournalEntryRecord> = {}): ActionJournalEntryRecord {
  return {
    id: 'j-1',
    attemptId: 'att-1',
    workOrderId: 'wo-1',
    action: 'dispatch',
    baseCommit: 'abc',
    recordedAtIso: ISO,
    status: 'completed',
    sessionId: 'session-private',
    detail: null,
    ...overrides,
  };
}

function journalOf(entries: readonly ActionJournalEntryRecord[]): ListAttemptJournalPort['listAttemptJournal'] {
  return async ({ attemptId }) => ({ outcome: 'listed', attemptId, entries });
}

function sessionEvent(seq: number, text = `line ${seq}`): LaneSessionEvent {
  return {
    schemaVersion: 1,
    source: { attemptId: 'att-1', kind: 'runner' },
    seq,
    at: ISO,
    kind: 'message',
    summary: {},
    redaction: 'none',
    text,
  };
}

function gapEvent(seq: number, missing: number): LaneSessionEvent {
  const { schemaVersion, source, at, redaction } = sessionEvent(seq);
  return { schemaVersion, source, seq, at, kind: 'gap', summary: { missing }, redaction };
}

/**
 * Serves the events after the requested cursor and records every request. Like
 * the real adapter, a longer tail than `maxEvents` ends in one gap for the rest.
 */
function sessionPort(events: LaneSessionEvent[]) {
  const requests: ReadLaneSessionEventsRequest[] = [];
  const port: LaneSessionEventPort = {
    async readEvents(request) {
      requests.push(request);
      const after = Number(request.after?.split(':')[1] ?? 0);
      const pending = events.filter((e) => e.seq > after);
      const limit = request.maxEvents ?? pending.length;
      if (pending.length <= limit) {
        return { outcome: 'read', events: pending, cursor: null };
      }
      const kept = pending.slice(0, limit - 1);
      const last = pending[pending.length - 1];
      const gap = gapEvent(last.seq, pending.length - kept.length);
      return { outcome: 'read', events: [...kept, gap], cursor: null };
    },
  };
  return { port, requests };
}

const DISPATCHED = { id: 'att-1', sessionId: 'ses_test' } as AttemptRecord;

/** The real session adapter over a canned runner payload. */
function adapterOver(parts: () => readonly { type: string; text: string }[]) {
  return new OpencodeSessionEventAdapter({
    routeForAttempt: () => ({ ok: true, remotePort: 4096, sshHost: null, authFile: null, transport: 'local' }),
    run: async () => ({
      exitCode: 0,
      stdout: `${JSON.stringify({ data: {} })}\n${JSON.stringify({ data: [{ parts: parts() }] })}\n`,
      stderr: '',
    }),
    ocmRunBin: 'ocm-run',
  });
}

function reader(overrides: Partial<AttemptTailReaderOptions> = {}) {
  const onControl = vi.fn();
  // Every look at the clock is a minute later, so the session source is always due.
  let clock = 0;
  const read = createAttemptTailReader({
    loadAttempt: async () => ATTEMPT,
    listJournal: journalOf([entry()]),
    contentPolicy: 'full',
    onControl,
    now: () => (clock += 60_000),
    ...overrides,
  });
  return { read, onControl };
}

async function eventsOf(read: ReturnType<typeof reader>['read'], after: string | null = null) {
  const result = await read(after);
  if (result.outcome !== 'events') {
    throw new Error(`unexpected outcome ${result.outcome}`);
  }
  return result.events as LaneSessionEvent[];
}

const cursors = (events: LaneSessionEvent[]) => events.map((e) => `${e.source.kind}:${e.seq}`);

describe('createAttemptTailReader', () => {
  it('maps journal entries to conductor events without the session id', async () => {
    const { read } = reader({
      listJournal: journalOf([
        entry({ status: 'refused', action: 'forge', detail: 'no branch' }),
        entry({ status: 'completed' }),
      ]),
    });
    const events = await eventsOf(read);
    expect(events).toEqual([
      {
        schemaVersion: 1,
        source: { attemptId: 'att-1', kind: 'conductor' },
        seq: 1,
        at: ISO,
        kind: 'error',
        summary: { tool: 'forge:refused' },
        redaction: 'none',
        text: 'no branch',
      },
      {
        schemaVersion: 1,
        source: { attemptId: 'att-1', kind: 'conductor' },
        seq: 2,
        at: ISO,
        kind: 'status',
        summary: { tool: 'dispatch:completed' },
        redaction: 'none',
      },
    ]);
    expect(JSON.stringify(events)).not.toContain('session-private');
  });

  it('asks the session source for one bounded page under the content policy', async () => {
    const session = sessionPort([sessionEvent(1)]);
    const { read } = reader({ sessionEvents: session.port });
    expect(cursors(await eventsOf(read))).toEqual(['conductor:1', 'runner:1']);
    await eventsOf(read);
    expect(session.requests).toEqual([
      { attempt: ATTEMPT, after: null, contentPolicy: 'full', maxEvents: 128 },
      { attempt: ATTEMPT, after: 'runner:1', contentPolicy: 'full', maxEvents: 128 },
    ]);
  });

  it('advances a position only for returned events', async () => {
    const entries = Array.from({ length: 130 }, () => entry());
    const session = sessionPort(Array.from({ length: 130 }, (_, i) => sessionEvent(i + 1)));
    const { read } = reader({ listJournal: journalOf(entries), sessionEvents: session.port });
    const first = await eventsOf(read);
    expect(first).toHaveLength(255);
    expect(cursors(await eventsOf(read))).toEqual([
      'conductor:129',
      'conductor:130',
      'runner:128',
      'runner:129',
      'runner:130',
    ]);
    expect(await eventsOf(read)).toEqual([]);
    entries.push(entry());
    expect(cursors(await eventsOf(read))).toEqual(['conductor:131']);
  });

  it('delivers every event of a session tail longer than one page', async () => {
    const session = sessionPort(Array.from({ length: 300 }, (_, i) => sessionEvent(i + 1)));
    const { read } = reader({ listJournal: journalOf([]), sessionEvents: session.port });
    const seen = [...(await eventsOf(read)), ...(await eventsOf(read)), ...(await eventsOf(read))];
    expect(seen.map((e) => e.seq)).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
  });

  it('delivers every event of a long tail from the session adapter', async () => {
    const parts = Array.from({ length: 300 }, (_, i) => ({ type: 'text', text: `part ${i + 1}` }));
    const { read } = reader({
      loadAttempt: async () => DISPATCHED,
      listJournal: journalOf([]),
      sessionEvents: adapterOver(() => parts),
    });
    const seen = [...(await eventsOf(read)), ...(await eventsOf(read)), ...(await eventsOf(read))];
    expect(seen.map((e) => e.text)).toEqual(parts.map((part) => part.text));
  });

  it('keeps a gap that the session source reports alone', async () => {
    const gap = gapEvent(9, 4);
    const { read } = reader({
      listJournal: journalOf([]),
      sessionEvents: { readEvents: async () => ({ outcome: 'read', events: [gap], cursor: null }) },
    });
    expect(cursors(await eventsOf(read, 'runner:9'))).toEqual(['runner:9']);
  });

  it('backs off a quiet session source and returns to the short wait after new events', async () => {
    const events: LaneSessionEvent[] = [];
    const session = sessionPort(events);
    let clock = 0;
    const { read } = reader({ sessionEvents: session.port, now: () => clock });
    const calledAt: number[] = [];
    const pollUntil = async (end: number) => {
      for (; clock < end; clock += 250) {
        const before = session.requests.length;
        await eventsOf(read);
        if (session.requests.length > before) calledAt.push(clock);
      }
    };
    await pollUntil(24_000);
    expect(calledAt).toEqual([0, 1000, 3000, 7000, 15_000, 23_000]);
    events.push(sessionEvent(1));
    await pollUntil(34_000);
    expect(calledAt.slice(6)).toEqual([31_000, 32_000]);
  });

  it('backs off a session source that stays unavailable', async () => {
    const readEvents = vi.fn(async () => {
      throw new Error('boom');
    });
    let clock = 0;
    const { read } = reader({ sessionEvents: { readEvents }, now: () => clock });
    for (; clock < 8000; clock += 250) {
      await eventsOf(read);
    }
    expect(readEvents).toHaveBeenCalledTimes(4);
  });

  it('reads session events once a later dispatch records the session', async () => {
    let attempt = ATTEMPT;
    const { read } = reader({
      loadAttempt: async () => attempt,
      listJournal: journalOf([]),
      sessionEvents: adapterOver(() => [{ type: 'text', text: 'first' }]),
    });
    expect(await eventsOf(read)).toEqual([]);
    attempt = DISPATCHED;
    expect(cursors(await eventsOf(read))).toEqual(['runner:1']);
  });

  it.each<[string, AttemptTailReaderOptions['loadAttempt']]>([
    ['missing', async () => null],
    ['throwing', async () => { throw new Error('private message'); }],
  ])('reports an unreadable attempt as unavailable (%s)', async (_name, loadAttempt) => {
    const { read } = reader({ loadAttempt });
    expect(await read(null)).toStrictEqual({ outcome: 'unavailable' });
  });

  it('sends a past-tail gap once and goes on when the tail passes it', async () => {
    const parts = [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }];
    const { read } = reader({
      loadAttempt: async () => DISPATCHED,
      listJournal: journalOf([]),
      sessionEvents: adapterOver(() => parts),
    });
    expect(cursors(await eventsOf(read, 'runner:4'))).toEqual(['runner:4']);
    expect(await eventsOf(read)).toEqual([]);
    expect(await eventsOf(read)).toEqual([]);
    parts.push(...['three', 'four', 'five'].map((text) => ({ type: 'text', text })));
    expect((await eventsOf(read)).map((e) => e.text)).toEqual(['five']);
  });

  it.each(['ended', 'collected', 'cancelled'] as const)(
    'ends the tail of a finished attempt after a quiet period (%s)',
    async (state) => {
      let clock = 0;
      const session = sessionPort([sessionEvent(1)]);
      const { read } = reader({
        loadAttempt: async () => ({ ...ATTEMPT, state }),
        sessionEvents: session.port,
        now: () => clock,
      });
      expect(cursors(await eventsOf(read))).toEqual(['conductor:1', 'runner:1']);
      for (clock = 250; clock < 30_250; clock += 250) {
        expect(await eventsOf(read)).toEqual([]);
      }
      expect(await read(null)).toStrictEqual({ outcome: 'ended' });
    },
  );

  it('starts the quiet period again when an event arrives', async () => {
    let clock = 0;
    const entries = [entry()];
    const { read } = reader({
      loadAttempt: async () => ({ ...ATTEMPT, state: 'ended' }),
      listJournal: journalOf(entries),
      now: () => clock,
    });
    await eventsOf(read);
    await eventsOf(read);
    clock = 29_000;
    entries.push(entry());
    expect(cursors(await eventsOf(read))).toEqual(['conductor:2']);
    clock = 40_000;
    expect(await eventsOf(read)).toEqual([]);
    clock = 70_000;
    expect(await read(null)).toStrictEqual({ outcome: 'ended' });
  });

  it.each(['running', 'blocked'] as const)('keeps the tail of an unfinished attempt open (%s)', async (state) => {
    let clock = 0;
    const { read } = reader({
      loadAttempt: async () => ({ ...ATTEMPT, state }),
      listJournal: journalOf([]),
      now: () => clock,
    });
    for (; clock <= 120_000; clock += 10_000) {
      expect(await eventsOf(read)).toEqual([]);
    }
  });

  it('reads the cursor on the first call only', async () => {
    const { read } = reader({ listJournal: journalOf([entry(), entry(), entry()]) });
    expect(cursors(await eventsOf(read, 'conductor:2'))).toEqual(['conductor:3']);
    expect(await eventsOf(read, 'conductor:1')).toEqual([]);
  });

  it.each([
    ['conductor:1', ['conductor:2', 'runner:1', 'runner:2']],
    ['runner:1', ['conductor:1', 'conductor:2', 'runner:2']],
  ])('restarts the other source behind a gap (%s)', async (after, expected) => {
    const session = sessionPort([sessionEvent(1), sessionEvent(2)]);
    const { read, onControl } = reader({
      listJournal: journalOf([entry(), entry()]),
      sessionEvents: session.port,
    });
    expect(cursors(await eventsOf(read, after))).toEqual(expected);
    await eventsOf(read, after);
    expect(onControl.mock.calls).toEqual([['gap', 'other-source-restarted']]);
  });

  it('reports the restarted source only before its first events', async () => {
    const events: LaneSessionEvent[] = [];
    const { read, onControl } = reader({
      listJournal: journalOf([entry(), entry()]),
      sessionEvents: sessionPort(events).port,
    });
    expect(cursors(await eventsOf(read, 'conductor:1'))).toEqual(['conductor:2']);
    expect(await eventsOf(read)).toEqual([]);
    expect(onControl).not.toHaveBeenCalled();
    events.push(sessionEvent(1));
    expect(cursors(await eventsOf(read))).toEqual(['runner:1']);
    expect(onControl.mock.calls).toEqual([['gap', 'other-source-restarted']]);
    events.push(sessionEvent(2));
    expect(cursors(await eventsOf(read))).toEqual(['runner:2']);
    expect(onControl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['conductor:1', [entry()], []],
    ['runner:1', [], [sessionEvent(1), sessionEvent(2)]],
  ])('reports no gap when the other source has no events (%s)', async (after, entries, events) => {
    const { read, onControl } = reader({
      listJournal: journalOf(entries),
      sessionEvents: sessionPort(events).port,
    });
    await eventsOf(read, after);
    await eventsOf(read);
    expect(onControl).not.toHaveBeenCalled();
  });

  it.each([0, 2])('reports a journal cursor past the end as one gap and goes on from the end (%s entries)', async (length) => {
    const entries = Array.from({ length }, () => entry());
    let down = true;
    const { read } = reader({
      listJournal: async (request) => {
        if (down) throw new Error('boom');
        return journalOf(entries)(request);
      },
    });
    expect(await read('conductor:5')).toStrictEqual({ outcome: 'unavailable' });
    down = false;
    const [gap, ...rest] = await eventsOf(read);
    expect(rest).toEqual([]);
    expect(gap).toMatchObject({
      source: { attemptId: 'att-1', kind: 'conductor' },
      seq: length,
      kind: 'gap',
      summary: { missing: 5 - length },
    });
    expect(parseLaneSessionEvent(gap, types.isProxy).ok).toBe(true);
    expect(await eventsOf(read)).toEqual([]);
    entries.push(entry());
    expect(cursors(await eventsOf(read))).toEqual([`conductor:${length + 1}`]);
  });

  it('reports no past-the-end gap when the journal is shorter after the first read', async () => {
    const entries = [entry(), entry()];
    const { read } = reader({ listJournal: journalOf(entries) });
    expect(cursors(await eventsOf(read))).toEqual(['conductor:1', 'conductor:2']);
    entries.length = 0;
    expect(await eventsOf(read)).toEqual([]);
  });

  it('gives one past-the-end gap when the journal then gets shorter, and sends only positions past the gap when it grows', async () => {
    const entries = [entry(), entry()];
    const { read } = reader({ listJournal: journalOf(entries) });
    expect(await eventsOf(read, 'conductor:5')).toMatchObject([{ kind: 'gap', seq: 2, summary: { missing: 3 } }]);
    entries.length = 0;
    expect(await eventsOf(read)).toEqual([]);
    entries.push(entry(), entry());
    expect(await eventsOf(read)).toEqual([]);
    entries.push(entry());
    expect(cursors(await eventsOf(read))).toEqual(['conductor:3']);
    expect(await eventsOf(read)).toEqual([]);
  });

  it('a cursor at the end of the journal is no gap', async () => {
    const entries = [entry(), entry()];
    const { read } = reader({ listJournal: journalOf(entries) });
    expect(await eventsOf(read, 'conductor:2')).toEqual([]);
    entries.push(entry());
    expect(cursors(await eventsOf(read))).toEqual(['conductor:3']);
  });

  it.each<[string, readonly LaneSessionEvent[]]>([
    ['another attempt', [sessionEvent(1), { ...sessionEvent(2), source: { attemptId: 'att-2', kind: 'runner' } }]],
    ['another source', [{ ...sessionEvent(1), source: { attemptId: 'att-1', kind: 'conductor' } }]],
    ['repeated seq', [sessionEvent(2), sessionEvent(2)]],
    ['falling seq', [sessionEvent(2), sessionEvent(1)]],
    ['not above the position', [sessionEvent(0)]],
    ['unreadable event', [{ ...sessionEvent(1), at: 'private' }]],
  ])("drops a session page with an event that is not this attempt's or does not rise (%s)", async (_name, page) => {
    const readEvents = vi.fn<LaneSessionEventPort['readEvents']>(async () => ({
      outcome: 'read',
      events: page,
      cursor: null,
    }));
    const { read, onControl } = reader({ sessionEvents: { readEvents } });
    expect(cursors(await eventsOf(read))).toEqual(['conductor:1']);
    expect(await eventsOf(read)).toEqual([]);
    expect(readEvents.mock.calls.map(([request]) => request.after)).toEqual([null, null]);
    expect(onControl.mock.calls).toEqual([['unavailable', 'session-events-unavailable']]);
  });

  it('leaves a journal entry with an undefined detail without text', async () => {
    const { read } = reader({ listJournal: journalOf([entry({ detail: undefined as never })]) });
    const [event] = await eventsOf(read);
    expect(Object.hasOwn(event!, 'text')).toBe(false);
    expect(event?.redaction).toBe('none');
  });

  it.each(['conductor:x', 'other:1', 'conductor:1:2', ''])(
    'reads from the start for a malformed cursor (%s)',
    async (after) => {
      const session = sessionPort([sessionEvent(1)]);
      const { read, onControl } = reader({ sessionEvents: session.port });
      expect(cursors(await eventsOf(read, after))).toEqual(['conductor:1', 'runner:1']);
      expect(onControl).not.toHaveBeenCalled();
    },
  );

  it.each<[string, LaneSessionEventPort | undefined]>([
    ['absent', undefined],
    [
      'unavailable',
      {
        readEvents: async () => ({
          outcome: 'unavailable',
          reason: 'no session',
          events: [sessionEvent(1)],
          cursor: 'runner:1',
        }),
      },
    ],
    ['throwing', { readEvents: async () => { throw new Error('boom'); } }],
  ])('reports the session source as unavailable without inventing events (%s)', async (_name, port) => {
    const entries = [entry()];
    const { read, onControl } = reader({ listJournal: journalOf(entries), sessionEvents: port });
    expect(cursors(await eventsOf(read))).toEqual(['conductor:1']);
    entries.push(entry());
    expect(cursors(await eventsOf(read))).toEqual(['conductor:2']);
    expect(onControl.mock.calls).toEqual([['unavailable', 'session-events-unavailable']]);
  });

  it('reports a later outage again after the session source has answered', async () => {
    const session = sessionPort([]);
    let down = true;
    const { read, onControl } = reader({
      sessionEvents: {
        readEvents: async (request) => {
          if (down) throw new Error('boom');
          return session.port.readEvents(request);
        },
      },
    });
    await eventsOf(read);
    down = false;
    await eventsOf(read);
    down = true;
    await eventsOf(read);
    await eventsOf(read);
    const notice = ['unavailable', 'session-events-unavailable'];
    expect(onControl.mock.calls).toEqual([notice, notice]);
  });

  it('keeps the session position while the session source is unavailable', async () => {
    const session = sessionPort([sessionEvent(1), sessionEvent(2)]);
    let down = false;
    const { read } = reader({
      sessionEvents: {
        readEvents: async (request) => {
          if (down) throw new Error('boom');
          return session.port.readEvents(request);
        },
      },
    });
    await eventsOf(read, 'runner:1');
    down = true;
    await eventsOf(read);
    down = false;
    await eventsOf(read);
    expect(session.requests.map((r) => r.after)).toEqual(['runner:1', 'runner:2']);
  });

  it.each<[string, ListAttemptJournalPort['listAttemptJournal']]>([
    ['not found', async ({ attemptId }) => ({ outcome: 'not-found', attemptId })],
    ['throwing', async () => { throw new Error('private message'); }],
  ])('reports an unreadable journal as unavailable (%s)', async (_name, listJournal) => {
    const session = sessionPort([sessionEvent(1)]);
    const { read } = reader({ listJournal, sessionEvents: session.port });
    expect(await read(null)).toStrictEqual({ outcome: 'unavailable' });
  });

  it('sends no text under summaries', async () => {
    const session = sessionPort([sessionEvent(1)]);
    const { read } = reader({
      listJournal: journalOf([entry({ detail: 'some detail' })]),
      sessionEvents: session.port,
      contentPolicy: 'summaries',
    });
    const events = await eventsOf(read);
    expect(cursors(events)).toEqual(['conductor:1', 'runner:1']);
    expect(events.filter((e) => Object.hasOwn(e, 'text'))).toEqual([]);
  });

  it('marks the detail that the journal read withheld as redacted', async () => {
    const secret = ['gh', 'p_', 'a1B2'.repeat(9)].join('');
    const useCase = new ListAttemptJournalUseCase({
      attemptRepo: { findAttemptById: async () => ATTEMPT } as never,
      journal: {
        listJournalEntriesForAttempt: async () => [entry({ detail: `token ${secret}` })],
      } as never,
    });
    const { read } = reader({ listJournal: (request) => useCase.listAttemptJournal(request) });
    const events = await eventsOf(read);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(events).toHaveLength(1);
    expect(events[0]?.redaction).toBe('redacted');
    expect(events[0]?.text).toMatch(/^\[detail withheld: secret-shaped \(/);
  });
});
