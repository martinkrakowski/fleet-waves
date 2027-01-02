/**
 * The evidence-derived landing rows for `conductor land compare`: for each
 * shadow adoption of one repository, the head moves from the reviewed head to
 * the open pull request's current head (first-parent walk in the conductor
 * mirror, at most three links) and, per link, the verdict of the F223A
 * qualifier over the whole chain with CI read at the final head only.
 *
 * These rows are computed from current evidence, not taken from the merge
 * pass's decisions, so the report built on them can never meet the exit bar.
 * A row exists only for a definite answer: unknown or transient evidence, a
 * pull request that is not open (its head moves cannot be read here), an
 * unreadable store or an unreadable mirror makes the whole read `unavailable`.
 * Below Tier 2 nothing is emitted (a premerge re-post is never a carry).
 * Reads only; it fetches nothing.
 */

import { resolve } from 'node:path';
import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';
import {
  RECEIPT_CARRY_MAX_CHAIN_LINKS,
  mergeQueueRepositoryDigest,
  qualifyBaseMergeCarryChain,
  receiptCarryRefusalIsTransient,
  type LandAdoptionListPort,
  type LandShadowLandingRow,
  type LandShadowLandingRowsPort,
  type LandShadowReason,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import {
  forgeRepositoryOf,
  isAncestor,
  FINAL_CI_LIMIT_MS,
  readFinalCi,
  readGitDirEvidence,
  readGitDirReviewedHeadPaths,
  readLink,
  readOpenPullRequest,
  runGit,
  type CarryEvidenceRequest,
  type PremergeCarryDeps,
} from './conductor-premerge-carry.js';

const SHA_40 = /^[0-9a-f]{40}$/;
/** More shadow adoptions than this in one read is unavailable, never a partial comparison. */
export const LAND_ROWS_MAX_ADOPTIONS = 200;

export type LandHeadChain =
  | { readonly kind: 'chain'; readonly heads: readonly string[] }
  | { readonly kind: 'no-moves' }
  | { readonly kind: 'park'; readonly reason: LandShadowReason }
  | { readonly kind: 'unknown' };

export interface LandRowsDeps extends PremergeCarryDeps {
  readonly now?: () => string;
  /** Test seam; production walks the conductor mirror's first-parent history. */
  readonly readHeadChain?: (gitDir: string, reviewed: string, final: string) => Promise<LandHeadChain>;
}

const unavailable = (reason: string): { readonly outcome: 'unavailable'; readonly reason: string } => ({ outcome: 'unavailable', reason });

/**
 * The head moves from `reviewed` to `final`. A `chain` answer lists the heads in order, FIRST `reviewed`, LAST
 * `final`, both included (so N links need N + 1 heads, at most four). This is also the contract of the
 * `readHeadChain` seam: the caller appends nothing.
 */
export async function headChain(gitDir: string, reviewed: string, final: string): Promise<LandHeadChain> {
  if (reviewed === final) return { kind: 'no-moves' };
  const walk = await runGit(gitDir, ['rev-list', '--first-parent', `--max-count=${RECEIPT_CARRY_MAX_CHAIN_LINKS + 2}`, final]);
  if (walk === null || !walk.clean || walk.exitCode !== 0) return { kind: 'unknown' };
  const shas = walk.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (shas.length === 0 || !shas.every((sha) => SHA_40.test(sha)) || shas[0] !== final) return { kind: 'unknown' };
  const at = shas.indexOf(reviewed);
  if (at > 0 && at <= RECEIPT_CARRY_MAX_CHAIN_LINKS) {
    // shas = [final, ..., reviewed]: the heads after `reviewed` in order are shas[at - 1] .. shas[0] (= final).
    return { kind: 'chain', heads: [reviewed, ...shas.slice(0, at).reverse()] };
  }
  const ancestor = await isAncestor(gitDir, reviewed, final);
  if (ancestor === null) return { kind: 'unknown' };
  return { kind: 'park', reason: ancestor ? 'chain-too-long' : 'head-not-carryable' };
}

function parkReason(reason: string): LandShadowReason {
  if (reason === 'chain-too-long') return 'chain-too-long';
  return reason === 'ci-red' || reason === 'too-many-paths' ? 'other' : 'head-not-carryable';
}

/** Binds LandShadowLandingRowsPort over the adoption list, the open-PR read and the conductor mirror. */
export function createEvidenceLandingRows(
  runtime: FleetCliRuntime,
  stateDir: string,
  adoptions: LandAdoptionListPort,
  deps: LandRowsDeps = {},
): LandShadowLandingRowsPort {
  const isProxy: IsProxy = deps.isProxy ?? ((value) => types.isProxy(value));
  return {
    async read(request) {
      const repository = forgeRepositoryOf(runtime.installation);
      if (repository === undefined) return unavailable('repository-unknown');
      const listed = await adoptions.list({ repositoryDigest: request.repositoryDigest, deadlineIso: request.deadlineIso });
      if (listed.outcome !== 'found') return unavailable(`adoptions-${listed.reason}`);
      const adopted = listed.records.filter((record) => record.mode === 'shadow' && record.status === 'adopted' && record.tier === 2);
      if (adopted.length > LAND_ROWS_MAX_ADOPTIONS) return unavailable('too-many-adoptions');
      const gitDir = resolve(stateDir, 'mirrors', `${mergeQueueRepositoryDigest(repository)}.git`);
      const readDeps = {
        readCarryEvidence: deps.readCarryEvidence ?? readGitDirEvidence,
        readReviewedHeadPaths: deps.readReviewedHeadPaths ?? readGitDirReviewedHeadPaths,
        isProxy,
      };
      const rows: LandShadowLandingRow[] = [];
      const clock = (): string => (deps.now !== undefined ? deps.now() : new Date().toISOString());
      for (const record of adopted) {
        const nowIso = clock();
        if (Date.parse(nowIso) >= Date.parse(request.deadlineIso)) return unavailable('deadline-exceeded');
        const pull = await readOpenPullRequest(runtime, record.pullRequest, isProxy);
        // A merged or closed pull request has no readable head moves here: unavailable, never skipped.
        if (!pull.ok) return unavailable('pull-request-not-open');
        const chain = await (deps.readHeadChain ?? headChain)(gitDir, record.reviewedHeadOid, pull.headSha);
        if (chain.kind === 'unknown') return unavailable('head-chain-unreadable');
        if (chain.kind === 'no-moves') continue;
        if (chain.kind === 'park') {
          rows.push({ pullRequest: record.pullRequest, oldHeadOid: record.reviewedHeadOid, newHeadOid: pull.headSha, verdict: 'park', reason: chain.reason });
          continue;
        }
        const heads = chain.heads;
        // The reads above took time, so the clock is read again.
        const finalCi = await readFinalCi(runtime, record.pullRequest, pull.headSha, isProxy, Math.min(FINAL_CI_LIMIT_MS, Date.parse(request.deadlineIso) - Date.parse(clock())));
        const links: Record<string, unknown>[] = [];
        for (let index = 0; index + 1 < heads.length; index += 1) {
          const evidenceRequest: CarryEvidenceRequest = {
            gitDir, reviewedHeadSha: heads[index] as string, newHeadSha: heads[index + 1] as string, baseBranch: pull.baseBranch,
          };
          const link = await readLink(evidenceRequest, readDeps, {
            pr: record.pullRequest, nowIso, ci: index + 2 === heads.length ? finalCi : 'passed',
          });
          if (!link.ok) return unavailable('carry-evidence-unavailable');
          links.push(link.link);
        }
        // Each link is qualified on its own: the head chain already makes them consecutive, so a refusal
        // belongs to the link that failed and an earlier clean link keeps its own decision.
        const decided: { verdict: 'carry' | 'park'; reason: LandShadowReason }[] = [];
        for (const link of links) {
          const result = qualifyBaseMergeCarryChain({ links: [link] }, isProxy);
          if (!result.carry && result.reason !== 'chain-too-long' && receiptCarryRefusalIsTransient(result.reason)) {
            return unavailable('carry-evidence-unavailable');
          }
          decided.push(result.carry ? { verdict: 'carry', reason: 'none' } : { verdict: 'park', reason: parkReason(result.reason) });
        }
        for (const [index, decision] of decided.entries()) {
          rows.push({
            pullRequest: record.pullRequest, oldHeadOid: heads[index] as string, newHeadOid: heads[index + 1] as string, ...decision,
          });
        }
      }
      return { outcome: 'found', source: 'evidence-derived', rows };
    },
  };
}
