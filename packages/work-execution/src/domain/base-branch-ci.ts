/**
 * The pure classification of a base-branch CI read and the bounded cache in
 * front of it (AB-TP6A2). The classifier never trusts a read result: every
 * field is screened through the plain-data snapshot, every record is read
 * through its own property descriptors, and any mismatch — including a
 * `state` that disagrees with `holdDispatch` — is refused, never a pass.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { parseBaseBranch } from './base-branch.js';
import { readExactPlainRecord, readPlainRecordWithOptionalKeys } from './plain-record-reads.js';

/** Owner and repo identifiers retained by a cache entry are at most this long. */
export const MAX_CACHE_IDENTIFIER_LENGTH = 128;

/** The folded cache states. `unknown` is a notice that still holds dispatch. */
export type BaseCiState = 'green' | 'red' | 'pending' | 'unknown';

/** One classified base-branch CI answer. `unknown` carries no head SHA. */
export interface BaseCiClassification {
  readonly state: BaseCiState;
  readonly holdDispatch: boolean;
  readonly notice: boolean;
  readonly headSha: string | null;
}

const HEX_40 = /^[0-9a-f]{40}$/;

function isHex40(value: unknown): value is string {
  return typeof value === 'string' && HEX_40.test(value);
}

// Fail closed: an unreadable or unclassifiable CI read must hold dispatch,
// never release it. `holdDispatch: false` on an `unknown` would turn a forge
// timeout or malformed result into an implicit pass for any caller gating
// dispatch on this flag.
const UNKNOWN_NOTICE: BaseCiClassification = Object.freeze({
  state: 'unknown',
  holdDispatch: true,
  notice: true,
  headSha: null,
});

/**
 * Classify one `ReadBaseBranchCiStateResult`. `isProxy` is a required
 * detector with no default: a hostile or revoked Proxy is `unknown`, never a
 * pass. Every refusal path — a snapshot refusal, a reserved own key, an
 * extra key, a missing or mismatched `baseBranch`, an invalid `headSha`, an
 * unknown `state`, or a non-`found` outcome — is the same unknown notice,
 * and an unknown notice holds dispatch (fail closed): only a known-green
 * read may release it.
 * Cost: one bounded snapshot plus one exact-key read; no unbounded input.
 */
export function classifyBaseCi(result: unknown, isProxy: IsProxy, expectedBaseBranch: string): BaseCiClassification {
  const parsedExpectedBranch = parseBaseBranch(expectedBaseBranch);
  if (parsedExpectedBranch === undefined) {
    return UNKNOWN_NOTICE;
  }
  const snapped = snapshotPlainData(result, isProxy);
  if (!snapped.ok) {
    return UNKNOWN_NOTICE;
  }
  const record = readExactPlainRecord(snapped.value, ['outcome', 'baseBranch', 'headSha', 'state']);
  if (record === null) {
    return UNKNOWN_NOTICE;
  }
  if (record.outcome !== 'found' || !isHex40(record.headSha)) {
    return UNKNOWN_NOTICE;
  }
  const baseBranch = parseBaseBranch(record.baseBranch);
  if (baseBranch === undefined || baseBranch !== parsedExpectedBranch) {
    return UNKNOWN_NOTICE;
  }
  const headSha: string = record.headSha;
  if (record.state === 'red') {
    return { state: 'red', holdDispatch: true, notice: false, headSha };
  }
  if (record.state === 'green') {
    return { state: 'green', holdDispatch: false, notice: false, headSha };
  }
  if (record.state === 'pending') {
    return { state: 'pending', holdDispatch: false, notice: false, headSha };
  }
  return UNKNOWN_NOTICE;
}

/** Bounded cache options; an out-of-range or hostile value falls back to the default. */
export interface BaseBranchCiCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}

const DEFAULT_TTL_MS = 60_000;
const MAX_TTL_MS = 300_000;
const DEFAULT_MAX_ENTRIES = 32;
const MAX_CACHE_ENTRIES = 256;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_.-]+$/;

interface CacheEntry {
  readonly classification: BaseCiClassification;
  readonly cachedAtMs: number;
}

/**
 * A bounded in-memory cache of base-branch CI classifications keyed by
 * repository and base branch. `maxEntries` is bounded to `1..256` (default
 * `32`) with O(1) lookup, insertion and oldest-entry eviction; identifiers
 * are length-bounded in O(1) before any regex runs, so retained memory per
 * entry is strictly bounded. `isProxy` is a required detector with no
 * default: a hostile or revoked Proxy stored as a classification is a
 * no-op, never an entry.
 */
export class BaseBranchCiCache {
  private readonly isProxy: IsProxy;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();

