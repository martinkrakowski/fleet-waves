/**
 * The evidence the shadow ledger holds about one pull runner. A healthy shadow job reached the runner, was checked
 * there and was answered with the fixed refusal of a runner that launches nothing. The bar counts observer passes
 * that submitted at least one job, newest first, up to the first pass with anything else. A job that says it started
 * or completed is an alarm: a shadow job must never launch anything.
 */
import type { ShadowLedgerEntry, ShadowResultEntry } from '@fleet/work-execution';

import { SHADOW_PULL_JOB_TIMEOUT_MS, SHADOW_PULL_PASS_TIMEOUT_MS } from './shadow-pull-observer.js';

/** Consecutive healthy passes, with at least one job each, before a runner may start lanes. */
export const SHADOW_PULL_REQUIRED_PASSES = 20;
const HEALTHY_REASON = 'shadow-mode-not-launched';

export interface ShadowPullReport {
  readonly runnerId: string;
  readonly outcome: 'enough' | 'not-enough' | 'alarm';
  readonly healthyPasses: number;
  readonly requiredPasses: number;
  readonly alarms: number;
  /** What ended the count, as `<state>:<reason>` of a job, or null when every pass is healthy. */
  readonly endedBy: string | null;
  /** Starts that were not offered to the runner, by reason. */
  readonly skipped: Readonly<Record<string, number>>;
}

type JobVerdict = 'healthy' | 'open' | string;

function verdictOf(result: ShadowResultEntry | undefined, submittedAt: number, nowMs: number): JobVerdict {
  if (result === undefined) return nowMs - submittedAt < SHADOW_PULL_JOB_TIMEOUT_MS ? 'open' : 'open:no-result';
  return result.state === 'refused' && result.reason === HEALTHY_REASON ? 'healthy' : `${result.state}:${result.reason}`;
}

export function reportShadowPull(entries: readonly ShadowLedgerEntry[], runnerId: string, nowMs: number): ShadowPullReport {
  /** The runner each job was first recorded for; a job is never counted for another one. */
  const owners = new Map<string, string>();
  const starts = new Set<string>();
  const results = new Map<string, ShadowResultEntry>();
  const skipped: Record<string, number> = {};
  const passes: { readonly at: number; readonly jobs: string[] }[] = [];
  const submittedAt = new Map<string, number>();
  let alarms = 0;
  for (const entry of entries) {
    if (entry.kind === 'shadow-pending') {
      if (!owners.has(entry.jobId)) owners.set(entry.jobId, entry.runnerId);
      if (entry.runnerId !== runnerId) continue;
      starts.add(`${entry.attemptId} ${entry.sshSessionId}`);
    } else if (entry.kind === 'shadow-skipped') {
      if (starts.has(`${entry.attemptId} ${entry.sshSessionId}`)) skipped[entry.reason] = (skipped[entry.reason] ?? 0) + 1;
    } else if (owners.get(entry.jobId) !== runnerId) {
      continue;
    } else if (entry.kind === 'shadow-result') {
      results.set(entry.jobId, entry);
      if (entry.state === 'completed' || entry.outcome === 'started') alarms += 1;
    } else {
      const at = Date.parse(entry.at);
      submittedAt.set(entry.jobId, at);
      const last = passes.at(-1);
      // One pass submits all of its jobs within its own time limit.
      if (last !== undefined && at - last.at <= SHADOW_PULL_PASS_TIMEOUT_MS) last.jobs.push(entry.jobId);
      else passes.push({ at, jobs: [entry.jobId] });
    }
  }
  let healthyPasses = 0;
  let endedBy: string | null = null;
  for (const { jobs } of passes.reverse()) {
    const verdicts = jobs.map((jobId) => verdictOf(results.get(jobId), submittedAt.get(jobId) ?? Number.NaN, nowMs));
    endedBy = verdicts.find((verdict) => verdict !== 'healthy' && verdict !== 'open') ?? null;
    if (endedBy !== null) break;
    if (!verdicts.includes('open')) healthyPasses += 1;
  }
  const counted = healthyPasses >= SHADOW_PULL_REQUIRED_PASSES ? 'enough' : 'not-enough';
  return { runnerId, outcome: alarms > 0 ? 'alarm' : counted, healthyPasses, requiredPasses: SHADOW_PULL_REQUIRED_PASSES, alarms, endedBy, skipped };
}
