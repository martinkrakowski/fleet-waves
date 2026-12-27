/**
 * ReconcileOrchestratorRequestUseCase implements ReconcileOrchestratorRequestPort.
 * It reconciles one stored orchestrator request against the K1b journal key
 * `request/<requestId>` for exactly four kinds — `start-lane-run`,
 * `prepare-fix`, `request-review`, `resume-run` — in three closed actions:
 * `claim` (gate the kind, session and dispatcher host, then claim), `record-intent`
 * (append the full request digest before any caller would act), and `record-result`
 * (append the result after). The use case never starts a run, prepares a fix,
 * requests a review or resumes a run; it only claims and journals. Every other
 * stored kind, including `dispatch-attempt`, is refused `policy` and writes
 * nothing. The clock, the digest function and the entry-id mint are injected; a
 * request body never supplies "now". Results carry fixed codes only, never
 * paths, hosts, journal detail or error messages.
 */

import { containsSecretShape, type IsProxy } from '@fleet/shared';

import { CONTROL_CHARACTER } from '../../domain/entities/CoordinationRequest.js';
import {
  OrchestratorRequest,
  ORCHESTRATOR_REQUEST_CLAIM_LEASE_SECONDS,
  ORCHESTRATOR_REQUEST_ID_PATTERN,
  isOrchestratorRequestClaimable,
} from '../../domain/entities/OrchestratorRequest.js';
import type {
  OrchestratorRequestRefusalCode,
  OrchestratorRequestResult,
} from '../../domain/entities/OrchestratorRequest.js';
import {
  ORCHESTRATOR_REQUEST_LINK_KEY,
  ORCHESTRATOR_REQUEST_REASON_KINDS,
} from '../../domain/orchestrator-request-records.js';
import type { OrchestratorRequestRecord } from '../../domain/orchestrator-request-records.js';
import type { OrchestratorRequestKind } from '../../domain/orchestrator-session-records.js';
import { readPlainObject } from '../../domain/record-input.js';
import type { ProjectProfileRecord } from '../../domain/coordination-records.js';
import type { OrchestratorRequestRepositoryPort } from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import type {
  OrchestratorSessionRepositoryPort,
  StoredOrchestratorSession,
} from '../ports/out/OrchestratorSessionRepositoryPort.out-port.js';
import type { ProjectProfileRepositoryPort } from '../ports/out/ProjectProfileRepositoryPort.out-port.js';
import type {
  OrchestratorRequestJournalEntry,
  OrchestratorRequestJournalPort,
} from '../ports/out/OrchestratorRequestJournalPort.out-port.js';
import type {
  ReconcileOrchestratorRequestPort,
  ReconcileOrchestratorRequestResult,
} from '../ports/in/ReconcileOrchestratorRequestPort.in-port.js';
import type { OwnerNotificationPort } from '../ports/in/OwnerNotificationPort.in-port.js';
import type { RecordAttentionItemPort } from '../ports/in/RecordAttentionItemPort.in-port.js';
import { emitSavedRequestTransitionNotices } from './orchestrator-request-notices.js';

export interface ReconcileOrchestratorRequestDependencies {
  readonly requestRepo: OrchestratorRequestRepositoryPort;
  readonly sessionRepo: OrchestratorSessionRepositoryPort;
  readonly profileRepo: ProjectProfileRepositoryPort;
  readonly journal: OrchestratorRequestJournalPort;
  readonly clock: { readonly nowIso: () => string };
  readonly hashDigest: (canonical: string) => string;
  readonly mintEntryId: () => string;
  /** Optional owner notification on a saved transition; its failure is never reconciliation's. */
  readonly ownerNotification?: Pick<OwnerNotificationPort, 'notifyOwner'>;
  /** The proxy detector the notice emitter reads saved records through; without it no notice is sent. */
  readonly isProxy?: IsProxy;
  /** Optional AM3b attention-item recording on a saved `stalled` transition; likewise best-effort. */
  readonly recordAttentionItem?: Pick<RecordAttentionItemPort, 'recordAttentionItem'>;
}

/** The four kinds this use case enables (plan §3.6, O2c). */
const ENABLED_KINDS: readonly OrchestratorRequestKind[] = [
  'start-lane-run',
  'prepare-fix',
  'request-review',
  'resume-run',
];

