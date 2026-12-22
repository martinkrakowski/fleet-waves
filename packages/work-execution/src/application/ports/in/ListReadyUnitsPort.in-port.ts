// @generated inbound contract scaffold — refined for the ready-units command.
/**
 * ListReadyUnitsPort: say, read-only, which briefs of a folder can be dispatched now and why not the
 * others. It never dispatches, writes or fixes anything and it runs no brief check.
 */

import type { ReadyUnitsReport } from '../../../domain/ready-units.js';

export interface ListReadyUnitsRequest {
  /** The folder that holds `<unit>.dispatch.md` and `<unit>.notes.md`. */
  readonly briefsDirectory: string;
  /** A checkout of the repository; only its git objects are read, never its files. */
  readonly checkout: string;
  /** The ref that stands for main, such as `origin/main`; the caller fetches it. */
  readonly ref: string;
  readonly projectId: string;
  /** Lines `<unit> <exit code of the brief check>`; absent: no unit counts as checked. */
  readonly lintFile?: string;
  /** A unit whose attempts cost this much or more is over its budget, one with an attempt of unknown cost is `unknown`; absent: not checked. */
  readonly unitBudgetUsd?: number;
  /** Pull requests merged at or after this instant are read as proof of a merge. */
  readonly mergedSinceIso: string;
}

export type ListReadyUnitsResult =
  | ({
      readonly outcome: 'listed';
      /** The commit that `ref` named. */
      readonly mainCommit: string;
      readonly mergedSinceIso: string;
      /** What could not be read, as `source: code`; units that need it are `unknown`. */
      readonly unread: readonly string[];
    } & ReadyUnitsReport)
  | { readonly outcome: 'refused'; readonly reason: 'briefs-unreadable' | 'lint-unreadable' | 'main-unreadable' };

export interface ListReadyUnitsPort {
  listReadyUnits(request: ListReadyUnitsRequest): Promise<ListReadyUnitsResult>;
}
