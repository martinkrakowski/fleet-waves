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

async function defaultWalk(gitDir: string, head: string): Promise<readonly string[] | null> {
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

async function readCarry(options: LandCarryBindingOptions, pullRequest: number) {
  if (!options.singleRepository) return unavailable('receipt-repository-scope');
  if (options.stateDir === undefined || options.repository === undefined) return unavailable('carry-no-state-dir');
  const receipt = await readReceiptFile(options.receiptDir, pullRequest);
  if (!receipt.ok) return unavailable(receipt.reason);
  const distinct = receipt.present ? [...new Set(receipt.heads)] : [];
  if (distinct.length !== 1) return unavailable('carry-receipt-ambiguous');
  const reviewed = distinct[0] as string;

  const raw = await options.runtime.execution.forgeRead.readPullRequest({ ref: { kind: 'number', number: pullRequest } });
  const snapshot = snapshotPlainData(raw, options.isProxy);
  const result = snapshot.ok && typeof snapshot.value === 'object' && snapshot.value !== null ? (snapshot.value as Record<string, unknown>) : null;
  const pull = result !== null && typeof result.pullRequest === 'object' && result.pullRequest !== null ? (result.pullRequest as Record<string, unknown>) : null;
  if (result === null || result.outcome !== 'found' || pull === null || pull.state !== 'open') return unavailable('carry-pr-not-open');
  const headSha = pull.headSha;
  const baseBranch = parseBaseBranch(pull.baseRef);
  if (typeof headSha !== 'string' || !SHA_40.test(headSha) || baseBranch === undefined) {
    return unavailable('carry-pr-not-open');
  }

  const gitDir = resolve(options.stateDir, 'mirrors', `${mergeQueueRepositoryDigest(options.repository)}.git`);
  try {
    if (!(await stat(gitDir)).isDirectory()) return unavailable('carry-mirror-missing');
  } catch {
    return unavailable('carry-mirror-missing');
  }
  const commitExists = options.commitExists ?? defaultCommitExists;
  if (!(await commitExists(gitDir, reviewed)) || !(await commitExists(gitDir, headSha))) return unavailable('carry-head-missing');

  const readPaths = options.deps?.readReviewedHeadPaths ?? readGitDirReviewedHeadPaths;
  const paths = await readPaths(gitDir, reviewed, baseBranch).catch(() => null);
  if (paths === null) return unavailable('carry-git-failed');
  if (paths.length > RECEIPT_CARRY_MAX_PATHS) return unavailable('carry-paths-over-cap');
  const found = (carry: 'reviewed-head' | 'carried' | 'not-carryable') =>
    ({ outcome: 'found' as const, reviewedHeadOid: reviewed, carry, reviewedPaths: paths });

  if (headSha === reviewed) return found('reviewed-head');

  const walk = await (options.walkFirstParents ?? defaultWalk)(gitDir, headSha);
  if (walk === null || walk[0] !== headSha) return unavailable('carry-git-failed');
  const at = walk.indexOf(reviewed);
  if (at < 1) return found('not-carryable');
  const heads = [...walk.slice(0, at + 1)].reverse();
  const readCarryEvidence = options.deps?.readCarryEvidence ?? readGitDirEvidence;
  const links: Record<string, unknown>[] = [];
  for (let index = 0; index + 1 < heads.length; index += 1) {
    const request: CarryEvidenceRequest = {
      gitDir, reviewedHeadSha: heads[index] as string, newHeadSha: heads[index + 1] as string, baseBranch,
    };
    const read = await readLink(
      request,
      { readCarryEvidence, readReviewedHeadPaths: readPaths, isProxy: options.isProxy },
      // CI is the merge pass's decision; the chain is judged on the git evidence alone.
      { pr: pullRequest, nowIso: options.nowIso, ci: 'passed' },
    );
    if (!read.ok) return unavailable('carry-evidence-unknown');
    links.push(read.link);
  }
  const verdict = qualifyBaseMergeCarryChain({ links }, options.isProxy);
  if (verdict.carry) return found('carried');
  return DOUBT_REASONS.includes(verdict.reason) ? unavailable('carry-evidence-unknown') : found('not-carryable');
}
