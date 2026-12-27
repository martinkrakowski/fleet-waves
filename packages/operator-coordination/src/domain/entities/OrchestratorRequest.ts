// @generated entity stub — refined for lane O1b-1.
/**
 * OrchestratorRequest is a pure domain aggregate for one web request in the
 * orchestrator mailbox: a closed, ids-only entry — a client-minted ULID,
 * one of five kinds, the project, the one target id its kind names, the
 * requesting web session, creation and 30-minute expiry, and the lifecycle
 * fields (state, fence, lost-claim count, claim, deferral, typed reason,
 * dispatch link).
 *
 * It is its own aggregate — never a CoordinationKind — and a record grants
 * nothing: the claimant acts under its own existing authority. `requestedBy`
 * comes only from the caller's session, never from the payload. Validation
 * returns a result (`{ success: true, value } | { success: false, error,
 * code }`), never throws, and never echoes an input value; secret-shaped
 * text is refused.
 */

import { containsSecretShape } from '@fleet/shared';
import { ORCHESTRATOR_REQUEST_KINDS } from '../orchestrator-session-records.js';
import type { OrchestratorRequestKind } from '../orchestrator-session-records.js';
import {
  ORCHESTRATOR_REQUEST_LINK_KEY,
  ORCHESTRATOR_REQUEST_REASON_KINDS,
  ORCHESTRATOR_REQUEST_STATES,
  ORCHESTRATOR_REQUEST_TARGET_KEY,
  ORCHESTRATOR_REQUEST_TERMINAL_STATES,
} from '../orchestrator-request-records.js';
import type {
  OrchestratorRequestLinkRecord,
  OrchestratorRequestReasonKind,
  OrchestratorRequestRecord,
  OrchestratorRequestState,
  OrchestratorRequestTargetRecord,
  OrchestratorRequestVia,
} from '../orchestrator-request-records.js';
import { readPlainObject } from '../record-input.js';
import { CONTROL_CHARACTER } from './CoordinationRequest.js';

export const ORCHESTRATOR_REQUEST_TTL_SECONDS = 30 * 60;        // D6 default and maximum
export const ORCHESTRATOR_REQUEST_CLAIM_LEASE_SECONDS = 120;    // D6 claim lease (used by O1b-2)
export const ORCHESTRATOR_REQUEST_MAX_CLAIM_LEASE_SECONDS = 300;
export const ORCHESTRATOR_REQUEST_MAX_LOST_CLAIMS = 2;          // then stalled
export const ORCHESTRATOR_REQUEST_DETAIL_MAX_BYTES = 1024;
/** Crockford base32 ULID, upper case, 26 characters, first character 0–7. */
export const ORCHESTRATOR_REQUEST_ID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ID_MAX_BYTES = 256;  // projectId, every target and link id, sessionId, orchestratorId

const RECORD_KEYS: readonly string[] = [
  'requestId',
  'revision',
  'kind',
  'projectId',
  'target',
  'requestedBy',
  'createdAtIso',
  'expiresAtIso',
  'updatedAtIso',
  'state',
  'fence',
  'claimCount',
  'claim',
  'deferredUntilIso',
  'reason',
  'linked',
];

/** Control characters other than `\n` and `\t` are not plain text. */
// eslint-disable-next-line no-control-regex
const NON_PLAIN_TEXT_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F]/;

export type OrchestratorRequestRefusalCode = 'invalid' | 'state' | 'revision' | 'holder' | 'lease' | 'expired';
export type OrchestratorRequestResult =
  | { readonly success: true; readonly value: OrchestratorRequest }
  | { readonly success: false; readonly error: Error; readonly code: OrchestratorRequestRefusalCode };

/** Who claims: the orchestrator id and the revision it read. */
export interface OrchestratorRequestClaimant {
  readonly orchestratorId: string;
  readonly expectedRevision: number;
}

/** Who holds the current claim: as above plus the fence it was issued. */
export interface OrchestratorRequestHolder extends OrchestratorRequestClaimant {
  readonly fence: number;
}

export class OrchestratorRequest {
  private constructor(private readonly record: OrchestratorRequestRecord) {
    // Invariants are validated in create; the record is frozen on the way in.
  }

