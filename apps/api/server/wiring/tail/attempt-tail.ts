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
// A session read may be costly, so it has its own pace, slower than the stream poll.
const SESSION_WAIT_MIN_MS = 1_000;
const SESSION_WAIT_MAX_MS = 8_000;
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
  /** Milliseconds from a clock that never goes back; `performance.now` by default. */
  readonly now?: () => number;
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
 * A full page ends in one gap standing for the events that did not fit. They
 * can still be read, so that gap is dropped and the position stays before them.
 * A gap that arrives alone reports events the source no longer holds.
 */
function withoutOverflowGap(page: readonly LaneSessionEvent[]): readonly LaneSessionEvent[] {
  return page.length > 1 && page.at(-1)?.kind === 'gap' ? page.slice(0, -1) : page;
}

/**
 * Cost per read: one journal listing plus at most `MAX_EVENTS_PER_SOURCE`
 * events mapped from each source. The session source is read at most once per
 * wait, which doubles while nothing new arrives.
 */
export function createAttemptTailReader(
  options: AttemptTailReaderOptions,
): (after: string | null) => Promise<TailStreamReadResult> {
  const { attempt, listJournal, sessionEvents, contentPolicy, onControl } = options;
  const now = options.now ?? (() => performance.now());
  let sessionWaitMs = 0;
  let sessionDueAt = Number.NEGATIVE_INFINITY;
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

  async function readSessionPage(port: LaneSessionEventPort): Promise<readonly LaneSessionEvent[]> {
    try {
      const result = await port.readEvents({
        attempt,
        after: sessionSeq === null ? null : `runner:${sessionSeq}`,
        contentPolicy,
        maxEvents: MAX_EVENTS_PER_SOURCE,
      });
      if (result.outcome !== 'read') {
        return sessionUnavailable();
      }
      return withoutOverflowGap(result.events.slice(0, MAX_EVENTS_PER_SOURCE));
    } catch {
      return sessionUnavailable();
    }
  }

  async function readSession(): Promise<readonly LaneSessionEvent[]> {
    if (sessionEvents === undefined) {
      return sessionUnavailable();
    }
    if (now() < sessionDueAt) {
      return [];
    }
    const page = await readSessionPage(sessionEvents);
    const advanced = (page.at(-1)?.seq ?? 0) > (sessionSeq ?? 0);
    sessionWaitMs = advanced
      ? SESSION_WAIT_MIN_MS
      : Math.min(SESSION_WAIT_MAX_MS, Math.max(SESSION_WAIT_MIN_MS, sessionWaitMs * 2));
    sessionDueAt = now() + sessionWaitMs;
    return page;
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
