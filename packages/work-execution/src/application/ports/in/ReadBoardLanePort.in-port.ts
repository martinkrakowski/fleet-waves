/**
 * ReadBoardLanePort: the single-lane waits-for read model — the board facts
 * gathered in one pass, the board derived, then the domain's
 * `deriveLaneWaits` unwrapped for one lane reference. Reading writes nothing;
 * no forge transport is ever invoked.
 */

import type { LaneWaitsView } from '../../../domain/lane-waits.js';
import { WORK_BOARD_SCHEMA_VERSION } from '../../../domain/work-board-facts.js';
import type { BoardPolicy, SourceReading } from '../../../domain/work-board-facts.js';

export interface ReadBoardLaneRequest {
  /**
   * The lane reference: `wo:<workOrderId>`, `<projectId>/<planId>/<laneId>`,
   * a former lane id resolved through the plans' aliases, or a short label.
   * Never echoed into a refusal.
   */
  readonly ref: string;
  /** The validated read instant; a canonical ISO instant. */
  readonly nowIso: string;
  /** `--since`: show Done merges at or after this instant instead of the window. */
  readonly sinceIso?: string | null;
  /** The waits-for node cap; a positive integer at most `MAX_LANE_WAITS_NODE_CAP`. */
  readonly nodeCap?: number;
  /**
   * The installation's slot budget, exactly as the board read takes it: a
   * non-negative integer, or null when the installation was not read. It
   * keeps this lane view and the full board on one capacity guard; absent
   * means null, so an unconfigured installation reads the same in both.
   */
  readonly slotBudget?: number | null;
  /** Per-request board policy overrides merged over the installation's policy. */
  readonly policy?: Partial<BoardPolicy>;
}

export type ReadBoardLaneRefusalCode =
  | 'invalid-request'
  | 'malformed-ref'
  | 'short-label-ref'
  | 'ambiguous-ref'
  | 'invalid-board';

export type ReadBoardLaneResult =
  | {
      readonly outcome: 'read';
      /** `schemaVersion` plus every `LaneWaitsView` field. */
      readonly boardLane: { readonly schemaVersion: typeof WORK_BOARD_SCHEMA_VERSION } & LaneWaitsView;
    }
  | {
      readonly outcome: 'not-found';
      readonly code: 'lane-not-on-board';
      /** The board's read instant, so an absent lane is distinct from an unread store. */
      readonly readAtIso: string;
      readonly sources: readonly SourceReading[];
    }
  | {
      readonly outcome: 'refused';
      readonly code: ReadBoardLaneRefusalCode;
      readonly reason: string;
      /** The sorted full references of the matching cards, for the two ref cases. */
      readonly candidates?: readonly string[];
    };

export interface ReadBoardLanePort {
  readBoardLane(request?: ReadBoardLaneRequest): Promise<ReadBoardLaneResult>;
}
