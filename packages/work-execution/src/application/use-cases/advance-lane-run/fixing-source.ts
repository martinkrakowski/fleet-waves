/** Why a run is fixing: pure reads of its journal entries. */

import { ACCEPTANCE_REFUSAL_DETAILS } from '../../../domain/park-causes.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { parseLaneRunKey } from '../../../domain/lane-run-keys.js';

export type FixingSource = {
  readonly key: string | null;
  readonly acceptHead12: string | null;
  readonly source: 'review' | 'gate';
  readonly reasonCode: string;
  /** The failure is the latest `pre-merge` receipt at the head, whoever recorded it; no journal key names it. */
  readonly preMerge?: true;
};

const PRE_MERGE_FIXING_SOURCE: FixingSource = {
  key: null, acceptHead12: null, source: 'review', reasonCode: 'review-failed', preMerge: true,
};

/**
 * The commit refusals whose collect normalized the worktree (SN1, CB8); mirrors
 * `NORMALIZED_COLLECT_REFUSAL_REASON_CODES` in the domain step facts.
 */
export const NORMALIZED_COLLECT_REFUSAL_REASON_CODES: readonly string[] = [
  'edit-only-diff-findings',
  'edits-outside-owned-paths',
  'staged-content-findings',
];

type FixingSourceOfEntryVerdict =
  | { readonly kind: 'skip' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'source'; readonly source: FixingSource };

/** A failed merge hold, or any journalled `pre-merge` result: the entries behind `PRE_MERGE_FIXING_SOURCE`. */
export function isPreMergeFixingEntry(step: string, reasonCode: string | null): boolean {
  return (step === 'premerge' && reasonCode === 'premerge-failure') || (step === 'pre-merge' && reasonCode !== null);
}

/**
 * One journal entry's contribution to the fix source: a source object when
 * this entry sent the run fixing, `skip` when it is not a candidate, and
 * `stop` when the walk must end with no source (an accept rejection whose key
 * carries no head).
 */
