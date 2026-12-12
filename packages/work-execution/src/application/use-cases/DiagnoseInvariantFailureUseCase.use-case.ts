/**
 * DiagnoseInvariantFailureUseCase implements DiagnoseInvariantFailurePort: one bounded,
 * suggest-only Lane Doctor pass. For each `fail` verdict it builds a redacted evidence bundle,
 * applies the per-(invariant, evidence digest) debounce from the findings log, asks the
 * diagnosis seat, schema-validates the answer against the closed action menu, appends one
 * finding, raises one attention item and optionally notifies. It has no code path that changes
 * run state or a process: a suggested action is recorded, never executed. An unparseable or
 * out-of-menu answer, a timeout, an unavailable seat and an unreadable findings log are
 * escalations with action `none`, never an action and never read as healthy. The request is
 * read once through the shared snapshot, the clock budget is re-read before every port call,
 * and the pass never throws.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { computeCallBudget } from '../../domain/daemon-tick.js';
import { INVARIANT_IDS, type InvariantId } from '../../domain/invariant-checks.js';
import {
  buildDoctorEvidenceBundle,
  DEFAULT_DOCTOR_DEBOUNCE_MINUTES,
  DEFAULT_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES,
  isBlindDrivenEvidence,
  MAX_DOCTOR_DEBOUNCE_MINUTES,
  MAX_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES,
  MAX_EXCERPTS,
  MAX_PRIOR_FINDINGS,
  MAX_VERDICT_HISTORY,
  MIN_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES,
  MAX_RECENT_FINDINGS,
  parseDoctorDiagnosisAnswer,
  shouldTriggerDoctorDiagnosis,
  type DoctorEvidenceBundle,
  type DoctorNextCheck,
  type DoctorVerdictCode,
  type DoctorSuggestedAction,
} from '../../domain/invariant-doctor.js';
import type {
  DiagnoseInvariantFailureCounts,
  DiagnoseInvariantFailurePort,
  DiagnoseInvariantFailureRefusalReason,
  DiagnoseInvariantFailureResult,
} from '../ports/in/DiagnoseInvariantFailurePort.in-port.js';
import type { AttentionRecordPort, DoctorAttentionBody } from '../ports/out/AttentionRecordPort.out-port.js';
import type { DoctorDiagnosisPort } from '../ports/out/DoctorDiagnosisPort.out-port.js';
import type { DoctorNotifierPort } from '../ports/out/DoctorNotifierPort.out-port.js';
import type { DoctorFindingRecord, FindingsLogPort } from '../ports/out/FindingsLogPort.out-port.js';

const NORMAL_TIMEOUT_MS = 30_000;
/** A pending claim older than this (twice the call cap) is a crashed pass, not one in flight. */
export const PENDING_CLAIM_LEASE_MS = 2 * NORMAL_TIMEOUT_MS;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERDICTS: readonly string[] = ['ok', 'fail', 'unknown'];
const REQUEST_LIMITS = { maxDepth: 5, maxKeys: INVARIANT_IDS.length, maxArrayLength: INVARIANT_IDS.length, maxNodes: 1024, maxStringLength: 16_384 } as const;
const NO_DETECTOR: IsProxy = () => false;
const ATTENTION_OK: readonly string[] = ['raised', 'refreshed', 'reopened'];

export interface DiagnoseInvariantFailureDependencies {
  readonly diagnosis: DoctorDiagnosisPort;
  readonly attention: AttentionRecordPort;
  readonly findingsLog: FindingsLogPort;
  readonly now: () => string;
  readonly notifier?: DoctorNotifierPort;
  /** The runtime's Proxy detector (`util.types.isProxy`), injected by the composition root. */
  readonly isProxy?: IsProxy;
}

interface FailedInvariant {
  readonly id: InvariantId;
  readonly observedAt: string;
  readonly evidence: readonly string[];
}

interface ValidatedRequest {
  readonly projectId: string;
  readonly failed: readonly FailedInvariant[];
  readonly unknownCount: number;
  readonly deadlineIso: string;
  readonly debounceMinutes: number;
  readonly unchangedDebounceMinutes: number;
  readonly verdictHistory: Readonly<Record<string, readonly DoctorVerdictCode[]>>;
}

