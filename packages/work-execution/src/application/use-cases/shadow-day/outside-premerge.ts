// A premerge status that was posted outside the run, read at the forge for the
// runs of one day that need it. The answer of the forge is untrusted: it is read
// once into plain snapshots, so no getter and no `get` trap ever runs.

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
import type { ForgeMergeReadPort, ForgeMergeRepositoryRef } from '../../ports/out/ForgeMergeReadPort.out-port.js';

/** At most this many contexts are read from one answer. */
const MAX_CONTEXTS = 100;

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

type Unknown = { readonly status: 'unknown'; readonly reason: 'premerge-status-unread' | 'deadline-exceeded' };
export type OutsidePremergeResult = { readonly status: 'ok'; readonly runs: readonly ShadowConformanceRun[] } | Unknown;

const UNREAD: Unknown = { status: 'unknown', reason: 'premerge-status-unread' };
const DEADLINE_EXCEEDED: Unknown = { status: 'unknown', reason: 'deadline-exceeded' };

/** The time of the poster's green status, or `none`: nobody ever posted one. */
type StatusRead = { readonly status: 'green'; readonly atIso: string } | { readonly status: 'none' } | Unknown;

/** A plain snapshot, or null. `snapshotPlainDataRecord` itself refuses an own `__proto__`. */
function readRecord(raw: unknown): Record<string, unknown> | null {
  const record = snapshotPlainDataRecord(raw);
  if (record === null || Object.hasOwn(record, 'constructor') || Object.hasOwn(record, 'prototype')) return null;
  return record;
}

/**
 * The one context `premerge` of an answer. The forge reports only the NEWEST
 * status of a context, so any other status than the poster's green one (another
 * login, pending, failed) may hide an earlier green one: it is unread, and only
 * a context that is missing altogether says for certain that there was none.
 */
function readStatus(raw: unknown, posterLogin: string): StatusRead {
  const context = readRecord(raw);
  if (context?.name !== 'premerge') return UNREAD;
  const { state, isGreen, creatorLogin, createdAtIso } = context;
  if (state === 'missing') {
    const empty = isGreen === false && creatorLogin === null && (createdAtIso ?? null) === null;
    return empty ? { status: 'none' } : UNREAD;
  }
  if (state !== 'SUCCESS' || isGreen !== true || typeof creatorLogin !== 'string') return UNREAD;
  if (!premergeLoginsMatch(creatorLogin, posterLogin) || !isZonedIsoDateTime(createdAtIso)) return UNREAD;
  return { status: 'green', atIso: createdAtIso };
}

/** Cost: one enumeration of the own keys per record, and at most `MAX_CONTEXTS` contexts. */
function readAnswer(raw: unknown, headOid: string, posterLogin: string): StatusRead {
  const answer = readRecord(raw);
  if (answer?.outcome === 'budget-exhausted') return DEADLINE_EXCEEDED;
  if (answer?.outcome !== 'ok' || answer.prState !== 'merged' || answer.liveHeadSha !== headOid) return UNREAD;
  const contexts = readBoundedDenseArray(answer.contexts, MAX_CONTEXTS);
  return contexts?.length === 1 ? readStatus(contexts.array[0], posterLogin) : UNREAD;
}

/** The merge of each pull request that has exactly one in the window the day check judges. */
function soleMerges(merges: readonly ShadowShellMerge[], from: number, until: number): ReadonlyMap<number, ShadowShellMerge> {
  const sole = new Map<number, ShadowShellMerge>();
  const repeated = new Set<number>();
  for (const merge of merges) {
    const at = Date.parse(merge.atIso);
    if (at < from || at >= until) continue;
    if (sole.has(merge.pullRequest)) repeated.add(merge.pullRequest);
    sole.set(merge.pullRequest, merge);
  }
  for (const pullRequest of repeated) sole.delete(pullRequest);
  return sole;
}

/** Only a run that the rules refuse for want of a premerge status needs the forge. */
function needsStatus(run: ShadowConformanceRun, verdict: ShadowRunS6Verdict): boolean {
  if (verdict.kind !== 'nonconforming') return false;
  if (verdict.code === 'premerge-not-posted-before-merge') return true;
  return verdict.code === 'pre-merge-missing' && !run.reviewReceipts.some((receipt) => receipt.kind === 'pre-merge');
}

/**
 * Gives `outsidePremerge` to the runs whose merged head carries a green status
 * of the poster. Each pull request is asked once, always at its merged head and
 * never at another head of the run. One unknown answer is the answer for all
 * runs. Whether the status came before the merge is for the rules of the day
 * check, which compare the two times. Never throws.
 */
export async function addOutsidePremerge(deps: OutsidePremergeDeps, input: OutsidePremergeInput): Promise<OutsidePremergeResult> {
  try {
    const context = createShadowRunConformanceContext(input.day, input.headMoves, input.headMovesIncompleteFor);
    // The evaluator refuses such a day itself.
    if (context === null) return { status: 'ok', runs: input.runs };
    const merges = soleMerges(input.merges, context.ruleContext.windowStart, context.ruleContext.windowEnd);
    const wanted = new Map<number, string>();
    for (const run of input.runs) {
      const merge = merges.get(run.pullRequest);
      if (merge !== undefined && needsStatus(run, evaluateRunS6WithContext(run, merge, context))) {
        wanted.set(run.pullRequest, merge.headOid);
      }
    }
    const facts = new Map<number, { readonly headOid: string; readonly atIso: string }>();
    for (const [pullRequestNumber, headSha] of wanted) {
      const nowIso = deps.nowIso();
      const inTime = Date.parse(nowIso) < Date.parse(input.deadlineIso);
      if (!inTime) return DEADLINE_EXCEEDED;
      const answer: unknown = await deps.forge.readForgeMerge({
        repository: input.repository,
        pullRequestNumber,
        headSha,
        requiredContexts: ['premerge'],
        posterLogin: deps.posterLogin,
        nowIso,
        deadlineIso: input.deadlineIso,
      });
      const read = readAnswer(answer, headSha, deps.posterLogin);
      if (read.status === 'unknown') return read;
      if (read.status === 'green') facts.set(pullRequestNumber, { headOid: headSha, atIso: read.atIso });
    }
    return {
      status: 'ok',
      runs: input.runs.map((run) => {
        const outsidePremerge = facts.get(run.pullRequest);
        return outsidePremerge === undefined ? run : { ...run, outsidePremerge };
      }),
    };
  } catch {
    return UNREAD;
  }
}
