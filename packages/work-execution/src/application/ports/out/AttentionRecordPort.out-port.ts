/**
 * AttentionRecordPort: raises and clears Lane Doctor attention items through operator
 * coordination's attention store. The body mirrors `RecordAttentionItemBody`: one item per
 * project, subject and kind (a landing review notice names its pull request in the kind), so a
 * repeat refreshes the open item. An attention item grants and blocks nothing. Ids, codes and a
 * short plain summary only.
 */
export interface DoctorAttentionBody {
  readonly projectId: string;
  /** One item per invariant: `invariant-doctor-inv1` .. `invariant-doctor-inv17`, `invariant-doctor-inv19` and `invariant-doctor-inv23`; one per scheduled-job finding. */
  readonly kind: `invariant-doctor-inv${number}` | `scheduled-job-${string}` | `landing-review-stale-${string}-${number}`;
  readonly subject: { readonly kind: 'project'; readonly ref: string };
  readonly workOrderId: null;
  readonly summary: string;
}

export type DoctorAttentionResult =
  | { readonly outcome: 'raised' | 'refreshed' | 'reopened' }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

/** The one list of invariant numbers whose attention item may be cleared: type and runtime check derive from it. */
export const DOCTOR_CLEARABLE_INVARIANT_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 23] as const;

export type DoctorClearAttentionKind = `invariant-doctor-inv${(typeof DOCTOR_CLEARABLE_INVARIANT_NUMBERS)[number]}`;

const CLEARABLE_KINDS: ReadonlySet<string> = new Set(
  DOCTOR_CLEARABLE_INVARIANT_NUMBERS.map((n) => `invariant-doctor-inv${n}`),
);

/** True only for `invariant-doctor-inv1` .. `invariant-doctor-inv17`, `invariant-doctor-inv19` and `invariant-doctor-inv23`. */
export function isDoctorClearAttentionKind(value: unknown): value is DoctorClearAttentionKind {
  return typeof value === 'string' && CLEARABLE_KINDS.has(value);
}

/** The closed body used to clear one invariant-doctor attention item. */
export interface DoctorClearAttentionBody {
  readonly projectId: string;
  readonly kind: DoctorClearAttentionKind;
  readonly subject: { readonly kind: 'project'; readonly ref: string };
}

export type DoctorClearAttentionResult =
  | { readonly outcome: 'cleared' | 'unchanged' | 'not-found' }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

export interface AttentionRecordPort {
  recordAttention(body: DoctorAttentionBody): Promise<DoctorAttentionResult>;
  /** Optional so existing attention users remain source-compatible. */
  clearAttention?(body: DoctorClearAttentionBody): Promise<DoctorClearAttentionResult>;
}
