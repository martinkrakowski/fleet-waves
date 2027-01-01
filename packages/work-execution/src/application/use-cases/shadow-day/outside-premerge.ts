// CUTMEAS-7: read an outside premerge status when the day check's rules cannot
// see one. The forge answer is untrusted and snapshotted once at this boundary
// through `snapshotPlainDataRecord` and `readBoundedDenseArray`; no later read
// touches the raw answer, so no getter or Proxy `get` trap can run.

import { isZonedIsoDateTime } from '../../../domain/conductor-halt.js';
import { premergeLoginsMatch } from '../../../domain/merge-queue-decider.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../../domain/plain-record-reads.js';
import {
  createShadowRunConformanceContext,
  evaluateRunS6WithContext,
  type ShadowConformanceRun,
  type ShadowRunS6Verdict,
  type ShadowShellHeadMove,
  type ShadowShellMerge,
} from '../../../domain/shadow-day-conformance.js';
import type {
  ForgeMergeReadPort,
  ForgeMergeRepositoryRef,
  ReadForgeMergeRequest,
} from '../../ports/out/ForgeMergeReadPort.out-port.js';

/** Cost bound: at most this many contexts are enumerated from one answer. */
const MAX_CONTEXT_COUNT = 100;
/** Settled check-rollup states that cannot turn green later (plus `missing`). */
const CONTEXT_SETTLED_NOT_GREEN_STATES: ReadonlySet<string> = new Set([
  'FAILURE', 'ERROR', 'CANCELLED', 'SKIPPED', 'NEUTRAL', 'TIMED_OUT',
  'ACTION_REQUIRED', 'STALE', 'missing',
]);
const UNREAD: OutsidePremergeResult = { status: 'unknown', reason: 'premerge-status-unread' };
const DEADLINE_EXCEEDED: OutsidePremergeResult = { status: 'unknown', reason: 'deadline-exceeded' };

export interface OutsidePremergeDeps {
  readonly forge: Pick<ForgeMergeReadPort, 'readForgeMerge'>;
  readonly posterLogin: string;
  readonly nowIso: () => string;
}

export interface OutsidePremergeInput {
  readonly day: string;
  readonly repository: ForgeMergeRepositoryRef;
  readonly runs: readonly ShadowConformanceRun[];
  readonly merges: readonly ShadowShellMerge[];
  readonly headMoves: readonly ShadowShellHeadMove[];
  readonly headMovesIncompleteFor: readonly number[];
  readonly deadlineIso: string;
}

export type OutsidePremergeResult =
  | { readonly status: 'ok'; readonly runs: readonly ShadowConformanceRun[] }
  | { readonly status: 'unknown'; readonly reason: 'premerge-status-unread' | 'deadline-exceeded' };

