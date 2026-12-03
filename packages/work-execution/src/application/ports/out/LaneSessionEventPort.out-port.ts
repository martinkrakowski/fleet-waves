// Outbound contract: read the live session event tail of an attempt's
// recorded runner session (lane L1). The reference reader is
// `ocm-run --usage <session-id>`, which prints the session body and the
// message list as one JSON line each over the dispatch route; this port maps
// that payload to the L0 `LaneSessionEvent` domain contract.
/**
 * LaneSessionEventPort: given an attempt, read a bounded, cursor-resumable
 * stream of its session events. The read is read-only, summary-first: the
 * default content policy is `summaries` (no `text` ever crosses), `full`
 * adds line-redacted text, and every secret-shaped string is withheld by
 * pattern name, never echoed. Every failure path is a typed
 * `unavailable` result with a reason — the port never throws and never
 * treats an unknown payload as success.
 */

import type { LaneSessionEvent } from '../../../domain/value-objects/LaneSessionEvent.vo.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';

export interface ReadLaneSessionEventsRequest {
  readonly attempt: AttemptRecord;
  /**
   * Resume cursor of the form `<source-kind>:<seq>` (for example
   * `runner:5`); `null` or omitted reads from the start of the tail.
   */
  readonly after?: string | null;
  /**
   * `summaries` (the default) omits `text` completely; `full` includes
   * line-redacted text. The default never widens on its own.
   */
  readonly contentPolicy?: 'summaries' | 'full';
  /** Optional bounded page size; the adapter caps it to a safe maximum. */
  readonly maxEvents?: number;
}

export type ReadLaneSessionEventsResult =
  | {
      readonly outcome: 'read';
      readonly events: readonly LaneSessionEvent[];
      /** `<source-kind>:<last seq>` of this page; null when nothing was read. */
      readonly cursor: string | null;
    }
  | {
      readonly outcome: 'unavailable';
      readonly reason: string;
      readonly events: readonly LaneSessionEvent[];
      readonly cursor: string | null;
    };

export interface LaneSessionEventPort {
  readEvents(request: ReadLaneSessionEventsRequest): Promise<ReadLaneSessionEventsResult>;
}