/** One budgeted port call: its value, or why it did not run or did not answer. */
type Called<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'invalid-clock' }
  | { readonly kind: 'failed'; readonly timedOut: boolean };

class Counters {
  diagnosed = 0;
  debounced = 0;
  escalated = 0;
  attentionFailures = 0;
  findingsFailures = 0;
  notifyFailures = 0;
  findingsLogUnavailable = false;
  constructor(readonly unknownCount: number) {}

  snapshot(): DiagnoseInvariantFailureCounts {
    return {
      diagnosed: this.diagnosed,
      debounced: this.debounced,
      escalated: this.escalated,
      unknownCount: this.unknownCount,
      attentionFailures: this.attentionFailures,
      findingsFailures: this.findingsFailures,
      notifyFailures: this.notifyFailures,
      findingsLogUnavailable: this.findingsLogUnavailable,
    };
  }

  clean(): boolean {
    return (
      this.escalated === 0 &&
      this.attentionFailures === 0 &&
      this.findingsFailures === 0 &&
      this.notifyFailures === 0 &&
      !this.findingsLogUnavailable
    );
  }
}

function refuse(reasonCode: DiagnoseInvariantFailureRefusalReason): DiagnoseInvariantFailureResult {
  return { outcome: 'refused', exitCode: 1, reasonCode };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, max: number): readonly string[] | null {
  if (!Array.isArray(value) || value.length > max) {
    return null;
  }
  return value.every((item) => typeof item === 'string') ? (value as readonly string[]) : null;
}

/** Cuts a plain one-line summary; the diagnosis text is already screened by the domain. */
function attentionSummary(
  invariantId: string,
  action: DoctorSuggestedAction,
  escalated: boolean,
  text: string,
  nextCheck: DoctorNextCheck,
): string {
  const head = escalated
    ? `Lane Doctor escalation for ${invariantId}: suggested action none`
    : `Lane Doctor suggestion for ${invariantId}: ${action}`;
  const next = escalated || nextCheck === 'none' ? '' : ` Next check: ${nextCheck}.`;
  return `${head}.${next} ${text}`.slice(0, 600);
}

export class DiagnoseInvariantFailureUseCase implements DiagnoseInvariantFailurePort {
  constructor(private readonly deps: DiagnoseInvariantFailureDependencies) {}

  async diagnoseInvariantFailures(request: unknown): Promise<DiagnoseInvariantFailureResult> {
    try {
      return await this.run(request);
    } catch {
      return refuse('invalid-request');
    }
  }

  private async run(request: unknown): Promise<DiagnoseInvariantFailureResult> {
    const validated = this.validate(request);
    if (validated === null) {
      return refuse('invalid-request');
    }
    const counters = new Counters(validated.unknownCount);
    const first = this.budget(validated.deadlineIso);
    if (!first.ok) {
      return refuse('invalid-clock');
    }
    if (first.reason === 'invalid-budget') {
      return refuse('invalid-deadline');
    }
    if (validated.failed.length === 0) {
      return { outcome: 'completed', exitCode: 0, ...counters.snapshot() };
    }
    if (!first.allowed) {
      return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
    }

    const lookbackMinutes = Math.max(validated.debounceMinutes, validated.unchangedDebounceMinutes);
    const sinceIso = new Date(Date.parse(first.nowIso) - lookbackMinutes * 60_000).toISOString();
    const listed = await this.call(validated.deadlineIso, () => this.deps.findingsLog.listRecentFindings({ sinceIso }));
    if (listed.kind === 'invalid-clock') {
      return refuse('invalid-clock');
    }
    if (listed.kind === 'exhausted') {
      return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
    }
    const recent =
      listed.kind === 'ok' && listed.value.outcome === 'listed' && Array.isArray(listed.value.findings)
        ? listed.value.findings
        : null;
    if (recent === null) {
      // Unknown is never "nothing recorded": without the log the debounce cannot be applied, so no
      // diagnosis is requested and the failure is escalated instead.
      counters.findingsLogUnavailable = true;
      for (const failure of validated.failed) {
        const stopped = await this.escalateOnly(validated, failure, 'findings-log-unreadable', counters);
        if (stopped !== null) {
          return stopped;
        }
      }
      return this.finish(counters);
    }

    for (const failure of validated.failed) {
      const stopped = await this.handleFailure(validated, failure, recent, counters);
      if (stopped !== null) {
        return stopped;
      }
    }
    return this.finish(counters);
  }