  /** The only way in; also used to read a stored record. Never throws. */
  static create(input: unknown): OrchestratorRequestResult {
    try {
      return OrchestratorRequest.createUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  /**
   * Body of create. Hostile input (a throwing getter or proxy trap) may throw
   * out of this body; the public wrapper turns that into the fixed failure
   * result, never the exception's message. Only a plain object with exactly
   * the allowed own enumerable string keys is accepted, and every field is
   * read through its own property descriptor so no getter ever runs. Each
   * nested object is then snapshotted once the same way, and the stored
   * record is built only from those snapshots — the original nested objects
   * are never read again, so a proxy cannot show validation one value and
   * store another.
   */
  private static createUnchecked(input: unknown): OrchestratorRequestResult {
    const recordInputResult = readRecordInput(input);
    if (!recordInputResult.ok) {
      return invalid(recordInputResult.message);
    }
    const recordInput = recordInputResult.value;

    const coreError = coreRecordFieldsError(recordInput);
    if (coreError !== null) {
      return invalid(coreError);
    }
    const kind = recordInput.kind as OrchestratorRequestKind;

    const target = readPlainObject(recordInput.target, [ORCHESTRATOR_REQUEST_TARGET_KEY[kind]]);
    if (target === null) {
      return invalid('OrchestratorRequest target must hold exactly the one id its kind names');
    }
    const targetError = targetSnapshotError(kind, target);
    if (targetError !== null) {
      return invalid(targetError);
    }

    const requestedBy = readPlainObject(recordInput.requestedBy, ['via', 'sessionId']);
    if (requestedBy === null) {
      return invalid('OrchestratorRequest requestedBy must be { via: web, sessionId }');
    }
    const requestedByError = requestedBySnapshotError(requestedBy);
    if (requestedByError !== null) {
      return invalid(requestedByError);
    }

    const timesError = timestampsError(recordInput);
    if (timesError !== null) {
      return invalid(timesError);
    }

    if (!ORCHESTRATOR_REQUEST_STATES.includes(recordInput.state as OrchestratorRequestState)) {
      return invalid('OrchestratorRequest state is not a known lifecycle state');
    }
    const state = recordInput.state as OrchestratorRequestState;

    const fenceError = fenceAndClaimCountError(recordInput);
    if (fenceError !== null) {
      return invalid(fenceError);
    }

    const claim = readOptionalClaim(recordInput.claim);
    if (claim.error !== null) {
      return invalid(claim.error);
    }
    const reason = readOptionalReason(recordInput.reason);
    if (reason.error !== null) {
      return invalid(reason.error);
    }
    const linked = readOptionalLinked(recordInput.linked, kind, recordInput.requestId as string);
    if (linked.error !== null) {
      return invalid(linked.error);
    }

    const shapeError = stateShapeError(recordInput, claim.snapshot, reason.snapshot, linked.snapshot);
    if (shapeError !== null) {
      return invalid(shapeError);
    }

    const record = buildFrozenRequestRecord(
      recordInput,
      kind,
      target,
      requestedBy,
      state,
      claim.snapshot,
      reason.snapshot,
      linked.snapshot,
    );
    return { success: true, value: new OrchestratorRequest(Object.freeze(record)) };
  }

  /** A new web request. Never throws. */
  static open(
    payload: unknown,
    requestedBy: unknown,
    nowIso: string,
    ttlSeconds: number = ORCHESTRATOR_REQUEST_TTL_SECONDS,
  ): OrchestratorRequestResult {
    try {
      return OrchestratorRequest.openUnchecked(payload, requestedBy, nowIso, ttlSeconds);
    } catch {
      return unreadableInputResult();
    }
  }

  private static openUnchecked(
    payload: unknown,
    requestedBy: unknown,
    nowIso: string,
    ttlSeconds: number,
  ): OrchestratorRequestResult {
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return invalid('OrchestratorRequest now must be a valid timestamp');
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > ORCHESTRATOR_REQUEST_TTL_SECONDS) {
      return invalid('OrchestratorRequest ttl must be 1 to 1800 seconds');
    }
    const payloadObj = readPlainObject(payload, ['requestId', 'kind', 'projectId', 'target']);
    if (payloadObj === null) {
      return invalid('OrchestratorRequest payload has an unknown key');
    }
    const target = snapshotOpenTarget(payloadObj);
    const now = new Date(nowIso).toISOString();
    const expiresAtIso = new Date(Date.parse(now) + ttlSeconds * 1000).toISOString();
    const opened = OrchestratorRequest.create({
      ...payloadObj,
      target,
      revision: 1,
      requestedBy,
      createdAtIso: now,
      expiresAtIso,
      updatedAtIso: now,
      state: 'queued',
      fence: 0,
      claimCount: 0,
      claim: null,
      deferredUntilIso: null,
      reason: null,
      linked: null,
    });
    if (!opened.success) {
      return opened;
    }
    const idError = newRequestIdTextError(opened.value.record);
    return idError === null ? opened : invalid(idError);
  }

  /** Fresh plain record; nested objects are fresh copies. */
  toRecord(): OrchestratorRequestRecord {
    return {
      requestId: this.record.requestId,
      revision: this.record.revision,
      kind: this.record.kind,
      projectId: this.record.projectId,
      target: { ...this.record.target },
      requestedBy: { ...this.record.requestedBy },
      createdAtIso: this.record.createdAtIso,
      expiresAtIso: this.record.expiresAtIso,
      updatedAtIso: this.record.updatedAtIso,
      state: this.record.state,
      fence: this.record.fence,
      claimCount: this.record.claimCount,
      claim: this.record.claim === null ? null : { ...this.record.claim },
      deferredUntilIso: this.record.deferredUntilIso,
      reason: this.record.reason === null ? null : { ...this.record.reason },
      linked: this.record.linked === null ? null : { ...this.record.linked },
    };
  }

  getId(): string {
    return this.record.requestId;
  }

  getKind(): OrchestratorRequestKind {
    return this.record.kind;
  }

  getState(): OrchestratorRequestState {
    return this.record.state;
  }

  getRevision(): number {
    return this.record.revision;
  }

  getFence(): number {
    return this.record.fence;
  }

  isTerminal(): boolean {
    return (ORCHESTRATOR_REQUEST_TERMINAL_STATES as readonly string[]).includes(this.record.state);
  }

  /**
   * Claim a queued request, or a deferred one past its deferral, for an
   * orchestrator. Every claim is issued a fence one higher than the last.
   * Revision is checked first, then expiry, then the deferral.
   */
  claim(
    claimant: unknown,
    nowIso: string,
    leaseSeconds: number = ORCHESTRATOR_REQUEST_CLAIM_LEASE_SECONDS,
  ): OrchestratorRequestResult {
    try {
      return this.claimUnchecked(claimant, nowIso, leaseSeconds);
    } catch {
      return unreadableInputResult();
    }
  }

  private claimUnchecked(
    claimant: unknown,
    nowIso: string,
    leaseSeconds: number,
  ): OrchestratorRequestResult {
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return invalid('OrchestratorRequest now must be a valid timestamp');
    }
    const claimantSnapshot = readPlainObject(claimant, ['orchestratorId', 'expectedRevision']);
    if (claimantSnapshot === null) {
      return invalid('OrchestratorRequest claimant must be { orchestratorId, expectedRevision }');
    }
    if (claimantSnapshot.expectedRevision !== this.record.revision) {
      return refusal('OrchestratorRequest revision does not match the record', 'revision');
    }
    const state = this.record.state;
    if (state !== 'queued' && state !== 'deferred') {
      return refusal('OrchestratorRequest cannot claim from its current state', 'state');
    }
    const nowMs = Date.parse(nowIso);
    if (nowMs >= Date.parse(this.record.expiresAtIso)) {
      return refusal('OrchestratorRequest has expired unclaimed', 'expired');
    }
    if (state === 'deferred' && nowMs < Date.parse(this.record.deferredUntilIso as string)) {
      return refusal('OrchestratorRequest is deferred until later', 'state');
    }
    const idError = idFieldError('claim', claimantSnapshot.orchestratorId);
    if (idError !== null) {
      return invalid(idError);
    }
    // Only a new claim: the holder of a stored one is matched by equality and can still finish.
    if (CONTROL_CHARACTER.test(claimantSnapshot.orchestratorId as string)) {
      return invalid('OrchestratorRequest claim must not contain control characters');
    }
    if (
      !Number.isInteger(leaseSeconds) ||
      leaseSeconds < 1 ||
      leaseSeconds > ORCHESTRATOR_REQUEST_MAX_CLAIM_LEASE_SECONDS
    ) {
      return invalid('OrchestratorRequest claim lease must be 1 to 300 seconds');
    }
    const fence = this.record.fence + 1;
    const leaseUntilIso = new Date(nowMs + leaseSeconds * 1000).toISOString();
    return this.recreate(nowIso, {
      state: 'claimed',
      fence,
      claim: {
        orchestratorId: claimantSnapshot.orchestratorId as string,
        fence,
        leaseUntilIso,
      },
      reason: null,
      deferredUntilIso: null,
    });
  }

