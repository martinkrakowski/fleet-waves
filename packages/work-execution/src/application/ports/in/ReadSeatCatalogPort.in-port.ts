// Implemented for lane SR4a2 — the read-only seat catalogue answer.
/**
 * ReadSeatCatalogPort: answer the installation's seat catalogue, the seat
 * plan it builds and the seats rotation policy in one read-only call. An
 * absent catalogue is `absent` and an unreadable or unbuildable one is
 * `unknown`, never an empty catalogue or a default plan. It writes nothing.
 */

import type { SeatCatalog } from '../../../domain/seat-selection.js';
import type { SeatPlanProps } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { SeatTicketRole } from '../../../domain/execution-records.js';

/** The installation's `policy.seats` (plan §3.5.2), with every field defaulted. */
export interface SeatCatalogPolicy {
  readonly rotate: readonly SeatTicketRole[];
  readonly cooldownMinutes: number;
  readonly observationCooldownMinutes: number;
}

export type ReadSeatCatalogResult =
  | {
      readonly outcome: 'ok';
      readonly catalog: SeatCatalog;
      readonly plan: SeatPlanProps;
      readonly unhealthySeatIds: readonly string[];
      readonly policy: SeatCatalogPolicy;
    }
  | { readonly outcome: 'absent'; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface ReadSeatCatalogPort {
  /** `input` is untrusted; `undefined` and a plain object are both valid (there is nothing to ask). */
  execute(input?: unknown): Promise<ReadSeatCatalogResult>;
}
