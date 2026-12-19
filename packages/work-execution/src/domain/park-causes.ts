/**
 * The causes of a park, read from the run's journal and never stored: the few
 * newest refusals and failures of the last two rounds, each as closed codes
 * only (a step, a reason code, an allow-listed detail token and whether a
 * resume could help). Free text, model output and paths never reach the view:
 * a code outside an allow-list reads as `other` and a detail outside one is
 * dropped. Pure, no port and no I/O; never throws.
 *
 * Cost: one `snapshotPlainData` of each entry (O(own keys), bounded by the
 * entry limits), then O(entries) over the copies, with the journal list capped
 * at `PARK_CAUSES_ENTRIES_CAP` and the output at `PARK_CAUSES_MAX`.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import { LANE_RUN_KEY_STEPS } from './lane-run-records.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { escalationRefusalOf } from './park-label.js';
import { readBoundedDenseArray } from './plain-record-reads.js';

/** The park reasons whose notice and status view carry causes; every other reason keeps today's output. */
export const PARK_CAUSE_PARK_REASONS: readonly string[] = [
  'blocker-after-round-2', 'fix-seats-exhausted', 'fix-no-progress', 'ambiguous', 'step-refused',
];

/** A reader of the causes from a journal list; the composition root binds the Proxy detector (`parkCausesOf` requires one). */
export type ParkCausesReader = (entries: unknown, runId: unknown, round: unknown) => ParkCauses;

/** At most this many causes are ever returned. */
export const PARK_CAUSES_MAX = 3;

/** A journal list longer than this reads as no causes (bounded before any loop). */
export const PARK_CAUSES_ENTRIES_CAP = 20_000;

const ENTRY_LIMITS = Object.freeze({ maxDepth: 4, maxKeys: 40, maxArrayLength: 64, maxNodes: 600, maxStringLength: 4096 });

/** The result reason codes a cause may name; any other code reads as `other`. */
export const PARK_CAUSE_REASON_CODES: readonly string[] = [
  'no-completion-receipt', 'collect-refused', 'edit-only-refused', 'edit-only-unknown',
  'edits-outside-owned-paths', 'edit-only-diff-findings', 'staged-content-findings',
  'dispatch-refused', 'runner-refused', 'dispatch-inputs-unreadable', 'prepare-refused',
  'review-failed', 'review-refused', 'review-no-receipt', 'review-unknown',
  'gate-failed', 'gate-unknown', 'acceptance-rejected', 'acceptance-unknown',
  'diff-too-large', 'ci-failed', 'provider-refused',
];

/** `completed` results that still name a failure; every other `completed` result is a success and is never a cause. */
const COMPLETED_FAILURE_CODES: readonly string[] = [
  'review-failed', 'gate-failed', 'acceptance-rejected', 'diff-too-large',
];

/** The closed provider-refusal codes of a refused runner start (the runner adapter's `PROVIDER_REFUSAL_CODES`). */
export const PARK_CAUSE_PROVIDER_CODES: readonly string[] = ['provider-billing', 'provider-auth', 'rate-limit'];

/** The detail tokens a cause may carry, each produced by a fixed journal writer. */
const DETAIL_TOKENS: readonly string[] = [
  // acceptance
  'slow-gate', 'slow-gate-infra',
  // refused seat and refused dispatch (`dispatchRefusalDetail`)
  'seat-not-in-plan', 'seat-not-expressible', 'no-reservation', 'reservation-host-mismatch',
  'reservation-worktree-mismatch', 'capabilities-missing', 'prior-not-settled', 'prior-not-found',
  'prior-head-missing', 'work-order-missing', 'runner-unavailable', 'seat-mismatch',
  'seat-family-conflict', 'worktree-head-mismatch', 'worktree-uncommitted', 'worktree-untracked',
  'worktree-residue', 'no-project-host',
  // gate
  'command-not-found', 'gate-record-unwritable', 'gate-failures-exhausted',
  // collect
  'manifest-unreadable', 'digest-mismatch',
  // the edit-only commit's closed refusals
  'attempt-missing', 'not-ended', 'no-allowed-prefixes', 'brief-changed', 'diff-findings',
  'head-moved', 'detached-head', 'ref-moved', 'outside-allowed-paths', 'merge-state-present',
  'staged-content-findings',
  ...PARK_CAUSE_PROVIDER_CODES,
];

/** `next-seat-<outcome>-<index|none>` or `next-seat-none`: the seat-advance token of a refused start. */
const NEXT_SEAT_TOKEN = /^next-seat-(?:none|(?:rate-limited|timeout|provider-error)-(?:none|\d{1,2}))$/;

/** Detail tokens that say a resume cannot help (the owner or the code must change first). */
const DETAIL_NO_RESUME: readonly string[] = [
  'seat-not-in-plan', 'seat-not-expressible', 'provider-billing', 'provider-auth', 'slow-gate',
];

/** Reason codes of a transient failure, where a resume may succeed; every other code, `other` included, reads false. */
const RESUME_HELPS_CODES: readonly string[] = [
  'review-failed', 'review-unknown', 'review-refused', 'gate-failed', 'gate-unknown', 'acceptance-unknown',
];