  private finish(counters: Counters): DiagnoseInvariantFailureResult {
    return { outcome: 'completed', exitCode: counters.clean() ? 0 : 1, ...counters.snapshot() };
  }

  /** Null when the failure was handled; a result when the pass must stop. */
  private async handleFailure(
    validated: ValidatedRequest,
    failure: FailedInvariant,
    recent: readonly unknown[],
    counters: Counters,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const priorFindings = newestFirst(recent)
      .filter((entry) => entry.invariantId === failure.id && typeof entry.summary === 'string')
      .slice(0, MAX_PRIOR_FINDINGS)
      .map((entry) => entry.summary as string);
    const built = buildDoctorEvidenceBundle(
      {
        id: failure.id,
        observedAt: failure.observedAt,
        evidence: failure.evidence,
        ...((validated.verdictHistory[failure.id]?.length ?? 0) > 0 ? { verdictHistory: validated.verdictHistory[failure.id] } : {}),
        priorFindings,
      },
      this.deps.isProxy,
    );
    if (!built.ok) {
      return this.escalateOnly(validated, failure, `bundle-${built.reason}`, counters);
    }
    const bundle = built.bundle;
    const latestSameEvidence = newestFirst(recent).find(
      (entry) => entry.invariantId === bundle.invariantId && entry.evidenceDigest === bundle.evidenceDigest,
    );
    const unchangedNoneRepeat = latestSameEvidence !== undefined && latestSameEvidence.action === 'none';
    const nowBeforeCall = this.budget(validated.deadlineIso);
    if (!nowBeforeCall.ok) {
      return refuse('invalid-clock');
    }
    const claimNowMs = Date.parse(nowBeforeCall.nowIso);
    const matching = recent
      .filter((entry) => isRecord(entry) && entry.invariantId === bundle.invariantId)
      .filter((entry) => !this.isExpiredClaim(entry as Record<string, unknown>, claimNowMs))
      // An escalation (the seat was down, timed out or answered badly) holds the same evidence only for the short
      // window, so a seat outage is retried soon instead of holding re-diagnosis for the long unchanged window.
      .filter((entry) => !this.isStaleEscalation(entry as Record<string, unknown>, claimNowMs, validated.debounceMinutes))
      // The debounce reads only the rows of this exact evidence, so rows of other evidence never crowd them out of
      // the bound, and the bound keeps the NEWEST rows whatever order the log lists them in.
      .filter((entry) => (entry as Record<string, unknown>).evidenceDigest === bundle.evidenceDigest)
      .sort((a, b) => recordedAtMs(b as Record<string, unknown>) - recordedAtMs(a as Record<string, unknown>))
      .slice(0, MAX_RECENT_FINDINGS)
      .map((entry) => {
        const record = entry as Record<string, unknown>;
        return { invariantId: record.invariantId, evidenceDigest: record.evidenceDigest, recordedAtIso: record.recordedAtIso };
      });
    const trigger = shouldTriggerDoctorDiagnosis(
      {
        invariantId: bundle.invariantId,
        evidenceDigest: bundle.evidenceDigest,
        nowIso: nowBeforeCall.nowIso,
        debounceMinutes: validated.debounceMinutes,
        unchangedDebounceMinutes: validated.unchangedDebounceMinutes,
        recentFindings: matching,
      },
      this.deps.isProxy,
    );
    if (!trigger.ok) {
      return this.escalateOnly(validated, failure, `debounce-${trigger.reason}`, counters, bundle);
    }
    if (!trigger.trigger) {
      counters.debounced += 1;
      return null;
    }

    // Fail closed: a finding must be on record before the model is asked, so a log that cannot be
    // written never turns into a model call (and a notice) on every pass. The claim also makes the
    // debounce hold if the answer never arrives.
    const claimed = await this.append(validated, counters, {
      invariantId: bundle.invariantId,
      evidenceDigest: bundle.evidenceDigest,
      recordedAtIso: nowBeforeCall.nowIso,
      category: 'pending',
      confidence: 0,
      action: 'none',
      summary: 'Diagnosis requested.',
      escalated: false,
      reasonCode: 'diagnosis-pending',
      ...this.identity(),
    });
    if (claimed.kind === 'stop') {
      return claimed.result;
    }
    if (!claimed.ok) {
      return this.record(validated, bundle, counters, null, 'findings-log-unwritable', false);
    }

    const answered = await this.call(validated.deadlineIso, () => this.deps.diagnosis.diagnose(bundle, validated.deadlineIso));
    if (answered.kind === 'invalid-clock') {
      return refuse('invalid-clock');
    }
    if (answered.kind === 'exhausted') {
      return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
    }
    if (answered.kind === 'failed') {
      return this.record(validated, bundle, counters, null, answered.timedOut ? 'diagnosis-timeout' : 'diagnosis-failed', true, unchangedNoneRepeat);
    }
    const outcome = answered.value;
    if (!isRecord(outcome) || outcome.outcome !== 'answered') {
      const code = isRecord(outcome) && outcome.outcome === 'timeout' ? 'diagnosis-timeout' : 'diagnosis-unavailable';
      return this.record(validated, bundle, counters, null, code, true, unchangedNoneRepeat);
    }
    const parsed = parseDoctorDiagnosisAnswer(
      outcome.answer,
      { invariantId: bundle.invariantId, blindDriven: isBlindDrivenEvidence(bundle.excerpts) },
      this.deps.isProxy,
    );
    if (!parsed.ok) {
      return this.record(validated, bundle, counters, null, `answer-${parsed.reason}`, true, unchangedNoneRepeat);
    }
    const repeat = repeatOf(recent, bundle, parsed.diagnosis, validated.verdictHistory[bundle.invariantId], this.budget(validated.deadlineIso));
    return this.record(validated, bundle, counters, parsed.diagnosis, null, true, unchangedNoneRepeat, repeat);
  }

