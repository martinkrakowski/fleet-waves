/**
 * Owner-notification and attention-item emission for saved orchestrator
 * request transitions (lane O10). Every function here is best-effort by
 * contract: a missing, suppressed, refused or throwing optional port never
 * blocks or fails the persistence that already happened, and every failure
 * path returns a typed result instead of throwing.
 *
 * Untrusted records are read only through `snapshotPlainData` (which never
 * runs a getter or a Proxy trap) bounded by `REQUEST_NOTICE_SNAPSHOT_LIMITS`;
 * the notification text comes from the fixed domain templates and the
 * attention-item body is a closed ids-and-kinds body, so neither ever carries
 * free text, a path or lane output.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import {
  ORCHESTRATOR_REQUEST_KINDS,
} from '../../domain/orchestrator-session-records.js';
import {
  ORCHESTRATOR_REQUEST_STATES,
  type OrchestratorRequestRecord,
  type OrchestratorRequestState,
} from '../../domain/orchestrator-request-records.js';
import {
  type OwnerNotificationTrigger,
} from '../../domain/owner-notification.js';
import type { OwnerNotificationPort } from '../ports/in/OwnerNotificationPort.in-port.js';
import type {
  RecordAttentionItemBody,
  RecordAttentionItemPort,
  RecordAttentionItemRefusalCode,
} from '../ports/in/RecordAttentionItemPort.in-port.js';

/** The AM3b attention-item kind one stalled request raises. */
export const REQUEST_STALLED_ATTENTION_KIND = 'request-stalled';

/** The actor recorded on the attention item; the caller's actor, never the body's. */
export const REQUEST_STALLED_ATTENTION_ACTOR = 'orchestrator-request';

/** This unit's own bounds for the fields it reads off a request record. */
export const REQUEST_NOTICE_LIMITS = Object.freeze({ idMaxLength: 128, summaryMaxChars: 1024 });

/** The snapshot bounds every untrusted record is read through. */
export const REQUEST_NOTICE_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 4,
  maxKeys: 32,
  maxArrayLength: 16,
  maxNodes: 128,
  maxStringLength: 1024,
});

/** The states that notify the owner, mapped to their fixed triggers. */
const NOTIFICATION_TRIGGER_BY_STATE: Record<string, OwnerNotificationTrigger> = {
  claimed: 'request-claimed',
  dispatched: 'request-dispatched',
  refused: 'request-refused',
  deferred: 'request-deferred',
  stalled: 'request-stalled',
};

/** The notifying trigger for a request state, or null when the state never notifies. */
export function requestNotificationTriggerForState(
  state: OrchestratorRequestState,
): OwnerNotificationTrigger | null {
  // One table lookup, O(1); the state is a closed domain value, not raw input.
  const trigger = NOTIFICATION_TRIGGER_BY_STATE[state];
  return trigger === undefined ? null : trigger;
}

/** The optional ports the emitter uses; every one may be absent. */
export interface OrchestratorRequestNoticeDependencies {
  readonly ownerNotification?: Pick<OwnerNotificationPort, 'notifyOwner'>;
  readonly recordAttentionItem?: Pick<RecordAttentionItemPort, 'recordAttentionItem'>;
}

/** The typed result of one saved transition's notice emission; it never throws. */
export interface OrchestratorRequestNoticeResult {
  readonly notification:
    | { readonly status: 'notified'; readonly trigger: OwnerNotificationTrigger }
    | { readonly status: 'suppressed'; readonly reason: 'rate-limited' | 'delivery-unavailable' | 'notifications-disabled' }
    | { readonly status: 'refused'; readonly reason: string }
    | { readonly status: 'port-missing' }
    | { readonly status: 'failed' }
    | { readonly status: 'skipped' };
  readonly attention:
    | { readonly status: 'recorded'; readonly outcome: 'raised' | 'refreshed' | 'reopened'; readonly itemId: string }
    | { readonly status: 'refused'; readonly code: RecordAttentionItemRefusalCode | null; readonly reason: string | null }
    | { readonly status: 'port-missing' }
    | { readonly status: 'failed' }
    | { readonly status: 'skipped' };
}

/** The result for an unreadable or invalid record: refuse the notice, skip the item. */
const INVALID_RECORD_RESULT: OrchestratorRequestNoticeResult = Object.freeze({
  notification: Object.freeze({ status: 'refused', reason: 'invalid-request-record' }) as OrchestratorRequestNoticeResult['notification'],
  attention: Object.freeze({ status: 'skipped' }) as OrchestratorRequestNoticeResult['attention'],
});

