/**
 * LandAdoptionRepositoryPort stores and reads one landing adoption record per
 * (repository digest, pull request). A read never writes, locks or quarantines;
 * an unknown version or an unreadable record is reported, never treated as
 * absent and never overwritten. It performs no forge, host or git action.
 */
import type { LandAdoptionRecord, LandAdoptionStatus, LandAdoptionMode } from '../../../domain/land-adoption.js';

export interface LandAdoptionKey {
  readonly repositoryDigest: string;
  readonly pullRequest: number;
}

export type LandAdoptionReadResult =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly record: LandAdoptionRecord }
  | { readonly status: 'unknown-version' }
  | { readonly status: 'unreadable' };

export type LandAdoptionWriteRefusalReason =
  | 'invalid-request'
  | 'invalid-record'
  | 'record-too-large'
  | 'unknown-version'
  | 'unreadable'
  | 'read-only'
  | 'lock-timeout'
  | 'deadline-exceeded'
  | 'live-not-permitted';

export type LandAdoptionPutResult =
  | { readonly outcome: 'saved'; readonly record: LandAdoptionRecord }
  | { readonly outcome: 'exists'; readonly record: LandAdoptionRecord }
  | { readonly outcome: 'refused'; readonly reason: LandAdoptionWriteRefusalReason };

export type LandAdoptionUpdateResult =
  | { readonly outcome: 'saved'; readonly record: LandAdoptionRecord }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'missing' }
  | { readonly outcome: 'refused'; readonly reason: LandAdoptionWriteRefusalReason };

export interface LandAdoptionRepositoryPort {
  /** Never writes, locks or quarantines. Never throws. */
  read(key: LandAdoptionKey, options?: { readonly deadlineIso?: string }): Promise<LandAdoptionReadResult>;
  /** Write-once: an existing record is returned as `exists` and never overwritten. Never throws. */
  put(request: { readonly record: LandAdoptionRecord; readonly deadlineIso?: string }): Promise<LandAdoptionPutResult>;
  /**
   * Compare-and-set on status, mode and reviewedHeadOid. Identity and receipt
   * fields stay as stored; only status, reReviewKind and mode may change, and
   * mode `live` is refused until the live slice. Never throws.
   */
  update(request: {
    readonly key: LandAdoptionKey;
    readonly expected: {
      readonly status: LandAdoptionStatus;
      readonly mode: LandAdoptionMode | null;
      readonly reviewedHeadOid: string;
    };
    readonly next: LandAdoptionRecord;
    readonly deadlineIso?: string;
  }): Promise<LandAdoptionUpdateResult>;
}