const CLAIM_BODY_KEYS = ['requestId', 'orchestratorId', 'expectedRevision'] as const;
const INTENT_BODY_KEYS = [...CLAIM_BODY_KEYS, 'fence'] as const;
const RESULT_BODY_KEYS = [
  ...INTENT_BODY_KEYS,
  'outcome',
  'reasonCode',
  'reasonKind',
  'linkedId',
] as const;

const SAVE_LOCK_TIMEOUT_MS = 10_000;
const JOURNAL_KEY_PREFIX = 'request/';
const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/;
const RESULT_OUTCOMES = ['completed', 'refused', 'not-started', 'ambiguous'] as const;
const REASON_CODE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const ID_MAX_BYTES = 256;

/**
 * A result that closes the request channel: only `completed` and `refused`
 * move the request. `not-started` and `ambiguous` leave it unmoved, so a
 * later final result is still allowed (fix round 2, item 2).
 */
function isFinalResultEntry(entry: OrchestratorRequestJournalEntry): boolean {
  return entry.kind === 'result' && (entry.outcome === 'completed' || entry.outcome === 'refused');
}

type ReconcileAction = 'claim' | 'record-intent' | 'record-result';

function isValidId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    new TextEncoder().encode(value).byteLength <= ID_MAX_BYTES &&
    !containsSecretShape(value)
  );
}

type ResultOutcome = (typeof RESULT_OUTCOMES)[number];

type RequestLoad =
  | { ok: true; record: OrchestratorRequestRecord }
  | { ok: false; result: ReconcileOrchestratorRequestResult };

type ResultHolder = { orchestratorId: string; expectedRevision: number; fence: number };

type ResultFields = {
  outcome: ResultOutcome;
  reasonCode: string | null;
  reasonKind: string | null;
  linkedId: string | null;
};

function isNonNegativeSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isValidBaseBody(input: Record<string, unknown>): boolean {
  return (
    typeof input.requestId === 'string' &&
    ORCHESTRATOR_REQUEST_ID_PATTERN.test(input.requestId) &&
    isValidId(input.orchestratorId) &&
    isNonNegativeSafeInteger(input.expectedRevision)
  );
}

function isNullOrReasonCode(value: unknown): boolean {
  return value === null || (typeof value === 'string' && REASON_CODE_PATTERN.test(value));
}

function isNullOrReasonKind(value: unknown): boolean {
  return value === null || ORCHESTRATOR_REQUEST_REASON_KINDS.includes(value as never);
}

function isValidLinkedId(outcome: ResultOutcome, linkedId: unknown): boolean {
  return outcome === 'completed' ? isValidId(linkedId) : linkedId === null;
}

function isValidResultBody(input: Record<string, unknown>): boolean {
  if (!RESULT_OUTCOMES.includes(input.outcome as ResultOutcome)) {
    return false;
  }
  const outcome = input.outcome as ResultOutcome;
  if (!isNullOrReasonCode(input.reasonCode) || !isNullOrReasonKind(input.reasonKind)) {
    return false;
  }
  // A refused transition needs its typed reason kind: `refuse` rejects a
  // null reason kind, so accepting one here would append a final result the
  // request can never be moved by (fix round 1, item 1).
  if (outcome === 'refused' && input.reasonKind === null) {
    return false;
  }
  return isValidLinkedId(outcome, input.linkedId);
}

function isIntentEntry(entry: OrchestratorRequestJournalEntry): boolean {
  return entry.kind === 'intent';
}

function hasMatchingIntentDigest(intent: OrchestratorRequestJournalEntry | undefined, digest: string): boolean {
  return (
    intent !== undefined &&
    intent.digest !== null &&
    DIGEST_HEX_PATTERN.test(intent.digest) &&
    intent.digest === digest
  );
}

type LiveClaimRecord = OrchestratorRequestRecord & {
  claim: NonNullable<OrchestratorRequestRecord['claim']>;
};

function hasLiveClaimFor(
  record: OrchestratorRequestRecord,
  orchestratorId: string,
  nowIso: string,
): record is LiveClaimRecord {
  const claim = record.claim;
  return (
    record.state === 'claimed' &&
    claim !== null &&
    claim.orchestratorId === orchestratorId &&
    Date.parse(nowIso) < Date.parse(claim.leaseUntilIso)
  );
}

