/**
 * ProbeSeatHealthPort: try one marked seat key again off any run, so healing
 * spends no run's attempt. One call handles at most one key.
 */

export interface ProbeSeatHealthRequest {
  readonly nowIso: string;
}

export type ProbeSeatHealthResult =
  /** `cleared`: the probe started, the mark was removed and its notice resolved. */
  | { readonly outcome: 'probed' | 'cleared'; readonly key: string }
  | { readonly outcome: 'none' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'store-unreadable' | 'catalog-unreadable' | 'stale' | 'write-failed';
    };

export interface ProbeSeatHealthPort {
  /** Never throws. */
  probe(request: ProbeSeatHealthRequest): Promise<ProbeSeatHealthResult>;
}
