/**
 * Adopted carry (F223B6): the record of how a premerge release of a landing
 * adoption reached the entry's current head, and the closed map from a carry
 * refusal to the merge pass's carry fact.
 *
 * Separate from `PremergeCarry` on purpose: an adopted pull request has no
 * attempt, so no synthetic attempt id is minted. Pure: no I/O, no clock, no
 * console. Every input is untrusted and read once through `snapshotPlainData`
 * (injected `isProxy` detector first); nothing here throws.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isCalendarDateTime } from './plain-record-reads.js';
import { isPlainRecordObject } from './record-schema-version.js';
import { RECEIPT_CARRY_MAX_CHAIN_LINKS } from './receipt-carry.js';

const SHA_40 = /^[0-9a-f]{40}$/;
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const SNAPSHOT_LIMITS = Object.freeze({ maxKeys: 16, maxArrayLength: RECEIPT_CARRY_MAX_CHAIN_LINKS + 2, maxNodes: 64, maxStringLength: 64 });

export const ADOPTED_CARRY_REASONS = ['head-unchanged', 'base-merge-clean'] as const;
export type AdoptedCarryReason = (typeof ADOPTED_CARRY_REASONS)[number];

export interface AdoptedCarryRecord {
  readonly reviewedHeadOid: string;
  readonly carriedHeadOid: string;
  /** Reviewed head first, carried head last; at most `RECEIPT_CARRY_MAX_CHAIN_LINKS + 1` entries. */
  readonly chainHeads: readonly string[];
  readonly reason: AdoptedCarryReason;
  readonly decidedAtIso: string;
}

export type AdoptedCarryRead =
  | { readonly ok: true; readonly record: AdoptedCarryRecord }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const INVALID: AdoptedCarryRead = Object.freeze({ ok: false, reason: 'invalid-input' });
const KEYS = ['reviewedHeadOid', 'carriedHeadOid', 'chainHeads', 'reason', 'decidedAtIso'] as const;

function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_40.test(value);
}

/** Validate an adopted-carry record. Fails closed: a chain that does not run from the reviewed head to the carried head, or is longer than the cap, refuses. */
export function readAdoptedCarry(input: unknown, isProxy: IsProxy): AdoptedCarryRead {
  try {
    const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
    if (!snapshot.ok || !isPlainRecordObject(snapshot.value)) {
      return INVALID;
    }
    const value = snapshot.value;
    const keys = Object.keys(value);
    if (keys.length !== KEYS.length || !KEYS.every((key) => Object.hasOwn(value, key))) {
      return INVALID;
    }
    const heads = value.chainHeads;
    if (
      !isSha(value.reviewedHeadOid) || !isSha(value.carriedHeadOid) ||
      !Array.isArray(heads) || heads.length < 1 || heads.length > RECEIPT_CARRY_MAX_CHAIN_LINKS + 1 ||
      !heads.every(isSha) ||
      heads[0] !== value.reviewedHeadOid || heads[heads.length - 1] !== value.carriedHeadOid ||
      new Set(heads).size !== heads.length ||
      !ADOPTED_CARRY_REASONS.includes(value.reason as AdoptedCarryReason) ||
      (value.reason === 'head-unchanged') !== (heads.length === 1) ||
      typeof value.decidedAtIso !== 'string' || !ISO_ZONED.test(value.decidedAtIso) || !isCalendarDateTime(value.decidedAtIso)
    ) {
      return INVALID;
    }
    return Object.freeze({
      ok: true,
      record: Object.freeze({
        reviewedHeadOid: value.reviewedHeadOid,
        carriedHeadOid: value.carriedHeadOid,
        chainHeads: Object.freeze([...(heads as string[])]),
        reason: value.reason as AdoptedCarryReason,
        decidedAtIso: value.decidedAtIso,
      }),
    });
  } catch {
    return INVALID;
  }
}

/**
 * Refusals that mean "not known yet" (the pass waits): the evidence is
 * missing, unreadable or refused by the port. Everything else the QUALIFIER
 * returns is a definitive no, so a new qualifier refusal parks rather than
 * waits forever. Port codes never reach this default: the gatherer passes only
 * the four known port codes through and maps any other to `evidence-error`.
 */
const UNKNOWN_REASONS: ReadonlySet<string> = new Set([
  'unknown-evidence', 'invalid-input', 'ci-not-ready',
  'bad-digest', 'bad-sha', 'bad-base', 'no-mirror',
  // A mirror that lacks the second parent may only be stale, so this never parks on its own.
  'second-parent-not-on-base',
  'evidence-error', 'ci-error', 'record-unreadable', 'record-mismatch', 'not-configured', 'deadline',
]);

export type AdoptedCarryFactKind = 'unknown' | 'ineligible';

export function adoptedCarryFactKindOf(reason: string): AdoptedCarryFactKind {
  return UNKNOWN_REASONS.has(reason) ? 'unknown' : 'ineligible';
}
