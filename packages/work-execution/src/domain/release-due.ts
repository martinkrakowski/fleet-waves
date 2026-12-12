/**
 * Pure read-only decision: is a conductor release due. Every fact is gathered
 * by the caller; this function only judges them. Unknown is never due.
 *
 * Hostile input: the facts are read ONCE through `snapshotPlainData` and every
 * later read uses the snapshot. Anything that is not exactly the declared
 * shape (null, undefined, a Proxy, a getter, a hole, a lying length, an extra
 * or prototype-polluting key, a wrong primitive) is the typed result
 * `{ due: false, reason: 'invalid-facts' }`; the function never throws.
 * Cost: O(own keys), one bounded snapshot plus exact-key reads.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { readExactPlainRecord } from './plain-record-reads.js';

export type ReleaseDueNotDueReason =
  | 'invalid-facts'
  | 'release-lock-unreadable'
  | 'release-lock-held'
  | 'installed-unreadable'
  | 'installed-unknown'
  | 'origin-main-unknown'
  | 'origin-main-unreadable'
  | 'already-current'
  | 'gate-unknown'
  | 'gate-pending'
  | 'gate-failed'
  | 'last-release-unknown'
  | 'within-interval';

export type ReleaseDueDecision =
  | { readonly due: true; readonly reason: 'main-ahead-and-gate-passed'; readonly targetSha: string }
  | { readonly due: false; readonly reason: ReleaseDueNotDueReason };

/** Upper bound of the minimum interval: 10080 minutes (one week). */
export const MAX_RELEASE_DUE_INTERVAL_MS = 10_080 * 60_000;

const HEX_40 = /^[0-9a-f]{40}$/;
const ACTIONS = ['install', 'swap', 'rollback'] as const;
const OUTCOMES = ['open', 'none', 'unreadable'] as const;
const INSTALLED_STATUSES = ['read', 'absent', 'unreadable'] as const;
const ORIGIN_STATUSES = ['read', 'absent', 'unreadable'] as const;
const GATE_STATUSES = ['read', 'mismatched', 'unreadable'] as const;
const FACT_KEYS = [
  'installedStatus',
  'installedSha',
  'builtAtIso',
  'originStatus',
  'originMainSha',
  'gateStatus',
  'gateHeadSha',
  'gateState',
  'openOperations',
  'nowIso',
  'minIntervalMs',
] as const;

const INVALID: ReleaseDueDecision = { due: false, reason: 'invalid-facts' };

function notDue(reason: ReleaseDueNotDueReason): ReleaseDueDecision {
  return { due: false, reason };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function stringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/** The three lock outcomes, one per action, or null when the shape is wrong. */
function readOutcomes(value: unknown): readonly (typeof OUTCOMES)[number][] | null {
  if (!Array.isArray(value) || value.length !== ACTIONS.length) {
    return null;
  }
  const seen = new Set<string>();
  const outcomes: (typeof OUTCOMES)[number][] = [];
  for (let index = 0; index < ACTIONS.length; index += 1) {
    const record = readExactPlainRecord(value[index], ['action', 'outcome']);
    if (record === null || !oneOf(record.action, ACTIONS) || !oneOf(record.outcome, OUTCOMES) || seen.has(record.action)) {
      return null;
    }
    seen.add(record.action);
    outcomes.push(record.outcome);
  }
  return outcomes;
}

export function decideReleaseDue(input: unknown, isProxy: IsProxy): ReleaseDueDecision {
  try {
    const snapped = snapshotPlainData(input, isProxy);
    if (!snapped.ok) {
      return INVALID;
    }
    const facts = readExactPlainRecord(snapped.value, FACT_KEYS);
    if (facts === null) {
      return INVALID;
    }
    const outcomes = readOutcomes(facts.openOperations);
    const { installedStatus, originStatus, gateStatus, installedSha, builtAtIso, originMainSha, gateHeadSha, gateState, nowIso, minIntervalMs } = facts;
    if (
      outcomes === null ||
      !oneOf(installedStatus, INSTALLED_STATUSES) ||
      !oneOf(originStatus, ORIGIN_STATUSES) ||
      !oneOf(gateStatus, GATE_STATUSES) ||
      !stringOrNull(installedSha) ||
      !stringOrNull(builtAtIso) ||
      !stringOrNull(originMainSha) ||
      !stringOrNull(gateHeadSha) ||
      !stringOrNull(gateState) ||
      !isZonedIsoDateTime(nowIso) ||
      typeof minIntervalMs !== 'number' ||
      !Number.isSafeInteger(minIntervalMs) ||
      minIntervalMs < 0 ||
      minIntervalMs > MAX_RELEASE_DUE_INTERVAL_MS
    ) {
      return INVALID;
    }
    if (outcomes.includes('unreadable')) return notDue('release-lock-unreadable');
    if (outcomes.includes('open')) return notDue('release-lock-held');
    if (installedStatus === 'unreadable') return notDue('installed-unreadable');
    if (installedStatus === 'absent' || installedSha === null || !HEX_40.test(installedSha)) return notDue('installed-unknown');
    if (originStatus === 'absent') return notDue('origin-main-unknown');
    if (originStatus === 'unreadable' || originMainSha === null || !HEX_40.test(originMainSha)) return notDue('origin-main-unreadable');
    if (installedSha === originMainSha) return notDue('already-current');
    if (gateStatus !== 'read' || gateHeadSha !== originMainSha) return notDue('gate-unknown');
    if (gateState === 'pending') return notDue('gate-pending');
    if (gateState === 'failed') return notDue('gate-failed');
    if (gateState !== 'passed') return notDue('gate-unknown');
    if (builtAtIso === null || !isZonedIsoDateTime(builtAtIso)) return notDue('last-release-unknown');
    const elapsed = Date.parse(nowIso) - Date.parse(builtAtIso);
    if (elapsed < 0) return notDue('last-release-unknown');
    if (elapsed < minIntervalMs) return notDue('within-interval');
    return { due: true, reason: 'main-ahead-and-gate-passed', targetSha: originMainSha };
  } catch {
    return INVALID;
  }
}
