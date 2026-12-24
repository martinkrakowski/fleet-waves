// The `read` function a tail stream polls for one attempt: action journal
// entries and, when a port is composed, session events. One position is kept
// per source. Journal detail arrives already screened by the journal read, and
// the stream parses every item again before it is written.
import {
  parseLaneSessionCursor,
  type ActionJournalEntryRecord,
  type AttemptRecord,
  type LaneSessionEvent,
  type LaneSessionEventPort,
  type ListAttemptJournalPort,
} from '@fleet/work-execution';
import type { TailStreamReadResult } from './tail-stream.js';

const MAX_EVENTS_PER_SOURCE = 128;
/** Leading words of the detail the journal read returns in place of a withheld one. */
const WITHHELD_DETAIL_PREFIX = '[detail withheld:';

export type AttemptTailControl =
  | readonly ['gap', 'other-source-restarted']
  | readonly ['unavailable', 'session-events-unavailable'];

export interface AttemptTailReaderOptions {
  readonly attempt: AttemptRecord;
  readonly listJournal: ListAttemptJournalPort['listAttemptJournal'];
  readonly sessionEvents?: LaneSessionEventPort;
  readonly contentPolicy: 'summaries' | 'full';
  readonly onControl: (...control: AttemptTailControl) => void;
}

function journalEvent(entry: ActionJournalEntryRecord, seq: number): LaneSessionEvent {
  const { detail } = entry;
  return {
    schemaVersion: 1,
    source: { attemptId: entry.attemptId, kind: 'conductor' },
    seq,
    at: entry.recordedAtIso,
    kind: entry.status === 'refused' ? 'error' : 'status',
    summary: { tool: `${entry.action}:${entry.status}` },
    redaction: detail?.startsWith(WITHHELD_DETAIL_PREFIX) ? 'redacted' : 'none',
    ...(detail === null ? {} : { text: detail }),
  };
}

function withoutText(event: LaneSessionEvent): LaneSessionEvent {
  const copy: { -readonly [K in keyof LaneSessionEvent]: LaneSessionEvent[K] } = { ...event };
  delete copy.text;
  return copy;
}

/**
 * Cost per read: one journal listing plus at most `MAX_EVENTS_PER_SOURCE`
 * events mapped from each source.
 */
export function createAttemptTailReader(
  options: AttemptTailReaderOptions,
): (after: string | null) => Promise<TailStreamReadResult> {
  const { attempt, listJournal, sessionEvents, contentPolicy, onControl } = options;
  let started = false;
  let journalSeq = 0;
  let sessionSeq: number | null = null;
  let sessionReported = false;

  function start(after: string | null): void {
    started = true;
    const cursor = parseLaneSessionCursor(after);
    if (!cursor.ok) {
      return;
    }
    if (cursor.kind === 'conductor') {
      journalSeq = cursor.seq;
    } else {
      sessionSeq = cursor.seq;
    }
    onControl('gap', 'other-source-restarted');
  }

  async function readJournal(): Promise<LaneSessionEvent[] | null> {
    try {
      const result = await listJournal({ attemptId: attempt.id });
      if (result.outcome !== 'listed') {
        return null;
      }
      return result.entries
        .slice(journalSeq, journalSeq + MAX_EVENTS_PER_SOURCE)
        .map((entry, index) => journalEvent(entry, journalSeq + index + 1));
    } catch {
      return null;
    }
  }

  function sessionUnavailable(): readonly LaneSessionEvent[] {
    if (!sessionReported) {
      sessionReported = true;
      onControl('unavailable', 'session-events-unavailable');
    }
    return [];
  }

  async function readSession(): Promise<readonly LaneSessionEvent[]> {
    if (sessionEvents === undefined) {
      return sessionUnavailable();
    }
    try {
      const result = await sessionEvents.readEvents({
        attempt,
        after: sessionSeq === null ? null : `runner:${sessionSeq}`,
        contentPolicy,
        maxEvents: MAX_EVENTS_PER_SOURCE,
      });
      if (result.outcome !== 'read') {
        return sessionUnavailable();
      }
      return result.events.slice(0, MAX_EVENTS_PER_SOURCE);
    } catch {
      return sessionUnavailable();
    }
  }

  return async (after) => {
    if (!started) {
      start(after);
    }
    const journal = await readJournal();
    if (journal === null) {
      return { outcome: 'unavailable' };
    }
    const session = await readSession();
    journalSeq = journal.at(-1)?.seq ?? journalSeq;
    sessionSeq = session.at(-1)?.seq ?? sessionSeq;
    const events = [...journal, ...session];
    return { outcome: 'events', events: contentPolicy === 'full' ? events : events.map(withoutText) };
  };
}
