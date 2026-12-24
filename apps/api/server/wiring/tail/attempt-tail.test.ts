import { describe, expect, it, vi } from 'vitest';
import {
  ListAttemptJournalUseCase,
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

/** Serves the events after the requested cursor and records every request. */
function sessionPort(events: LaneSessionEvent[]) {
  const requests: ReadLaneSessionEventsRequest[] = [];
  const port: LaneSessionEventPort = {
    async readEvents(request) {
      requests.push(request);
      const after = Number(request.after?.split(':')[1] ?? 0);
      return { outcome: 'read', events: events.filter((e) => e.seq > after), cursor: null };
    },
  };
  return { port, requests };
}

function reader(overrides: Partial<AttemptTailReaderOptions> = {}) {
  const onControl = vi.fn();
  const read = createAttemptTailReader({
    attempt: ATTEMPT,
    listJournal: journalOf([entry()]),
    contentPolicy: 'full',
    onControl,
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
    expect(first).toHaveLength(256);
    expect(cursors(await eventsOf(read))).toEqual(['conductor:129', 'conductor:130', 'runner:129', 'runner:130']);
    expect(await eventsOf(read)).toEqual([]);
    entries.push(entry());
    expect(cursors(await eventsOf(read))).toEqual(['conductor:131']);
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

  it('withholds a secret-shaped journal detail', async () => {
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
  });
});
