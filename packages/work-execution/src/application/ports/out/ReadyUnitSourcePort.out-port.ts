// @generated outbound contract scaffold — refined for the ready-units command.
/**
 * ReadyUnitSourcePort: read, read-only, the brief folder with the results of the brief check, and
 * what main holds. A source that cannot be read in full is a refusal, never a shorter list.
 */

import type { ReadyUnitBrief } from '../../../domain/ready-units.js';

export type ReadReadyUnitBriefsResult =
  | { readonly outcome: 'read'; readonly briefs: readonly ReadyUnitBrief[] }
  | { readonly outcome: 'unreadable'; readonly source: 'briefs' | 'lint' };

export type ReadReadyUnitMainResult =
  | {
      readonly outcome: 'read';
      readonly commit: string;
      /** Every subject on main, and the first body line of each merge commit (its pull request title). */
      readonly subjects: readonly string[];
      readonly paths: ReadonlySet<string>;
    }
  | { readonly outcome: 'unreadable' };

export interface ReadyUnitSourcePort {
  readBriefs(briefsDirectory: string, lintFile?: string): Promise<ReadReadyUnitBriefsResult>;
  readMain(checkout: string, ref: string): Promise<ReadReadyUnitMainResult>;
}