  /**
   * Renew the claim lease. The holder check (revision, state, id, fence,
   * lease) runs first; the state and claim are unchanged.
   */
  renewClaim(
    holder: unknown,
    nowIso: string,
    leaseSeconds: number = ORCHESTRATOR_REQUEST_CLAIM_LEASE_SECONDS,
  ): OrchestratorRequestResult {
    try {
      return this.renewClaimUnchecked(holder, nowIso, leaseSeconds);
    } catch {
      return unreadableInputResult();
    }
  }

  private renewClaimUnchecked(
    holder: unknown,
    nowIso: string,
    leaseSeconds: number,
  ): OrchestratorRequestResult {
    const holderCheck = this.holderError('renew', ['claimed', 'cancel-requested'], holder, nowIso);
    if (holderCheck !== null) {
      return refusal(holderCheck.message, holderCheck.code);
    }
    if (
      !Number.isInteger(leaseSeconds) ||
      leaseSeconds < 1 ||
      leaseSeconds > ORCHESTRATOR_REQUEST_MAX_CLAIM_LEASE_SECONDS
    ) {
      return invalid('OrchestratorRequest claim lease must be 1 to 300 seconds');
    }
    const claim = this.record.claim;
    if (claim === null) {
      return refusal('OrchestratorRequest caller does not hold the current claim', 'holder');
    }
    const leaseUntilIso = new Date(Date.parse(nowIso) + leaseSeconds * 1000).toISOString();
    return this.recreate(nowIso, { claim: { ...claim, leaseUntilIso } });
  }

