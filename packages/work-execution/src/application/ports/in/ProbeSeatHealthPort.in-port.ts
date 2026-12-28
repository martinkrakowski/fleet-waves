/**
 * ProbeSeatHealthPort: try one marked seat key again off any run, so healing
 * spends no run's attempt. One call handles at most one key.
 */

export interface ProbeSeatHealthRequest {
  readonly nowIso: string;
}

/**
 * `settled`: every marked key had its notice raised and every other known key had it closed, on
 * the marks read last. `unsettled`: a notice call refused, the store could not be read, or other
 * writers kept coming first; the next call repairs it.
 */
export type SeatHealthNotices = 'settled' | 'unsettled';

export type ProbeSeatHealthResult =
  /** `cleared`: the probe started and the mark was removed. `probed`: this call removed no mark. */
  | {
      readonly outcome: 'probed' | 'cleared';
      readonly key: string;
      readonly notices: SeatHealthNotices;
    }
  /** No key was due for a probe. */
  | { readonly outcome: 'none'; readonly notices: SeatHealthNotices }
  /** Nothing was probed. */
  | {
      readonly outcome: 'refused';
      readonly reason: 'store-unreadable' | 'catalog-unreadable' | 'stale' | 'write-failed';
      readonly notices: SeatHealthNotices;
    };

export interface ProbeSeatHealthPort {
  /** Never throws. */
  probe(request: ProbeSeatHealthRequest): Promise<ProbeSeatHealthResult>;
}
