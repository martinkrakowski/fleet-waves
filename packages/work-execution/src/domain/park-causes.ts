/**
 * The causes of a park, read from the run's journal and never stored: the few
 * newest refusals and failures of the last two rounds, each as closed codes
 * only (a step, a reason code, an allow-listed detail token and whether a
 * resume could help). Free text, model output and paths never reach the view:
 * a code outside an allow-list reads as `other` and a detail outside one is
 * dropped. Pure, no port and no I/O; never throws.
 *
 * One exception, never from the journal: the park of a gate that failed only
 * outside the owned paths passes the failing file, its test name and a short
 * excerpt, each screened and bounded here before it is shown.
 *
 * Cost: one `snapshotPlainData` of each entry (O(own keys), bounded by the
 * entry limits), then O(entries) over the copies, with the journal list capped
 * at `PARK_CAUSES_ENTRIES_CAP` and the output at `PARK_CAUSES_MAX`.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import { FAILING_TEST_EXCERPT_MAX, FAILING_TEST_NAME_MAX, screenedLine } from './gate-failure-report.js';
import { LANE_RECEIVE_REFUSALS, LANE_RUN_KEY_STEPS } from './lane-run-records.js';
import { LANE_RUN_REVIEW_INPUT_UNREADABLE_DETAIL, LANE_RUN_REVIEW_UNUSABLE_DETAILS } from './lane-run-review-facts.js';
import { isNonFinalLaneRunOutcome } from './lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { LANE_RUN_MAX_RETRY, parseLaneRunKey } from './lane-run-keys.js';
import { escalationRefusalOf } from './park-label.js';
import { readBoundedDenseArray } from './plain-record-reads.js';

/**
 * The park reasons whose notice and status view carry causes; every other reason keeps today's output.
 * `fix-no-progress` is listed but NOT covered in substance: a fix round that ended without a change records
 * no reason of its own, so its park shows the refusals around it (or none recorded), never its own cause.
 */
export const PARK_CAUSE_PARK_REASONS: readonly string[] = [
  'blocker-after-round-2', 'fix-seats-exhausted', 'fix-no-progress', 'ambiguous', 'step-refused', 'gate-unrelated',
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
  'diff-too-large', 'ci-failed', 'receive-refused', 'receive-unknown',
  'grant-refused', 'forge-refused', 'forge-ambiguous', 'merge-enqueue-refused', 'premerge-failure',
  'observed-not-done', 'unobservable',
];

/**
 * The `acceptance-rejected` detail of a head that passed everything except the test suites it takes from CI. It is not
 * accepted: it goes to its pull request, and the acceptance is asked again there.
 */
export const CI_OWED_DETAIL = 'ci-owed';

/**
 * The `acceptance-rejected` details that name the blocker of a refused assessment, when no more particular detail
 * (`review-findings`, `second-review-required`) applies: the evidence context's blocker codes, plus `stale` and
 * `assessment-refused` for an assessment that could not be judged. A fix source and a rejection classifier treat
 * each like a missing detail.
 */
export const ACCEPTANCE_REFUSAL_DETAILS: readonly string[] = [
  'door', 'finding-unresolved', 'review-failed', 'check-failed', 'check-missing', 'ci-failed', 'ci-pending',
  'ci-unproven', 'ci-required', 'forge-head-unconfirmed', 'threads-unresolved', 'threads-unreadable',
  'review-not-independent', 'review-unparseable', 'review-diff-unreadable', 'review-diff-empty',
  'review-not-passed', 'review-missing', 'stale', 'assessment-refused',
];

/** `completed` results that still name a failure; every other `completed` result is a success and is never a cause. */
const COMPLETED_FAILURE_CODES: readonly string[] = [
  'review-failed', 'review-unknown', 'review-no-receipt', 'gate-failed', 'acceptance-rejected', 'diff-too-large', 'premerge-failure',
  'receive-unknown',
];

/** Closed codes for a provider refusal of a runner start: the one list, read by the runner adapter and by the park causes. */
export const PROVIDER_REFUSAL_CODES = ['provider-billing', 'provider-auth', 'rate-limit'] as const;
export type ProviderRefusalCode = (typeof PROVIDER_REFUSAL_CODES)[number];

/** The provider codes as a plain string list for membership checks. */
export const PARK_CAUSE_PROVIDER_CODES: readonly string[] = PROVIDER_REFUSAL_CODES;