/** The id an id-shaped field must carry; a bounded check before the regex. */
function isIdSlug(value: unknown): value is string {
  // O(1): the length bound is checked before the pattern runs.
  return typeof value === 'string' && value.length <= REQUEST_NOTICE_LIMITS.idMaxLength && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

/**
 * Read one own property through its descriptor, never invoking a getter and
 * never running a Proxy handler other than what a descriptor read requires;
 * a trap that throws fails closed. Cost: O(1), one descriptor lookup.
 */
function readOwnDataProperty(
  target: object,
  key: string,
): { readonly present: boolean; readonly value: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined) {
      return { present: false, value: undefined };
    }
    if ('get' in descriptor || 'set' in descriptor) {
      // An accessor is never read: its getter is untrusted code.
      return { present: false, value: undefined };
    }
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false, value: undefined };
  }
}

/** Read one own data property, or null when it is absent, an accessor or a trap. */
function readDataField(record: object, key: string): unknown {
  return readOwnDataProperty(record, key).value;
}

/** The own string keys, or null when the enumeration itself throws (a Proxy trap). */
function ownKeysSafely(target: object): readonly string[] | null {
  try {
    return Object.keys(target);
  } catch {
    return null;
  }
}

/**
 * The AM3b attention-item body for one stalled request, or null when the
 * record is malformed or its target names none of the three subject kinds.
 * The body carries ids and kinds only; the summary is a fixed sentence.
 * The record is read only through property descriptors and the enumeration
 * is trap-guarded, so a throwing getter or Proxy never makes this throw —
 * a malformed record is refused with null (one enumeration, O(own keys)).
 * The whole body is wrapped: even `Array.isArray` throws on a revoked
 * Proxy, so any unexpected throw from a hostile shape fails closed as null.
 */
export function buildRequestStalledAttentionBody(
  record: OrchestratorRequestRecord,
): RecordAttentionItemBody | null {
  try {
    return buildRequestStalledAttentionBodyInner(record);
  } catch {
    // A revoked Proxy makes even `Array.isArray` throw; fail closed.
    return null;
  }
}

function buildRequestStalledAttentionBodyInner(
  record: OrchestratorRequestRecord,
): RecordAttentionItemBody | null {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return null;
  }
  const rec = record as unknown as Record<string, unknown>;
  const requestId = readDataField(rec, 'requestId');
  const kind = readDataField(rec, 'kind');
  const projectId = readDataField(rec, 'projectId');
  if (!isIdSlug(requestId) || !isIdSlug(projectId)) {
    return null;
  }
  if (typeof kind !== 'string' || !(ORCHESTRATOR_REQUEST_KINDS as readonly string[]).includes(kind)) {
    return null;
  }
  const target: unknown = readDataField(rec, 'target');
  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    return null;
  }
  // One enumeration of the target's own keys, O(own keys) with at most the
  // three expected keys on a well-formed record; a throwing trap is null.
  const keys = ownKeysSafely(target);
  if (keys === null || keys.length !== 1) {
    return null;
  }
  const subjectKey = keys[0];
  if (subjectKey !== 'attemptId' && subjectKey !== 'workOrderId' && subjectKey !== 'runId') {
    return null;
  }
  const ref = readDataField(target, subjectKey);
  if (!isIdSlug(ref)) {
    return null;
  }
  const subjectKind = subjectKey === 'attemptId' ? 'attempt' : subjectKey === 'workOrderId' ? 'work-order' : 'run';
  const summary = `Orchestrator request ${requestId} (${kind}) stalled after two expired claims.`;
  // Bounded: the summary is at most 128 + 32 + the fixed words, far under the
  // limit; the explicit check keeps the bound stated rather than incidental.
  if ([...summary].length > REQUEST_NOTICE_LIMITS.summaryMaxChars) {
    return null;
  }
  return {
    kind: REQUEST_STALLED_ATTENTION_KIND,
    projectId,
    subject: { kind: subjectKind, ref: ref as string },
    workOrderId: subjectKey === 'workOrderId' ? (ref as string) : null,
    summary,
  };
}

/** The keys a plain record or target must never carry. */
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** Whether a plain object carries no prototype-polluting own key; O(own keys). */
function hasNoPollutingKeys(value: Record<string, unknown>): boolean {
  const keys = ownKeysSafely(value);
  return keys !== null && !keys.some((key) => POLLUTING_KEYS.includes(key));
}

/**
 * Validate the fields the notices read off a plain snapshot of a request
 * record and return it narrowed, or null. Every field is read through its
 * own property descriptor (never a getter) and every enumeration is
 * trap-guarded, so a hostile record is refused with null instead of a
 * throw; each check is O(own keys) or a bounded byte/length check before a
 * regex. The target is validated only for its presence as a plain object
 * here — the full shape (exactly one subject key with an id-slug ref) is
 * decided by `buildRequestStalledAttentionBody`, which keeps the
 * `invalid-target` refusal reachable on `stalled` instead of collapsing
 * every malformed-target case into `invalid-request-record`. The whole
 * validation is wrapped: even `Array.isArray` throws on a revoked Proxy,
 * so any unexpected throw from a hostile shape fails closed as null.
 */
