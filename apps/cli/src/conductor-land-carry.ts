/**
 * The production binding of `LandCarryVerdictPort`. The reviewed head is the
 * single distinct `Head:` oid of the pull request's premerge receipt file
 * (conductor-land-receipt.ts); the current head and base branch come from the
 * forge read of the open pull request. Intermediate heads are the first-parent
 * walk from the current head in the conductor mirror, at most 3 links. Each
 * link goes through the same read-only evidence and the same chain qualifier
 * as `conductor premerge carry`. It never fetches, never reads CI (the merge
 * pass decides on CI) and never writes. Every doubt is `unavailable` with a
 * fixed code: zero or several distinct receipt oids, a head absent from the
 * mirror, an unreadable pull request or an over-cap path list.
 */

import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import {
  mergeQueueRepositoryDigest,
  parseBaseBranch,
  qualifyBaseMergeCarryChain,
  RECEIPT_CARRY_MAX_CHAIN_LINKS,
  RECEIPT_CARRY_MAX_PATHS,
  type LandCarryVerdictPort,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import {
  readGitDirEvidence,
  readGitDirReviewedHeadPaths,
  readLink,
  runGit,
  type CarryEvidenceRequest,
  type PremergeCarryDeps,
} from './conductor-premerge-carry.js';
import { readReceiptFile } from './conductor-land-receipt.js';

const SHA_40 = /^[0-9a-f]{40}$/;
/** Refusals that are doubts about the evidence, not findings about the pull request. */
const DOUBT_REASONS: readonly string[] = ['unknown-evidence', 'invalid-input', 'too-many-paths'];

export interface LandCarryBindingOptions {
  readonly receiptDir: string | undefined;
  readonly singleRepository: boolean;
  readonly stateDir: string | undefined;
  readonly repository: { readonly owner: string; readonly repo: string } | undefined;
  readonly runtime: FleetCliRuntime;
  readonly isProxy: IsProxy;
  readonly nowIso: string;
  /** Test seams, as for `conductor premerge carry`. */
  readonly deps?: Pick<PremergeCarryDeps, 'readCarryEvidence' | 'readReviewedHeadPaths'>;
  /** Test seam: the first-parent walk, newest first, or null when unreadable. */
  readonly walkFirstParents?: (gitDir: string, head: string) => Promise<readonly string[] | null>;
  /** Test seam: whether a commit exists in the mirror. */
  readonly commitExists?: (gitDir: string, sha: string) => Promise<boolean>;
}

const unavailable = (reason: string) => ({ outcome: 'unavailable' as const, reason });

/** First-parent walk, newest first, at most one more commit than the longest chain. */
export async function landFirstParentWalk(gitDir: string, head: string): Promise<readonly string[] | null> {
  const out = await runGit(gitDir, ['rev-list', '--first-parent', `--max-count=${RECEIPT_CARRY_MAX_CHAIN_LINKS + 1}`, head]);
  if (out === null || !out.clean || out.exitCode !== 0) return null;
  const lines = out.stdout.split('\n').filter((line) => line.length > 0);
  return lines.every((line) => SHA_40.test(line)) ? lines : null;
}

async function defaultCommitExists(gitDir: string, sha: string): Promise<boolean> {
  const out = await runGit(gitDir, ['cat-file', '-e', `${sha}^{commit}`]);
  return out !== null && out.clean && out.exitCode === 0;
}

export function createLandCarryVerdictPort(options: LandCarryBindingOptions): LandCarryVerdictPort {
  return {
    read: async (key) => {
      try {
        return await readCarry(options, key.pullRequest);
      } catch {
        return unavailable('carry-unreadable');
      }
    },
  };
}

type Step<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };
const fail = (reason: string): { readonly ok: false; readonly reason: string } => ({ ok: false, reason });

/** The one distinct `Head:` oid of the receipt; zero or several is a doubt. */
async function reviewedHeadOf(options: LandCarryBindingOptions, pullRequest: number): Promise<Step<string>> {
  const receipt = await readReceiptFile(options.receiptDir, pullRequest);
  if (!receipt.ok) return fail(receipt.reason);
  const distinct = receipt.present ? [...new Set(receipt.heads)] : [];
  return distinct.length === 1 ? { ok: true, value: distinct[0] as string } : fail('carry-receipt-ambiguous');
}