  /** Escalates a failure for which no usable bundle or log exists, with no diagnosis call. */
  private async escalateOnly(
    validated: ValidatedRequest,
    failure: FailedInvariant,
    reasonCode: string,
    counters: Counters,
    bundle?: DoctorEvidenceBundle,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const fallback: DoctorEvidenceBundle = bundle ?? {
      invariantId: failure.id,
      observedAt: failure.observedAt,
      excerpts: [],
      evidenceDigest: '0000000000000000',
    };
    // The findings log is the unreadable (or the bundle the invalid) part: nothing is appended.
    return this.record(validated, fallback, counters, null, reasonCode, false);
  }

  /** The seat's model and prompt version for a finding row; null when the port does not say. */
  private identity(): { readonly model: string | null; readonly promptVersion: string | null } {
    try {
      const identity = this.deps.diagnosis.identity;
      return {
        model: typeof identity?.model === 'string' ? identity.model : null,
        promptVersion: typeof identity?.promptVersion === 'string' ? identity.promptVersion : null,
      };
    } catch {
      return { model: null, promptVersion: null };
    }
  }

  /** A pending claim past its lease with nothing completed after it: a crashed pass, treated as absent. */
  /** True for an escalation row older than the short debounce window: it no longer holds the long one. */
  private isStaleEscalation(entry: Record<string, unknown>, nowMs: number, shortWindowMinutes: number): boolean {
    if (entry.escalated !== true || typeof entry.recordedAtIso !== 'string') {
      return false;
    }
    return nowMs - Date.parse(entry.recordedAtIso) >= shortWindowMinutes * 60_000;
  }

  private isExpiredClaim(entry: Record<string, unknown>, nowMs: number): boolean {
    if (entry.reasonCode !== 'diagnosis-pending' || typeof entry.recordedAtIso !== 'string') {
      return false;
    }
    return nowMs - Date.parse(entry.recordedAtIso) >= PENDING_CLAIM_LEASE_MS;
  }

  /** One append: `ok` says whether the finding is on record; `stop` ends the pass. */
  private async append(
    validated: ValidatedRequest,
    counters: Counters,
    record: DoctorFindingRecord,
  ): Promise<{ readonly kind: 'done'; readonly ok: boolean } | { readonly kind: 'stop'; readonly result: DiagnoseInvariantFailureResult }> {
    const appended = await this.call(validated.deadlineIso, () => this.deps.findingsLog.appendFinding(record));
    if (appended.kind === 'invalid-clock') {
      return { kind: 'stop', result: refuse('invalid-clock') };
    }
    if (appended.kind === 'exhausted') {
      return { kind: 'stop', result: { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() } };
    }
    if (appended.kind === 'failed' || !isRecord(appended.value) || appended.value.outcome !== 'appended') {
      counters.findingsFailures += 1;
      return { kind: 'done', ok: false };
    }
    return { kind: 'done', ok: true };
  }

