// @generated inbound contract scaffold — refined for FC9E.
/**
 * StoreTenantKeyPort is the inbound contract for storing one
 * per-organisation data key: the caller supplies the organisation, a purpose
 * and the instant, the KMS wraps a fresh data key and the use case persists
 * the resulting record. No input, result or refusal ever carries key
 * material: a stored record holds only an opaque reference to wrapped key
 * material, and the handle the KMS issues is never returned to the caller.
 */

import type { IsProxy } from '@fleet/shared';

import type { TenantDataKeyRecord } from '../../../domain/entities/TenantDataKey.js';

/** Why one store request was refused; never carries key or tenant detail. */
export type StoreTenantKeyRefusalReason =
  | 'invalid-input'
  | 'kms-unavailable'
  | 'already-exists';

/** The outcome of one store request: the stored record, or a typed refusal. */
export type StoreTenantKeyOutcome =
  | { readonly status: 'stored'; readonly record: TenantDataKeyRecord }
  | { readonly status: 'refused'; readonly reason: StoreTenantKeyRefusalReason };

export interface StoreTenantKeyPort {
  /**
   * Validate one untrusted store request, wrap a fresh data key through the
   * KMS and persist the resulting record. Never throws for a refusal: every
   * failure path is a typed result, and unknown KMS or store state fails
   * closed. `isProxy` is the optional runtime Proxy detector, always a
   * separate positional parameter and never a field of the input.
   */
  execute(input: unknown, isProxy?: IsProxy): Promise<StoreTenantKeyOutcome>;
}