export interface ParkCause {
  /** The journal step of the result, or `dispatch` for a refused provider start. */
  readonly step: string;
  /** A member of `PARK_CAUSE_REASON_CODES`, else `other`. */
  readonly reasonCode: string;
  /** An allow-listed detail token, else null. */
  readonly detail: string | null;
  /** Whether a resume could succeed without anything else changing; unknown reads false. */
  readonly resumeHelps: boolean;
}

export interface ParkCauses {
  /** Newest first, at most `PARK_CAUSES_MAX`. */
  readonly causes: readonly ParkCause[];
  /** The refused seat escalation's closed token, when one is journalled for the current park; else null. */
  readonly escalation: string | null;
}

/** The escalation refusal tokens the code writes (`step-context.ts` and `escalationUnavailableCauseOf`). */
export const PARK_CAUSE_ESCALATION_TOKENS: readonly string[] = [
  'prior-not-collected-or-cancelled', 'missing-seat-plan', 'escalation-seat-not-in-plan',
  'escalation-seat-unconfigured', 'escalation-seat-free-barred', 'escalation-seat-unknown',
];

const NO_CAUSES: ParkCauses = Object.freeze({ causes: Object.freeze([]), escalation: null });

type Entry = Pick<LaneRunJournalEntryRecord, 'kind' | 'key' | 'runId' | 'outcome' | 'reasonCode' | 'detail' | 'state'> & {
  readonly entryId: string;
};

function stringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/** One journal entry as a frozen bounded copy, or null when it is hostile or malformed. */
function entryOf(raw: unknown, isProxy: IsProxy): Entry | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const snapshot = snapshotPlainData(raw, isProxy, ENTRY_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const kind = record['kind'];
  if (kind !== 'intent' && kind !== 'result' && kind !== 'conduct') {
    return null;
  }
  if (typeof record['entryId'] !== 'string') {
    return null;
  }
  if (!stringOrNull(record['key']) || !stringOrNull(record['runId']) || !stringOrNull(record['outcome'])
    || !stringOrNull(record['reasonCode']) || !stringOrNull(record['detail']) || !stringOrNull(record['state'])) {
    return null;
  }
  return Object.freeze({
    entryId: record['entryId'],
    kind,
    key: record['key'],
    runId: record['runId'],
    outcome: record['outcome'] as Entry['outcome'],
    reasonCode: record['reasonCode'],
    detail: record['detail'],
    state: record['state'] as Entry['state'],
  });
}

/** The detail token when it is allow-listed, else null. */
function detailOf(detail: string | null): string | null {
  if (detail === null) {
    return null;
  }
  return DETAIL_TOKENS.includes(detail) || NEXT_SEAT_TOKEN.test(detail) ? detail : null;
}

function causeOf(step: string, reasonCode: string | null, detail: string | null): ParkCause {
  const code = reasonCode !== null && PARK_CAUSE_REASON_CODES.includes(reasonCode) ? reasonCode : 'other';
  const token = code === 'other' ? null : detailOf(detail);
  // A detail that names a refusal overrides the reason code's own reading; an unknown code never helps.
  const helps = token !== null && DETAIL_NO_RESUME.includes(token) ? false : RESUME_HELPS_CODES.includes(code);
  const transientToken = token === 'rate-limit' || token === 'slow-gate-infra';
  return Object.freeze({ step, reasonCode: code, detail: token, resumeHelps: helps || transientToken });
}

/** Whether this result is a non-success the park view should name. */
function isFailureResult(entry: Entry): boolean {
  if (entry.outcome === 'refused' || entry.outcome === 'ambiguous') {
    return true;
  }
  return entry.outcome === 'completed' && entry.reasonCode !== null && COMPLETED_FAILURE_CODES.includes(entry.reasonCode);
}

/** The step name of a parsed key, only when it is a known step. */
function stepOf(key: string | null, runId: string, minRound: number, round: number): string | null {
  const parsed = parseLaneRunKey(key);
  if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
    return null;
  }
  if (parsed.round < minRound || parsed.round > round || !LANE_RUN_KEY_STEPS.includes(parsed.step)) {
    return null;
  }
  return parsed.step;
}

/** The index of the park before the latest one (-1 when there is none): provider refusals older than it belong to an earlier park. */
function previousParkIndexOf(entries: readonly Entry[], runId: string): number {
  let latest = -1;
  let previous = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.runId === runId && entry.kind === 'conduct' && entry.state === 'parked') {
      previous = latest;
      latest = index;
    }
  }
  return previous;
}

function isProviderRefusal(entry: Entry, runId: string): boolean {
  if (entry.kind !== 'result' || entry.runId !== runId || entry.reasonCode !== 'provider-refused' || entry.detail === null) {
    return false;
  }
  return PARK_CAUSE_PROVIDER_CODES.includes(entry.detail) && parseLaneRunKey(entry.key)?.kind === 'park-label';
}