  /**
   * Appends the finding, raises the attention item and notifies; null when handled. A `none` answer on evidence
   * whose latest prior finding was also `none` is recorded but not notified again (`repeatOfNone`).
   */
  private async record(
    validated: ValidatedRequest,
    bundle: DoctorEvidenceBundle,
    counters: Counters,
    diagnosis: {
      readonly category: string;
      readonly confidence: number;
      readonly action: DoctorSuggestedAction;
      readonly nextCheck: DoctorNextCheck;
      readonly summary: string;
    } | null,
    reasonCode: string | null,
    append = true,
    repeatOfNone = false,
    repeat: RepeatState | null = null,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const escalated = diagnosis === null;
    const action: DoctorSuggestedAction = diagnosis === null ? 'none' : diagnosis.action;
    const text = diagnosis === null ? `Reason ${reasonCode ?? 'unknown'}.` : diagnosis.summary;
    const timeNow = this.budget(validated.deadlineIso);
    if (!timeNow.ok) {
      return refuse('invalid-clock');
    }
    if (escalated) {
      counters.escalated += 1;
    } else {
      counters.diagnosed += 1;
    }
    let recorded = false;
    if (append) {
      const stored = await this.append(validated, counters, {
        invariantId: bundle.invariantId,
        evidenceDigest: bundle.evidenceDigest,
        recordedAtIso: timeNow.nowIso,
        category: diagnosis === null ? 'escalated' : diagnosis.category,
        confidence: diagnosis === null ? 0 : diagnosis.confidence,
        action,
        summary: text,
        escalated,
        reasonCode,
        ...this.identity(),
      });
      if (stored.kind === 'stop') {
        return stored.result;
      }
      recorded = stored.ok;
    }
    // A repeated identical diagnosis raises one item, on its third sighting, and never again until the
    // diagnosis changes or the invariant passes; the second and every later sighting only append the row.
    if (repeat !== null && repeat.count >= 2 && repeat.count !== 3) {
      return null;
    }
    const repeated = repeat !== null && repeat.count === 3 && diagnosis !== null;
    const repeatSummary =
      repeat !== null && diagnosis !== null && repeat.count === 3
        ? `Lane Doctor repeated diagnosis for ${bundle.invariantId}: ${diagnosis.category}, ${action}, seen ${repeat.count} times since ${repeat.firstSeenIso}. ${text}`.slice(0, 600)
        : null;
    const body: DoctorAttentionBody = {
      projectId: validated.projectId,
      kind: `invariant-doctor-${bundle.invariantId.toLowerCase()}` as DoctorAttentionBody['kind'],
      subject: { kind: 'project', ref: validated.projectId },
      workOrderId: null,
      summary:
        repeatSummary ??
        attentionSummary(bundle.invariantId, action, escalated, text, diagnosis === null ? 'none' : diagnosis.nextCheck),
    };
    const raised = await this.call(validated.deadlineIso, () => this.deps.attention.recordAttention(body));
    if (raised.kind === 'invalid-clock') {
      return refuse('invalid-clock');
    }
    if (raised.kind === 'exhausted') {
      return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
    }
    if (raised.kind === 'failed' || !isRecord(raised.value) || !ATTENTION_OK.includes(String(raised.value.outcome))) {
      counters.attentionFailures += 1;
    }
    const notifier = this.deps.notifier;
    // No finding on record means no notice: an unwritable or unreadable log must not repeat one every pass.
    // An unchanged `none` repeat is already on record and needs no second notice.
    const quietRepeat = repeatOfNone && action === 'none';
    if (recorded && !quietRepeat && !repeated && notifier !== undefined && typeof notifier.notify === 'function') {
      const notification = { projectId: validated.projectId, invariantId: bundle.invariantId, action, escalated };
      const sent = await this.call(validated.deadlineIso, () => notifier.notify!(notification));
      if (sent.kind === 'invalid-clock') {
        return refuse('invalid-clock');
      }
      if (sent.kind === 'exhausted') {
        return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
      }
      if (sent.kind === 'failed' || !isRecord(sent.value) || sent.value.outcome !== 'sent') {
        counters.notifyFailures += 1;
      }
    }
    return null;
  }

