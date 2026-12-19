// @generated outbound contract scaffold — refined for the Lane Doctor incident store (DD2).
/**
 * IncidentStorePort is the consumer-side contract for the append-only Lane Doctor incident log.
 * The adapter owns storage and screening; callers depend on this application contract and never
 * on an infrastructure type.
 */

export const INCIDENT_STORE_REASON_CODES = [
  'probe-failed',
  'probe-timeout',
  'probe-unconfigured',
  'threshold-exceeded',
  'lease-lapsed',
  'lock-busy',
  'credit-low',
  'disk-pressure',
  'worktree-pressure',
  'seat-exhausted',
  'review-stalled',
  'collect-stalled',
  'gate-failed',
  'other',
] as const;

export type IncidentStoreReasonCode = (typeof INCIDENT_STORE_REASON_CODES)[number];

export interface IncidentCount {
  readonly code: string;
  readonly count: number;
}

export interface IncidentStoreRecord {
  readonly invariantId: string;
  readonly recordedAtIso: string;
  readonly summary: string;
  readonly detail: string | null;
  readonly reason: string;
  readonly reasonCode: IncidentStoreReasonCode;
  readonly counts: readonly IncidentCount[];
}

export type AppendIncidentReasonCode =
  | 'hostile-input'
  | 'invalid-input'
  | 'lock-timeout'
  | 'log-budget-exhausted'
  | 'store-unreadable';

export type ListIncidentsReasonCode =
  | 'hostile-input'
  | 'invalid-input'
  | 'malformed-index'
  | 'malformed-row'
  | 'store-too-large'
  | 'store-unreadable';

export type AppendIncidentResult =
  | { readonly outcome: 'appended' }
  | { readonly outcome: 'refused'; readonly reasonCode: AppendIncidentReasonCode };

export type ListIncidentsResult =
  | { readonly outcome: 'listed'; readonly incidents: readonly IncidentStoreRecord[] }
  | { readonly outcome: 'unreadable'; readonly reasonCode: ListIncidentsReasonCode };

export interface IncidentStorePort {
  appendIncident(record: IncidentStoreRecord): Promise<AppendIncidentResult>;
  listIncidents(input?: unknown): Promise<ListIncidentsResult>;
}
