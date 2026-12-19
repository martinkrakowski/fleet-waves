/**
 * ReportSeatPassRatesPort: gate and code-review pass rates by seat, role and tier over the stored conducted
 * runs. Read-only: it is evidence for an operator's decision about a seat and changes no configuration.
 */

import type { SeatPassRateRow } from '../../../domain/seat-pass-rates.js';

export interface ReportSeatPassRatesRequest {
  /** The attempts a rate needs before it is shown; default 20. */
  readonly minSample?: number;
}

export type ReportSeatPassRatesResult =
  | { readonly outcome: 'reported'; readonly minSample: number; readonly seats: readonly SeatPassRateRow[] }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'unreadable' };

export interface ReportSeatPassRatesPort {
  reportSeatPassRates(request: ReportSeatPassRatesRequest): Promise<ReportSeatPassRatesResult>;
}
