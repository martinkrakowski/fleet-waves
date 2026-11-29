/**
 * FC9D: pure organisation seat-chain filter (BYOK). Given a seat chain, the
 * providers the organisation has keyed, and the seats on a personal plan
 * quota, keep only the seats whose provider is keyed and whose `seatId` is
 * not on quota, preserving order. When no usable seat remains it refuses
 * with `no-keyed-seat` so the caller parks the lane rather than falling back
 * to a platform key. Domain-only: no port, no adapter, no persistence, no
 * clock read, no randomness, no I/O. Hostile inputs are read through the
 * shared descriptor-based readers, so no getter and no Proxy `get` trap ever
 * runs.
 */

import { readBoundedDenseArray, readExactPlainRecord } from './plain-record-reads.js';

/** A chain may hold at most this many seats; a longer one is refused, never truncated. */
export const MAX_ORG_SEAT_CHAIN_LENGTH = 64;

/** The keyed-provider list may hold at most this many entries; more is refused. */
export const MAX_KEYED_PROVIDERS = 256;

/** The plan-quota seat list may hold at most this many entries; more is refused. */
export const MAX_PLAN_QUOTA_SEATS = 256;

/** One seat of the organisation's chain. */
export interface OrgSeatChainEntry {
  readonly seatId: string;
  readonly provider: string;
}

/** The filter's input: the chain, the keyed providers, and the quota seats. */
export interface OrgSeatChainFilterInput {
  readonly chain: readonly OrgSeatChainEntry[];
  readonly keyedProviders: readonly string[];
  readonly planQuotaSeats: readonly string[];
}

/** Typed outcome: the filtered chain, or a refusal. Never a throw. */
export type OrgSeatChainFilterResult =
  | { readonly ok: true; readonly chain: readonly OrgSeatChainEntry[] }
  | { readonly ok: false; readonly reason: 'no-keyed-seat' | 'invalid-input' };

/**
 * The Proxy detector infrastructure injects (`node:util` `types.isProxy`).
 * It is required, never defaulted: omitting it would accept Proxies and run
 * their reflection traps, so the filter fails closed without one.
 */
export type OrgSeatProxyDetector = (value: unknown) => boolean;

/** A non-empty string; no trimming, no case folding. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Run the injected detector; false when it reports no Proxy, null when it throws or is not a function. */
function detectProxy(value: unknown, isProxy: OrgSeatProxyDetector): boolean | null {
  if (typeof isProxy !== 'function') {
    return null;
  }
  try {
    if (isProxy(value) !== false) {
      return null;
    }
    return true;
  } catch {
    return null;
  }
}

/**
 * Filter the seat chain for the organisation. Takes `unknown` and returns a
 * typed refusal for every hostile shape; the input is read once through
 * descriptor-based readers (`O(own keys), one enumeration` per object, an
 * `O(1)` array `length` pre-gate before any key enumeration, `O(cap)` for
 * the bounded element copies), so no getter and no Proxy `get` trap ever
 * runs. A trusted Proxy detector is required — omitting it is a refusal, so
 * a Proxy can never reach the readers. A revoked or lying Proxy that throws
 * anywhere along the path is
 * mapped to the typed refusal; a Proxy that lies consistently in every trap
 * is the accepted residual. No rejected value is ever echoed.
 */
export function filterSeatChainForOrg(input: unknown, isProxy: OrgSeatProxyDetector): OrgSeatChainFilterResult {
  try {
    // Every object is shown to the detector before any reflection touches it.
    if (detectProxy(input, isProxy) === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    const record = readExactPlainRecord(input, ['chain', 'keyedProviders', 'planQuotaSeats']);
    if (record === null) {
      return { ok: false, reason: 'invalid-input' };
    }

    if (detectProxy(record.chain, isProxy) === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (detectProxy(record.keyedProviders, isProxy) === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (detectProxy(record.planQuotaSeats, isProxy) === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    const keyed = readBoundedDenseArray(record.keyedProviders, MAX_KEYED_PROVIDERS);
    if (keyed === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    const quota = readBoundedDenseArray(record.planQuotaSeats, MAX_PLAN_QUOTA_SEATS);
    if (quota === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    const chain = readBoundedDenseArray(record.chain, MAX_ORG_SEAT_CHAIN_LENGTH);
    if (chain === null) {
      return { ok: false, reason: 'invalid-input' };
    }

    // Case-sensitive exact match; entries are never trimmed or lowercased.
    const keyedSet = new Set<string>();
    for (const value of keyed.array) {
      if (!isNonEmptyString(value)) {
        return { ok: false, reason: 'invalid-input' };
      }
      keyedSet.add(value);
    }
    const quotaSet = new Set<string>();
    for (const value of quota.array) {
      if (!isNonEmptyString(value)) {
        return { ok: false, reason: 'invalid-input' };
      }
      quotaSet.add(value);
    }

    const seenSeatIds = new Set<string>();
    const out: OrgSeatChainEntry[] = [];
    for (const entry of chain.array) {
      if (detectProxy(entry, isProxy) === null) {
        return { ok: false, reason: 'invalid-input' };
      }
      const fields = readExactPlainRecord(entry, ['seatId', 'provider']);
      if (fields === null) {
        return { ok: false, reason: 'invalid-input' };
      }
      const { seatId, provider } = fields;
      if (!isNonEmptyString(seatId) || !isNonEmptyString(provider)) {
        return { ok: false, reason: 'invalid-input' };
      }
      if (seenSeatIds.has(seatId)) {
        return { ok: false, reason: 'invalid-input' };
      }
      seenSeatIds.add(seatId);
      if (keyedSet.has(provider) && !quotaSet.has(seatId)) {
        // A fresh entry object: the result never aliases caller data.
        out.push({ seatId, provider });
      }
    }

    if (out.length === 0) {
      // Never return the original chain or fall back to a platform key.
      return { ok: false, reason: 'no-keyed-seat' };
    }
    return { ok: true, chain: out };
  } catch {
    // A revoked or throwing Proxy anywhere along the read path is a refusal.
    return { ok: false, reason: 'invalid-input' };
  }
}
