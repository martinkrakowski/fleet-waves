/**
 * StallAttentionPort (PT1a): raise, clear and list the conductor's stall
 * attention items, one per stalled run, keyed `stall:<runId>`, through
 * operator coordination's attention store. A repeat refreshes the open item
 * and never adds a second; clearing resolves it. The item grants and blocks
 * nothing. Ids, a park class or a state, and an age only; a failed call is
 * reported as a value, never thrown and never retried blindly.
 */

import type { LaneRunParkClass } from '../../../domain/park-class.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';

export interface ParkedRaiseStallAttentionCommand {
  readonly projectId: string;
  readonly workOrderId: string;
  readonly runId: string;
  readonly parkClass: LaneRunParkClass;
  /** Whole minutes the run has been parked. */
  readonly ageMinutes: number;
}

export interface IdleRaiseStallAttentionCommand {
  readonly projectId: string;
  readonly workOrderId: string;
  readonly runId: string;
  /** `unknown` when the journal or the clock of a wait cannot be read. */
  readonly state: LaneRunStateValue | 'unknown';
  /** Whole minutes the run has been idle; null when the state is `unknown`. */
  readonly ageMinutes: number | null;
  readonly lastAdvancedAtIso: string;
}

export type RaiseStallAttentionCommand = ParkedRaiseStallAttentionCommand | IdleRaiseStallAttentionCommand;

export interface ClearStallAttentionCommand {
  readonly projectId: string;
  readonly runId: string;
}

export interface RaiseReservationStallCommand {
  readonly projectId: string;
  readonly workOrderId: string;
  readonly reservationId: string;
  readonly slotIndex: number;
  readonly attemptId: string;
}

export interface ClearReservationStallCommand {
  readonly projectId: string;
  readonly reservationId: string;
}

export type RaiseStallAttentionResult =
  | { readonly outcome: 'raised' | 'refreshed' | 'reopened'; readonly reasonCode: null }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

export type ClearStallAttentionResult =
  | { readonly outcome: 'cleared' | 'unchanged' | 'not-found'; readonly reasonCode: null }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

export type ListOpenStallAttentionResult =
  | { readonly outcome: 'found'; readonly items: readonly ClearStallAttentionCommand[] }
  | { readonly outcome: 'unavailable' };

export type LoadHeldReservationsResult =
  | { readonly outcome: 'read'; readonly reservations: readonly unknown[] }
  | { readonly outcome: 'unavailable' };

export type ListOpenReservationStallsResult =
  | { readonly outcome: 'found'; readonly items: readonly ClearReservationStallCommand[] }
  | { readonly outcome: 'unavailable' };

/** One open attention item whose subject is a run, of any kind (U7). */
export interface OpenRunAttentionItem {
  readonly projectId: string;
  readonly kind: string;
  readonly runId: string;
}

export type ListOpenRunAttentionResult =
  | { readonly outcome: 'found'; readonly items: readonly OpenRunAttentionItem[] }
  | { readonly outcome: 'unavailable' };

export interface StallAttentionPort {
  raiseStallAttention(command: RaiseStallAttentionCommand): Promise<RaiseStallAttentionResult>;
  clearStallAttention(command: ClearStallAttentionCommand): Promise<ClearStallAttentionResult>;
  /** The runs whose stall item is open now (read-only). */
  listOpenStallAttention(): Promise<ListOpenStallAttentionResult>;
  /** Every open attention item whose subject is `{ kind: 'run', ref: <runId> }`, across all item kinds (read-only). */
  listOpenRunAttention?(): Promise<ListOpenRunAttentionResult>;
  /** Resolve one open run-subject attention item by key as `resolved` via `machine`. */
  resolveRunAttention?(command: OpenRunAttentionItem): Promise<ClearStallAttentionResult>;
  /** The held reservations read from the execution journal, read-only. */
  loadHeldReservations?(): Promise<LoadHeldReservationsResult>;
  /** The open reservation-stall attention items, read-only. */
  listOpenReservationStalls?(): Promise<ListOpenReservationStallsResult>;
  /** Raise one reservation-stall item keyed by the held reservation. */
  raiseReservationStall?(command: RaiseReservationStallCommand): Promise<RaiseStallAttentionResult>;
  /** Resolve one open reservation-stall item by its reservation key. */
  clearReservationStall?(command: ClearReservationStallCommand): Promise<ClearStallAttentionResult>;
}