  private validate(request: unknown): ValidatedRequest | null {
    const snapshot = snapshotPlainData(request, this.deps.isProxy ?? NO_DETECTOR, REQUEST_LIMITS);
    if (!snapshot.ok || !isRecord(snapshot.value)) {
      return null;
    }
    const value = snapshot.value;
    const allowed = ['projectId', 'results', 'deadlineIso', 'debounceMinutes', 'unchangedDebounceMinutes', 'excerptsByInvariant', 'verdictHistoryByInvariant'];
    const keys = Object.keys(value);
    if (!keys.every((key) => allowed.includes(key)) || !['projectId', 'results', 'deadlineIso'].every((key) => keys.includes(key))) {
      return null;
    }
    const { projectId, results, deadlineIso } = value;
    if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
      return null;
    }
    if (typeof deadlineIso !== 'string' || !Array.isArray(results) || results.length > INVARIANT_IDS.length) {
      return null;
    }
    const debounceMinutes = keys.includes('debounceMinutes') ? value.debounceMinutes : DEFAULT_DOCTOR_DEBOUNCE_MINUTES;
    if (
      typeof debounceMinutes !== 'number' ||
      !Number.isSafeInteger(debounceMinutes) ||
      debounceMinutes < 0 ||
      debounceMinutes > MAX_DOCTOR_DEBOUNCE_MINUTES
    ) {
      return null;
    }
    const unchangedDebounceMinutes = keys.includes('unchangedDebounceMinutes')
      ? value.unchangedDebounceMinutes
      : DEFAULT_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES;
    if (
      typeof unchangedDebounceMinutes !== 'number' ||
      !Number.isSafeInteger(unchangedDebounceMinutes) ||
      unchangedDebounceMinutes < MIN_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES ||
      unchangedDebounceMinutes > MAX_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES
    ) {
      return null;
    }
    const history = keys.includes('verdictHistoryByInvariant') ? value.verdictHistoryByInvariant : {};
    if (!isRecord(history)) {
      return null;
    }
    const verdictHistory: Record<string, readonly DoctorVerdictCode[]> = {};
    for (const key of Object.keys(history)) {
      const list = stringList(history[key], MAX_VERDICT_HISTORY);
      if (!(INVARIANT_IDS as readonly string[]).includes(key) || list === null || !list.every((v) => VERDICTS.includes(v))) {
        return null;
      }
      verdictHistory[key] = list as readonly DoctorVerdictCode[];
    }
    const excerpts = keys.includes('excerptsByInvariant') ? value.excerptsByInvariant : {};
    if (!isRecord(excerpts)) {
      return null;
    }
    for (const key of Object.keys(excerpts)) {
      if (!(INVARIANT_IDS as readonly string[]).includes(key) || stringList(excerpts[key], MAX_EXCERPTS) === null) {
        return null;
      }
    }
    const seen = new Set<string>();
    const failed: FailedInvariant[] = [];
    let unknownCount = 0;
    for (const entry of results) {
      if (!isRecord(entry)) {
        return null;
      }
      const { id, verdict, evidence, observedAt } = entry;
      if (typeof id !== 'string' || !(INVARIANT_IDS as readonly string[]).includes(id) || seen.has(id)) {
        return null;
      }
      seen.add(id);
      const items = stringList(evidence, MAX_EXCERPTS);
      if (typeof verdict !== 'string' || !VERDICTS.includes(verdict) || items === null || !isZonedIsoDateTime(observedAt)) {
        return null;
      }
      if (verdict === 'unknown') {
        unknownCount += 1;
      } else if (verdict === 'fail') {
        const extra = stringList(excerpts[id], MAX_EXCERPTS) ?? [];
        failed.push({ id: id as InvariantId, observedAt, evidence: [...items, ...extra].slice(0, MAX_EXCERPTS) });
      }
    }
    return { projectId, failed, unknownCount, deadlineIso, debounceMinutes, unchangedDebounceMinutes, verdictHistory };
  }

  /** A fresh clock read and one call-budget decision; re-read before every port call. */
  private budget(
    deadlineIso: string,
  ):
    | { readonly ok: true; readonly nowIso: string; readonly allowed: boolean; readonly timeoutMs: number; readonly reason: 'budget-exhausted' | 'invalid-budget' | null }
    | { readonly ok: false } {
    try {
      const nowIso = this.deps.now();
      if (!isZonedIsoDateTime(nowIso)) {
        return { ok: false };
      }
      const decision = computeCallBudget({ nowIso, deadlineIso, normalTimeoutMs: NORMAL_TIMEOUT_MS });
      return {
        ok: true,
        nowIso,
        allowed: decision.allowed,
        timeoutMs: decision.allowed ? decision.timeoutMs : 0,
        reason: decision.allowed ? null : decision.reason,
      };
    } catch {
      return { ok: false };
    }
  }

  /** Runs one port call inside the remaining budget; a throw or a timeout is `failed`. */
  private async call<T>(deadlineIso: string, fn: () => Promise<T>): Promise<Called<T>> {
    const budget = this.budget(deadlineIso);
    if (!budget.ok) {
      return { kind: 'invalid-clock' };
    }
    if (!budget.allowed) {
      return { kind: 'exhausted' };
    }
    const timedOut = Symbol('timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        fn(),
        new Promise<symbol>((resolve) => {
          timer = setTimeout(() => resolve(timedOut), budget.timeoutMs);
        }),
      ]);
      if (result === timedOut) {
        return { kind: 'failed', timedOut: true };
      }
      return { kind: 'ok', value: result as T };
    } catch {
      return { kind: 'failed', timedOut: false };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

interface RepeatState {
  readonly count: number;
  readonly firstSeenIso: string;
}

/**
 * How many times in a row this exact diagnosis (category and action) has been recorded for the invariant, the new one
 * included, and when the streak began. Escalations, other categories and other actions end the streak; so does a
 * passing verdict in the invariant's history (the history can only lower the count). Pure; never throws.
 */
function repeatOf(
  recent: readonly unknown[],
  bundle: DoctorEvidenceBundle,
  diagnosis: { readonly category: string; readonly action: DoctorSuggestedAction },
  history: readonly DoctorVerdictCode[] | undefined,
  budget: { readonly ok: boolean; readonly nowIso?: string },
): RepeatState | null {
  try {
    if (!budget.ok || typeof budget.nowIso !== 'string') {
      return null;
    }
    const matched: Record<string, unknown>[] = [];
    for (const entry of newestFirst(recent)) {
      if (entry.invariantId !== bundle.invariantId) {
        continue;
      }
      if (entry.escalated !== false || entry.category !== diagnosis.category || entry.action !== diagnosis.action) {
        break;
      }
      matched.push(entry);
    }
    let count = matched.length + 1;
    if (history !== undefined && history.includes('ok')) {
      let trailing = 0;
      for (let index = history.length - 1; index >= 0 && history[index] !== 'ok'; index -= 1) {
        trailing += 1;
      }
      count = Math.max(1, Math.min(count, trailing));
    }
    const oldest = count >= 2 ? matched[count - 2] : undefined;
    const firstSeenIso = oldest !== undefined && typeof oldest.recordedAtIso === 'string' ? oldest.recordedAtIso : budget.nowIso;
    return { count, firstSeenIso };
  } catch {
    return null;
  }
}

/** A row's time; an unreadable time sorts first, so the trigger still sees it and refuses the bad timestamp. */
function recordedAtMs(entry: Record<string, unknown>): number {
  const at = typeof entry.recordedAtIso === 'string' ? Date.parse(entry.recordedAtIso) : Number.NaN;
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

/** The finding rows that are real diagnoses or escalations (not a pending claim), newest first. */
function newestFirst(recent: readonly unknown[]): Record<string, unknown>[] {
  return recent
    .filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.reasonCode !== 'diagnosis-pending')
    .sort((a, b) => recordedAtMs(b) - recordedAtMs(a));
}

export interface DoctorFindingsItem {
  readonly kind: 'finding' | 'not-completed' | 'in-progress';
  readonly invariantId: string;
  readonly recordedAtIso: string;
  readonly category?: unknown;
  readonly action?: unknown;
  readonly confidence?: unknown;
  readonly escalated?: unknown;
  readonly reasonCode?: unknown;
}

export type PresentedDoctorFindings =
  | { readonly outcome: 'unreadable' }
  | { readonly outcome: 'presented'; readonly items: readonly DoctorFindingsItem[]; readonly hiddenClaims: number };

/**
 * The reader view of the findings log: a pending claim row is not a finding. A claim that a later completed row of
 * the same invariant and evidence digest answered is hidden (one claim per completion); an unanswered claim past the
 * lease is `not-completed` and a young one is `in-progress`. Anything it cannot classify is `unreadable`, never
 * hidden and never healthy. Pure; never throws and never echoes a row.
 */
export function presentDoctorFindings(rows: unknown, nowIso: unknown): PresentedDoctorFindings {
  try {
    const nowMs = typeof nowIso === 'string' ? Date.parse(nowIso) : Number.NaN;
    if (!Array.isArray(rows) || Number.isNaN(nowMs)) {
      return { outcome: 'unreadable' };
    }
    const parsed = parseFindingRows(rows);
    if (parsed === null) {
      return { outcome: 'unreadable' };
    }
    const consumed = consumeAnsweredClaims(parsed);
    const items: { readonly at: number; readonly item: DoctorFindingsItem }[] = [];
    for (const entry of parsed) {
      if (!consumed.has(entry)) {
        items.push({ at: entry.atMs, item: itemOf(entry, nowMs) });
      }
    }
    items.sort((a, b) => b.at - a.at);
    return { outcome: 'presented', items: items.map((entry) => entry.item), hiddenClaims: consumed.size };
  } catch {
    return { outcome: 'unreadable' };
  }
}

interface ParsedFindingRow {
  readonly row: Record<string, unknown>;
  readonly invariantId: string;
  readonly recordedAtIso: string;
  readonly atMs: number;
  readonly pending: boolean;
  readonly digest: unknown;
}

/** Every row classified, or null when any row is a hole, not an object, or lacks a usable id or time. */
function parseFindingRows(rows: readonly unknown[]): ParsedFindingRow[] | null {
  const parsed: ParsedFindingRow[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row: unknown = Object.hasOwn(rows, index) ? rows[index] : undefined;
    if (!isRecord(row)) {
      return null;
    }
    const { invariantId, recordedAtIso } = row;
    const atMs = typeof recordedAtIso === 'string' ? Date.parse(recordedAtIso) : Number.NaN;
    if (typeof invariantId !== 'string' || invariantId.length === 0 || typeof recordedAtIso !== 'string' || Number.isNaN(atMs)) {
      return null;
    }
    parsed.push({ row, invariantId, recordedAtIso, atMs, pending: row.reasonCode === 'diagnosis-pending', digest: row.evidenceDigest });
  }
  return parsed;
}

/** True when this pending claim could have been answered by that completion. */
function answers(claim: ParsedFindingRow, completion: ParsedFindingRow): boolean {
  return (
    claim.invariantId === completion.invariantId &&
    typeof claim.digest === 'string' &&
    claim.digest === completion.digest &&
    claim.atMs <= completion.atMs
  );
}

/** One to one: each completion, oldest first, consumes the latest unconsumed claim that could have answered it. */
function consumeAnsweredClaims(parsed: readonly ParsedFindingRow[]): Set<ParsedFindingRow> {
  const consumed = new Set<ParsedFindingRow>();
  const claims = parsed.filter((entry) => entry.pending);
  const completions = parsed.filter((entry) => !entry.pending).sort((a, b) => a.atMs - b.atMs);
  for (const completion of completions) {
    const candidates = claims.filter((claim) => !consumed.has(claim) && answers(claim, completion));
    const best = candidates.reduce<ParsedFindingRow | undefined>((latest, claim) => (latest === undefined || claim.atMs >= latest.atMs ? claim : latest), undefined);
    if (best !== undefined) {
      consumed.add(best);
    }
  }
  return consumed;
}

function itemOf(entry: ParsedFindingRow, nowMs: number): DoctorFindingsItem {
  if (entry.pending) {
    const kind = nowMs - entry.atMs >= PENDING_CLAIM_LEASE_MS ? 'not-completed' : 'in-progress';
    return { kind, invariantId: entry.invariantId, recordedAtIso: entry.recordedAtIso };
  }
  const { category, action, confidence, escalated, reasonCode } = entry.row;
  return { kind: 'finding', invariantId: entry.invariantId, recordedAtIso: entry.recordedAtIso, category, action, confidence, escalated, reasonCode };
}