  constructor(isProxy: IsProxy, options?: BaseBranchCiCacheOptions) {
    if (typeof isProxy !== 'function') {
      throw new TypeError('BaseBranchCiCache requires an isProxy detector function');
    }
    this.isProxy = isProxy;
    this.ttlMs = DEFAULT_TTL_MS;
    this.maxEntries = DEFAULT_MAX_ENTRIES;
    if (options === undefined) {
      return;
    }
    const snapped = snapshotPlainData(options, isProxy);
    if (!snapped.ok) {
      return;
    }
    const record = readPlainRecordWithOptionalKeys(snapped.value, [], ['ttlMs', 'maxEntries']);
    if (record === null) {
      return;
    }
    const ttlMs = record.ttlMs;
    if (typeof ttlMs === 'number' && Number.isSafeInteger(ttlMs) && ttlMs >= 1 && ttlMs <= MAX_TTL_MS) {
      this.ttlMs = ttlMs;
    }
    const maxEntries = record.maxEntries;
    if (
      typeof maxEntries === 'number' &&
      Number.isSafeInteger(maxEntries) &&
      maxEntries >= 1 &&
      maxEntries <= MAX_CACHE_ENTRIES
    ) {
      this.maxEntries = maxEntries;
    }
  }

  /** The cached classification, or `undefined` for any invalid or expired read. */
  get(owner: string, repo: string, baseBranch: string, nowMs: number): BaseCiClassification | undefined {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs <= 0) {
      return undefined;
    }
    const key = this.keyOf(owner, repo, baseBranch);
    if (key === null) {
      return undefined;
    }
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    // A backwards clock never serves a cached value and never evicts one.
    if (nowMs < entry.cachedAtMs) {
      return undefined;
    }
    if (nowMs - entry.cachedAtMs >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // A returned entry must not expose the stored object: a caller could
    // mutate a cached red classification's `holdDispatch` to `false` and the
    // cache would later serve that inconsistent value despite the
    // cross-check in `set`. Serve a frozen copy instead.
    return Object.freeze({ ...entry.classification });
  }

  /**
   * Store one classification. Every failure — an invalid key, a hostile
   * classification, an extra key, a `state` that disagrees with
   * `holdDispatch`, `notice` or `headSha`, or a non-positive timestamp — is
   * a no-op: nothing is stored and nothing is evicted.
   */
  set(owner: string, repo: string, baseBranch: string, classification: BaseCiClassification, nowMs: number): void {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs <= 0) {
      return;
    }
    const key = this.keyOf(owner, repo, baseBranch);
    if (key === null) {
      return;
    }
    const snapped = snapshotPlainData(classification, this.isProxy);
    if (!snapped.ok) {
      return;
    }
    const record = readExactPlainRecord(snapped.value, ['state', 'holdDispatch', 'notice', 'headSha']);
    if (record === null || !crossCheckClassification(record)) {
      return;
    }
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done !== true) {
        this.entries.delete(oldest.value);
      }
    }
    const stored: BaseCiClassification = {
      state: record.state as BaseCiState,
      holdDispatch: record.holdDispatch as boolean,
      notice: record.notice as boolean,
      headSha: record.headSha as string | null,
    };
    this.entries.set(key, { classification: stored, cachedAtMs: nowMs });
  }

  /** The cache key, or `null` when any component is invalid or over-long. */
  private keyOf(owner: string, repo: string, baseBranch: string): string | null {
    if (
      typeof owner !== 'string' ||
      owner.length < 1 ||
      owner.length > MAX_CACHE_IDENTIFIER_LENGTH ||
      !IDENTIFIER_PATTERN.test(owner)
    ) {
      return null;
    }
    if (
      typeof repo !== 'string' ||
      repo.length < 1 ||
      repo.length > MAX_CACHE_IDENTIFIER_LENGTH ||
      !IDENTIFIER_PATTERN.test(repo)
    ) {
      return null;
    }
    if (parseBaseBranch(baseBranch) === undefined) {
      return null;
    }
    return `${owner}\0${repo}\0${baseBranch}`;
  }
}

/**
 * `state` is never trusted independently of its sibling fields: a red entry
 * must hold dispatch, green and pending must not, and unknown must be a
 * notice that also holds dispatch (fail closed) with no head SHA. Any other
 * combination is refused.
 */
function crossCheckClassification(record: Record<string, unknown>): boolean {
  const { state, holdDispatch, notice, headSha } = record;
  if (typeof holdDispatch !== 'boolean' || typeof notice !== 'boolean') {
    return false;
  }
  if (state === 'red') {
    return holdDispatch === true && notice === false && isHex40(headSha);
  }
  if (state === 'green' || state === 'pending') {
    return holdDispatch === false && notice === false && isHex40(headSha);
  }
  if (state === 'unknown') {
    return holdDispatch === true && notice === true && headSha === null;
  }
  return false;
}
