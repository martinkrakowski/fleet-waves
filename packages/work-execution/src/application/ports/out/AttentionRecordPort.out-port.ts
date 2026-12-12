/**
 * AttentionRecordPort: raises one attention item for a Lane Doctor finding through operator
 * coordination's attention store. The body mirrors `RecordAttentionItemBody`: one item per
 * project, subject and kind (a landing review notice names its pull request in the kind), so a repeat refreshes the open item. An attention item grants and
 * blocks nothing. Ids, codes and a short plain summary only.
 */
export interface DoctorAttentionBody {
  readonly projectId: string;
  /** One item per invariant, so a second failed check never replaces the first: `invariant-doctor-inv1` .. `-inv9`. */
  readonly kind: `invariant-doctor-inv${number}` | `landing-review-stale-${string}-${number}`;
  readonly subject: { readonly kind: 'project'; readonly ref: string };
  readonly workOrderId: null;
  readonly summary: string;
}

export type DoctorAttentionResult =
  | { readonly outcome: 'raised' | 'refreshed' | 'reopened' }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

export interface AttentionRecordPort {
  recordAttention(body: DoctorAttentionBody): Promise<DoctorAttentionResult>;
}