function needsFinalRecovery(outcome: ResultOutcome, state: OrchestratorRequestRecord['state']): boolean {
  return (
    (outcome === 'completed' || outcome === 'refused') &&
    state !== 'dispatched' &&
    state !== 'refused' &&
    state !== 'stalled'
  );
}

function refused(code: string, requestId: string | null): ReconcileOrchestratorRequestResult {
  return { outcome: 'refused', code, requestId };
}

function unknown(code: string, requestId: string | null): ReconcileOrchestratorRequestResult {
  return { outcome: 'unknown', code, requestId };
}

function invalidRequest(): ReconcileOrchestratorRequestResult {
  return { outcome: 'refused', code: 'invalid-request', requestId: null };
}

export class ReconcileOrchestratorRequestUseCase implements ReconcileOrchestratorRequestPort {
  constructor(private readonly deps?: ReconcileOrchestratorRequestDependencies) {}

  async execute(action: unknown, body: unknown): Promise<ReconcileOrchestratorRequestResult> {
    // Unconfigured is 501 and is checked before any body validation.
    if (!this.deps) {
      throw new Error('Not implemented: ReconcileOrchestratorRequestUseCase');
    }
    // A configured call wraps the whole body: a throw that is not a typed
    // result is `refused` / `invalid-request` and the message is dropped.
    try {
      return await this.executeAction(action, body);
    } catch {
      return invalidRequest();
    }
  }

  private depsRequired(): ReconcileOrchestratorRequestDependencies {
    if (!this.deps) {
      throw new Error('Not implemented: ReconcileOrchestratorRequestUseCase');
    }
    return this.deps;
  }

  private async executeAction(action: unknown, body: unknown): Promise<ReconcileOrchestratorRequestResult> {
    let actionName: ReconcileAction;
    if (action === 'claim') {
      actionName = 'claim';
    } else if (action === 'record-intent') {
      actionName = 'record-intent';
    } else if (action === 'record-result') {
      actionName = 'record-result';
    } else {
      return invalidRequest();
    }
    const keys =
      actionName === 'claim'
        ? CLAIM_BODY_KEYS
        : actionName === 'record-intent'
          ? INTENT_BODY_KEYS
          : RESULT_BODY_KEYS;
    const input = readPlainObject(body, keys);
    if (input === null) {
      return invalidRequest();
    }
    if (!this.validateBody(actionName, input)) {
      return invalidRequest();
    }
    if (actionName === 'claim') {
      return this.executeClaim(input);
    }
    if (actionName === 'record-intent') {
      return this.executeRecordIntent(input);
    }
    return this.executeRecordResult(input);
  }

  private validateBody(action: ReconcileAction, input: Record<string, unknown>): boolean {
    if (!isValidBaseBody(input)) {
      return false;
    }
    if (action === 'claim') {
      return true;
    }
    if (!isPositiveSafeInteger(input.fence)) {
      return false;
    }
    if (action === 'record-intent') {
      return true;
    }
    return isValidResultBody(input);
  }

  private nowIso(): string {
    return this.depsRequired().clock.nowIso();
  }

  /** The canonical closed payload, in this key order only (O2c). */
  private canonicalRequest(record: OrchestratorRequestRecord): string {
    return JSON.stringify({
      requestId: record.requestId,
      kind: record.kind,
      projectId: record.projectId,
      target: record.target,
      requestedBy: { via: record.requestedBy.via, sessionId: record.requestedBy.sessionId },
      createdAtIso: record.createdAtIso,
      expiresAtIso: record.expiresAtIso,
    });
  }

  /** The full SHA-256 hex digest; null when the injected function throws or is not 64 hex. */
  private computeDigest(record: OrchestratorRequestRecord): string | null {
    let digest: unknown;
    try {
      digest = this.depsRequired().hashDigest(this.canonicalRequest(record));
    } catch {
      return null;
    }
    if (typeof digest !== 'string' || !DIGEST_HEX_PATTERN.test(digest)) {
      return null;
    }
    return digest;
  }

  private async loadEnabledRequest(requestId: string): Promise<RequestLoad> {
    const load = await this.depsRequired().requestRepo.get(requestId);
    if (load.outcome === 'missing') {
      return { ok: false, result: refused('not-found', requestId) };
    }
    if (load.outcome !== 'found') {
      return { ok: false, result: unknown('unreadable-request', requestId) };
    }
    if (!ENABLED_KINDS.includes(load.request.kind)) {
      return { ok: false, result: refused('policy', requestId) };
    }
    return { ok: true, record: load.request };
  }