function fixingSourceOfEntry(
  entry: LaneRunJournalEntryRecord,
  parsed: ReturnType<typeof parseLaneRunKey>,
  runId: string,
): FixingSourceOfEntryVerdict {
  if (entry.kind !== 'result' || entry.outcome === 'ambiguous' || entry.key === null || entry.runId !== runId) {
    return { kind: 'skip' };
  }
  if (parsed === null || parsed.kind !== 'step') {
    return { kind: 'skip' };
  }
  if (
    (parsed.step === 'brief-check' || parsed.step === 'code-review') &&
    entry.reasonCode === 'review-failed'
  ) {
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'review', reasonCode: entry.reasonCode } };
  }
  if (parsed.step === 'gate' && entry.reasonCode === 'gate-failed') {
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (parsed.step === 'ci' && entry.reasonCode === 'ci-failed') {
    // GB4: a CI failure is a gate-shaped source with its bare reason code;
    // the gate-predicate refusal (gate-failed only) never fires for it.
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (
    parsed.step === 'collect' &&
    entry.outcome === 'refused' &&
    typeof entry.reasonCode === 'string' &&
    NORMALIZED_COLLECT_REFUSAL_REASON_CODES.includes(entry.reasonCode)
  ) {
    // A normalized collect refusal is a gate-shaped source with its bare reason code.
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (isPreMergeFixingEntry(parsed.step, entry.reasonCode)) {
    // The merge hold is read from the latest pre-merge receipt, and a receipt recorded from outside
    // (`evidence record-review`) can fail a head whose own journalled review passed. So the journalled
    // reason never names the failure here: `preMergeReviewFindings` reads the receipt itself.
    return { kind: 'source', source: PRE_MERGE_FIXING_SOURCE };
  }
  if (parsed.step === 'accept' && entry.reasonCode === 'acceptance-rejected' && entry.detail === 'slow-gate') {
    // GATEPHASE: the slow half of the gate failed after the reviews passed. The failing commands are
    // journalled with the gate's predicates, so this is a gate source and the fix round names them.
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (
    parsed.step === 'accept' &&
    entry.reasonCode === 'acceptance-rejected' &&
    (entry.detail === 'review-findings' || entry.detail === null || ACCEPTANCE_REFUSAL_DETAILS.includes(entry.detail))
  ) {
    // AR1/MX7: the review source of an accept rejection is receipt-driven.
    // No key is picked from the journal result alone: `performFixPrepare`
    // lists the review results at this head and walks their receipts.
    if (parsed.head12 === null) {
      return { kind: 'stop' };
    }
    return { kind: 'source', source: { key: null, acceptHead12: parsed.head12, source: 'review', reasonCode: 'review-failed' } };
  }
  return { kind: 'skip' };
}

/**
 * Why the run is `fixing`: the LATEST final result entry of this run whose
 * key's step sent it there — a `brief-check`/`code-review` result with reason
 * `review-failed` (a review source), a `gate` result with reason `gate-failed`
 * (a gate source), the GB4 keyed `ci` failure (a gate-shaped source with its
 * reason code), or a failed merge hold or K6 `pre-merge` result (a review
 * source read from the latest pre-merge receipt).
 * AR1/F61 add the review-blocked acceptance rejection: an `accept` result with
 * reason `acceptance-rejected` and detail `review-findings` (AR1), or a null
 * detail or blocker code (F61, a rejection classified from the assessment), hands the
 * review results at that head to the fix round; `performFixPrepare` then picks
 * the candidate whose receipt carries unresolved findings (MX7).
 */
/** The entry fields the backwards walk reads; an accessor on any of them skips the entry. */
const FIXING_WALK_ENTRY_FIELDS = ['kind', 'key', 'outcome', 'runId', 'reasonCode', 'detail'] as const;

/**
 * Upper bound on the journal entries the fix-source walk will inspect. A
 * hostile `listForRun` may return a sparse array whose `length` is enormous
 * (e.g. `Number.MAX_SAFE_INTEGER`): without a cap the backward walk would
 * iterate billions of times. Real run journals are far smaller, so exceeding
 * this bound is malformed input and the walk refuses (`null`) instead. Cost:
 * O(min(entries.length, FIXING_WALK_MAX_ENTRIES)) — each per-entry check is
 * O(1) plus the O(fields × prototype depth) descriptor scan.
 */
const FIXING_WALK_MAX_ENTRIES = 10_000;

/**
 * True when any field the walk reads is not a plain OWN data property. The
 * walk never runs a getter — hostile input may throw or lie — so an accessor
 * on any read field refuses the whole entry before any field is read. A field
 * with no own descriptor is refused too: an entry shaped with
 * `Object.create(proto)` could otherwise supply `kind`, `key`, `outcome`,
 * `runId` or `reasonCode` through inherited data fields and pass as a failure
 * source it never recorded. When every read field is an own data property the
 * reads below never touch the prototype chain, so inherited accessors are
 * unreachable. Every trap-reachable operation (the descriptor lookup) is
 * guarded: a throwing `Proxy` trap means hostile input, and the entry is
 * refused, never a throw to the caller. Cost: O(fields) own descriptor
 * lookups per entry, each O(1); no prototype walk is needed.
 */
/**
 * A plain snapshot of the walk fields, built ONLY from the entry's own data
 * descriptors' values: a getter is never invoked and a Proxy `get` trap is
 * never consulted, so the walk classifies exactly what the descriptors say.
 * A missing, inherited or accessor field, or a throwing trap, yields null.
 */
function snapshotWalkEntry(entry: object): LaneRunJournalEntryRecord | null {
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const field of FIXING_WALK_ENTRY_FIELDS) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(entry, field);
    } catch {
      return null;
    }
    if (descriptor === undefined || !('value' in descriptor) || descriptor.get !== undefined || descriptor.set !== undefined) {
      return null;
    }
    snapshot[field] = descriptor.value;
  }
  return snapshot as unknown as LaneRunJournalEntryRecord;
}

/**
 * The journal listing's length, or null when the listing is not a readable
 * array (a non-array, a revoked Proxy, a throwing or non-integer `length`) or
 * exceeds FIXING_WALK_MAX_ENTRIES. Never throws.
 */
function readWalkLength(entries: unknown): number | null {
  let isArray: boolean;
  try {
    isArray = Array.isArray(entries);
  } catch {
    return null;
  }
  if (!isArray) {
    return null;
  }
  let length: unknown;
  try {
    length = (entries as readonly unknown[]).length;
  } catch {
    return null;
  }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > FIXING_WALK_MAX_ENTRIES) {
    return null;
  }
  return length;
}

/**
 * The entry object at `index`, read only from the slot's own data descriptor
 * (an accessor at an index is never invoked), or null for a hole, an accessor,
 * a non-object, an array, a revoked Proxy or a throwing trap. Never throws.
 */
