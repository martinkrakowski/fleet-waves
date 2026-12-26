/**
 * PreflightRunnerPairsUseCase (C4, C5): once per driver pass, a zero-slot preflight of every (host, runner)
 * pair. A failing pair is quarantined, that pair only, so admission offers no new work to it while other
 * runners on the same host carry on; the change raises one attention item and one `capacity-change` journal
 * entry. A quarantined pair that passes `READMIT_AFTER_PASSES` preflights in a row is re-admitted with the
 * same pair of notices; a failure in between restarts the count.
 *
 * Each probe is bounded by `timeoutMs` (5 s by default) and all probes of a pass run together, so a hung
 * probe costs one bound, never the pass; a probe that times out or throws counts as a failed preflight.
 * A skipped probe is neither a pass nor a failure: a quarantined pair stays as it was, and an admitted one
 * goes back to unknown, so an admission probes it again and offers it nothing while that is skipped too.
 * The health map lives in this process: a restarted driver starts every pair admitted and re-probes it.
 * Notices are best effort: a refused or failed one never changes the pair's status or fails the pass, and
 * the attention item is keyed by project, subject and kind, so a repeat refreshes rather than piles up.
 */
import type { ActionJournalEntryRecord } from '../../domain/execution-records.js';
import {
  ADMITTED,
  nextPairHealth,
  pairKey,
  PREFLIGHT_PROBE_TIMEOUT_MS,
  type PairHealth,
  type PairTransition,
  type PreflightPurpose,
  type PreflightVerdict,
  type RunnerPair,
} from '../../domain/runner-preflight.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { RunnerPreflightPort } from '../ports/out/RunnerPreflightPort.out-port.js';

export interface PreflightRunnerPairsDependencies {
  readonly preflight: RunnerPreflightPort;
  readonly executionJournal: Pick<ExecutionJournalPort, 'appendJournalEntry'>;
  /** Raises one attention item (the coordination store's keyed record). */
  readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
  /** The project the notices are filed under; null raises no attention item (the journal entry is still written). */
  readonly attentionProjectId: () => Promise<string | null>;
  /** Per-probe bound in milliseconds; default 5000. */
  readonly timeoutMs?: number;
}

export type PreflightRunnerPairsResult = {
  readonly quarantined: readonly string[];
  readonly readmitted: readonly string[];
};

export class PreflightRunnerPairsUseCase {
  private readonly health = new Map<string, PairHealth>();
  private readonly firstProbes = new Map<string, Promise<void>>();

  constructor(private readonly deps: PreflightRunnerPairsDependencies) {}

  /** True while the pair is quarantined: admission offers it no new work. */
  isQuarantined(pair: RunnerPair): boolean {
    return (this.health.get(pairKey(pair)) ?? ADMITTED).status === 'quarantined';
  }

  /**
   * Admission's question about a pair. A pair with no result yet (a fresh process, before its first pass
   * has run the preflight) is unknown, not admitted: it is probed once here, within the probe bound, so a
   * start never reserves on a broken pair ahead of the first pass. Concurrent asks share one probe. The
   * notices are fired without being awaited, so admission waits for the probe bound and nothing else.
   */
  async isQuarantinedForAdmission(pair: RunnerPair, nowIso: string): Promise<boolean> {
    const key = pairKey(pair);
    if (!this.health.has(key)) {
      let pending = this.firstProbes.get(key);
      if (pending === undefined) {
        pending = this.boundedProbe(pair, 'admission')
          .then((verdict) => this.applyVerdict(pair, verdict, nowIso, false))
          .then(() => undefined)
          .finally(() => this.firstProbes.delete(key));
        this.firstProbes.set(key, pending);
      }
      await pending;
    }
    // Still no result (the probe was skipped): unknown, so not offered.
    return !this.health.has(key) || this.isQuarantined(pair);
  }

  /** Probe every pair once, apply the verdicts, and notify each change once. Never throws. */
  async preflightRunnerPairs(nowIso: string): Promise<PreflightRunnerPairsResult> {
    const quarantined: string[] = [];
    const readmitted: string[] = [];
    let pairs: readonly RunnerPair[];
    try {
      pairs = this.deps.preflight.pairs();
    } catch {
      return { quarantined, readmitted };
    }
    const verdicts = await Promise.all(pairs.map((pair) => this.boundedProbe(pair, 'pass')));
    for (let index = 0; index < pairs.length; index += 1) {
      const pair = pairs[index]!;
      const change = await this.applyVerdict(pair, verdicts[index]!, nowIso);
      if (change === 'quarantined') {
        quarantined.push(pairKey(pair));
      } else if (change === 'readmitted') {
        readmitted.push(pairKey(pair));
      }
    }
    return { quarantined, readmitted };
  }

  /** Record one verdict; returns the transition (notified once) it caused. */
  private async applyVerdict(pair: RunnerPair, verdict: PreflightVerdict, nowIso: string, awaitNotice = true): Promise<PairTransition['kind']> {
    const key = pairKey(pair);
    if ('skipped' in verdict) {
      if (!this.isQuarantined(pair)) {
        this.health.delete(key);
      }
      return 'none';
    }
    const next = nextPairHealth(this.health.get(key) ?? ADMITTED, verdict, nowIso);
    this.health.set(key, next.health);
    if (next.transition.kind !== 'none') {
      const notice = this.notify(pair, next.transition, nowIso).catch(() => undefined);
      if (awaitNotice) {
        await notice;
      }
    }
    return next.transition.kind;
  }

  private async boundedProbe(pair: RunnerPair, purpose: PreflightPurpose): Promise<PreflightVerdict> {
    const limit = this.deps.timeoutMs ?? PREFLIGHT_PROBE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<PreflightVerdict>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, check: 'timeout' }), limit);
      });
      return await Promise.race([Promise.resolve(this.deps.preflight.probe(pair, purpose)), timedOut]);
    } catch {
      // A probe that throws is not a pass; `endpoint` is the nearest closed code.
      return { ok: false, check: 'endpoint' };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async notify(pair: RunnerPair, transition: Exclude<PairTransition, { kind: 'none' }>, nowIso: string): Promise<void> {
    const key = pairKey(pair);
    const quarantine = transition.kind === 'quarantined';
    const summary = quarantine
      ? `runner ${key} quarantined: preflight check ${transition.check} failed; no new admissions to this pair`
      : `runner ${key} re-admitted: preflight passed on consecutive passes; admissions resume`;
    try {
      const entry: ActionJournalEntryRecord = {
        id: `capacity-change:${key}:${nowIso}`,
        attemptId: `capacity-change-${pair.host}-${pair.kind}`,
        workOrderId: `runner-pair:${key}`,
        action: 'capacity-change',
        baseCommit: 'none',
        recordedAtIso: nowIso,
        status: 'completed',
        sessionId: null,
        detail: quarantine ? `pair=${key} change=quarantined check=${transition.check}` : `pair=${key} change=readmitted`,
      };
      await this.deps.executionJournal.appendJournalEntry(entry);
    } catch {
      // Advisory: the status change stands.
    }
    try {
      const projectId = await this.deps.attentionProjectId();
      if (projectId !== null) {
        await this.deps.recordAttentionItem(
          {
            projectId,
            kind: quarantine ? 'runner-quarantined' : 'capacity-change',
            subject: { kind: 'runner-pair', ref: key },
            workOrderId: null,
            summary,
          },
          'work-execution',
        );
      }
    } catch {
      // Advisory.
    }
  }
}