/** The open pull request's current head and base branch, from the forge read. */
async function openPullOf(
  options: LandCarryBindingOptions,
  pullRequest: number,
): Promise<Step<{ readonly headSha: string; readonly baseBranch: string }>> {
  const raw = await options.runtime.execution.forgeRead.readPullRequest({ ref: { kind: 'number', number: pullRequest } });
  const snapshot = snapshotPlainData(raw, options.isProxy);
  const result = snapshot.ok && typeof snapshot.value === 'object' && snapshot.value !== null ? (snapshot.value as Record<string, unknown>) : null;
  const pull = result !== null && typeof result.pullRequest === 'object' && result.pullRequest !== null ? (result.pullRequest as Record<string, unknown>) : null;
  if (result === null || result.outcome !== 'found' || pull === null || pull.state !== 'open') return fail('carry-pr-not-open');
  const baseBranch = parseBaseBranch(pull.baseRef);
  if (typeof pull.headSha !== 'string' || !SHA_40.test(pull.headSha) || baseBranch === undefined) return fail('carry-pr-not-open');
  return { ok: true, value: { headSha: pull.headSha, baseBranch } };
}

/** The conductor mirror directory, or a code; both heads must exist in it. */
async function mirrorOf(options: LandCarryBindingOptions, heads: readonly string[]): Promise<Step<string>> {
  const gitDir = resolve(options.stateDir as string, 'mirrors', `${mergeQueueRepositoryDigest(options.repository as { owner: string; repo: string })}.git`);
  try {
    if (!(await stat(gitDir)).isDirectory()) return fail('carry-mirror-missing');
  } catch {
    return fail('carry-mirror-missing');
  }
  const commitExists = options.commitExists ?? defaultCommitExists;
  for (const head of heads) {
    if (!(await commitExists(gitDir, head))) return fail('carry-head-missing');
  }
  return { ok: true, value: gitDir };
}

/**
 * Judge the links from the reviewed head to the current head on git evidence
 * alone. `carried` means the git evidence qualifies; CI is NOT read here, the
 * merge pass decides on CI.
 */
async function judgeChain(
  options: LandCarryBindingOptions,
  context: {
    readonly gitDir: string;
    readonly baseBranch: string;
    readonly pullRequest: number;
    readonly heads: readonly string[];
    readonly readPaths: NonNullable<PremergeCarryDeps['readReviewedHeadPaths']>;
  },
): Promise<Step<'carried' | 'not-carryable'>> {
  const readCarryEvidence = options.deps?.readCarryEvidence ?? readGitDirEvidence;
  const links: Record<string, unknown>[] = [];
  for (let index = 0; index + 1 < context.heads.length; index += 1) {
    const request: CarryEvidenceRequest = {
      gitDir: context.gitDir,
      reviewedHeadSha: context.heads[index] as string,
      newHeadSha: context.heads[index + 1] as string,
      baseBranch: context.baseBranch,
    };
    const read = await readLink(
      request,
      { readCarryEvidence, readReviewedHeadPaths: context.readPaths, isProxy: options.isProxy },
      { pr: context.pullRequest, nowIso: options.nowIso, ci: 'passed' },
    );
    if (!read.ok) return fail('carry-evidence-unknown');
    links.push(read.link);
  }
  const verdict = qualifyBaseMergeCarryChain({ links }, options.isProxy);
  if (verdict.carry) return { ok: true, value: 'carried' };
  return DOUBT_REASONS.includes(verdict.reason) ? fail('carry-evidence-unknown') : { ok: true, value: 'not-carryable' };
}

async function readCarry(options: LandCarryBindingOptions, pullRequest: number) {
  if (!options.singleRepository) return unavailable('receipt-repository-scope');
  if (options.stateDir === undefined || options.repository === undefined) return unavailable('carry-no-state-dir');
  const reviewed = await reviewedHeadOf(options, pullRequest);
  if (!reviewed.ok) return unavailable(reviewed.reason);
  const pull = await openPullOf(options, pullRequest);
  if (!pull.ok) return unavailable(pull.reason);
  const { headSha, baseBranch } = pull.value;
  const mirror = await mirrorOf(options, [reviewed.value, headSha]);
  if (!mirror.ok) return unavailable(mirror.reason);
  const gitDir = mirror.value;

  const readPaths = options.deps?.readReviewedHeadPaths ?? readGitDirReviewedHeadPaths;
  const paths = await readPaths(gitDir, reviewed.value, baseBranch).catch(() => null);
  if (paths === null) return unavailable('carry-git-failed');
  if (paths.length > RECEIPT_CARRY_MAX_PATHS) return unavailable('carry-paths-over-cap');
  const found = (carry: 'reviewed-head' | 'carried' | 'not-carryable') =>
    ({ outcome: 'found' as const, reviewedHeadOid: reviewed.value, carry, reviewedPaths: paths });
  if (headSha === reviewed.value) return found('reviewed-head');

  const walk = await (options.walkFirstParents ?? landFirstParentWalk)(gitDir, headSha);
  if (walk === null || walk[0] !== headSha) return unavailable('carry-git-failed');
  const at = walk.indexOf(reviewed.value);
  if (at < 1) return found('not-carryable');
  const heads = [...walk.slice(0, at + 1)].reverse();
  const judged = await judgeChain(options, { gitDir, baseBranch, pullRequest, heads, readPaths });
  return judged.ok ? found(judged.value) : unavailable(judged.reason);
}