/** The detail tokens a cause may carry, each produced by a fixed journal writer. */
const DETAIL_TOKENS: readonly string[] = [
  // acceptance
  'slow-gate', 'slow-gate-infra', 'review-findings', 'second-review-required', ...ACCEPTANCE_REFUSAL_DETAILS,
  // refused seat and refused dispatch (`dispatchRefusalDetail`)
  'seat-not-in-plan', 'seat-not-expressible', 'no-reservation', 'reservation-host-mismatch',
  'reservation-worktree-mismatch', 'capabilities-missing', 'prior-not-settled', 'prior-not-found',
  'prior-head-missing', 'work-order-missing', 'runner-unavailable', 'seat-mismatch',
  'seat-family-conflict', 'worktree-head-mismatch', 'worktree-uncommitted', 'worktree-untracked',
  'worktree-residue', 'no-project-host',
  // a review without a usable answer, and one whose input could not be read
  ...LANE_RUN_REVIEW_UNUSABLE_DETAILS, LANE_RUN_REVIEW_INPUT_UNREADABLE_DETAIL,
  // gate
  'command-not-found', 'gate-record-unwritable', 'gate-failures-exhausted',
  'diff-check-outside-owned-paths', 'diff-check-outside-allowed-paths',
  // collect
  'manifest-unreadable', 'digest-mismatch', 'published-head-replaced', 'published-head-unreadable', 'own-lane-not-rebuilt',
  // receive
  ...LANE_RECEIVE_REFUSALS,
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
  'review-failed', 'review-unknown', 'review-refused', 'gate-failed', 'gate-unknown', 'acceptance-unknown', 'receive-unknown',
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
  /**
   * A failing test file outside the run's allowed paths. Set only by the park
   * that raises it, never read from the journal; screened and bounded again
   * before it is shown.
   */
  readonly file?: string;
  readonly test?: string;
  readonly excerpt?: string;
  /** How many further failing files are outside the allowed paths. */
  readonly more?: number;
}

export interface ParkCauses {
  /**
   * False when the journal could not be read (not a list, a hostile or oversize list, a bad argument, a throw):
   * `causes` is then empty and must be shown as unreadable, never as "none recorded".
   */
  readonly readable: boolean;
  /** Newest first, at most `PARK_CAUSES_MAX`. */
  readonly causes: readonly ParkCause[];
  /** The refused seat escalation's closed token, when one is journalled for the current park; else null. */
  readonly escalation: string | null;
}

/** The escalation refusal tokens a journal can hold: `step-context.ts` writes one, older builds wrote the rest. */
export const PARK_CAUSE_ESCALATION_TOKENS: readonly string[] = [
  'prior-not-collected-or-cancelled', 'missing-seat-plan', 'escalation-seat-not-in-plan',
  'escalation-seat-unconfigured', 'escalation-seat-free-barred', 'escalation-seat-unknown',
];

/** A readable journal that names no cause. */
const NO_CAUSES: ParkCauses = Object.freeze({ readable: true, causes: Object.freeze([]), escalation: null });

/** A journal that could not be read: no cause, and never to be shown as none. */
export const UNREADABLE_CAUSES: ParkCauses = Object.freeze({ readable: false, causes: Object.freeze([]), escalation: null });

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

/** `retriesSpent`: the step has no run left at the head, so a resume only parks the run again. */
function causeOf(step: string, reasonCode: string | null, detail: string | null, retriesSpent: boolean): ParkCause {
  const code = reasonCode !== null && PARK_CAUSE_REASON_CODES.includes(reasonCode) ? reasonCode : 'other';
  // A refused merge request's detail has tokens of its own, none of them listed here.
  const token = code === 'other' || code === 'merge-enqueue-refused' ? null : detailOf(detail);
  // A detail that names a refusal overrides the reason code's own reading; an unknown code never helps.
  const helps = token !== null && DETAIL_NO_RESUME.includes(token) ? false : RESUME_HELPS_CODES.includes(code);
  const transientToken = token === 'rate-limit' || token === 'slow-gate-infra';
  return Object.freeze({ step, reasonCode: code, detail: token, resumeHelps: !retriesSpent && (helps || transientToken) });
}

/** Whether this result is a non-success the park view should name. */
function isFailureResult(entry: Entry): boolean {
  if (entry.outcome === 'refused' || isNonFinalLaneRunOutcome(entry.outcome)) {
    return true;
  }
  // Not a failure: everything but the suites CI runs passed, and the head went on to its pull request.
  if (entry.reasonCode === 'acceptance-rejected' && entry.detail === CI_OWED_DETAIL) {
    return false;
  }
  return entry.outcome === 'completed' && entry.reasonCode !== null && COMPLETED_FAILURE_CODES.includes(entry.reasonCode);
}

/** The run, round, step and head of a step, pre-merge or merge request key; null for any other key. */
function stepKeyOf(key: string | null): { runId: string; round: number; step: string; head12: string | null } | null {
  const parsed = parseLaneRunKey(key);
  if (parsed === null) {
    return null;
  }
  if (parsed.kind === 'premerge' || parsed.kind === 'merge-enqueue') {
    return { runId: parsed.runId, round: parsed.round, step: parsed.kind, head12: parsed.head12 };
  }
  return parsed.kind === 'step' ? parsed : null;
}