  private async executeClaim(input: Record<string, unknown>): Promise<ReconcileOrchestratorRequestResult> {
    const deps = this.depsRequired();
    const requestId = input.requestId as string;
    const orchestratorId = input.orchestratorId as string;
    const expectedRevision = input.expectedRevision as number;

    const loaded = await this.loadEnabledRequest(requestId);
    if (!loaded.ok) {
      return loaded.result;
    }
    const record = loaded.record;

    const gate = await this.sessionGate(record.kind, orchestratorId, record.projectId, requestId);
    if (!gate.ok) {
      return gate.result;
    }

    const journalRead = await deps.journal.read(JOURNAL_KEY_PREFIX + requestId);
    if (journalRead.outcome === 'unknown') {
      return unknown('unreadable-journal', requestId);
    }
    const entries = journalRead.entries;

    const digest = this.computeDigest(record);
    if (digest === null) {
      return unknown('digest-failed', requestId);
    }

    const finalResult = entries.find(isFinalResultEntry);
    if (finalResult !== undefined) {
      return this.reconcileClaimWithFinalResult(record, entries, finalResult, digest, requestId);
    }
    if (entries.some(isIntentEntry)) {
      return this.reconcileClaimWithIntent(record, orchestratorId, expectedRevision, requestId);
    }
    return this.claimWithoutIntent(record, orchestratorId, expectedRevision, requestId);
  }

  private async reconcileClaimWithFinalResult(
    record: OrchestratorRequestRecord,
    entries: readonly OrchestratorRequestJournalEntry[],
    finalResult: OrchestratorRequestJournalEntry,
    digest: string,
    requestId: string,
  ): Promise<ReconcileOrchestratorRequestResult> {
    const intent = entries.find(isIntentEntry);
    if (!hasMatchingIntentDigest(intent, digest)) {
      return unknown('digest-failed', requestId);
    }
    if (record.state === 'dispatched') {
      return { outcome: 'already-dispatched', requestId };
    }
    if (record.state === 'refused') {
      return { outcome: 'already-refused', requestId };
    }
    if (record.state === 'stalled') {
      // Terminal stays terminal (O2c fix 2): a recorded result after a stall is reported, never applied.
      return { outcome: 'unchanged', requestId, code: 'recorded-result-after-stall' };
    }
    const reconciled = await this.reconcileFinalTransition(record, finalResult, requestId, digest);
    if (!reconciled.ok) {
      return reconciled.result;
    }
    return reconciled.outcome === 'already-refused'
      ? { outcome: 'already-refused', requestId }
      : { outcome: 'already-dispatched', requestId };
  }

  private async reconcileClaimWithIntent(
    record: OrchestratorRequestRecord,
    orchestratorId: string,
    expectedRevision: number,
    requestId: string,
  ): Promise<ReconcileOrchestratorRequestResult> {
    if (hasLiveClaimFor(record, orchestratorId, this.nowIso())) {
      return { outcome: 'reconcile', requestId, revision: record.revision, fence: record.claim.fence };
    }
    const claim = record.claim;
    if (claim !== null && claim.orchestratorId !== orchestratorId) {
      return refused('holder', requestId);
    }
    if (isOrchestratorRequestClaimable(record, this.nowIso())) {
      return this.claimForOrchestrator(record, orchestratorId, expectedRevision, requestId, 'reconcile');
    }
    return refused('holder', requestId);
  }

  private async claimWithoutIntent(
    record: OrchestratorRequestRecord,
    orchestratorId: string,
    expectedRevision: number,
    requestId: string,
  ): Promise<ReconcileOrchestratorRequestResult> {
    if (record.state === 'dispatched') {
      return { outcome: 'already-dispatched', requestId };
    }
    if (record.state === 'refused') {
      return { outcome: 'already-refused', requestId };
    }
    if (record.state === 'claimed') {
      if (hasLiveClaimFor(record, orchestratorId, this.nowIso())) {
        return { outcome: 'claimed', requestId, revision: record.revision, fence: record.claim.fence };
      }
      return refused('holder', requestId);
    }
    if (isOrchestratorRequestClaimable(record, this.nowIso())) {
      return this.claimForOrchestrator(record, orchestratorId, expectedRevision, requestId, 'claimed');
    }
    return refused('policy', requestId);
  }

