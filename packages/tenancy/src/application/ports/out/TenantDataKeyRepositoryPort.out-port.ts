// @generated outbound contract scaffold — refined for FC9E.
/**
 * TenantDataKeyRepositoryPort is the outbound contract for persisting
 * per-organisation data-key records. A record holds only an opaque reference
 * to wrapped key material, never key bytes. Known absence is `null`; no
 * method throws for a domain refusal: every refusal is a typed result.
 */

import type { TenantDataKeyRecord } from '../../../domain/entities/TenantDataKey.js';

export interface TenantDataKeyRepositoryPort {
  /**
   * The stored data key `(organizationId, keyId)`, or null when none is
   * stored.
   */
  findTenantDataKey(organizationId: string, keyId: string): Promise<TenantDataKeyRecord | null>;

  /**
   * Store a new data-key record; `already-exists` when the
   * `(organizationId, keyId)` pair is taken, `invalid-record` for a record
   * the store would refuse.
   */
  saveNewTenantDataKey(record: TenantDataKeyRecord): Promise<
    | { readonly status: 'saved'; readonly record: TenantDataKeyRecord }
    | { readonly status: 'refused'; readonly reason: 'already-exists' | 'invalid-record' }
  >;
}