function causesOf(entries: readonly Entry[], runId: string, round: number): ParkCause[] {
  const lastResultOfKey = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === 'result' && entry.key !== null) {
      lastResultOfKey.set(entry.key, index);
    }
  }
  const providerFrom = previousParkIndexOf(entries, runId);
  const minRound = Math.max(0, round - 1);
  const newest: ParkCause[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.kind !== 'result' || entry.runId !== runId) {
      continue;
    }
    let cause: ParkCause | null = null;
    if (index > providerFrom && isProviderRefusal(entry, runId)) {
      cause = causeOf('dispatch', entry.reasonCode, entry.detail);
    } else if (isFailureResult(entry) && entry.key !== null && entry.reasonCode !== 'escalation-refused') {
      const step = stepOf(entry.key, runId, minRound, round);
      // An ambiguous result is open only until a later result closes its key.
      const closed = entry.outcome === 'ambiguous' && lastResultOfKey.get(entry.key) !== index;
      if (step !== null && !closed) {
        cause = causeOf(step, entry.reasonCode, entry.detail);
      }
    }
    if (cause !== null) {
      newest.push(cause);
      if (newest.length > PARK_CAUSES_MAX) {
        newest.shift();
      }
    }
  }
  return newest.reverse();
}

/**
 * The causes of the run's park at `round`, newest first (at most three), plus the
 * allow-listed escalation refusal token. A list, run id or round that cannot be
 * read yields no causes, never an invented one. `isProxy` is required (a Proxy
 * is refused before any other operation on it).
 */
export function parkCausesOf(entries: unknown, runId: unknown, round: unknown, isProxy: IsProxy): ParkCauses {
  try {
    if (typeof isProxy !== 'function' || typeof runId !== 'string' || runId === ''
      || typeof round !== 'number' || !Number.isSafeInteger(round) || round < 0) {
      return NO_CAUSES;
    }
    if (typeof entries !== 'object' || entries === null || isProxy(entries)) {
      return NO_CAUSES;
    }
    const dense = readBoundedDenseArray(entries, PARK_CAUSES_ENTRIES_CAP);
    if (dense === null) {
      return NO_CAUSES;
    }
    const clean: Entry[] = [];
    for (const raw of dense.array) {
      const entry = entryOf(raw, isProxy);
      if (entry !== null) {
        clean.push(entry);
      }
    }
    const causes = causesOf(clean, runId, round);
    const token = escalationRefusalOf(clean as unknown as readonly LaneRunJournalEntryRecord[], runId);
    const escalation = token !== null && PARK_CAUSE_ESCALATION_TOKENS.includes(token) ? token : null;
    return causes.length === 0 && escalation === null ? NO_CAUSES : Object.freeze({ causes: Object.freeze(causes), escalation });
  } catch {
    return NO_CAUSES;
  }
}

/** A cause as fixed text: `<step>/<reasonCode>[ (<detail>)], resume may help|resume does not help`. */
export function parkCauseText(cause: ParkCause): string {
  const detail = cause.detail === null ? '' : ` (${cause.detail})`;
  return `${cause.step}/${cause.reasonCode}${detail}, ${cause.resumeHelps ? 'resume may help' : 'resume does not help'}`;
}

/** A cause as the fixed notice line: `- cause: <text>`. */
export function parkCauseLine(cause: ParkCause): string {
  return `- cause: ${parkCauseText(cause)}`;
}

/**
 * A request's causes re-checked: only well-formed members survive (a known step, an allow-listed code,
 * an allow-listed detail, a boolean), at most `PARK_CAUSES_MAX`. Anything else is dropped, never echoed.
 */
export function boundedParkCauses(value: unknown, isProxy: IsProxy): readonly ParkCause[] {
  try {
    if (typeof isProxy !== 'function' || typeof value !== 'object' || value === null || isProxy(value)) {
      return [];
    }
    const dense = readBoundedDenseArray(value, PARK_CAUSES_MAX * 4);
    if (dense === null) {
      return [];
    }
    const out: ParkCause[] = [];
    for (const item of dense.array) {
      const record = readCauseRecord(item, isProxy);
      if (record !== null) {
        out.push(record);
      }
      if (out.length === PARK_CAUSES_MAX) {
        break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

const CAUSE_LIMITS = Object.freeze({ maxDepth: 2, maxKeys: 8, maxArrayLength: 4, maxNodes: 16, maxStringLength: 128 });

function readCauseRecord(item: unknown, isProxy: IsProxy): ParkCause | null {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return null;
  }
  const snapshot = snapshotPlainData(item, isProxy, CAUSE_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return null;
  }
  const { step, reasonCode, detail, resumeHelps } = snapshot.value as Record<string, unknown>;
  if (typeof step !== 'string' || !(LANE_RUN_KEY_STEPS as readonly string[]).includes(step)
    || typeof reasonCode !== 'string' || !(reasonCode === 'other' || PARK_CAUSE_REASON_CODES.includes(reasonCode))
    || typeof resumeHelps !== 'boolean' || !(detail === null || (typeof detail === 'string' && detailOf(detail) === detail))) {
    return null;
  }
  return Object.freeze({ step, reasonCode, detail, resumeHelps });
}

/** True when the park reason carries causes. */
export function parkReasonHasCauses(reason: string): boolean {
  return PARK_CAUSE_PARK_REASONS.includes(reason);
}