  private async sessionGate(
    kind: OrchestratorRequestKind,
    orchestratorId: string,
    projectId: string,
    requestId: string,
  ): Promise<{ ok: true } | { ok: false; result: ReconcileOrchestratorRequestResult }> {
    const deps = this.depsRequired();
    let stored: StoredOrchestratorSession | null;
    try {
      stored = await deps.sessionRepo.get(orchestratorId);
    } catch {
      return { ok: false, result: unknown('unreadable-session', requestId) };
    }
    if (stored === null) {
      return { ok: false, result: refused('policy', requestId) };
    }
    const session = stored.session;
    if (session.status !== 'active') {
      return { ok: false, result: refused('policy', requestId) };
    }
    if (Date.parse(this.nowIso()) >= Date.parse(session.leaseUntilIso)) {
      return { ok: false, result: refused('policy', requestId) };
    }
    if (!session.claims.includes(kind)) {
      return { ok: false, result: refused('policy', requestId) };
    }
    if (kind === 'start-lane-run') {
      if (session.cliKind !== 'conductor') {
        return { ok: false, result: refused('policy', requestId) };
      }
      let profile: ProjectProfileRecord | null;
      try {
        profile = await deps.profileRepo.findProfileById(projectId);
      } catch {
        return { ok: false, result: unknown('unreadable-profile', requestId) };
      }
      if (profile === null) {
        return { ok: false, result: refused('no-profile', requestId) };
      }
      if (profile.designatedDispatcherHost !== session.host) {
        return { ok: false, result: refused('dispatcher-host', requestId) };
      }
    }
    return { ok: true };
  }

  private async claimForOrchestrator(
    record: OrchestratorRequestRecord,
    orchestratorId: string,
    expectedRevision: number,
    requestId: string,
    outcome: 'claimed' | 'reconcile',
  ): Promise<ReconcileOrchestratorRequestResult> {
    const entityResult = OrchestratorRequest.create(record);
    if (!entityResult.success) {
      return unknown('unreadable-request', requestId);
    }
    const claimResult = entityResult.value.claim(
      { orchestratorId, expectedRevision },
      this.nowIso(),
      ORCHESTRATOR_REQUEST_CLAIM_LEASE_SECONDS,
    );
    if (!claimResult.success) {
      return this.mapClaimRefusal(claimResult.code, requestId);
    }
    const next = claimResult.value.toRecord();
    const saved = await this.saveRecord(next, record.revision, requestId);
    if (!saved.ok) {
      return saved.result;
    }
    const claim = saved.record.claim;
    return {
      outcome,
      requestId,
      revision: saved.record.revision,
      fence: claim === null ? 0 : claim.fence,
    };
  }

  private async executeRecordIntent(input: Record<string, unknown>): Promise<ReconcileOrchestratorRequestResult> {
    const deps = this.depsRequired();
    const requestId = input.requestId as string;
    const orchestratorId = input.orchestratorId as string;
    const expectedRevision = input.expectedRevision as number;
    const fence = input.fence as number;

    const loaded = await this.loadEnabledRequest(requestId);
    if (!loaded.ok) {
      return loaded.result;
    }
    const record = loaded.record;

    const holder = this.holderCheck(record, orchestratorId, expectedRevision, fence, requestId);
    if (!holder.ok) {
      return holder.result;
    }

    const digest = this.computeDigest(record);
    if (digest === null) {
      return unknown('digest-failed', requestId);
    }

    const appended = await deps.journal.appendIntent(JOURNAL_KEY_PREFIX + requestId, {
      entryId: deps.mintEntryId(),
      recordedAtIso: this.nowIso(),
      digest,
    });
    if (appended.outcome === 'appended') {
      return { outcome: 'intent-recorded', requestId };
    }
    if (appended.outcome === 'unknown') {
      return unknown('lock-timeout', requestId);
    }
    if (appended.reason === 'duplicate-key') {
      const reread = await deps.journal.read(JOURNAL_KEY_PREFIX + requestId);
      if (reread.outcome === 'unknown') {
        return unknown('unreadable-journal', requestId);
      }
      const existingIntent = reread.entries.find((entry) => entry.kind === 'intent');
      if (existingIntent === undefined) {
        return unknown('digest-failed', requestId);
      }
      if (existingIntent.digest === digest) {
        return { outcome: 'unchanged', requestId };
      }
      return refused('digest-mismatch', requestId);
    }
    return refused(appended.reason, requestId);
  }