function readWalkSlot(entries: unknown, index: number): object | null {
  let value: unknown;
  try {
    const slot = Object.getOwnPropertyDescriptor(entries as object, index);
    if (slot === undefined || !('value' in slot) || slot.get !== undefined || slot.set !== undefined) {
      return null;
    }
    value = slot.value;
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  try {
    if (Array.isArray(value)) {
      return null;
    }
  } catch {
    return null;
  }
  return value;
}

export function fixingFailureSourceOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): FixingSource | null {
  const length = readWalkLength(entries);
  if (length === null) {
    return null;
  }
  // CB9: walk state. `passedGateHeads` holds `round:head12` keys of gate
  // passes met LATER on the walk (composed strings only, so no entry value
  // ever becomes an object key); `supersededRound` is the round of the most
  // recent gate failure a later pass superseded.
  const walk: FixingWalkState = { passedGateHeads: new Set<string>(), supersededRound: null };
  for (let index = length - 1; index >= 0; index -= 1) {
    const step = fixingWalkStep(entries, index, runId, walk);
    if (step.kind === 'continue') {
      continue;
    }
    return step.source;
  }
  return null;
}

interface FixingWalkState {
  readonly passedGateHeads: Set<string>;
  supersededRound: number | null;
}

type FixingWalkStepResult = { readonly kind: 'continue' } | { readonly kind: 'done'; readonly source: FixingSource | null };

const WALK_CONTINUE: FixingWalkStepResult = { kind: 'continue' };

/**
 * One backward step of the fix-source walk. A hole, an accessor slot, a
 * hostile entry or a throwing trap continues the walk; it never throws.
 */
function fixingWalkStep(entries: unknown, index: number, runId: string, walk: FixingWalkState): FixingWalkStepResult {
  const entry = readWalkSlot(entries, index);
  if (entry === null) {
    return WALK_CONTINUE;
  }
  const record = snapshotWalkEntry(entry);
  if (record === null) {
    return WALK_CONTINUE;
  }
  const parsed = parseLaneRunKey(record.key);
  if (noteGateSupersession(record, parsed, runId, walk)) {
    return WALK_CONTINUE;
  }
  const verdict = fixingSourceOfEntry(record, parsed, runId);
  if (verdict.kind === 'skip') {
    return WALK_CONTINUE;
  }
  if (verdict.kind === 'stop') {
    return { kind: 'done', source: null };
  }
  return { kind: 'done', source: boundedFixingSource(verdict.source, parsed, walk.supersededRound) };
}

/**
 * CB9: records a final gate pass, or skips a gate failure that a LATER pass
 * on the same `(round, head12)` superseded (the retried gate recovered it).
 * An ambiguous or non-result gate entry never counts as a pass. Walking
 * backward, the FIRST superseded failure met is the most recent: its round
 * is kept as the bound, and an older one never widens it. Returns true when
 * the entry was consumed here.
 */
function noteGateSupersession(
  record: LaneRunJournalEntryRecord,
  parsed: ReturnType<typeof parseLaneRunKey>,
  runId: string,
  walk: FixingWalkState,
): boolean {
  if (
    parsed === null ||
    parsed.kind !== 'step' ||
    parsed.step !== 'gate' ||
    parsed.head12 === null ||
    record.kind !== 'result' ||
    record.outcome === 'ambiguous' ||
    record.runId !== runId
  ) {
    return false;
  }
  const headKey = parsed.round + ':' + parsed.head12;
  if (record.reasonCode === 'gate-passed') {
    walk.passedGateHeads.add(headKey);
    return true;
  }
  if (record.reasonCode === 'gate-failed' && walk.passedGateHeads.has(headKey)) {
    if (walk.supersededRound === null) {
      walk.supersededRound = parsed.round;
    }
    return true;
  }
  return false;
}

/**
 * CB9 (bounded walk): after a superseded gate failure, only a source in the
 * superseded round may take over the fix trigger.
 */
function boundedFixingSource(
  source: FixingSource,
  parsed: ReturnType<typeof parseLaneRunKey>,
  supersededRound: number | null,
): FixingSource | null {
  if (supersededRound === null) {
    return source;
  }
  if (parsed === null || parsed.kind !== 'step' || parsed.round !== supersededRound) {
    return null;
  }
  return source;
}