/** The step name of a parsed key, only when it is a known step. */
function stepOf(key: string | null, runId: string, minRound: number, round: number): string | null {
  const parsed = stepKeyOf(key);
  if (parsed === null || parsed.runId !== runId) {
    return null;
  }
  if (parsed.round < minRound || parsed.round > round || !(LANE_RUN_KEY_STEPS as readonly string[]).includes(parsed.step)) {
    return null;
  }
  return parsed.step;
}

/** A provider refusal record: the closed provider code a refused runner start journalled on its own park-label key. */
function isProviderRefusal(entry: Entry, runId: string): boolean {
  if (entry.kind !== 'result' || entry.runId !== runId || entry.reasonCode !== 'provider-refused' || entry.detail === null) {
    return false;
  }
  return PARK_CAUSE_PROVIDER_CODES.includes(entry.detail) && parseLaneRunKey(entry.key)?.kind === 'park-label';
}

/** A final result that closes a step for good: completed with a code that is not a failure. */
function isSuccessResult(entry: Entry): boolean {
  return entry.outcome === 'completed' && entry.reasonCode !== null && !COMPLETED_FAILURE_CODES.includes(entry.reasonCode)
    && entry.reasonCode !== 'escalation-refused' && entry.reasonCode !== 'provider-refused' && entry.reasonCode !== 'park-labelled';
}

/** `<step>@<head12>` of a key `stepKeyOf` reads, or null: the identity a later success on another key cures. */
function stepHeadOf(key: string | null): string | null {
  const parsed = stepKeyOf(key);
  return parsed === null ? null : `${parsed.step}@${parsed.head12 ?? ''}`;
}

/** The index of the latest success per step and head, so a failure that a later retry cured is not a cause. */
function latestSuccessByStepHead(entries: readonly Entry[], runId: string): Map<string, number> {
  const latest = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    const identity = entry.kind === 'result' && entry.runId === runId && isSuccessResult(entry) ? stepHeadOf(entry.key) : null;
    if (identity !== null) {
      latest.set(identity, index);
    }
  }
  return latest;
}

/** The heads whose accept keys are used up: no resume starts another accept there (`LANE_RUN_MAX_RETRY`, as the accept step counts it). */
function headsWithSpentAccepts(entries: readonly Entry[], runId: string): ReadonlySet<string> {
  const intents = new Map<string, number>();
  for (const entry of entries) {
    const parsed = entry.kind === 'intent' && entry.runId === runId ? parseLaneRunKey(entry.key) : null;
    if (parsed !== null && parsed.kind === 'step' && parsed.step === 'accept' && parsed.head12 !== null) {
      intents.set(parsed.head12, (intents.get(parsed.head12) ?? 0) + 1);
    }
  }
  return new Set([...intents].filter(([, count]) => count > LANE_RUN_MAX_RETRY).map(([head12]) => `accept@${head12}`));
}

/** The provider code journalled by the next result of the run, when that result is a provider refusal record. */
function providerDetailAfter(entries: readonly Entry[], index: number, runId: string): string | null {
  for (let next = index + 1; next < entries.length; next += 1) {
    const candidate = entries[next]!;
    if (candidate.kind === 'result' && candidate.runId === runId) {
      return isProviderRefusal(candidate, runId) ? candidate.detail : null;
    }
  }
  return null;
}

function causesOf(entries: readonly Entry[], runId: string, round: number): ParkCause[] {
  const lastResultOfKey = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === 'result' && entry.key !== null) {
      lastResultOfKey.set(entry.key, index);
    }
  }
  const cured = latestSuccessByStepHead(entries, runId);
  const spentAccepts = headsWithSpentAccepts(entries, runId);
  const minRound = Math.max(0, round - 1);
  const newest: ParkCause[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.kind !== 'result' || entry.runId !== runId) {
      continue;
    }
    let cause: ParkCause | null = null;
    // One path for every cause: collect, window, cure filter, order, cap. A provider refusal is not a cause of its
    // own; its closed code is the detail of the refused dispatch result it was journalled right after.
    if (isFailureResult(entry) && entry.key !== null && entry.reasonCode !== 'escalation-refused') {
      const step = stepOf(entry.key, runId, minRound, round);
      // An ambiguous or uncertain result is open only until a later result closes its key.
      const closed = isNonFinalLaneRunOutcome(entry.outcome) && lastResultOfKey.get(entry.key) !== index;
      const identity = stepHeadOf(entry.key);
      const curedLater = identity !== null && (cured.get(identity) ?? -1) > index;
      if (step !== null && !closed && !curedLater) {
        const retriesSpent = identity !== null && spentAccepts.has(identity);
        cause = causeOf(step, entry.reasonCode, providerDetailAfter(entries, index, runId) ?? entry.detail, retriesSpent);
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
      return UNREADABLE_CAUSES;
    }
    if (typeof entries !== 'object' || entries === null || isProxy(entries)) {
      return UNREADABLE_CAUSES;
    }
    const dense = readBoundedDenseArray(entries, PARK_CAUSES_ENTRIES_CAP);
    if (dense === null) {
      return UNREADABLE_CAUSES;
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
    return causes.length === 0 && escalation === null ? NO_CAUSES : Object.freeze({ readable: true, causes: Object.freeze(causes), escalation });
  } catch {
    return UNREADABLE_CAUSES;
  }
}