  private async executeRecordResult(input: Record<string, unknown>): Promise<ReconcileOrchestratorRequestResult> {
    const deps = this.depsRequired();
    const requestId = input.requestId as string;
    const orchestratorId = input.orchestratorId as string;
    const expectedRevision = input.expectedRevision as number;
    const fence = input.fence as number;
    const result: ResultFields = {
      outcome: input.outcome as ResultOutcome,
      reasonCode: input.reasonCode as string | null,
      reasonKind: input.reasonKind as string | null,
      linkedId: input.linkedId as string | null,
    };

    const loaded = await this.loadEnabledRequest(requestId);
    if (!loaded.ok) {
      return loaded.result;
    }
    const record = loaded.record;

    const journalRead = await deps.journal.read(JOURNAL_KEY_PREFIX + requestId);
    if (journalRead.outcome === 'unknown') {
      return unknown('unreadable-journal', requestId);
    }
    const entries = journalRead.entries;

    const digest = this.computeDigest(record);
    if (digest === null) {
      return unknown('digest-failed', requestId);
    }

    const intent = entries.find(isIntentEntry);
    if (intent === undefined || intent.digest === null || intent.digest !== digest) {
      return unknown('digest-failed', requestId);
    }

    const finalResult = entries.find(isFinalResultEntry);
    if (finalResult !== undefined) {
      return this.handleExistingFinalResult(
        record,
        finalResult,
        intent.digest,
        result.outcome,
        result.reasonCode,
        requestId,
      );
    }

    const holderCheck = this.holderCheck(record, orchestratorId, expectedRevision, fence, requestId);
    if (!holderCheck.ok) {
      return holderCheck.result;
    }

    // `complete` refuses such a link id, so it must not reach the journal as a final result first.
    if (result.linkedId !== null && CONTROL_CHARACTER.test(result.linkedId)) {
      return refused('invalid-request', requestId);
    }

    return this.appendAndApplyResult(record, { orchestratorId, expectedRevision, fence }, result, requestId);
  }

  private async handleExistingFinalResult(
    record: OrchestratorRequestRecord,
    finalResult: OrchestratorRequestJournalEntry,
    intentDigest: string,
    outcome: ResultOutcome,
    reasonCode: string | null,
    requestId: string,
  ): Promise<ReconcileOrchestratorRequestResult> {
    if (finalResult.outcome !== outcome || finalResult.reasonCode !== reasonCode) {
      return refused('result-after-final', requestId);
    }
    if (needsFinalRecovery(outcome, record.state)) {
      // A retry may carry a different link id or reason kind than the
      // result that was recorded; the journal fields are the only ones
      // recovery may apply (fix round 2, item 1).
      const applied = await this.reconcileFinalTransition(record, finalResult, requestId, intentDigest);
      if (!applied.ok) {
        return applied.result;
      }
    }
    if (record.state === 'stalled') {
      return { outcome: 'unchanged', requestId, code: 'recorded-result-after-stall' };
    }
    return { outcome: 'unchanged', requestId };
  }

  private async appendAndApplyResult(
    record: OrchestratorRequestRecord,
    holder: ResultHolder,
    result: ResultFields,
    requestId: string,
  ): Promise<ReconcileOrchestratorRequestResult> {
    const { outcome, reasonCode, reasonKind, linkedId } = result;
    const deps = this.depsRequired();
    const appended = await deps.journal.appendResult(JOURNAL_KEY_PREFIX + requestId, {
      entryId: deps.mintEntryId(),
      recordedAtIso: this.nowIso(),
      outcome,
      reasonCode,
      // The result carries exactly what its transition needs, so a recovery
      // reader applies the recorded transition without inventing a link or a
      // reason kind (fix round 1, item 3).
      reasonKind,
      linkedId: outcome === 'completed' ? linkedId : null,
    });
    if (appended.outcome === 'unknown') {
      return unknown('lock-timeout', requestId);
    }
    if (appended.outcome !== 'appended') {
      return refused(appended.reason, requestId);
    }
    if (outcome === 'completed' || outcome === 'refused') {
      const applied = await this.applyResultTransition(
        record,
        holder,
        { outcome, reasonCode, reasonKind, linkedId },
        requestId,
      );
      if (!applied.ok) {
        return applied.result;
      }
    }
    return { outcome: 'result-recorded', requestId };
  }

