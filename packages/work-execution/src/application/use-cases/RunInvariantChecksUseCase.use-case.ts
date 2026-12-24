// @generated use-case scaffold — implemented for the invariant checks unit (IS2).
/**
 * RunInvariantChecksUseCase implements RunInvariantChecksPort: one bounded,
 * read-only pass. It reads one snapshot through InvariantSnapshotPort,
 * evaluates the pure INV1..INV14 checks and journals one fact per check
 * through InvariantJournalPort. It never takes a lock and never throws.
 *
 * Unknown is never success: a refused pass, an unavailable probe and a failed
 * check are all exit code 1; exit code 0 means every verdict are `ok`.
 *
 * Hostile-input rule: the request, the snapshot port's answer and the journal
 * port's answer are each copied once through `snapshotPlainData` (with the
 * injected `isProxy`) before any field is read, so a getter or a Proxy cannot
 * answer differently twice. A port that throws, rejects or is missing a method
 * is a typed refusal. No refused value is ever echoed.
 *
 * Cost bounds: the request copy visits at most 64 nodes; the snapshot answer
 * at most 4096 nodes (arrays of at most 512 items); the journal answer at
 * most 4 nodes. The evaluation is linear in the snapshot. The returned
 * results are validated in O(14 * 8) and are never more than 14 entries.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';
import {
  INVARIANT_EVIDENCE_MAX_CHARS,
  INVARIANT_EVIDENCE_MAX_ITEMS,
  INVARIANT_IDS,
  evaluateInvariants,
  type InvariantId,
  type InvariantResult,
  type InvariantSnapshot,
  type InvariantThresholds,
  type InvariantVerdict,
} from '../../domain/invariant-checks.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { MAX_VERDICT_HISTORY } from '../../domain/invariant-doctor.js';
import { DEFAULT_BLIND_AFTER_RUNS, MAX_BLIND_AFTER_RUNS, findBlindChecks, isValidBlindAfterRuns } from '../../domain/invariant-blindness.js';
import type {
  RunInvariantChecksPort,
  RunInvariantChecksRefusalReason,
  RunInvariantChecksRequest,
  RunInvariantChecksResult,
} from '../ports/in/RunInvariantChecksPort.in-port.js';
import type { InvariantJournalPort } from '../ports/out/InvariantJournalPort.out-port.js';
import type { InvariantSnapshotPort } from '../ports/out/InvariantSnapshotPort.out-port.js';

export interface RunInvariantChecksDependencies {
  readonly snapshotPort: InvariantSnapshotPort;
  readonly journalPort: InvariantJournalPort;
  readonly isProxy?: IsProxy;
  /** The clock the one overall deadline is measured on; defaults to `Date.now`. */
  readonly nowMs?: () => number;
}

export const INVARIANT_DEADLINE_MAX_MS = 3_600_000;

const REQUEST_LIMITS: PlainDataLimits = {
  maxDepth: 5,
  maxKeys: 32,
  maxArrayLength: 512,
  maxNodes: 256,
  maxStringLength: 256,
};
const SNAPSHOT_LIMITS: PlainDataLimits = {
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: 512,
  maxNodes: 4096,
  maxStringLength: 256,
};
const JOURNAL_LIMITS: PlainDataLimits = {
  maxDepth: 1,
  maxKeys: 4,
  maxArrayLength: 0,
  maxNodes: 4,
  maxStringLength: 64,
};

const VERDICTS: readonly string[] = ['ok', 'fail', 'unknown'];
const REQUEST_KEYS: readonly string[] = ['nowIso', 'deadlineMs', 'thresholds', 'blindAfterRuns'];
const SNAPSHOT_FAILURES: Readonly<Record<string, RunInvariantChecksRefusalReason>> = {
  timeout: 'snapshot-timeout',
  unavailable: 'snapshot-unavailable',
  unreadable: 'snapshot-unreadable',
  malformed: 'snapshot-malformed',
};

/** The check's verdict in one run, or null when the run lacks the check. */
function verdictIn(run: readonly InvariantResult[] | undefined, id: InvariantId): InvariantVerdict | null {
  const verdict = Array.isArray(run) ? (run as readonly InvariantResult[]).find((result) => result?.id === id)?.verdict : undefined;
  return verdict === 'ok' || verdict === 'fail' || verdict === 'unknown' ? verdict : null;
}

/**
 * Each check's last `MAX_VERDICT_HISTORY` verdicts, oldest first, codes only. A history ends at the first
 * run, seen from the newest one, that lacks the check: a gap is never closed.
 */
