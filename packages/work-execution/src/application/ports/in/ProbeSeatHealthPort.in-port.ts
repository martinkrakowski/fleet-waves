/**
 * ProbeSeatHealthPort: try one marked seat key again off any run, so healing
 * spends no run's attempt. One call handles at most one key.
 */

export interface ProbeSeatHealthRequest {
  readonly nowIso: string;
}

/**
 * The state of the key's attention item: `open` while the key is marked, `closed` once the
 * key is no longer marked, `unknown` when a notice call refused and the state could not be
 * established.
 */
export type SeatHealthNoticeState = 'open' | 'closed' | 'unknown';

export type ProbeSeatHealthResult =
  /**
   * `cleared`: the probe started, the mark was removed and its notice closed. `probed`: the
   * key was probed and keeps its mark. `notice` says what is known of the key's notice.
   */
  | {
      readonly outcome: 'probed' | 'cleared';
      readonly key: string;
      readonly notice: SeatHealthNoticeState;
    }
  | { readonly outcome: 'none' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'store-unreadable' | 'catalog-unreadable' | 'stale' | 'write-failed';
      readonly notice: SeatHealthNoticeState;
    };

export interface ProbeSeatHealthPort {
  /** Never throws. */
  probe(request: ProbeSeatHealthRequest): Promise<ProbeSeatHealthResult>;
}
