/**
 * The accept's list-conflict update. When an accept that would pass conflicts with `main` only in generated lists,
 * the unit's commits are replayed onto `main` as the base update of the accept does it already, and the new head is
 * collected, checked and reviewed again; nothing recorded for the old head counts for it. Off without the dependency.
 */

import type { AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ReadMainConflictResult, WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import { BASE_REFRESH_REASON_CODE } from '../../../domain/base-refresh.js';
import { head12Of, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import {
  acceptPlaceOf, branchOf, closeUnknown, finishUpdate, isMovable, isPublished, moveOntoMain, parkMoved,
  unitCloneOf, updateOf,
} from './slow-gate-base-update.js';
import type { AcceptPass } from './slow-gate-base-update.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';

type ReadyDeps = AdvanceLaneRunDependencies & Required<Pick<AdvanceLaneRunDependencies,
  'prepareBrief' | 'workOrderRepo' | 'profileRead' | 'worktreeInspect'>> & {
  readonly listConflictUpdate: Required<Pick<WorkspacePort, 'readMainConflict' | 'refreshFromMain'>>;
};

function isReady(deps: AdvanceLaneRunDependencies): deps is ReadyDeps {
  const { listConflictUpdate } = deps;
  return listConflictUpdate?.readMainConflict !== undefined && listConflictUpdate.refreshFromMain !== undefined &&
    deps.prepareBrief !== undefined && deps.workOrderRepo !== undefined &&
    deps.profileRead !== undefined && deps.worktreeInspect !== undefined;
}

/**
 * Ask whether the accepted head conflicts with `main` only in generated lists and, when it does, replay it once.
 * Answers null to leave the accept as it is; the two reads of stored state are not caught, so the open key asks again.
 * The head of the worktree is read before the conflict: a head the branch has moved past is never accepted, and no
 * pull request opens from commits that were never checked.
 */
export async function listConflictUpdateOf(pass: AcceptPass): Promise<AdvanceLaneRunResult | null> {
  const { ctx, record, gathered } = pass;
  const { deps } = ctx;
  if (!isReady(deps)) {
    return null;
  }
  const { listConflictUpdate } = deps;
  const prior = gathered.latestAttempt;
  const place = acceptPlaceOf(pass.key);
  if (
    prior === null || place === null ||
    head12Of(prior.artifacts?.headCommit ?? null) !== place.head12 ||
    prior.completionReceipt?.authoritative !== true || !isMovable(pass, prior)
  ) {
    return null;
  }
  // Not caught: without this answer the branch may already have moved, and the next pass asks again.
  const unlisted = updateOf(await deps.attemptRepo.listAttemptsByWorkOrder(record.workOrderId), prior);
  if (unlisted !== null) {
    return finishUpdate(pass, place, unlisted);
  }
  // Not caught: the key stays open and the next pass asks again.
  const entries = await deps.runJournal.listForRun(record.runId);
  if (isPublished(entries) || entries.some((entry) => {
    if (entry.kind !== 'result' || entry.reasonCode !== BASE_REFRESH_REASON_CODE) {
      return false;
    }
    const parsed = parseLaneRunKey(entry.key);
    return parsed?.kind === 'step' && parsed.round === record.round;
  })) {
    return null;
  }
  // The head of the worktree is read before the conflict: the accept goes on at that head, so a head the branch has
  // moved past is never accepted, whatever the read of the conflict answers.
  const branch = await branchOf(deps, prior);
  if (branch === 'moved') {
    return parkMoved(pass);
  }
  if (branch === 'unknown') {
    return closeUnknown(pass);
  }
  // Without the clone of the host the conflict cannot be read: the accept closes as unknown rather than as if there
  // were no conflict at all.
  let at: Awaited<ReturnType<typeof unitCloneOf>>;
  try {
    at = await unitCloneOf(deps, record, prior);
  } catch {
    return closeUnknown(pass);
  }
  if (at === null) {
    return closeUnknown(pass);
  }
  let conflict: ReadMainConflictResult;
  try {
    conflict = await listConflictUpdate.readMainConflict({
      clonePath: at.at.clonePath,
      headCommit: prior.artifacts!.headCommit,
      recordedHost: at.at.recordedHost,
      expectedRepository: at.at.expectedRepository,
    });
  } catch {
    conflict = { outcome: 'unknown' };
  }
  if (conflict.outcome !== 'lists-only') {
    return null;
  }
  return moveOntoMain(pass, deps, place, prior, prior.completionReceipt, listConflictUpdate);
}
