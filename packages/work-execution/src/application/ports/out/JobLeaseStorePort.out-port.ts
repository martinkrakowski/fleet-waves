// @generated outbound contract scaffold — refined for lane PR4.
/**
 * Hold one job lease per job id in the conductor's lease table. A grant opens a
 * new epoch for the job; renew and release are accepted only from the holder
 * with the epoch and lease id it was granted. Every mutation is journaled as an
 * intent and a result, and a refused call writes nothing. The runner id is
 * supplied by the caller from its authenticated credential; the store never
 * reads an identity out of a request body.
 */

export interface JobLeaseSubject {
  readonly attemptId: string;
  readonly workOrderId: string;
  readonly baseCommit: string;
}

export type JobLeaseResultKind = 'succeeded' | 'failed' | 'cancelled';

export interface JobLeaseRecord {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly runnerId: string;
  readonly grantedAtMs: number;
  readonly expiresAtMs: number;
  readonly renewals: number;
  readonly state: 'held' | 'released';
  readonly result: JobLeaseResultKind | null;
  readonly subject: JobLeaseSubject;
}

export interface JobLeaseGrantRequest {
  readonly jobId: string;
  readonly runnerId: string;
  readonly ttlMs: number;
  readonly subject: JobLeaseSubject;
}

export interface JobLeaseRenewRequest {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly runnerId: string;
  readonly ttlMs: number;
}

export interface JobLeaseReleaseRequest {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly runnerId: string;
  readonly result: JobLeaseResultKind;
}

export type JobLeaseRefusalReason =
  | 'invalid-request'
  | 'clock-invalid'
  | 'store-unreadable'
  | 'store-unknown-version'
  | 'lock-timeout'
  | 'table-full'
  | 'held-by-another'
  | 'not-granted'
  | 'wrong-holder'
  | 'stale-epoch'
  | 'wrong-lease-id'
  | 'lease-expired'
  | 'already-released'
  | 'journal-unavailable';

export type JobLeaseMutationResult =
  | { readonly outcome: 'granted' | 'renewed' | 'released'; readonly lease: JobLeaseRecord }
  | { readonly outcome: 'refused'; readonly reason: JobLeaseRefusalReason }
  | { readonly outcome: 'unknown'; readonly reason: 'write-failed' | 'result-unjournaled' };

export type JobLeaseReadResult =
  | { readonly outcome: 'found'; readonly lease: JobLeaseRecord }
  | { readonly outcome: 'absent' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'invalid-request' | 'store-unreadable' | 'store-unknown-version';
    };

export interface JobLeaseStorePort {
  grant(request: unknown): Promise<JobLeaseMutationResult>;
  renew(request: unknown): Promise<JobLeaseMutationResult>;
  release(request: unknown): Promise<JobLeaseMutationResult>;
  read(jobId: unknown): Promise<JobLeaseReadResult>;
}
