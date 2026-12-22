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

import {
  applyAdvisoryVerdict,
  computeMaterialSignature,
  evaluateAdvisoryStaleness,
  recordAdvisoryDoctorAsk,
  shouldAskDoctorForAdvisory,
  type AdvisoryCondition,
} from '../../domain/advisory-condition.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { computeCallBudget } from '../../domain/daemon-tick.js';
import { INVARIANT_IDS, type InvariantId } from '../../domain/invariant-checks.js';
import {
  buildDoctorEvidenceBundle,
  computeEvidenceDigest,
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
import type { AdvisoryStoreLoadResult, AdvisoryStorePort } from '../ports/out/AdvisoryStorePort.out-port.js';
import type {
  AttentionRecordPort,
  DoctorAttentionBody,
  DoctorClearAttentionBody,
} from '../ports/out/AttentionRecordPort.out-port.js';
import type { DoctorDiagnosisPort } from '../ports/out/DoctorDiagnosisPort.out-port.js';
import type { DoctorNotification, DoctorNotifierPort } from '../ports/out/DoctorNotifierPort.out-port.js';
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
  readonly advisoryStore?: AdvisoryStorePort;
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

type AdvisoryVerdict = 'ok' | 'fail' | 'unknown';

interface ValidatedResult extends FailedInvariant {
  readonly verdict: AdvisoryVerdict;
}

interface ValidatedRequest {
  readonly projectId: string;
  readonly failed: readonly FailedInvariant[];
  readonly results: readonly ValidatedResult[];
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

/** A queued notice and whether it announces a recovery (whose attention item is already cleared). */
interface PendingNotice {
  readonly notification: DoctorNotification;
  readonly recovered: boolean;
  /**
   * Whether the record this notice belongs to still had unsaved changes when the notice was queued:
   * then the notice goes only if the closing save works. A notice whose record was already saved
   * at that state goes whatever happens to other records afterwards.
   */
  readonly needsSave: boolean;
}

/**
 * What an asked advisory still owes when the pass ends: its attention item, and its notice when it opened
 * or escalated. Set once the ask is saved, cleared once the item was raised, and paid by the closing step.
 */
interface OwedReport {
  readonly invariantId: InvariantId;
  readonly summary: string;
  readonly notification: DoctorNotification | null;
  /** False until the diagnosis ended: then the closing step counts the escalation itself. */
  readonly counted: boolean;
  /** The row that ends the ask's `diagnosis-pending` row; null once it was written. */
  readonly closingRow: DoctorFindingRecord | null;
}

/** True when the newest claim of a check has no later row: its pass was killed before it could report. */
function hasUnfinishedClaim(findings: readonly unknown[], invariantId: InvariantId): boolean {
  const own = findings.filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.invariantId === invariantId);
  const newest = (rows: readonly Record<string, unknown>[]): number =>
    rows.reduce((latest, row) => Math.max(latest, recordedAtMs(row)), Number.NEGATIVE_INFINITY);
  const claims = own.filter((row) => row.reasonCode === 'diagnosis-pending');
  return claims.length > 0 && newest(claims) > newest(own.filter((row) => row.reasonCode !== 'diagnosis-pending'));
}

/** The fixed time kept back from the pass budget for the last save and the queued notices. */
const FINISH_RESERVE_MS = 5000;

/** The deadline of the closing step: the pass deadline plus its own small reserve. */
function reserveDeadline(deadlineIso: string): string {
  return new Date(Date.parse(deadlineIso) + FINISH_RESERVE_MS).toISOString();
}

interface AdvisoryPass {
  readonly validated: ValidatedRequest;
  readonly counters: Counters;
  readonly records: Map<string, AdvisoryCondition>;
  revision: number;
  dirty: boolean;
  finalSaveRequired: boolean;
  findingsRead: boolean;
  findingsUnavailable: boolean;
  recentFindings: readonly unknown[] | null;
  readonly pendingNotifications: PendingNotice[];
  owed: OwedReport | null;
}

type AdvisoryStop =
  | { readonly kind: 'done' }
  | { readonly kind: 'stop'; readonly result: DiagnoseInvariantFailureResult };

type AdvisorySave =
  | { readonly kind: 'ok' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'stop'; readonly result: DiagnoseInvariantFailureResult };

class Counters {
  diagnosed = 0;
  debounced = 0;
  escalated = 0;
  recovered = 0;
  attentionFailures = 0;
  findingsFailures = 0;
  notifyFailures = 0;
  findingsLogUnavailable = false;
  advisoryStoreUnavailable = false;
  /** A throw inside the pass loop: counted for the exit code only, not part of the answer's counts. */
  internalFailures = 0;
  constructor(
    readonly unknownCount: number,
    readonly advisoryEnabled = false,
  ) {}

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
      ...(this.advisoryEnabled
        ? { recovered: this.recovered, advisoryStoreUnavailable: this.advisoryStoreUnavailable }
        : {}),
    };
  }

  clean(): boolean {
    return (
      this.escalated === 0 &&
      this.attentionFailures === 0 &&
      this.findingsFailures === 0 &&
      this.notifyFailures === 0 &&
      !this.findingsLogUnavailable &&
      !this.advisoryStoreUnavailable &&
      this.internalFailures === 0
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

function advisoryKey(projectId: string, invariantId: InvariantId): string {
  return `${projectId}\u0000${invariantId}`;
}

function isActiveAdvisory(condition: AdvisoryCondition): boolean {
  return condition.state === 'open' || condition.state === 'acknowledged' || condition.state === 'acting';
}

/** The failed-verdict count before this verdict, capped at the two failures before an opening. */
function trailingFailStreak(history: readonly DoctorVerdictCode[] | undefined, current: AdvisoryVerdict): number {
  if (history === undefined) {
    return 0;
  }
  const effective = history.length > 0 && history[history.length - 1] === current ? history.slice(0, -1) : history;
  let count = 0;
  for (let index = effective.length - 1; index >= 0; index -= 1) {
    if (effective[index] !== 'fail') {
      break;
    }
    count += 1;
  }
  return Math.min(2, count);
}

function isLoadedAdvisoryState(value: AdvisoryStoreLoadResult | null): value is Extract<AdvisoryStoreLoadResult, { outcome: 'loaded' }> {
  if (value === null || !isRecord(value) || value.outcome !== 'loaded') {
    return false;
  }
  return Number.isSafeInteger(value.revision) && (value.revision as number) >= 0 && Array.isArray(value.records);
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
    const counters = new Counters(validated.unknownCount, this.deps.advisoryStore !== undefined);
    const first = this.budget(validated.deadlineIso);
    if (!first.ok) {
      return refuse('invalid-clock');
    }
    if (first.reason === 'invalid-budget') {
      return refuse('invalid-deadline');
    }
    if (this.deps.advisoryStore === undefined) {
      return this.runLegacy(validated, counters, first.nowIso, first.allowed);
    }
    return this.runAdvisory(validated, counters, first.nowIso, first.allowed);
  }

  /** The original findings-log-debounced flow, used unchanged when no advisory store is configured. */
  private async runLegacy(
    validated: ValidatedRequest,
    counters: Counters,
    nowIso: string,
    allowed: boolean,
  ): Promise<DiagnoseInvariantFailureResult> {
    if (validated.failed.length === 0) {
      return { outcome: 'completed', exitCode: 0, ...counters.snapshot() };
    }
    if (!allowed) {
      return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
    }

    const lookbackMinutes = Math.max(validated.debounceMinutes, validated.unchangedDebounceMinutes);
    const sinceIso = new Date(Date.parse(nowIso) - lookbackMinutes * 60_000).toISOString();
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

  /** The advisory-gated flow. It reads and writes the advisory store beside the existing doctor path. */
  private async runAdvisory(
    validated: ValidatedRequest,
    counters: Counters,
    nowIso: string,
    allowed: boolean,
  ): Promise<DiagnoseInvariantFailureResult> {
    if (validated.results.length === 0) {
      return { outcome: 'completed', exitCode: 0, ...counters.snapshot() };
    }
    if (!allowed) {
      return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
    }

    const store = this.deps.advisoryStore;
    const loadedCall = await this.call(validated.deadlineIso, () => {
      if (store === undefined || typeof store.load !== 'function') {
        throw new Error('advisory store unavailable');
      }
      return store.load();
    });
    if (loadedCall.kind === 'invalid-clock') {
      return refuse('invalid-clock');
    }
    if (loadedCall.kind === 'exhausted') {
      // The store was never asked, so nothing is known about it.
      return { outcome: 'budget-exhausted', exitCode: 1, ...counters.snapshot() };
    }
    const loaded = loadedCall.kind === 'ok' ? loadedCall.value : null;
    if (!isLoadedAdvisoryState(loaded)) {
      return this.failAdvisoryStore(validated, counters, 'advisory-store-unreadable');
    }

    const records = new Map<string, AdvisoryCondition>();
    let staleChanged = false;
    for (const raw of loaded.records) {
      if (!isRecord(raw) || typeof raw.projectId !== 'string' || !PROJECT_ID_PATTERN.test(raw.projectId)) {
        return this.failAdvisoryStore(validated, counters, 'advisory-store-unreadable');
      }
      if (typeof raw.invariantId !== 'string' || !(INVARIANT_IDS as readonly string[]).includes(raw.invariantId)) {
        return this.failAdvisoryStore(validated, counters, 'advisory-store-unreadable');
      }
      const key = advisoryKey(raw.projectId, raw.invariantId as InvariantId);
      if (records.has(key)) {
        return this.failAdvisoryStore(validated, counters, 'advisory-store-unreadable');
      }
      const stale = evaluateAdvisoryStaleness({ condition: raw, nowIso }, this.deps.isProxy ?? NO_DETECTOR);
      if (!stale.ok || stale.condition === null) {
        return this.failAdvisoryStore(validated, counters, 'advisory-store-unreadable');
      }
      records.set(key, stale.condition);
      staleChanged = staleChanged || stale.condition.state !== raw.state;
    }

    const pass: AdvisoryPass = {
      validated,
      counters,
      records,
      revision: loaded.revision,
      dirty: staleChanged,
      finalSaveRequired: false,
      findingsRead: false,
      findingsUnavailable: false,
      recentFindings: null,
      pendingNotifications: [],
      owed: null,
    };
    let outcome: DiagnoseInvariantFailureResult | null = null;
    try {
      for (const result of validated.results) {
        // The store rule for the whole pass, in this one place: once the store is unavailable nothing
        // more is judged (no model call, no new item), and the pass goes straight to its closing step.
        if (pass.counters.advisoryStoreUnavailable) {
          break;
        }
        outcome = await this.handleAdvisoryResult(pass, result);
        if (outcome !== null) {
          break;
        }
      }
    } catch {
      // A throw is one more way out of the loop, not a way out of the pass: the closing step still runs.
      counters.internalFailures += 1;
    }
    return this.finishAdvisoryPass(pass, outcome);
  }

  /**
   * The ONE way out of an advisory pass after its first side effect, whatever ended the loop (every
   * result handled, the budget, a refused clock, a model timeout, a stop from a port, a throw or a
   * conflicting save). In this order: save the changed records (unless the store is unavailable);
   * send every queued notice whose own record was saved at the state it belongs to (already, or by that closing save); then answer the reason. The save and the
   * notices run inside their own small reserve past the pass deadline, so a budget that ended the
   * loop does not lose them.
   *
   * A notice that cannot be sent stays visible: an opening or an escalation has its attention item
   * (raised before the notice was queued, and carrying the finding); a recovery has no item left
   * (it was cleared), so the unsent notice raises the item again with a summary that says the
   * recovery notice is owed. Nothing is stored on the record for this: the stored shape is unchanged.
   */
  private async finishAdvisoryPass(
    pass: AdvisoryPass,
    outcome: DiagnoseInvariantFailureResult | null,
  ): Promise<DiagnoseInvariantFailureResult> {
    const closing = reserveDeadline(pass.validated.deadlineIso);
    let closingSaved = !pass.dirty && !pass.finalSaveRequired;
    let closingStop: DiagnoseInvariantFailureResult | null = null;
    if (!closingSaved && !pass.counters.advisoryStoreUnavailable) {
      const saved = await this.saveAdvisoryRecords(pass, closing);
      closingSaved = saved.kind === 'ok';
      if (saved.kind === 'stop') {
        // The reserve ran out or the clock was unreadable: a dirty record was not saved, which is
        // the same unavailable store as a refused save, with its own reason in the answer.
        pass.counters.advisoryStoreUnavailable = true;
        closingStop = saved.result;
      }
    }
    await this.payOwedReport(pass, closing);
    for (const notice of pass.pendingNotifications) {
      // Each notice goes when ITS record was saved at the state it belongs to: already saved when it
      // was queued, or saved by the closing save. The others are dropped (their attention item stands).
      if (notice.needsSave && !closingSaved) {
        continue;
      }
      const sent = await this.notifyAdvisory(pass, notice.notification, closing);
      if (!sent && notice.recovered) {
        await this.raiseAdvisoryAttention(
          pass,
          notice.notification.invariantId as InvariantId,
          `${notice.notification.invariantId}: recovered; the recovery notice could not be sent.`,
          closing,
        );
      }
    }
    pass.pendingNotifications.length = 0;
    if (closingStop !== null && (outcome === null || outcome.outcome === 'completed')) {
      return closingStop.outcome === 'refused'
        ? closingStop
        : { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() };
    }
    if (outcome === null || outcome.outcome === 'completed') {
      return this.finish(pass.counters);
    }
    return outcome.outcome === 'budget-exhausted'
      ? { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() }
      : outcome;
  }

  /**
   * Raises the attention item of an asked advisory whose pass ended before it could, and queues its notice.
   * Its ask is already saved, so a later pass is held back by the backoff and would not raise it.
   */
  private async payOwedReport(pass: AdvisoryPass, closing: string): Promise<void> {
    const owed = pass.owed;
    if (owed === null) {
      return;
    }
    pass.owed = null;
    if (!owed.counted) {
      pass.counters.escalated += 1;
    }
    const raised = await this.raiseAdvisoryAttention(pass, owed.invariantId, owed.summary, closing);
    if (raised.kind === 'stop') {
      pass.counters.attentionFailures += 1;
    }
    if (owed.closingRow !== null) {
      await this.append(pass.validated, pass.counters, owed.closingRow, closing);
    }
    if (owed.notification !== null) {
      pass.pendingNotifications.push({ notification: owed.notification, recovered: false, needsSave: false });
    }
  }

  /** Fails closed with attention only: an unreadable store never notifies every pass. */
  private async failAdvisoryStore(
    validated: ValidatedRequest,
    counters: Counters,
    reasonCode: string,
  ): Promise<DiagnoseInvariantFailureResult> {
    counters.advisoryStoreUnavailable = true;
    for (const result of validated.results) {
      if (result.verdict !== 'fail') {
        continue;
      }
      const stopped = await this.escalateOnly(validated, result, reasonCode, counters);
      if (stopped !== null) {
        return stopped;
      }
    }
    return this.finish(counters);
  }

  /** Advances one validated invariant through ADV1's advisory state machine. */
  private async handleAdvisoryResult(
    pass: AdvisoryPass,
    result: ValidatedResult,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const budget = this.budget(pass.validated.deadlineIso);
    if (!budget.ok) {
      return refuse('invalid-clock');
    }
    if (!budget.allowed) {
      return { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() };
    }
    const nowIso = budget.nowIso;
    const key = advisoryKey(pass.validated.projectId, result.id);
    const existing = pass.records.get(key) ?? null;

    if (result.verdict === 'fail') {
      return this.handleAdvisoryFailure(pass, result, existing, nowIso);
    }
    if (existing === null || !isActiveAdvisory(existing)) {
      return null;
    }
    const transition = applyAdvisoryVerdict(
      {
        condition: existing,
        projectId: pass.validated.projectId,
        invariantId: result.id,
        verdict: result.verdict,
        materialSignature: existing.materialSignature,
        nowIso,
      },
      this.deps.isProxy ?? NO_DETECTOR,
    );
    if (!transition.ok || transition.condition === null) {
      pass.counters.advisoryStoreUnavailable = true;
      return this.finish(pass.counters);
    }
    if (result.verdict === 'ok' && transition.condition.state === 'recovered') {
      return this.recoverAdvisory(pass, result.id, key, existing, transition.condition);
    }
    pass.records.set(key, transition.condition);
    pass.dirty = true;
    return null;
  }

  /**
   * Recovers one advisory: the recovered record is saved FIRST, then the attention item is cleared and
   * the notice queued. A crash or a budget that ends between the two leaves a recovered record with an
   * attention item still raised, never an active advisory whose attention is gone. When the clearance
   * fails the record goes back to its active state and the next ok pass retries it.
   */
  private async recoverAdvisory(
    pass: AdvisoryPass,
    invariantId: InvariantId,
    key: string,
    existing: AdvisoryCondition,
    recovered: AdvisoryCondition,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    pass.records.set(key, recovered);
    pass.dirty = true;
    const saved = await this.saveAdvisoryRecords(pass);
    if (saved.kind === 'stop') {
      return saved.result;
    }
    if (saved.kind !== 'ok') {
      // Not saved, so not recovered: the record stays as it was and nothing is cleared.
      pass.records.set(key, existing);
      return null;
    }
    const cleared = await this.clearAdvisoryAttention(pass, invariantId);
    if (cleared.kind === 'stop') {
      return cleared.result;
    }
    if (cleared.kind === 'failed') {
      pass.counters.attentionFailures += 1;
      pass.records.set(key, { ...recovered, state: existing.state, recoveredAtIso: null });
      pass.dirty = true;
      return null;
    }
    pass.counters.recovered += 1;
    pass.pendingNotifications.push({
      notification: { projectId: pass.validated.projectId, invariantId, action: 'none', escalated: false },
      recovered: true,
      needsSave: pass.dirty,
    });
    return null;
  }

  /** Applies a failed verdict and applies ADV1's model-ask gate. */
  private async handleAdvisoryFailure(
    pass: AdvisoryPass,
    result: ValidatedResult,
    existing: AdvisoryCondition | null,
    nowIso: string,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const signature = computeMaterialSignature(
      { invariantId: result.id, evidence: result.evidence },
      this.deps.isProxy ?? NO_DETECTOR,
    );
    if (!signature.ok) {
      return this.escalateOnly(pass.validated, result, `advisory-signature-${signature.reason}`, pass.counters);
    }
    const transition = applyAdvisoryVerdict(
      {
        condition: existing,
        projectId: pass.validated.projectId,
        invariantId: result.id,
        verdict: 'fail',
        materialSignature: signature.signature,
        nowIso,
        // A blind check is a failure only after a run of `unknown` verdicts: it has already waited its turn.
        priorFailStreak: isBlindDrivenEvidence(result.evidence)
          ? 2
          : trailingFailStreak(pass.validated.verdictHistory[result.id], result.verdict),
      },
      this.deps.isProxy ?? NO_DETECTOR,
    );
    if (!transition.ok || transition.condition === null) {
      if (!transition.ok) {
        pass.counters.advisoryStoreUnavailable = true;
        const stopped = await this.escalateOnly(pass.validated, result, 'advisory-store-unreadable', pass.counters);
        return stopped ?? this.finish(pass.counters);
      }
      pass.counters.debounced += 1;
      return null;
    }
    const key = advisoryKey(pass.validated.projectId, result.id);
    pass.records.set(key, transition.condition);
    pass.dirty = true;

    const ask = shouldAskDoctorForAdvisory(
      {
        condition: transition.condition,
        currentSignature: signature.signature,
        nowIso,
      },
      this.deps.isProxy ?? NO_DETECTOR,
    );
    if (!ask.ok) {
      pass.counters.advisoryStoreUnavailable = true;
      const stopped = await this.escalateOnly(pass.validated, result, 'advisory-store-unreadable', pass.counters);
      return stopped ?? this.finish(pass.counters);
    }
    if (!ask.ask) {
      pass.counters.debounced += 1;
      return this.reportInterruptedAsk(pass, result, nowIso);
    }
    const opening = transition.notify === 'open' || ask.reason === 'initial-open';
    return this.askAdvisoryModel(pass, result, transition.condition, signature.signature, opening);
  }

  /**
   * An earlier pass that was killed after its ask was saved left a `diagnosis-pending` row and no attention
   * item, and the saved ask holds the next one back. The doctor's lock admits one pass at a time, so such a row
   * is never a pass still at work. The row is closed after the item was raised: a second kill only repeats this.
   */
  private async reportInterruptedAsk(
    pass: AdvisoryPass,
    result: ValidatedResult,
    nowIso: string,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const recent = await this.recentAdvisoryFindings(pass);
    if (recent.kind === 'stop') {
      return recent.result;
    }
    if (recent.kind === 'failed') {
      pass.counters.findingsLogUnavailable = true;
      return null;
    }
    if (!hasUnfinishedClaim(recent.findings, result.id)) {
      return null;
    }
    const reasonCode = 'diagnosis-interrupted';
    const text = `Reason ${reasonCode}.`;
    pass.counters.escalated += 1;
    const raised = await this.raiseAdvisoryAttention(pass, result.id, attentionSummary(result.id, 'none', true, text, 'none'));
    if (raised.kind === 'stop') {
      return raised.result;
    }
    const digest = computeEvidenceDigest(result.id, result.evidence);
    const closed = await this.append(pass.validated, pass.counters, {
      invariantId: result.id,
      evidenceDigest: digest,
      recordedAtIso: nowIso,
      category: 'escalated',
      confidence: 0,
      action: 'none',
      summary: text,
      escalated: true,
      reasonCode,
      ...this.identity(),
    });
    if (closed.kind === 'stop') {
      return closed.result;
    }
    pass.pendingNotifications.push({
      notification: { projectId: pass.validated.projectId, invariantId: result.id, action: 'none', escalated: true },
      recovered: false,
      needsSave: false,
    });
    return null;
  }

  /** Claims, persists and asks the model only when ADV1's gate allows it. */
  private async askAdvisoryModel(
    pass: AdvisoryPass,
    result: ValidatedResult,
    condition: AdvisoryCondition,
    currentSignature: string,
    opening: boolean,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const recent = await this.recentAdvisoryFindings(pass);
    if (recent.kind === 'stop') {
      return recent.result;
    }
    if (recent.kind === 'failed') {
      pass.counters.findingsLogUnavailable = true;
      return this.escalateOnly(pass.validated, result, 'findings-log-unreadable', pass.counters);
    }

    const priorFindings = newestFirst(recent.findings)
      .filter((entry) => entry.invariantId === result.id && typeof entry.summary === 'string')
      .slice(0, MAX_PRIOR_FINDINGS)
      .map((entry) => entry.summary as string);
    const built = buildDoctorEvidenceBundle(
      {
        id: result.id,
        observedAt: result.observedAt,
        evidence: result.evidence,
        ...((pass.validated.verdictHistory[result.id]?.length ?? 0) > 0
          ? { verdictHistory: pass.validated.verdictHistory[result.id] }
          : {}),
        priorFindings,
      },
      this.deps.isProxy,
    );
    if (!built.ok) {
      return this.escalateOnly(pass.validated, result, `bundle-${built.reason}`, pass.counters);
    }
    const bundle = built.bundle;

    const claimTime = this.budget(pass.validated.deadlineIso);
    if (!claimTime.ok) {
      return refuse('invalid-clock');
    }
    if (!claimTime.allowed) {
      return { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() };
    }
    const claimed = await this.append(pass.validated, pass.counters, {
      invariantId: bundle.invariantId,
      evidenceDigest: bundle.evidenceDigest,
      recordedAtIso: claimTime.nowIso,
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
      return this.escalateOnly(pass.validated, result, 'findings-log-unwritable', pass.counters);
    }

    const asked = recordAdvisoryDoctorAsk(
      {
        condition,
        askedSignature: currentSignature,
        nowIso: claimTime.nowIso,
        escalated: false,
      },
      this.deps.isProxy ?? NO_DETECTOR,
    );
    if (!asked.ok || asked.condition === null) {
      pass.counters.advisoryStoreUnavailable = true;
      return null;
    }
    pass.records.set(advisoryKey(pass.validated.projectId, result.id), asked.condition);
    pass.dirty = true;
    const preSaved = await this.saveAdvisoryRecords(pass);
    if (preSaved.kind === 'stop') {
      return preSaved.result;
    }
    if (preSaved.kind !== 'ok') {
      return this.recordUnsavedAsk(pass, result, bundle);
    }
    pass.finalSaveRequired = true;
    const unfinished: DoctorNotification = { projectId: pass.validated.projectId, invariantId: result.id, action: 'none', escalated: true };
    pass.owed = {
      invariantId: result.id,
      summary: attentionSummary(result.id, 'none', true, 'Reason diagnosis-unfinished.', 'none'),
      notification: unfinished,
      counted: false,
      closingRow: {
        invariantId: bundle.invariantId,
        evidenceDigest: bundle.evidenceDigest,
        recordedAtIso: claimTime.nowIso,
        category: 'escalated',
        confidence: 0,
        action: 'none',
        summary: 'Reason diagnosis-unfinished.',
        escalated: true,
        reasonCode: 'diagnosis-unfinished',
        ...this.identity(),
      },
    };

    const answered = await this.call(pass.validated.deadlineIso, () =>
      this.deps.diagnosis.diagnose(bundle, pass.validated.deadlineIso),
    );
    if (answered.kind === 'invalid-clock') {
      return refuse('invalid-clock');
    }
    if (answered.kind === 'exhausted') {
      return { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() };
    }

    let diagnosis: {
      readonly category: string;
      readonly confidence: number;
      readonly action: DoctorSuggestedAction;
      readonly nextCheck: DoctorNextCheck;
      readonly summary: string;
    } | null = null;
    let reasonCode: string;
    if (answered.kind === 'failed') {
      reasonCode = answered.timedOut ? 'diagnosis-timeout' : 'diagnosis-failed';
    } else {
      const outcome = answered.value;
      if (!isRecord(outcome) || outcome.outcome !== 'answered') {
        reasonCode = isRecord(outcome) && outcome.outcome === 'timeout' ? 'diagnosis-timeout' : 'diagnosis-unavailable';
      } else {
        const parsed = parseDoctorDiagnosisAnswer(
          outcome.answer,
          { invariantId: bundle.invariantId, blindDriven: isBlindDrivenEvidence(bundle.excerpts) },
          this.deps.isProxy,
        );
        if (!parsed.ok) {
          reasonCode = `answer-${parsed.reason}`;
        } else {
          diagnosis = parsed.diagnosis;
          reasonCode = 'diagnosed';
        }
      }
    }

    const escalated = diagnosis === null;
    if (escalated) {
      pass.counters.escalated += 1;
    } else {
      pass.counters.diagnosed += 1;
    }
    const action: DoctorSuggestedAction = diagnosis === null ? 'none' : diagnosis.action;
    const text = diagnosis === null ? `Reason ${reasonCode}.` : diagnosis.summary;
    const summary = attentionSummary(result.id, action, escalated, text, diagnosis === null ? 'none' : diagnosis.nextCheck);
    const notification: DoctorNotification = { projectId: pass.validated.projectId, invariantId: result.id, action, escalated };
    const row: DoctorFindingRecord = {
      invariantId: bundle.invariantId,
      evidenceDigest: bundle.evidenceDigest,
      recordedAtIso: claimTime.nowIso,
      category: diagnosis === null ? 'escalated' : diagnosis.category,
      confidence: diagnosis === null ? 0 : diagnosis.confidence,
      action,
      summary: text,
      escalated,
      reasonCode: diagnosis === null ? reasonCode : null,
      ...this.identity(),
    };
    const owed: OwedReport = {
      invariantId: result.id,
      summary,
      notification: opening || escalated ? notification : null,
      counted: true,
      closingRow: row,
    };
    pass.owed = owed;
    const completionTime = this.budget(pass.validated.deadlineIso);
    if (!completionTime.ok) {
      return refuse('invalid-clock');
    }
    if (!completionTime.allowed) {
      return { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() };
    }
    const stored = await this.append(pass.validated, pass.counters, { ...row, recordedAtIso: completionTime.nowIso });
    if (stored.kind === 'stop') {
      return stored.result;
    }

    if (stored.ok) {
      pass.owed = { ...owed, closingRow: null };
    }
    const attention = await this.raiseAdvisoryAttention(pass, result.id, summary);
    if (attention.kind === 'stop') {
      return attention.result;
    }
    pass.owed = null;
    if (stored.ok && (opening || escalated)) {
      pass.pendingNotifications.push({ notification, recovered: false, needsSave: pass.dirty });
    }
    return null;
  }

  /**
   * The ask could not be saved, so the model is not asked. The claim row gets its closing row, and the
   * attention item is raised without a notice: the next pass tries again and only refreshes the item.
   */
  private async recordUnsavedAsk(
    pass: AdvisoryPass,
    result: ValidatedResult,
    bundle: DoctorEvidenceBundle,
  ): Promise<DiagnoseInvariantFailureResult | null> {
    const reasonCode = 'advisory-store-unwritable';
    const now = this.budget(pass.validated.deadlineIso);
    if (!now.ok) {
      return refuse('invalid-clock');
    }
    const closed = await this.append(pass.validated, pass.counters, {
      invariantId: bundle.invariantId,
      evidenceDigest: bundle.evidenceDigest,
      recordedAtIso: now.nowIso,
      category: 'escalated',
      confidence: 0,
      action: 'none',
      summary: `Reason ${reasonCode}.`,
      escalated: true,
      reasonCode,
      ...this.identity(),
    });
    if (closed.kind === 'stop') {
      return closed.result;
    }
    return this.escalateOnly(pass.validated, result, reasonCode, pass.counters, bundle);
  }

  /** Reads recent findings at most once per advisory pass. */
  private async recentAdvisoryFindings(
    pass: AdvisoryPass,
  ): Promise<
    | { readonly kind: 'ok'; readonly findings: readonly unknown[] }
    | { readonly kind: 'failed' }
    | { readonly kind: 'stop'; readonly result: DiagnoseInvariantFailureResult }
  > {
    if (pass.findingsRead) {
      return pass.findingsUnavailable
        ? { kind: 'failed' }
        : { kind: 'ok', findings: pass.recentFindings ?? [] };
    }
    pass.findingsRead = true;
    const now = this.budget(pass.validated.deadlineIso);
    if (!now.ok) {
      return { kind: 'stop', result: refuse('invalid-clock') };
    }
    if (!now.allowed) {
      return { kind: 'stop', result: { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() } };
    }
    const lookbackMinutes = Math.max(pass.validated.debounceMinutes, pass.validated.unchangedDebounceMinutes);
    const sinceIso = new Date(Date.parse(now.nowIso) - lookbackMinutes * 60_000).toISOString();
    const listed = await this.call(pass.validated.deadlineIso, () => this.deps.findingsLog.listRecentFindings({ sinceIso }));
    if (listed.kind === 'invalid-clock') {
      return { kind: 'stop', result: refuse('invalid-clock') };
    }
    if (listed.kind === 'exhausted') {
      return { kind: 'stop', result: { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() } };
    }
    if (
      listed.kind === 'failed' ||
      !isRecord(listed.value) ||
      listed.value.outcome !== 'listed' ||
      !Array.isArray(listed.value.findings)
    ) {
      pass.findingsUnavailable = true;
      return { kind: 'failed' };
    }
    pass.recentFindings = listed.value.findings;
    return { kind: 'ok', findings: listed.value.findings };
  }

  /** Saves all advisory records with the latest revision obtained in this pass. */
  private async saveAdvisoryRecords(
    pass: AdvisoryPass,
    deadlineIso: string = pass.validated.deadlineIso,
  ): Promise<AdvisorySave> {
    const store = this.deps.advisoryStore;
    const saved = await this.call(deadlineIso, () => {
      if (store === undefined || typeof store.save !== 'function') {
        throw new Error('advisory store unavailable');
      }
      return store.save([...pass.records.values()], pass.revision);
    });
    if (saved.kind === 'invalid-clock') {
      return { kind: 'stop', result: refuse('invalid-clock') };
    }
    if (saved.kind === 'exhausted') {
      return { kind: 'stop', result: { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() } };
    }
    if (
      saved.kind === 'failed' ||
      !isRecord(saved.value) ||
      saved.value.outcome !== 'saved' ||
      !Number.isSafeInteger(saved.value.revision) ||
      (saved.value.revision as number) < 0
    ) {
      pass.counters.advisoryStoreUnavailable = true;
      return { kind: 'failed' };
    }
    pass.revision = saved.value.revision as number;
    pass.dirty = false;
    return { kind: 'ok' };
  }

  /** Raises or refreshes one attention item for an advisory diagnosis. */
  private async raiseAdvisoryAttention(
    pass: AdvisoryPass,
    invariantId: InvariantId,
    summary: string,
    deadlineIso: string = pass.validated.deadlineIso,
  ): Promise<AdvisoryStop> {
    const body: DoctorAttentionBody = {
      projectId: pass.validated.projectId,
      kind: `invariant-doctor-${invariantId.toLowerCase()}` as DoctorAttentionBody['kind'],
      subject: { kind: 'project', ref: pass.validated.projectId },
      workOrderId: null,
      summary,
    };
    const raised = await this.call(deadlineIso, () => this.deps.attention.recordAttention(body));
    if (raised.kind === 'invalid-clock') {
      return { kind: 'stop', result: refuse('invalid-clock') };
    }
    if (raised.kind === 'exhausted') {
      return { kind: 'stop', result: { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() } };
    }
    if (raised.kind === 'failed' || !isRecord(raised.value) || !ATTENTION_OK.includes(String(raised.value.outcome))) {
      pass.counters.attentionFailures += 1;
    }
    return { kind: 'done' };
  }

  /** Clears one attention item after three ok verdicts. */
  private async clearAdvisoryAttention(
    pass: AdvisoryPass,
    invariantId: InvariantId,
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'failed' }
    | { readonly kind: 'stop'; readonly result: DiagnoseInvariantFailureResult }
  > {
    const clear = this.deps.attention.clearAttention;
    if (typeof clear !== 'function') {
      return { kind: 'failed' };
    }
    const body: DoctorClearAttentionBody = {
      projectId: pass.validated.projectId,
      kind: `invariant-doctor-${invariantId.toLowerCase()}` as DoctorClearAttentionBody['kind'],
      subject: { kind: 'project', ref: pass.validated.projectId },
    };
    const cleared = await this.call(pass.validated.deadlineIso, () => clear.call(this.deps.attention, body));
    if (cleared.kind === 'invalid-clock') {
      return { kind: 'stop', result: refuse('invalid-clock') };
    }
    if (cleared.kind === 'exhausted') {
      return { kind: 'stop', result: { outcome: 'budget-exhausted', exitCode: 1, ...pass.counters.snapshot() } };
    }
    if (
      cleared.kind === 'failed' ||
      !isRecord(cleared.value) ||
      !['cleared', 'unchanged', 'not-found'].includes(String(cleared.value.outcome))
    ) {
      return { kind: 'failed' };
    }
    return { kind: 'ok' };
  }

  /** Sends one advisory notification after the advisory state was persisted. */
  private async notifyAdvisory(
    pass: AdvisoryPass,
    notification: DoctorNotification,
    deadlineIso: string = pass.validated.deadlineIso,
  ): Promise<boolean> {
    const notifier = this.deps.notifier;
    if (notifier === undefined || typeof notifier.notify !== 'function') {
      return true;
    }
    const sent = await this.call(deadlineIso, () => notifier.notify!(notification));
    if (sent.kind === 'ok' && isRecord(sent.value) && sent.value.outcome === 'sent') {
      return true;
    }
    pass.counters.notifyFailures += 1;
    return false;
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
    deadlineIso: string = validated.deadlineIso,
  ): Promise<{ readonly kind: 'done'; readonly ok: boolean } | { readonly kind: 'stop'; readonly result: DiagnoseInvariantFailureResult }> {
    const appended = await this.call(deadlineIso, () => this.deps.findingsLog.appendFinding(record));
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
    const validatedResults: ValidatedResult[] = [];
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
      }
      const extra = verdict === 'fail' ? stringList(excerpts[id], MAX_EXCERPTS) ?? [] : [];
      const validatedEvidence = [...items, ...extra].slice(0, MAX_EXCERPTS);
      validatedResults.push({ id: id as InvariantId, verdict: verdict as AdvisoryVerdict, observedAt, evidence: validatedEvidence });
      if (verdict === 'fail') {
        failed.push({ id: id as InvariantId, observedAt, evidence: validatedEvidence });
      }
    }
    return { projectId, failed, results: validatedResults, unknownCount, deadlineIso, debounceMinutes, unchangedDebounceMinutes, verdictHistory };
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