function verdictHistoryOf(runs: readonly (readonly InvariantResult[])[]): Partial<Record<InvariantId, readonly InvariantVerdict[]>> {
  const out: Partial<Record<InvariantId, readonly InvariantVerdict[]>> = {};
  try {
    for (const id of INVARIANT_IDS) {
      const verdicts: InvariantVerdict[] = [];
      for (let i = runs.length - 1; i >= 0 && verdicts.length < MAX_VERDICT_HISTORY; i -= 1) {
        const verdict = verdictIn(runs[i], id);
        if (verdict === null) break;
        verdicts.unshift(verdict);
      }
      if (verdicts.length > 0) out[id] = verdicts;
    }
  } catch {
    return {};
  }
  return out;
}

function refuse(
  reason: RunInvariantChecksRefusalReason,
  results: readonly InvariantResult[] | null = null,
): RunInvariantChecksResult {
  return { outcome: 'refused', exitCode: 1, reason, results };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** One result per check in `INVARIANT_IDS` order, each well-formed and within the evidence bounds, else null. */
function validateResults(value: unknown): readonly InvariantResult[] | null {
  if (!Array.isArray(value) || value.length !== INVARIANT_IDS.length) {
    return null;
  }
  const out: InvariantResult[] = [];
  for (let i = 0; i < INVARIANT_IDS.length; i += 1) {
    const entry: unknown = value[i];
    if (!isRecord(entry)) {
      return null;
    }
    const id = own(entry, 'id');
    const verdict = own(entry, 'verdict');
    const evidence = own(entry, 'evidence');
    const observedAt = own(entry, 'observedAt');
    if (id !== INVARIANT_IDS[i] || typeof verdict !== 'string' || !VERDICTS.includes(verdict)) {
      return null;
    }
    if (typeof observedAt !== 'string' || (observedAt !== '' && !isZonedIsoDateTime(observedAt))) {
      return null;
    }
    if (!Array.isArray(evidence) || evidence.length > INVARIANT_EVIDENCE_MAX_ITEMS) {
      return null;
    }
    const lines: string[] = [];
    for (const line of evidence as unknown[]) {
      if (typeof line !== 'string' || line.length > INVARIANT_EVIDENCE_MAX_CHARS) {
        return null;
      }
      lines.push(line);
    }
    out.push(
      Object.freeze({
        id: INVARIANT_IDS[i] as InvariantResult['id'],
        verdict: verdict as InvariantVerdict,
        evidence: Object.freeze(lines),
        observedAt,
      }),
    );
  }
  return Object.freeze(out);
}

export class RunInvariantChecksUseCase implements RunInvariantChecksPort {
  private readonly isProxy: IsProxy;
  private readonly now: () => number;

  constructor(private readonly deps: RunInvariantChecksDependencies) {
    this.isProxy = typeof deps?.isProxy === 'function' ? deps.isProxy : () => false;
    this.now = typeof deps?.nowMs === 'function' ? deps.nowMs : () => Date.now();
  }

  async runInvariantChecks(request: RunInvariantChecksRequest): Promise<RunInvariantChecksResult> {
    try {
      return await this.run(request);
    } catch {
      return refuse('invalid-request');
    }
  }

  private async run(raw: unknown): Promise<RunInvariantChecksResult> {
    const copy = snapshotPlainData(raw, this.isProxy, REQUEST_LIMITS);
    if (!copy.ok || !isRecord(copy.value)) {
      return refuse('invalid-request');
    }
    const request = copy.value;
    for (const key of Object.keys(request)) {
      if (!REQUEST_KEYS.includes(key)) {
        return refuse('invalid-request');
      }
    }
    const nowIso = own(request, 'nowIso');
    const deadlineMs = own(request, 'deadlineMs');
    const thresholds = own(request, 'thresholds');
    if (!isZonedIsoDateTime(nowIso)) {
      return refuse('invalid-request');
    }
    if (typeof deadlineMs !== 'number' || !Number.isInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > INVARIANT_DEADLINE_MAX_MS) {
      return refuse('invalid-deadline');
    }
    if (thresholds !== undefined && !isRecord(thresholds)) {
      return refuse('invalid-request');
    }

    const blindAfterRuns = own(request, 'blindAfterRuns');
    if (blindAfterRuns !== undefined && !isValidBlindAfterRuns(blindAfterRuns)) {
      return refuse('invalid-request');
    }

    const startedAt = this.now();
    const snapshot = await this.readSnapshot(deadlineMs);
    if (!('snapshot' in snapshot)) {
      return refuse(snapshot.reason);
    }

    const results = validateResults(
      evaluateInvariants(
        snapshot.snapshot,
        thresholds as Partial<InvariantThresholds> | undefined,
        nowIso,
        this.isProxy,
      ),
    );
    if (results === null) {
      return refuse('evaluation-malformed');
    }

    // One overall deadline: the journal gets what the snapshot read left, and none left means not journalled.
    const remaining = deadlineMs - (this.now() - startedAt);
    if (!(remaining > 0)) {
      return refuse('journal-unwritable', results);
    }
    const appended = await this.append(results, remaining);
    if (appended !== 'ok') {
      return refuse(appended, results);
    }
    const allOk = results.every((result) => result.verdict === 'ok');
    const recent = await this.recentRuns();
    const blind = findBlindChecks(recent, typeof blindAfterRuns === 'number' ? blindAfterRuns : DEFAULT_BLIND_AFTER_RUNS);
    const verdictHistory = verdictHistoryOf(recent);
    return {
      outcome: 'ok',
      exitCode: allOk ? 0 : 1,
      results,
      ...(blind.length === 0 ? {} : { blind }),
      ...(Object.keys(verdictHistory).length === 0 ? {} : { verdictHistory }),
    };
  }

  /** The most recent journalled runs, oldest first, latest included. Unreadable history is none. */
  private async recentRuns(): Promise<readonly (readonly InvariantResult[])[]> {
    try {
      const port = this.deps.journalPort;
      if (typeof port?.readRecent !== 'function') return [];
      const read = await port.readRecent(MAX_BLIND_AFTER_RUNS);
      return read.ok ? read.runs : [];
    } catch {
      return [];
    }
  }

  private async readSnapshot(
    deadlineMs: number,
  ): Promise<{ readonly snapshot: InvariantSnapshot } | { readonly reason: RunInvariantChecksRefusalReason }> {
    const port = this.deps.snapshotPort;
    let answer: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (typeof port?.read !== 'function') {
        return { reason: 'snapshot-unavailable' };
      }
      const pending = Promise.resolve(port.read(deadlineMs));
      pending.catch(() => {
        // The race consumes the rejection; this keeps a late failure from being unhandled.
      });
      const bounded = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), deadlineMs);
      });
      answer = await Promise.race([pending, bounded]);
    } catch {
      return { reason: 'snapshot-unavailable' };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
    if (answer === 'timeout') {
      return { reason: 'snapshot-timeout' };
    }
    const copy = snapshotPlainData(answer, this.isProxy, SNAPSHOT_LIMITS);
    if (!copy.ok || !isRecord(copy.value)) {
      return { reason: 'snapshot-malformed' };
    }
    const value = copy.value;
    if (Object.keys(value).length === 0) {
      return { reason: 'snapshot-unavailable' };
    }
    const ok = own(value, 'ok');
    if (ok === false) {
      const reason = own(value, 'reason');
      const mapped = typeof reason === 'string' && Object.hasOwn(SNAPSHOT_FAILURES, reason) ? SNAPSHOT_FAILURES[reason] : undefined;
      return { reason: mapped ?? 'snapshot-malformed' };
    }
    const snapshot = own(value, 'snapshot');
    if (ok !== true || !isRecord(snapshot)) {
      return { reason: 'snapshot-malformed' };
    }
    return { snapshot: snapshot as unknown as InvariantSnapshot };
  }

  private async append(
    results: readonly InvariantResult[],
    deadlineMs: number,
  ): Promise<'ok' | RunInvariantChecksRefusalReason> {
    const port = this.deps.journalPort;
    let answer: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (typeof port?.append !== 'function') {
        return 'journal-unwritable';
      }
      const pending = Promise.resolve(port.append(results));
      pending.catch(() => {
        // The race consumes the rejection; this keeps a late failure from being unhandled.
      });
      const bounded = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), deadlineMs);
      });
      answer = await Promise.race([pending, bounded]);
      if (answer === 'timeout') {
        return 'journal-unwritable';
      }
    } catch {
      return 'journal-unwritable';
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
    const copy = snapshotPlainData(answer, this.isProxy, JOURNAL_LIMITS);
    if (!copy.ok || !isRecord(copy.value)) {
      return 'journal-malformed';
    }
    const ok = own(copy.value, 'ok');
    if (ok === true) {
      return 'ok';
    }
    if (ok === false) {
      return own(copy.value, 'reason') === 'unwritable' ? 'journal-unwritable' : 'journal-malformed';
    }
    return 'journal-malformed';
  }
}