type DecodedAnswer =
  | { readonly kind: 'green'; readonly atIso: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unread' }
  | { readonly kind: 'budget-exhausted' };

/** `snapshotPlainDataRecord` refuses `__proto__`; these two survive its snapshot. */
function hasPollutingOwnKey(snapshot: Record<string, unknown>): boolean {
  return Object.hasOwn(snapshot, 'constructor') || Object.hasOwn(snapshot, 'prototype');
}

/**
 * Decode one answer against the asked head: O(own keys), one enumeration per
 * record, at most `MAX_CONTEXT_COUNT` contexts. Never throws.
 */
function decodeAnswer(raw: unknown, askedHeadOid: string, posterLogin: string): DecodedAnswer {
  const snapshot = snapshotPlainDataRecord(raw);
  if (snapshot === null || hasPollutingOwnKey(snapshot)) return { kind: 'unread' };
  if (snapshot.outcome === 'budget-exhausted') return { kind: 'budget-exhausted' };
  if (snapshot.outcome !== 'ok' || snapshot.prState !== 'merged' || snapshot.liveHeadSha !== askedHeadOid) {
    return { kind: 'unread' };
  }
  const bounded = readBoundedDenseArray(snapshot.contexts, MAX_CONTEXT_COUNT);
  if (bounded === null || bounded.length !== 1) return { kind: 'unread' };
  const context = snapshotPlainDataRecord(bounded.array[0]);
  if (
    context === null || hasPollutingOwnKey(context) || context.name !== 'premerge'
    || typeof context.isGreen !== 'boolean' || typeof context.state !== 'string'
    || (context.creatorLogin !== null && typeof context.creatorLogin !== 'string')
  ) {
    return { kind: 'unread' };
  }
  // `isGreen` alone is untrusted: a green status belongs to the day only when
  // the rollup is SUCCESS and its creator is the configured poster.
  const byPoster = premergeLoginsMatch(context.creatorLogin, posterLogin);
  if (context.isGreen && context.state === 'SUCCESS' && byPoster) {
    if (!isZonedIsoDateTime(context.createdAtIso)) return { kind: 'unread' };
    return { kind: 'green', atIso: context.createdAtIso };
  }
  if (!byPoster) return { kind: 'absent' };
  // The poster's own status is not green yet: a PENDING (or otherwise
  // unsettled) rollup may still turn green, and a SUCCESS with `isGreen: false`
  // is self-contradictory. Neither may be stored as a final S6 failure.
  if (!CONTEXT_SETTLED_NOT_GREEN_STATES.has(context.state)) return { kind: 'unread' };
  return { kind: 'absent' };
}

function deadlineReached(nowIso: string, deadlineIso: string): boolean {
  return !(Date.parse(nowIso) < Date.parse(deadlineIso));
}

/** In-window merges grouped by pull request, over `[D-2 00:00Z, D+1 00:00Z)`. */
function mergesByPullRequest(
  merges: readonly ShadowShellMerge[],
  windowStart: number,
  windowEnd: number,
): Map<number, ShadowShellMerge[]> {
  const grouped = new Map<number, ShadowShellMerge[]>();
  for (const merge of merges) {
    const instant = Date.parse(merge.atIso);
    if (instant < windowStart || instant >= windowEnd) continue;
    const existing = grouped.get(merge.pullRequest);
    if (existing === undefined) grouped.set(merge.pullRequest, [merge]);
    else existing.push(merge);
  }
  return grouped;
}

/** Only a run the day-check rules refused for a missing premerge status needs the forge. */
function needsOutsidePremerge(run: ShadowConformanceRun, verdict: ShadowRunS6Verdict): boolean {
  if (verdict.kind !== 'nonconforming') return false;
  if (verdict.code === 'premerge-not-posted-before-merge') return true;
  return verdict.code === 'pre-merge-missing' && !run.reviewReceipts.some((receipt) => receipt.kind === 'pre-merge');
}

/**
 * Add outside premerge facts in run order. Each pull request and merged head
 * is asked once, with a deadline check before each call, always at the merged
 * head rather than the run's collected head. One `unknown` is the answer for
 * all runs, never a part of them; comparing the status time to the merge time
 * is left to the day-check rules.
 */
export async function addOutsidePremerge(
  deps: OutsidePremergeDeps,
  input: OutsidePremergeInput,
): Promise<OutsidePremergeResult> {
  try {
    // One context for all runs; null leaves the runs as they are, and the day
    // evaluator then refuses the day itself.
    const context = createShadowRunConformanceContext(input.day, input.headMoves, input.headMovesIncompleteFor);
    if (context === null) return { status: 'ok', runs: input.runs };
    const { windowStart, windowEnd } = context.ruleContext;
    const byPullRequest = mergesByPullRequest(input.merges, windowStart, windowEnd);
    const asked = new Set<string>();
    const observed = new Map<string, { readonly headOid: string; readonly atIso: string }>();

    for (const run of input.runs) {
      const found = byPullRequest.get(run.pullRequest);
      if (found === undefined || found.length !== 1) continue;
      const merge = found[0];
      if (merge === undefined || !needsOutsidePremerge(run, evaluateRunS6WithContext(run, merge, context))) continue;
      const key = `${run.pullRequest}@${merge.headOid}`;
      if (asked.has(key)) continue;
      asked.add(key);
      const nowIso = deps.nowIso();
      if (deadlineReached(nowIso, input.deadlineIso)) return DEADLINE_EXCEEDED;
      const request: ReadForgeMergeRequest = {
        repository: input.repository,
        pullRequestNumber: run.pullRequest,
        headSha: merge.headOid,
        requiredContexts: ['premerge'],
        posterLogin: deps.posterLogin,
        nowIso,
        deadlineIso: input.deadlineIso,
      };
      let answer: unknown;
      try {
        answer = await deps.forge.readForgeMerge(request);
      } catch {
        return UNREAD;
      }
      const decoded = decodeAnswer(answer, merge.headOid, deps.posterLogin);
      if (decoded.kind === 'budget-exhausted') return DEADLINE_EXCEEDED;
      if (decoded.kind === 'unread') return UNREAD;
      if (decoded.kind === 'green') observed.set(key, { headOid: merge.headOid, atIso: decoded.atIso });
    }

    return {
      status: 'ok',
      runs: input.runs.map((run) => {
        const found = byPullRequest.get(run.pullRequest);
        if (found === undefined || found.length !== 1) return run;
        const merge = found[0];
        const fact = merge === undefined ? undefined : observed.get(`${run.pullRequest}@${merge.headOid}`);
        return fact === undefined ? run : { ...run, outsidePremerge: fact };
      }),
    };
  } catch {
    return UNREAD;
  }
}
