// Implemented for lane WB6 (the work board read; work-board plan §3.7, §3.9, §4).
/**
 * ReadWorkBoardPort: the `/board` read model — every board source gathered in
 * one pass through the read ports, each store record mapped to its typed
 * board fact or skipped with its source marked `not-read`, then the domain's
 * `deriveWorkBoard` unwrapped. Reading writes nothing; no forge transport is
 * ever invoked.
 */

import type { WorkBoard } from '../../../domain/work-board.js';
import type { BoardPolicy } from '../../../domain/work-board-facts.js';

export interface ReadWorkBoardRequest {
  /** Overrides the clock for the read instant; a canonical ISO instant. */
  readonly nowIso?: string;
  /** `--since`: show Done merges at or after this instant instead of the window. */
  readonly sinceIso?: string | null;
  /** Policy overrides; each given threshold defaults from `DEFAULT_BOARD_POLICY`. */
  readonly policy?: Partial<BoardPolicy>;
  /** The installation's slot budget; null when the installation was not read. */
  readonly slotBudget?: number | null;
  /**
   * Narrows the derived board to one project after derivation; `sources`,
   * `complete` and `columns.done.hiddenByWindow` stay installation-wide. An
   * entry that cannot be attributed to a project (a question, an unlinked
   * merge with no project) is kept. A non-empty string.
   */
  readonly projectId?: string;
}

export type ReadWorkBoardRefusalCode =
  | 'invalid-request'
  | 'clock'
  | 'invalid-policy'
  | 'unreadable-facts';

export type ReadWorkBoardResult =
  | { readonly outcome: 'read'; readonly board: WorkBoard }
  | { readonly outcome: 'refused'; readonly code: ReadWorkBoardRefusalCode; readonly reason: string };

export interface ReadWorkBoardPort {
  readWorkBoard(request?: ReadWorkBoardRequest): Promise<ReadWorkBoardResult>;
}
