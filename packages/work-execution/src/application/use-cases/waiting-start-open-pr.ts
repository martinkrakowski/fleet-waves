/**
 * Whether an open pull request on a work order's base branch touches a path the
 * work order owns, by the rules registration uses. Any open pull request
 * counts. Whatever cannot be read in full is `unknown`, never `clear`.
 */

import { DEFAULT_BASE_BRANCH } from '../../domain/base-branch.js';
import type { WorkOrderRecord } from '../../domain/execution-records.js';
import {
  findFirstOverlappingOwnedPathCode,
  MAX_OPEN_PRS_FOR_OVERLAP_CHECK,
  parseForgeRepositoryCoordinates,
} from '../../domain/held-work-order.js';
import type { ForgeReadPort, ForgeRepositoryRef } from '../ports/out/ForgeReadPort.out-port.js';

/** The time one check may take over all of its forge reads. */
export const WAITING_START_OPEN_PR_BUDGET_MS = 30_000;

export type WaitingStartOpenPrAnswer = 'clear' | 'overlap' | 'unknown';

export type WaitingStartOpenPrCheck = (
  order: Pick<WorkOrderRecord, 'repository' | 'baseBranch' | 'ownedPaths'>,
) => Promise<WaitingStartOpenPrAnswer>;

type Forge = Pick<ForgeReadPort, 'listOpenPullRequestsByBase' | 'readPullRequestChangedFiles'>;

/** What is left of the budget, in ms. */
type Remaining = () => number;

const isPath = (value: unknown): boolean => typeof value === 'string';

/** The numbers of the open pull requests on `base`, or null when they cannot all be read. */
async function openNumbers(
  forge: Forge,
  base: string,
  repository: ForgeRepositoryRef,
  remaining: Remaining,
): Promise<readonly number[] | null> {
  const listed = await forge.listOpenPullRequestsByBase({ base, repository, timeoutMs: remaining() });
  if (listed.outcome !== 'listed' || !Array.isArray(listed.pullRequests)) return null;
  if (listed.pullRequests.length > MAX_OPEN_PRS_FOR_OVERLAP_CHECK) return null;
  const numbers = listed.pullRequests.map((pullRequest) => pullRequest.number);
  return numbers.every((number) => Number.isSafeInteger(number) && number > 0) ? numbers : null;
}

/** The changed files of one pull request, or null when they cannot be read. */
async function changedFiles(
  forge: Forge,
  pullRequestNumber: number,
  repository: ForgeRepositoryRef,
  remaining: Remaining,
): Promise<readonly string[] | null> {
  const timeoutMs = remaining();
  if (!(timeoutMs > 0)) return null;
  const read = await forge.readPullRequestChangedFiles!({ pullRequestNumber, repository, timeoutMs });
  if (read.outcome !== 'found' || !Array.isArray(read.files)) return null;
  return read.files.every(isPath) ? read.files : null;
}

async function check(
  forge: Forge,
  order: Parameters<WaitingStartOpenPrCheck>[0],
  remaining: Remaining,
): Promise<WaitingStartOpenPrAnswer> {
  const repository = parseForgeRepositoryCoordinates(order.repository);
  if (repository === null || typeof forge.readPullRequestChangedFiles !== 'function') return 'unknown';
  const base = order.baseBranch === undefined ? DEFAULT_BASE_BRANCH : order.baseBranch;
  const numbers = await openNumbers(forge, base, repository, remaining);
  if (numbers === null) return 'unknown';
  for (const number of numbers) {
    const files = await changedFiles(forge, number, repository, remaining);
    if (files === null) return 'unknown';
    if (findFirstOverlappingOwnedPathCode(order.ownedPaths, files) !== null) return 'overlap';
  }
  // A last read that answered after the budget ran out does not clear the order.
  return remaining() > 0 ? 'clear' : 'unknown';
}

export function createWaitingStartOpenPrCheck(forge: Forge, clock: () => number = Date.now): WaitingStartOpenPrCheck {
  return async (order) => {
    const deadline = clock() + WAITING_START_OPEN_PR_BUDGET_MS;
    try {
      return await check(forge, order, () => deadline - clock());
    } catch {
      return 'unknown';
    }
  };
}