/** True for the causes of a scope-check refusal, whose `file` names an outside-scope path. */
function isScopeCheckCause(cause: ParkCause): boolean {
  return (
    cause.reasonCode === 'edit-only-diff-findings' ||
    cause.reasonCode === 'edits-outside-owned-paths' ||
    cause.detail === 'diff-check-outside-owned-paths' ||
    cause.detail === 'diff-check-outside-allowed-paths'
  );
}

/** A cause as fixed text: `<step>/<reasonCode>[ (<detail>)], resume may help|resume does not help`. */
export function parkCauseText(cause: ParkCause): string {
  const detail = cause.detail === null ? '' : ` (${cause.detail})`;
  const text = `${cause.step}/${cause.reasonCode}${detail}, ${cause.resumeHelps ? 'resume may help' : 'resume does not help'}`;
  if (cause.file === undefined) {
    return text;
  }
  const more = cause.more === undefined ? '' : ` (+${cause.more} more)`;
  if (isScopeCheckCause(cause)) {
    return `${text}, outside-scope file: ${cause.file}${more}`;
  }
  const test = cause.test === undefined ? '' : `, test: ${cause.test}`;
  const excerpt = cause.excerpt === undefined ? '' : `, excerpt: ${cause.excerpt}`;
  return `${text}, failing test outside the run's allowed paths: ${cause.file}${more}${test}${excerpt}`;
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

const CAUSE_LIMITS = Object.freeze({ maxDepth: 2, maxKeys: 8, maxArrayLength: 4, maxNodes: 16, maxStringLength: 256 });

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
  return Object.freeze({ step, reasonCode, detail, resumeHelps, ...failingTestFieldsOf(snapshot.value as Record<string, unknown>) });
}

/** The failing-test fields that pass the screen; anything else is left out. */
function failingTestFieldsOf(record: Record<string, unknown>): Pick<ParkCause, 'file' | 'test' | 'excerpt' | 'more'> {
  const { file, test, excerpt, more } = record;
  if (typeof file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/()[\]-]{0,199}$/.test(file) || screenedLine(file, 200) !== file) {
    return {};
  }
  const testLine = typeof test === 'string' ? screenedLine(test, FAILING_TEST_NAME_MAX) : null;
  const excerptLine = typeof excerpt === 'string' ? screenedLine(excerpt, FAILING_TEST_EXCERPT_MAX) : null;
  return {
    file,
    ...(testLine === null ? {} : { test: testLine }),
    ...(excerptLine === null ? {} : { excerpt: excerptLine }),
    ...(typeof more === 'number' && Number.isSafeInteger(more) && more > 0 ? { more } : {}),
  };
}

/**
 * How a park's causes read: `listed` (at least one cause or an escalation refusal), `none` (a readable journal
 * records none), `unreadable` (the journal could not be read) or `unwired` (no reader is bound). The last three
 * are shown as fixed text and never as a cause.
 */
export const PARK_CAUSES_STATES = ['listed', 'none', 'unreadable', 'unwired'] as const;
export type ParkCausesState = (typeof PARK_CAUSES_STATES)[number];

/** The inspect view's causes: the read plus its state. */
export interface ParkCausesView extends ParkCauses {
  readonly state: ParkCausesState;
}

/** The state of a read; `null` (no reader bound) is `unwired`. A thrown read is the caller's `UNREADABLE_CAUSES`. */
export function parkCausesStateOf(read: ParkCauses | null): ParkCausesState {
  if (read === null) {
    return 'unwired';
  }
  if (!read.readable) {
    return 'unreadable';
  }
  return read.causes.length > 0 || read.escalation !== null ? 'listed' : 'none';
}

/** The fixed text of a state that names no cause. */
export function parkCausesStateText(state: ParkCausesState): string {
  switch (state) {
    case 'none':
      return 'causes: none recorded';
    case 'unwired':
      return 'causes: not available';
    case 'listed':
      return 'causes: listed';
    default:
      return 'causes: could not be read';
  }
}

/** True when the park reason carries causes. */
export function parkReasonHasCauses(reason: string): boolean {
  return PARK_CAUSE_PARK_REASONS.includes(reason);
}
