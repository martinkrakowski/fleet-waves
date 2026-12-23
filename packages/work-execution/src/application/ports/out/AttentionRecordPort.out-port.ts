/**
 * AttentionRecordPort: raises and clears Lane Doctor attention items through operator
 * coordination's attention store. The body mirrors `RecordAttentionItemBody`: one item per
 * project, subject and kind (a landing review notice names its pull request in the kind), so a
 * repeat refreshes the open item. An attention item grants and blocks nothing. Ids, codes and a
 * short plain summary only.
 */
import { INVARIANT_IDS, type InvariantId } from '../../../domain/invariant-checks.js';

export interface DoctorAttentionBody {
  readonly projectId: string;
  /** One item per invariant in `INVARIANT_IDS` (`invariant-doctor-<id>`); one per scheduled-job finding. */
  readonly kind: `invariant-doctor-inv${number}` | `scheduled-job-${string}` | `landing-review-stale-${string}-${number}`;
  readonly subject: { readonly kind: 'project'; readonly ref: string };
  readonly workOrderId: null;
  readonly summary: string;
}

export type DoctorAttentionResult =
  | { readonly outcome: 'raised' | 'refreshed' | 'reopened' }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

/** The invariant numbers whose attention item may be cleared, derived from `INVARIANT_IDS`. */
export const DOCTOR_CLEARABLE_INVARIANT_NUMBERS: readonly number[] = INVARIANT_IDS.map((id) =>
  Number(id.slice('INV'.length)),
);

export type DoctorClearAttentionKind = `invariant-doctor-${Lowercase<InvariantId>}`;

const CLEARABLE_KINDS: ReadonlySet<string> = new Set(
  INVARIANT_IDS.map((id) => `invariant-doctor-${id.toLowerCase()}`),
);

/** True only for the `invariant-doctor-` kind of an id in `INVARIANT_IDS`. */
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