  /** Only from a live claim by this orchestrator at the matching fence and revision. */
  private holderCheck(
    record: OrchestratorRequestRecord,
    orchestratorId: string,
    expectedRevision: number,
    fence: number,
    requestId: string,
  ): { ok: true } | { ok: false; result: ReconcileOrchestratorRequestResult } {
    if (record.state === 'cancel-requested') {
      return { ok: false, result: refused('cancel-requested', requestId) };
    }
    // Both journal actions operate only from `claimed`. Terminal transitions
    // (`dispatched`, `refused`) retain the claim, so the state check — not
    // only the cancel check — keeps a matching holder from appending to a
    // request the journal has already closed (fix round 1, item 2).
    if (record.state !== 'claimed') {
      return { ok: false, result: refused('holder', requestId) };
    }
    const claim = record.claim;
    if (claim === null) {
      return { ok: false, result: refused('holder', requestId) };
    }
    if (Date.parse(this.nowIso()) >= Date.parse(claim.leaseUntilIso)) {
      return { ok: false, result: refused('claim-lease', requestId) };
    }
    if (record.revision !== expectedRevision) {
      return { ok: false, result: refused('revision', requestId) };
    }
    if (claim.orchestratorId !== orchestratorId || claim.fence !== fence) {
      return { ok: false, result: refused('holder', requestId) };
    }
    return { ok: true };
  }

  private async applyResultTransition(
    record: OrchestratorRequestRecord,
    holder: { orchestratorId: string; expectedRevision: number; fence: number },
    result: {
      outcome: 'completed' | 'refused';
      reasonCode: string | null;
      reasonKind: string | null;
      linkedId: string | null;
    },
    requestId: string,
  ): Promise<{ ok: true } | { ok: false; result: ReconcileOrchestratorRequestResult }> {
    const entityResult = OrchestratorRequest.create(record);
    if (!entityResult.success) {
      return { ok: false, result: unknown('unreadable-request', requestId) };
    }
    let transition: OrchestratorRequestResult;
    if (result.outcome === 'completed') {
      const linkKey = ORCHESTRATOR_REQUEST_LINK_KEY[record.kind];
      transition = entityResult.value.complete(
        holder,
        { [linkKey]: result.linkedId as string, journalKey: JOURNAL_KEY_PREFIX + requestId },
        this.nowIso(),
      );
    } else {
      transition = entityResult.value.refuse(
        holder,
        { reasonKind: result.reasonKind as string, detail: null },
        this.nowIso(),
      );
    }
    if (!transition.success) {
      return { ok: false, result: this.mapTransitionRefusal(transition.code, requestId) };
    }
    return this.saveRecord(transition.value.toRecord(), record.revision, requestId);
  }

