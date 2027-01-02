/**
 * The accept's update for a conflict in generated lists. A head that would be accepted but conflicts with `main` only
 * in generated lists is replayed onto `main` first, as the base update of a failed slow check does it. The new head is
 * collected, checked and reviewed like any other; nothing recorded for the old head counts for it. Without the
 * dependency the accept is unchanged.
 *
 * The attempt's journal keeps an intent from before the branch moves. It is how a later pass knows a replay that
 * stopped before its attempt was saved; without such an intent the worktree is not inspected.
 */

import type { AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ReadMainConflictResult, RefreshFromMainResult, WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import { BASE_REFRESH_REASON_CODE } from '../../../domain/base-refresh.js';
import type { ActionJournalEntryRecord, AttemptRecord, CommandCompletionReceipt } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { head12Of, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import {
  acceptPlaceOf, branchOf, closeUnknown, finishUpdate, isMovable, isPublished, moveOntoMain, parkMoved, unitCloneOf, updateOf,
} from './slow-gate-base-update.js';
import type { AcceptKeyPlace, AcceptPass } from './slow-gate-base-update.js';

const WIRED = ['listConflictUpdate', 'prepareBrief', 'workOrderRepo', 'profileRead', 'worktreeInspect'] as const;

type WiredDeps = AdvanceLaneRunDependencies & Required<Pick<AdvanceLaneRunDependencies, (typeof WIRED)[number]>> & {
  readonly listConflictUpdate: Required<Pick<WorkspacePort, 'readMainConflict' | 'refreshFromMain'>>;
  readonly executionJournal: Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt' | 'appendJournalEntry'>;
};

function isWired(deps: AdvanceLaneRunDependencies): deps is WiredDeps {
  return WIRED.every((name) => deps[name] !== undefined) && deps.executionJournal?.appendJournalEntry !== undefined &&
    deps.listConflictUpdate?.readMainConflict !== undefined && deps.listConflictUpdate.refreshFromMain !== undefined;
}

/** What both steps need of a pass: the dependencies, the place of the key and the attempt at its head. */
interface Movable {
  readonly deps: WiredDeps;
  readonly place: AcceptKeyPlace;
  readonly prior: AttemptRecord;
  readonly receipt: CommandCompletionReceipt;
}

/** Null without the dependency and for an attempt that no replay can move. */
function movableOf(pass: AcceptPass): Movable | null {
  const { deps } = pass.ctx;
  const place = acceptPlaceOf(pass.key);
  const prior = pass.gathered.latestAttempt;
  if (!isWired(deps) || place === null || prior === null || head12Of(prior.artifacts?.headCommit ?? null) !== place.head12) {
    return null;
  }
  const receipt = prior.completionReceipt;
  return receipt?.authoritative !== true || !isMovable(pass, prior) ? null : { deps, place, prior, receipt };
}

/**
 * Settle a replay that an earlier pass began, or answer null: none was begun, or the branch is still at the head.
 * Runs before the checks and the assessment: whatever they would say, a head the branch has left is neither accepted
 * nor rejected, so no fix round starts on a branch that no attempt describes.
 */
export async function begunReplayOf(pass: AcceptPass): Promise<AdvanceLaneRunResult | null> {
  const movable = movableOf(pass);
  if (movable === null) {
    return null;
  }
  const { deps, place, prior } = movable;
  let saved: AttemptRecord | null;
  try {
    if (!hasOpenReplay(await deps.executionJournal.listJournalEntriesForAttempt(prior.id), prior)) {
      return null;
    }
    saved = updateOf(await deps.attemptRepo.listAttemptsByWorkOrder(pass.record.workOrderId), prior);
  } catch {
    // The branch may have moved. The key closes as unknown, which has a bound; an open key would ask without an end.
    return closeUnknown(pass);
  }
  if (saved !== null) {
    return finishUpdate(pass, place, saved);
  }
  const branch = await branchOf(deps, prior);
  if (branch === 'at-head') {
    return null;
  }
  return branch === 'moved' ? parkMoved(pass) : closeUnknown(pass);
}

/** Replay a head that is about to be accepted, or answer null: the accept then goes on as without it. */
export async function listConflictUpdateOf(pass: AcceptPass): Promise<AdvanceLaneRunResult | null> {
  const movable = movableOf(pass);
  if (movable === null) {
    return null;
  }
  const { deps, place, prior, receipt } = movable;
  const { record } = pass;
  // Not caught: the key stays open and the next pass asks again. Every pass needs this journal before it comes here.
  const entries = await deps.runJournal.listForRun(record.runId);
  if (isPublished(entries) || updatedInRound(entries, record.round)) {
    return null;
  }
  return (await conflictOf(deps, record, prior)) === 'lists-only'
    ? moveOntoMain(pass, deps, place, prior, receipt, journalledReplay(pass, deps, prior))
    : null;
}

/** Whether a step of this round already ended with an update of the base. */
function updatedInRound(entries: readonly LaneRunJournalEntryRecord[], round: number): boolean {
  return entries.some((entry) => {
    const parsed = entry.kind === 'result' && entry.reasonCode === BASE_REFRESH_REASON_CODE ? parseLaneRunKey(entry.key) : null;
    return parsed?.kind === 'step' && parsed.round === round;
  });
}

/** What the head conflicts with on `main`. Whatever cannot be read is unknown, and the head is then accepted as before. */
async function conflictOf(deps: WiredDeps, record: LaneRunRecord, prior: AttemptRecord): Promise<ReadMainConflictResult['outcome']> {
  try {
    const unit = await unitCloneOf(deps, record, prior);
    return unit === null
      ? 'unknown'
      : (await deps.listConflictUpdate.readMainConflict({ ...unit.at, headCommit: prior.artifacts!.headCommit })).outcome;
  } catch {
    return 'unknown';
  }
}

/** The ids of the replays of a head: `<attempt>:list-replay:<head>:<ulid>`, and the same with `:kept` for its end. */
const replayPrefixOf = (prior: AttemptRecord): string => `${prior.id}:list-replay:${prior.artifacts!.headCommit}:`;
const KEPT = ':kept';

/** Whether a replay of this head was begun and nothing says that it left the branch where it was. */
function hasOpenReplay(entries: readonly ActionJournalEntryRecord[], prior: AttemptRecord): boolean {
  const ids = new Set(entries.map(({ id }) => id).filter((id) => id.startsWith(replayPrefixOf(prior))));
  return [...ids].some((id) => !id.endsWith(KEPT) && !ids.has(id + KEPT));
}

/** Whether the replay is known to have left the branch at the old head. `git-refused` does not say at which command. */
function keptTheBranch(moved: RefreshFromMainResult, headCommit: string): boolean {
  return moved.outcome === 'conflict' ||
    (moved.outcome === 'refused' && moved.reason !== 'head-moved' && moved.reason !== 'git-refused') ||
    (moved.outcome === 'refreshed' && moved.newHeadCommit === headCommit);
}

/**
 * The replay with its intent journalled before the branch moves and, when the branch stayed, its end after it. When
 * the intent cannot be written nothing is moved; a throw of either write reads as an unknown replay.
 */
function journalledReplay(pass: AcceptPass, deps: WiredDeps, prior: AttemptRecord): Pick<WorkspacePort, 'refreshFromMain'> {
  const id = replayPrefixOf(prior) + deps.newUlid();
  const append = (entryId: string, status: ActionJournalEntryRecord['status'], detail: string) =>
    deps.executionJournal.appendJournalEntry({
      id: entryId, attemptId: prior.id, workOrderId: prior.workOrderId, action: 'accept', baseCommit: prior.baseCommit,
      recordedAtIso: pass.request.nowIso, status, sessionId: null, detail,
    });
  return {
    refreshFromMain: async (request) => {
      await append(id, 'intent-recorded', 'replay onto main begins');
      const moved = await deps.listConflictUpdate.refreshFromMain(request);
      if (keptTheBranch(moved, prior.artifacts!.headCommit)) {
        await append(id + KEPT, 'refused', 'the branch stayed at its head');
      }
      return moved;
    },
  };
}
