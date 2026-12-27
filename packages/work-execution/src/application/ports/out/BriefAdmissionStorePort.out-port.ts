// @generated outbound contract scaffold — refined.
/** See this context's contracts registry in manifest.yaml. */
import type { BriefAdmissionRecord } from '../../../domain/brief-admission.js';

export type BriefAdmissionFindResult =
  | { readonly status: 'found'; readonly record: BriefAdmissionRecord }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' };

export type BriefAdmissionSaveResult =
  /** The record now held for the key; a held verdict other than `unknown` is never replaced. */
  | { readonly status: 'stored'; readonly record: BriefAdmissionRecord }
  | { readonly status: 'full' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'unwritable' };

export type BriefAdmissionListResult =
  | { readonly status: 'listed'; readonly records: readonly BriefAdmissionRecord[] }
  | { readonly status: 'unreadable' };

export interface BriefAdmissionStorePort {
  find(digest: string, base: string): Promise<BriefAdmissionFindResult>;
  save(record: BriefAdmissionRecord): Promise<BriefAdmissionSaveResult>;
  list(): Promise<BriefAdmissionListResult>;
}