  /** Recover a transition a writer left between the journal result and its save. */
  private async reconcileFinalTransition(
    record: OrchestratorRequestRecord,
    finalResult: OrchestratorRequestJournalEntry,
    requestId: string,
    intentDigest: string,
  ): Promise<
    | { ok: true; outcome: 'already-dispatched' | 'already-refused' }
    | { ok: false; result: ReconcileOrchestratorRequestResult }
  > {
    if (record.state === 'stalled') {
      return { ok: false, result: { outcome: 'unchanged', requestId } };
    }
    const entityResult = OrchestratorRequest.create(record);
    if (!entityResult.success) {
      return { ok: false, result: unknown('unreadable-request', requestId) };
    }
    let resultPayload: Record<string, unknown>;
    if (finalResult.outcome === 'refused') {
      // The recorded reason kind is the only one recovery may apply: the
      // journal result's reason code is a token, not a reason kind, and
      // inventing one would move the request on a reason nobody recorded
      // (fix round 1, item 3). A result without one is not recoverable.
      if (finalResult.reasonKind === null) {
        return { ok: false, result: unknown('digest-failed', requestId) };
      }
      resultPayload = {
        outcome: 'refused',
        reason: { reasonKind: finalResult.reasonKind, detail: null },
      };
    } else {
      // The recorded link id is the only one recovery may apply: the request
      // target names the *requested* object, not the id the action minted
      // (wrong for `prepare-fix`, absent for `start-lane-run`), so it is
      // never invented here. A completion without its recorded link id is
      // not recoverable.
      const linkValue = finalResult.linkedId;
      if (typeof linkValue !== 'string' || linkValue.length === 0) {
        return { ok: false, result: unknown('digest-failed', requestId) };
      }
      const linkKey = ORCHESTRATOR_REQUEST_LINK_KEY[record.kind];
      resultPayload = {
        outcome: 'completed',
        linked: { [linkKey]: linkValue, journalKey: JOURNAL_KEY_PREFIX + requestId },
      };
    }
    const transition = entityResult.value.applyRecordedResult(
      resultPayload,
      { requestId, fence: record.fence, digest: intentDigest },
      this.nowIso(),
    );
    if (!transition.success) {
      return { ok: false, result: this.mapTransitionRefusal(transition.code, requestId) };
    }
    const saved = await this.saveRecord(transition.value.toRecord(), record.revision, requestId);
    if (!saved.ok) {
      return { ok: false, result: saved.result };
    }
    return {
      ok: true,
      outcome: finalResult.outcome === 'refused' ? 'already-refused' : 'already-dispatched',
    };
  }

  private async saveRecord(
    next: OrchestratorRequestRecord,
    expectedRevision: number,
    requestId: string,
  ): Promise<{ ok: true; record: OrchestratorRequestRecord } | { ok: false; result: ReconcileOrchestratorRequestResult }> {
    const saved = await this.depsRequired().requestRepo.save(next, expectedRevision, {
      lockTimeoutMs: SAVE_LOCK_TIMEOUT_MS,
    });
    switch (saved.outcome) {
      case 'saved':
        await this.emitTransitionNotices(saved.request);
        return { ok: true, record: saved.request };
      case 'unchanged':
        return { ok: true, record: saved.request };
      case 'refused':
        if (saved.code === 'lock-timeout') {
          return { ok: false, result: refused('lock-timeout', requestId) };
        }
        if (saved.code === 'revision-conflict') {
          return { ok: false, result: refused('revision', requestId) };
        }
        return { ok: false, result: unknown(saved.code, requestId) };
      case 'unknown':
        return { ok: false, result: unknown(saved.code, requestId) };
    }
  }

  /**
   * Best-effort owner notification (and, on `stalled`, the AM3b attention
   * item) after a request was actually saved. It never blocks or fails the
   * reconciliation: a missing, suppressed, refused or throwing optional port
   * is swallowed here, because persistence already succeeded.
   */
  private async emitTransitionNotices(request: OrchestratorRequestRecord): Promise<void> {
    try {
      const isProxy = this.deps?.isProxy;
      if (isProxy === undefined) {
        return;
      }
      await emitSavedRequestTransitionNotices(request, isProxy, {
        ownerNotification: this.deps?.ownerNotification,
        recordAttentionItem: this.deps?.recordAttentionItem,
      });
    } catch {
      // A notice is never a reconciliation result.
    }
  }

  private mapClaimRefusal(
    code: OrchestratorRequestRefusalCode,
    requestId: string,
  ): ReconcileOrchestratorRequestResult {
    switch (code) {
      case 'revision':
        return refused('revision', requestId);
      case 'state':
        return refused('policy', requestId);
      case 'expired':
        return refused('policy', requestId);
      case 'holder':
        return refused('holder', requestId);
      case 'lease':
        return refused('claim-lease', requestId);
      case 'invalid':
        return refused('invalid-request', requestId);
    }
  }

  private mapTransitionRefusal(
    code: OrchestratorRequestRefusalCode,
    requestId: string,
  ): ReconcileOrchestratorRequestResult {
    switch (code) {
      case 'revision':
        return refused('revision', requestId);
      case 'holder':
        return refused('holder', requestId);
      case 'lease':
        return refused('claim-lease', requestId);
      case 'state':
        return refused('holder', requestId);
      case 'expired':
        return refused('policy', requestId);
      case 'invalid':
        return refused('invalid-request', requestId);
    }
  }
}