  /**
   * Mark the request dispatched with a link to the journal record. The link
   * is validated by rule o; the claim is kept.
   */
  complete(holder: unknown, linked: unknown, nowIso: string): OrchestratorRequestResult {
    try {
      return this.completeUnchecked(holder, linked, nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private completeUnchecked(
    holder: unknown,
    linked: unknown,
    nowIso: string,
  ): OrchestratorRequestResult {
    const holderCheck = this.holderError('complete', ['claimed', 'cancel-requested'], holder, nowIso);
    if (holderCheck !== null) {
      return refusal(holderCheck.message, holderCheck.code);
    }
    const linkKey = ORCHESTRATOR_REQUEST_LINK_KEY[this.record.kind];
    const linkedSnapshot = readPlainObject(linked, [linkKey, 'journalKey']);
    if (linkedSnapshot === null) {
      return invalid(`OrchestratorRequest linked must be null or { ${linkKey}, journalKey: request/<requestId> }`);
    }
    const linkedError = completeLinkedSnapshotError(this.record.kind, this.record.requestId, linkedSnapshot);
    if (linkedError !== null) {
      return invalid(linkedError);
    }
    // Not in applyRecordedResult: a link id the journal already holds must stay recoverable.
    if (CONTROL_CHARACTER.test(linkedSnapshot[linkKey] as string)) {
      return invalid('OrchestratorRequest linked must not contain control characters');
    }
    return this.recreate(nowIso, { state: 'dispatched', linked: linkedSnapshot });
  }

  /**
   * Refuse the request with a typed reason; the claim is kept.
   */
  refuse(holder: unknown, reason: unknown, nowIso: string): OrchestratorRequestResult {
    try {
      return this.refuseUnchecked(holder, reason, nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private refuseUnchecked(
    holder: unknown,
    reason: unknown,
    nowIso: string,
  ): OrchestratorRequestResult {
    const holderCheck = this.holderError('refuse', ['claimed', 'cancel-requested'], holder, nowIso);
    if (holderCheck !== null) {
      return refusal(holderCheck.message, holderCheck.code);
    }
    const reasonSnapshot = readPlainObject(reason, ['reasonKind', 'detail']);
    if (reasonSnapshot === null) {
      return invalid('OrchestratorRequest reason must be null or { reasonKind, detail }');
    }
    const reasonError = reasonSnapshotError(reasonSnapshot);
    if (reasonError !== null) {
      return invalid(reasonError);
    }
    return this.recreate(nowIso, { state: 'refused', reason: reasonSnapshot });
  }

  /**
   * Apply a journal-recorded final result (completed or refused). Used during
   * reconcile when recovering a recorded result even after the claim's lease
   * expired or the claim was swept to queued or stalled. Checks the journal
   * entry's requestId, fence, and digest instead of checking the claim.
   */
  applyRecordedResult(
    result: unknown,
    journalEntry: unknown,
    nowIso: string = new Date().toISOString(),
  ): OrchestratorRequestResult {
    try {
      return this.applyRecordedResultUnchecked(result, journalEntry, nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private applyRecordedResultUnchecked(
    result: unknown,
    journalEntry: unknown,
    nowIso: string,
  ): OrchestratorRequestResult {
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return invalid('OrchestratorRequest now must be a valid timestamp');
    }
    const allowedStates: readonly OrchestratorRequestState[] = [
      'claimed',
      'cancel-requested',
      'queued',
      'stalled',
      'deferred',
    ];
    if (!allowedStates.includes(this.record.state)) {
      return refusal('OrchestratorRequest cannot apply recorded result from its current state', 'state');
    }
    const journalEntryError = recordedJournalEntryError(journalEntry, this.record.requestId, this.record.fence);
    if (journalEntryError !== null) {
      return journalEntryError;
    }
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      return invalid('OrchestratorRequest recorded result must be an object');
    }
    const resultObj = result as Record<string, unknown>;
    const outcome = resultObj.outcome;
    if (outcome === 'completed') {
      return this.applyCompletedOutcome(resultObj, nowIso);
    }
    if (outcome === 'refused') {
      return this.applyRefusedOutcome(resultObj, nowIso);
    }
    return invalid('OrchestratorRequest recorded outcome must be completed or refused');
  }

  /** Body of the `completed` outcome branch of applyRecordedResultUnchecked. */
  private applyCompletedOutcome(resultObj: Record<string, unknown>, nowIso: string): OrchestratorRequestResult {
    const linkKey = ORCHESTRATOR_REQUEST_LINK_KEY[this.record.kind];
    let linkedSnapshot: Record<string, unknown> | null = null;
    if (resultObj.linked !== undefined) {
      linkedSnapshot = readPlainObject(resultObj.linked, [linkKey, 'journalKey']);
    } else if (typeof resultObj.linkedId === 'string') {
      linkedSnapshot = {
        [linkKey]: resultObj.linkedId,
        journalKey: `request/${this.record.requestId}`,
      };
    }
    if (linkedSnapshot === null) {
      return invalid(`OrchestratorRequest linked must be null or { ${linkKey}, journalKey: request/<requestId> }`);
    }
    const linkedError = completeLinkedSnapshotError(this.record.kind, this.record.requestId, linkedSnapshot);
    if (linkedError !== null) {
      return invalid(linkedError);
    }
    return this.recreate(nowIso, { state: 'dispatched', linked: linkedSnapshot });
  }

  /** Body of the `refused` outcome branch of applyRecordedResultUnchecked. */
  private applyRefusedOutcome(resultObj: Record<string, unknown>, nowIso: string): OrchestratorRequestResult {
    let reasonSnapshot: Record<string, unknown> | null = null;
    if (resultObj.reason !== undefined) {
      reasonSnapshot = readPlainObject(resultObj.reason, ['reasonKind', 'detail']);
    } else if (typeof resultObj.reasonKind === 'string') {
      reasonSnapshot = {
        reasonKind: resultObj.reasonKind,
        detail: typeof resultObj.detail === 'string' ? resultObj.detail : null,
      };
    }
    if (reasonSnapshot === null) {
      return invalid('OrchestratorRequest reason must be null or { reasonKind, detail }');
    }
    const reasonError = reasonSnapshotError(reasonSnapshot);
    if (reasonError !== null) {
      return invalid(reasonError);
    }
    return this.recreate(nowIso, { state: 'refused', reason: reasonSnapshot });
  }

  /**
   * Defer a claimed request until a time after now and no later than its
   * expiry; the claim is dropped.
   */
  defer(holder: unknown, untilIso: unknown, reason: unknown, nowIso: string): OrchestratorRequestResult {
    try {
      return this.deferUnchecked(holder, untilIso, reason, nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private deferUnchecked(
    holder: unknown,
    untilIso: unknown,
    reason: unknown,
    nowIso: string,
  ): OrchestratorRequestResult {
    const holderCheck = this.holderError('defer', ['claimed'], holder, nowIso);
    if (holderCheck !== null) {
      return refusal(holderCheck.message, holderCheck.code);
    }
    const nowMs = Date.parse(nowIso);
    const untilMs = typeof untilIso === 'string' ? Date.parse(untilIso) : Number.NaN;
    if (Number.isNaN(untilMs) || untilMs <= nowMs || untilMs > Date.parse(this.record.expiresAtIso)) {
      return invalid('OrchestratorRequest defer must end after now and no later than its expiry');
    }
    const reasonSnapshot = readPlainObject(reason, ['reasonKind', 'detail']);
    if (reasonSnapshot === null) {
      return invalid('OrchestratorRequest reason must be null or { reasonKind, detail }');
    }
    const reasonError = reasonSnapshotError(reasonSnapshot);
    if (reasonError !== null) {
      return invalid(reasonError);
    }
    return this.recreate(nowIso, {
      state: 'deferred',
      claim: null,
      deferredUntilIso: new Date(untilMs).toISOString(),
      reason: reasonSnapshot,
    });
  }

  /**
   * The holder confirms the owner's requested cancel. Only a cancel-requested
   * request can be confirmed; the claim is dropped.
   */
  confirmCancel(holder: unknown, nowIso: string): OrchestratorRequestResult {
    try {
      return this.confirmCancelUnchecked(holder, nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private confirmCancelUnchecked(holder: unknown, nowIso: string): OrchestratorRequestResult {
    const holderCheck = this.holderError('confirm cancel', ['cancel-requested'], holder, nowIso);
    if (holderCheck !== null) {
      return refusal(holderCheck.message, holderCheck.code);
    }
    return this.recreate(nowIso, { state: 'cancelled', claim: null });
  }

  /**
   * The owner cancels. Queued and deferred requests cancel outright; a
   * claimed request becomes cancel-requested and waits for the holder's
   * confirmation; an already cancel-requested request returns itself.
   */
  requestCancel(expectedRevision: unknown, nowIso: string): OrchestratorRequestResult {
    try {
      return this.requestCancelUnchecked(expectedRevision, nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private requestCancelUnchecked(expectedRevision: unknown, nowIso: string): OrchestratorRequestResult {
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return invalid('OrchestratorRequest now must be a valid timestamp');
    }
    if (expectedRevision !== this.record.revision) {
      return refusal('OrchestratorRequest revision does not match the record', 'revision');
    }
    if ((ORCHESTRATOR_REQUEST_TERMINAL_STATES as readonly string[]).includes(this.record.state)) {
      return refusal('OrchestratorRequest cannot cancel from its current state', 'state');
    }
    if (this.record.state === 'cancel-requested') {
      return { success: true, value: this };
    }
    if (this.record.state === 'claimed') {
      return this.recreate(nowIso, { state: 'cancel-requested' });
    }
    return this.recreate(nowIso, { state: 'cancelled', claim: null, reason: null, deferredUntilIso: null });
  }

  /**
   * Sweep a claimed request whose lease lapsed: claimCount rises, a second
   * lost claim stalls the request, and a lapsed cancel-requested request is
   * cancelled.
   */
  expireLapsedClaim(nowIso: string): OrchestratorRequestResult {
    try {
      return this.expireLapsedClaimUnchecked(nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private expireLapsedClaimUnchecked(nowIso: string): OrchestratorRequestResult {
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return invalid('OrchestratorRequest now must be a valid timestamp');
    }
    const state = this.record.state;
    const claim = this.record.claim;
    if (state === 'claimed' || state === 'cancel-requested') {
      if (claim !== null && Date.parse(nowIso) >= Date.parse(claim.leaseUntilIso)) {
        if (state === 'cancel-requested') {
          return this.recreate(nowIso, { state: 'cancelled', claim: null });
        }
        const claimCount = this.record.claimCount + 1;
        if (claimCount === ORCHESTRATOR_REQUEST_MAX_LOST_CLAIMS) {
          return this.recreate(nowIso, { state: 'stalled', claim: null, claimCount });
        }
        return this.recreate(nowIso, { state: 'queued', claim: null, claimCount });
      }
    }
    return refusal('OrchestratorRequest has no lapsed claim', 'state');
  }

  /**
   * Sweep an unclaimed queued or deferred request past its expiry.
   */
  expireUnclaimed(nowIso: string): OrchestratorRequestResult {
    try {
      return this.expireUnclaimedUnchecked(nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private expireUnclaimedUnchecked(nowIso: string): OrchestratorRequestResult {
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return invalid('OrchestratorRequest now must be a valid timestamp');
    }
    const state = this.record.state;
    if (
      (state === 'queued' || state === 'deferred') &&
      Date.parse(nowIso) >= Date.parse(this.record.expiresAtIso)
    ) {
      return this.recreate(nowIso, { state: 'expired', reason: null, deferredUntilIso: null });
    }
    return refusal('OrchestratorRequest is not an unclaimed request past its expiry', 'state');
  }

  /**
   * The five fence checks, in order: now valid, holder shape, revision,
   * state, holder id and fence, lease. Returns a fixed failure or null.
   */
  private holderError(
    verb: string,
    allowedStates: readonly OrchestratorRequestState[],
    holder: unknown,
    nowIso: unknown,
  ): { message: string; code: OrchestratorRequestRefusalCode } | null {
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return { message: 'OrchestratorRequest now must be a valid timestamp', code: 'invalid' };
    }
    const holderSnapshot = readPlainObject(holder, ['orchestratorId', 'fence', 'expectedRevision']);
    if (holderSnapshot === null) {
      return { message: 'OrchestratorRequest holder must be { orchestratorId, fence, expectedRevision }', code: 'invalid' };
    }
    if (holderSnapshot.expectedRevision !== this.record.revision) {
      return { message: 'OrchestratorRequest revision does not match the record', code: 'revision' };
    }
    if (!allowedStates.includes(this.record.state)) {
      return { message: `OrchestratorRequest cannot ${verb} from its current state`, code: 'state' };
    }
    const claim = this.record.claim;
    if (
      claim === null ||
      claim.orchestratorId !== holderSnapshot.orchestratorId ||
      claim.fence !== holderSnapshot.fence
    ) {
      return { message: 'OrchestratorRequest caller does not hold the current claim', code: 'holder' };
    }
    if (Date.parse(nowIso) >= Date.parse(claim.leaseUntilIso)) {
      return { message: 'OrchestratorRequest claim lease has expired', code: 'lease' };
    }
    return null;
  }

  /** Re-validate a changed record with revision bumped and updatedAt set to now. */
  private recreate(nowIso: string, changes: Record<string, unknown>): OrchestratorRequestResult {
    return OrchestratorRequest.create({
      ...this.toRecord(),
      ...changes,
      revision: this.record.revision + 1,
      updatedAtIso: new Date(Date.parse(nowIso)).toISOString(),
    });
  }
}

function invalid(message: string): OrchestratorRequestResult {
  return { success: false, error: new Error(message), code: 'invalid' };
}

function refusal(message: string, code: OrchestratorRequestRefusalCode): OrchestratorRequestResult {
  return { success: false, error: new Error(message), code };
}

/**
 * The dispatch-link check for `complete` (rule o), with the literal
 * `<requestId>` placeholder in refusal messages so no input value is ever
 * interpolated.
 */
function completeLinkedSnapshotError(
  kind: OrchestratorRequestKind,
  requestId: string,
  snapshot: Record<string, unknown>,
): string | null {
  const linkKey = ORCHESTRATOR_REQUEST_LINK_KEY[kind];
  const shapeMessage = `OrchestratorRequest linked must be null or { ${linkKey}, journalKey: request/<requestId> }`;
  const id = snapshot[linkKey];
  if (typeof id !== 'string' || id.trim().length === 0 || new TextEncoder().encode(id).byteLength > ID_MAX_BYTES) {
    return shapeMessage;
  }
  if (containsSecretShape(id)) {
    return 'OrchestratorRequest linked contains a secret-shaped value and was refused';
  }
  if (snapshot.journalKey !== `request/${requestId}`) {
    return shapeMessage;
  }
  return null;
}

/** True when a queued (or deferral-passed) request is claimable before expiry. */
export function isOrchestratorRequestClaimable(record: OrchestratorRequestRecord, nowIso: unknown): boolean {
  if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
    return false;
  }
  const nowMs = Date.parse(nowIso);
  if (record.state === 'queued') {
    return nowMs < Date.parse(record.expiresAtIso);
  }
  if (record.state === 'deferred') {
    return (
      record.deferredUntilIso !== null &&
      nowMs >= Date.parse(record.deferredUntilIso) &&
      nowMs < Date.parse(record.expiresAtIso)
    );
  }
  return false;
}

/**
 * Fixed failure result for any unexpected exception while reading hostile
 * input. The exception's own message is never echoed.
 */
function unreadableInputResult(): OrchestratorRequestResult {
  return { success: false, error: new Error('OrchestratorRequest input could not be read'), code: 'invalid' };
}

/**
 * The `target` `open` hands to `create`: the payload's target, snapshotted
 * once the way `readPlainObject` does so the original object is never read
 * again. An unknown kind has no single id key to snapshot with; its target
 * travels on untouched and `create` refuses the kind without ever reading it.
 */
function snapshotOpenTarget(payloadSnapshot: Record<string, unknown>): unknown {
  const kind = payloadSnapshot.kind as OrchestratorRequestKind;
  if (!ORCHESTRATOR_REQUEST_KINDS.includes(kind)) {
    return payloadSnapshot.target;
  }
  return readPlainObject(payloadSnapshot.target, [ORCHESTRATOR_REQUEST_TARGET_KEY[kind]]);
}

function idFieldError(field: string, value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    new TextEncoder().encode(value).byteLength > ID_MAX_BYTES
  ) {
    return `OrchestratorRequest ${field} must be a non-empty id of at most 256 bytes`;
  }
  if (containsSecretShape(value)) {
    return `OrchestratorRequest ${field} contains a secret-shaped value and was refused`;
  }
  return null;
}

/**
 * The text rule for the ids a new request names. It belongs to `open` and not
 * to `create`: `create` also reads stored records, and one written before this
 * rule must stay readable.
 */
function newRequestIdTextError(record: OrchestratorRequestRecord): string | null {
  if (CONTROL_CHARACTER.test(record.projectId)) {
    return 'OrchestratorRequest projectId must not contain control characters';
  }
  if (Object.values(record.target).some((id) => CONTROL_CHARACTER.test(id))) {
    return 'OrchestratorRequest target must not contain control characters';
  }
  return null;
}

function timestampFieldError(field: string, value: unknown, nullOk: boolean): string | null {
  if (nullOk && value === null) {
    return null;
  }
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    return nullOk
      ? `OrchestratorRequest ${field} must be null or a valid timestamp`
      : `OrchestratorRequest ${field} must be a valid timestamp`;
  }
  return null;
}

/** The one target id, checked against its snapshot — never the original object. */
function targetSnapshotError(kind: OrchestratorRequestKind, snapshot: Record<string, unknown>): string | null {
  const id = snapshot[ORCHESTRATOR_REQUEST_TARGET_KEY[kind]];
  if (typeof id !== 'string' || id.trim().length === 0 || new TextEncoder().encode(id).byteLength > ID_MAX_BYTES) {
    return 'OrchestratorRequest target must hold exactly the one id its kind names';
  }
  if (containsSecretShape(id)) {
    return 'OrchestratorRequest target contains a secret-shaped value and was refused';
  }
  return null;
}

/** The requesting web session, checked against its snapshot — never the original. */
function requestedBySnapshotError(snapshot: Record<string, unknown>): string | null {
  if (snapshot.via !== 'web') {
    return 'OrchestratorRequest requestedBy must be { via: web, sessionId }';
  }
  const sessionId = snapshot.sessionId;
  if (
    typeof sessionId !== 'string' ||
    sessionId.trim().length === 0 ||
    new TextEncoder().encode(sessionId).byteLength > ID_MAX_BYTES
  ) {
    return 'OrchestratorRequest requestedBy must be { via: web, sessionId }';
  }
  if (containsSecretShape(sessionId)) {
    return 'OrchestratorRequest requestedBy contains a secret-shaped value and was refused';
  }
  return null;
}

function timesOrderError(input: Record<string, unknown>): string | null {
  const createdAt = Date.parse(input.createdAtIso as string);
  const updatedAt = Date.parse(input.updatedAtIso as string);
  const expiresAt = Date.parse(input.expiresAtIso as string);
  if (createdAt > updatedAt || createdAt >= expiresAt) {
    return 'OrchestratorRequest times must satisfy createdAt <= updatedAt and createdAt < expiresAt';
  }
  if (expiresAt - createdAt > ORCHESTRATOR_REQUEST_TTL_SECONDS * 1000) {
    return 'OrchestratorRequest expiry exceeds 1800 seconds past creation';
  }
  return null;
}

function fenceAndClaimCountError(input: Record<string, unknown>): string | null {
  if (!Number.isSafeInteger(input.fence) || (input.fence as number) < 0) {
    return 'OrchestratorRequest fence must be a non-negative integer';
  }
  const claimCount = input.claimCount as number;
  if (!Number.isSafeInteger(claimCount) || claimCount < 0 || claimCount > ORCHESTRATOR_REQUEST_MAX_LOST_CLAIMS) {
    return 'OrchestratorRequest claimCount must be 0, 1 or 2 and never exceed fence';
  }
  if (claimCount > (input.fence as number)) {
    return 'OrchestratorRequest claimCount must be 0, 1 or 2 and never exceed fence';
  }
  return null;
}

/** The claim lease, checked against its snapshot — never the original object. */
function claimSnapshotError(snapshot: Record<string, unknown>): string | null {
  const orchestratorId = snapshot.orchestratorId;
  if (
    typeof orchestratorId !== 'string' ||
    orchestratorId.trim().length === 0 ||
    new TextEncoder().encode(orchestratorId).byteLength > ID_MAX_BYTES
  ) {
    return 'OrchestratorRequest claim must be null or { orchestratorId, fence, leaseUntilIso }';
  }
  if (containsSecretShape(orchestratorId)) {
    return 'OrchestratorRequest claim contains a secret-shaped value and was refused';
  }
  if (!Number.isSafeInteger(snapshot.fence) || (snapshot.fence as number) < 1) {
    return 'OrchestratorRequest claim must be null or { orchestratorId, fence, leaseUntilIso }';
  }
  if (typeof snapshot.leaseUntilIso !== 'string' || Number.isNaN(Date.parse(snapshot.leaseUntilIso as string))) {
    return 'OrchestratorRequest claim must be null or { orchestratorId, fence, leaseUntilIso }';
  }
  return null;
}

/** The typed reason, checked against its snapshot — never the original object. */
function reasonSnapshotError(snapshot: Record<string, unknown>): string | null {
  if (!ORCHESTRATOR_REQUEST_REASON_KINDS.includes(snapshot.reasonKind as OrchestratorRequestReasonKind)) {
    return 'OrchestratorRequest reason must be null or { reasonKind, detail }';
  }
  if (snapshot.detail === null) {
    return null;
  }
  if (
    typeof snapshot.detail !== 'string' ||
    new TextEncoder().encode(snapshot.detail as string).byteLength > ORCHESTRATOR_REQUEST_DETAIL_MAX_BYTES ||
    NON_PLAIN_TEXT_PATTERN.test(snapshot.detail as string)
  ) {
    return 'OrchestratorRequest reason detail must be at most 1024 bytes of plain text';
  }
  if (containsSecretShape(snapshot.detail as string)) {
    return 'OrchestratorRequest reason detail contains a secret-shaped value and was refused';
  }
  return null;
}

/** The dispatch link, checked against its snapshot — never the original object. */
function linkedSnapshotError(
  kind: OrchestratorRequestKind,
  requestId: string,
  snapshot: Record<string, unknown>,
): string | null {
  const linkKey = ORCHESTRATOR_REQUEST_LINK_KEY[kind];
  const id = snapshot[linkKey];
  if (typeof id !== 'string' || id.trim().length === 0 || new TextEncoder().encode(id).byteLength > ID_MAX_BYTES) {
    return `OrchestratorRequest linked must be null or { ${linkKey}, journalKey: request/${requestId} }`;
  }
  if (containsSecretShape(id)) {
    return 'OrchestratorRequest linked contains a secret-shaped value and was refused';
  }
  if (snapshot.journalKey !== `request/${requestId}`) {
    return `OrchestratorRequest linked must be null or { ${linkKey}, journalKey: request/${requestId} }`;
  }
  return null;
}

/** Field expectations shared by every lifecycle state's shape check. */
interface OrchestratorRequestShapeFields {
  readonly claim: Record<string, unknown> | null;
  readonly reason: Record<string, unknown> | null;
  readonly linked: Record<string, unknown> | null;
  readonly deferredUntilIso: unknown;
  readonly claimCount: number;
  readonly fence: number;
  readonly expiresAtIso: string;
}

/** The lifecycle states' field expectations, checked against the snapshots. */
function stateShapeError(
  input: Record<string, unknown>,
  claim: Record<string, unknown> | null,
  reason: Record<string, unknown> | null,
  linked: Record<string, unknown> | null,
): string | null {
  const fields: OrchestratorRequestShapeFields = {
    claim,
    reason,
    linked,
    deferredUntilIso: input.deferredUntilIso,
    claimCount: input.claimCount as number,
    fence: input.fence as number,
    expiresAtIso: input.expiresAtIso as string,
  };
  const shapePredicates: Partial<Record<OrchestratorRequestState, () => boolean>> = {
    queued: () => isSimpleUnclaimedShape(fields),
    expired: () => isSimpleUnclaimedShape(fields),
    cancelled: () => isSimpleUnclaimedShape(fields),
    claimed: () => isClaimedShape(fields),
    'cancel-requested': () => isClaimedShape(fields),
    deferred: () => isDeferredShape(fields),
    dispatched: () => isDispatchedShape(fields),
    refused: () => isRefusedShape(fields),
    stalled: () => isStalledShape(fields),
  };
  const matchesState = shapePredicates[input.state as OrchestratorRequestState];
  if (matchesState === undefined) {
    // Unreachable from createUnchecked, which validated the state already;
    // kept so an unknown state can never be treated as a shape mismatch.
    return null;
  }
  return matchesState() ? null : 'OrchestratorRequest fields do not match its state';
}

/** A live claim whose fence matches the request's current fence. */
function hasMatchingClaimFence(claim: Record<string, unknown> | null, fence: number): boolean {
  return claim !== null && (claim.fence as number) === fence;
}

/** queued, expired and cancelled: nothing claimed, no reason, no link, no deferral. */
function isSimpleUnclaimedShape(fields: OrchestratorRequestShapeFields): boolean {
  return (
    fields.claim === null &&
    fields.reason === null &&
    fields.linked === null &&
    fields.deferredUntilIso === null &&
    fields.claimCount <= 1
  );
}

/** claimed and cancel-requested: a claim whose fence matches, nothing else set. */
function isClaimedShape(fields: OrchestratorRequestShapeFields): boolean {
  return (
    fields.claim !== null &&
    fields.reason === null &&
    fields.linked === null &&
    fields.deferredUntilIso === null &&
    fields.claimCount <= 1 &&
    hasMatchingClaimFence(fields.claim, fields.fence)
  );
}

/** deferred: no claim, a reason, and a deferral no later than expiry. */
function isDeferredShape(fields: OrchestratorRequestShapeFields): boolean {
  return (
    fields.claim === null &&
    fields.reason !== null &&
    fields.linked === null &&
    fields.deferredUntilIso !== null &&
    fields.claimCount <= 1 &&
    Date.parse(fields.deferredUntilIso as string) <= Date.parse(fields.expiresAtIso)
  );
}

/** dispatched: a link, no reason, no deferral, and at most a matching leftover claim. */
function isDispatchedShape(fields: OrchestratorRequestShapeFields): boolean {
  return (
    fields.reason === null &&
    fields.linked !== null &&
    fields.deferredUntilIso === null &&
    fields.claimCount <= 2 &&
    (fields.claim === null || hasMatchingClaimFence(fields.claim, fields.fence))
  );
}

/** refused: a reason, no link, no deferral, and at most a matching leftover claim. */
function isRefusedShape(fields: OrchestratorRequestShapeFields): boolean {
  return (
    fields.reason !== null &&
    fields.linked === null &&
    fields.deferredUntilIso === null &&
    fields.claimCount <= 2 &&
    (fields.claim === null || hasMatchingClaimFence(fields.claim, fields.fence))
  );
}

/** stalled: twice swept, nothing claimed, no reason, no link, no deferral. */
function isStalledShape(fields: OrchestratorRequestShapeFields): boolean {
  return (
    fields.claim === null &&
    fields.reason === null &&
    fields.linked === null &&
    fields.deferredUntilIso === null &&
    fields.claimCount === 2
  );
}

function buildTargetRecord(kind: OrchestratorRequestKind, snapshot: Record<string, unknown>): OrchestratorRequestTargetRecord {
  if (ORCHESTRATOR_REQUEST_TARGET_KEY[kind] === 'attemptId') {
    return Object.freeze({ attemptId: snapshot.attemptId as string });
  }
  if (ORCHESTRATOR_REQUEST_TARGET_KEY[kind] === 'workOrderId') {
    return Object.freeze({ workOrderId: snapshot.workOrderId as string });
  }
  return Object.freeze({ runId: snapshot.runId as string });
}

function buildLinkedRecord(kind: OrchestratorRequestKind, snapshot: Record<string, unknown>): OrchestratorRequestLinkRecord {
  const journalKey = snapshot.journalKey as string;
  if (ORCHESTRATOR_REQUEST_LINK_KEY[kind] === 'attemptId') {
    return Object.freeze({ attemptId: snapshot.attemptId as string, journalKey });
  }
  return Object.freeze({ runId: snapshot.runId as string, journalKey });
}

/** The record-input gate of create: shape, prototype and allowed keys. */
function readRecordInput(
  input: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, message: 'OrchestratorRequest requires a record' };
  }
  const inputPrototype = Object.getPrototypeOf(input);
  if (inputPrototype !== Object.prototype && inputPrototype !== null) {
    return { ok: false, message: 'OrchestratorRequest requires a record' };
  }
  const recordInput = readPlainObject(input, RECORD_KEYS);
  if (recordInput === null) {
    return { ok: false, message: 'OrchestratorRequest has an unknown key' };
  }
  return { ok: true, value: recordInput };
}

/** requestId, revision, kind and projectId, in create's validation order. */
function coreRecordFieldsError(recordInput: Record<string, unknown>): string | null {
  if (typeof recordInput.requestId !== 'string' || !ORCHESTRATOR_REQUEST_ID_PATTERN.test(recordInput.requestId)) {
    return 'OrchestratorRequest requestId must be a ULID';
  }
  if (!Number.isSafeInteger(recordInput.revision) || (recordInput.revision as number) < 1) {
    return 'OrchestratorRequest revision must be a positive integer';
  }
  if (!ORCHESTRATOR_REQUEST_KINDS.includes(recordInput.kind as OrchestratorRequestKind)) {
    return 'OrchestratorRequest kind is not one of dispatch-attempt, start-lane-run, prepare-fix, request-review, resume-run';
  }
  return idFieldError('projectId', recordInput.projectId);
}

/** The four timestamp fields and their ordering, in create's validation order. */
function timestampsError(recordInput: Record<string, unknown>): string | null {
  const createdAtError = timestampFieldError('createdAtIso', recordInput.createdAtIso, false);
  if (createdAtError !== null) {
    return createdAtError;
  }
  const expiresAtError = timestampFieldError('expiresAtIso', recordInput.expiresAtIso, false);
  if (expiresAtError !== null) {
    return expiresAtError;
  }
  const updatedAtError = timestampFieldError('updatedAtIso', recordInput.updatedAtIso, false);
  if (updatedAtError !== null) {
    return updatedAtError;
  }
  const deferredError = timestampFieldError('deferredUntilIso', recordInput.deferredUntilIso, true);
  if (deferredError !== null) {
    return deferredError;
  }
  return timesOrderError(recordInput);
}

/** Snapshot and validate an optional claim; null input yields a null snapshot. */
function readOptionalClaim(raw: unknown): { snapshot: Record<string, unknown> | null; error: string | null } {
  if (raw === null) {
    return { snapshot: null, error: null };
  }
  const snapshot = readPlainObject(raw, ['orchestratorId', 'fence', 'leaseUntilIso']);
  if (snapshot === null) {
    return { snapshot: null, error: 'OrchestratorRequest claim must be null or { orchestratorId, fence, leaseUntilIso }' };
  }
  const error = claimSnapshotError(snapshot);
  if (error !== null) {
    return { snapshot: null, error };
  }
  return { snapshot, error: null };
}

/** Snapshot and validate an optional reason; null input yields a null snapshot. */
function readOptionalReason(raw: unknown): { snapshot: Record<string, unknown> | null; error: string | null } {
  if (raw === null) {
    return { snapshot: null, error: null };
  }
  const snapshot = readPlainObject(raw, ['reasonKind', 'detail']);
  if (snapshot === null) {
    return { snapshot: null, error: 'OrchestratorRequest reason must be null or { reasonKind, detail }' };
  }
  const error = reasonSnapshotError(snapshot);
  if (error !== null) {
    return { snapshot: null, error };
  }
  return { snapshot, error: null };
}

/** Snapshot and validate an optional link for the kind; null input yields null. */
function readOptionalLinked(
  raw: unknown,
  kind: OrchestratorRequestKind,
  requestId: string,
): { snapshot: Record<string, unknown> | null; error: string | null } {
  if (raw === null) {
    return { snapshot: null, error: null };
  }
  const linkKey = ORCHESTRATOR_REQUEST_LINK_KEY[kind];
  const snapshot = readPlainObject(raw, [linkKey, 'journalKey']);
  if (snapshot === null) {
    return {
      snapshot: null,
      error: `OrchestratorRequest linked must be null or { ${linkKey}, journalKey: request/${requestId} }`,
    };
  }
  const error = linkedSnapshotError(kind, requestId, snapshot);
  if (error !== null) {
    return { snapshot: null, error };
  }
  return { snapshot, error: null };
}

/**
 * Build the frozen stored record from the already validated snapshots; the
 * nested ternaries keep each optional field either null or a frozen snapshot.
 */
function buildFrozenRequestRecord(
  recordInput: Record<string, unknown>,
  kind: OrchestratorRequestKind,
  target: Record<string, unknown>,
  requestedBy: Record<string, unknown>,
  state: OrchestratorRequestState,
  claim: Record<string, unknown> | null,
  reason: Record<string, unknown> | null,
  linked: Record<string, unknown> | null,
): OrchestratorRequestRecord {
  return {
    requestId: recordInput.requestId as string,
    revision: recordInput.revision as number,
    kind,
    projectId: recordInput.projectId as string,
    target: buildTargetRecord(kind, target),
    requestedBy: Object.freeze({
      via: requestedBy.via as OrchestratorRequestVia,
      sessionId: requestedBy.sessionId as string,
    }),
    createdAtIso: new Date(recordInput.createdAtIso as string).toISOString(),
    expiresAtIso: new Date(recordInput.expiresAtIso as string).toISOString(),
    updatedAtIso: new Date(recordInput.updatedAtIso as string).toISOString(),
    state,
    fence: recordInput.fence as number,
    claimCount: recordInput.claimCount as number,
    claim:
      claim === null
        ? null
        : Object.freeze({
            orchestratorId: claim.orchestratorId as string,
            fence: claim.fence as number,
            leaseUntilIso: new Date(claim.leaseUntilIso as string).toISOString(),
          }),
    deferredUntilIso:
      recordInput.deferredUntilIso === null
        ? null
        : new Date(recordInput.deferredUntilIso as string).toISOString(),
    reason:
      reason === null
        ? null
        : Object.freeze({
            reasonKind: reason.reasonKind as OrchestratorRequestReasonKind,
            detail: reason.detail as string | null,
          }),
    linked: linked === null ? null : buildLinkedRecord(kind, linked),
  };
}

/** The journal-entry shape, requestId, fence and digest checks, in order. */
function recordedJournalEntryError(
  journalEntry: unknown,
  requestId: string,
  fence: number,
): OrchestratorRequestResult | null {
  if (typeof journalEntry !== 'object' || journalEntry === null || Array.isArray(journalEntry)) {
    return invalid('OrchestratorRequest journal entry must be { requestId, fence, digest }');
  }
  const entryObj = journalEntry as Record<string, unknown>;
  if (typeof entryObj.requestId !== 'string' || entryObj.requestId !== requestId) {
    return refusal('OrchestratorRequest caller does not hold the current claim', 'holder');
  }
  if (typeof entryObj.fence !== 'number' || !Number.isInteger(entryObj.fence) || entryObj.fence !== fence) {
    return refusal('OrchestratorRequest caller does not hold the current claim', 'holder');
  }
  if (typeof entryObj.digest !== 'string' || !/^[0-9a-f]{64}$/.test(entryObj.digest)) {
    return invalid('OrchestratorRequest journal entry digest must be 64 lowercase hex characters');
  }
  return null;
}