function validateRequestRecordSnapshot(value: unknown): OrchestratorRequestRecord | null {
  try {
    return validateRequestRecordSnapshotInner(value);
  } catch {
    // A revoked Proxy makes even `Array.isArray` throw; fail closed.
    return null;
  }
}

function validateRequestRecordSnapshotInner(value: unknown): OrchestratorRequestRecord | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!hasNoPollutingKeys(record)) {
    return null;
  }
  if (!isIdSlug(readDataField(record, 'requestId')) || !isIdSlug(readDataField(record, 'projectId'))) {
    return null;
  }
  const state = readDataField(record, 'state');
  if (
    typeof state !== 'string' ||
    !(ORCHESTRATOR_REQUEST_STATES as readonly string[]).includes(state)
  ) {
    return null;
  }
  const kind = readDataField(record, 'kind');
  if (
    typeof kind !== 'string' ||
    !(ORCHESTRATOR_REQUEST_KINDS as readonly string[]).includes(kind)
  ) {
    return null;
  }
  // The target is validated only for its presence as a plain object; the
  // full shape is decided by `buildRequestStalledAttentionBody`, so the
  // `invalid-target` refusal stays reachable on `stalled`.
  const target = readDataField(record, 'target');
  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    return null;
  }
  return record as unknown as OrchestratorRequestRecord;
}

/**
 * Emit the notices for an already-validated domain record: the owner
 * notification for a notifying state and, on `stalled`, the AM3b attention
 * item. A missing, suppressed, refused or throwing port is recorded in the
 * result and never thrown; a non-notifying state emits neither.
 */
export async function emitSavedRequestTransitionNotices(
  record: OrchestratorRequestRecord,
  deps?: OrchestratorRequestNoticeDependencies,
): Promise<OrchestratorRequestNoticeResult> {
  // The record comes from the caller, but the emitter stays total: the same
  // bounded validation decides, so no caller shape can make it throw.
  const validated = validateRequestRecordSnapshot(record);
  if (validated === null) {
    return INVALID_RECORD_RESULT;
  }
  let notification: OrchestratorRequestNoticeResult['notification'] = { status: 'skipped' };
  let attention: OrchestratorRequestNoticeResult['attention'] = { status: 'skipped' };

  const trigger = requestNotificationTriggerForState(validated.state);
  if (trigger !== null) {
    const port = deps?.ownerNotification;
    if (port === undefined) {
      notification = { status: 'port-missing' };
    } else {
      try {
        const outcome = await port.notifyOwner({ trigger, id: validated.requestId });
        if (outcome.outcome === 'notified') {
          notification = { status: 'notified', trigger };
        } else if (outcome.outcome === 'suppressed') {
          notification = { status: 'suppressed', reason: outcome.reason };
        } else {
          notification = { status: 'refused', reason: outcome.reason };
        }
      } catch {
        notification = { status: 'failed' };
      }
    }
  }

  if (validated.state === 'stalled') {
    const port = deps?.recordAttentionItem;
    if (port === undefined) {
      attention = { status: 'port-missing' };
    } else {
      const body = buildRequestStalledAttentionBody(validated);
      if (body === null) {
        attention = { status: 'refused', code: null, reason: 'invalid-target' };
      } else {
        try {
          const result = await port.recordAttentionItem(body, REQUEST_STALLED_ATTENTION_ACTOR);
          if (result.outcome === 'refused') {
            attention = { status: 'refused', code: result.code, reason: null };
          } else {
            attention = { status: 'recorded', outcome: result.outcome, itemId: result.item.itemId };
          }
        } catch {
          attention = { status: 'failed' };
        }
      }
    }
  }

  return { notification, attention };
}

/**
 * Emit the notices for one untrusted request record. `isProxy` is REQUIRED
 * with no default: the record is read only through `snapshotPlainData`, which
 * never runs a getter or a Proxy trap, refuses array holes, enormous lengths,
 * non-plain objects and prototype-polluting keys, and is bounded by
 * `REQUEST_NOTICE_SNAPSHOT_LIMITS`. An unreadable or invalid record returns a
 * typed refusal and never throws.
 */
export async function emitOrchestratorRequestTransitionNotices(
  record: unknown,
  isProxy: IsProxy,
  deps?: OrchestratorRequestNoticeDependencies,
): Promise<OrchestratorRequestNoticeResult> {
  const snapshot = snapshotPlainData(record, isProxy, REQUEST_NOTICE_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return INVALID_RECORD_RESULT;
  }
  const validated = validateRequestRecordSnapshot(snapshot.value);
  if (validated === null) {
    return INVALID_RECORD_RESULT;
  }
  return emitSavedRequestTransitionNotices(validated, deps);
}
