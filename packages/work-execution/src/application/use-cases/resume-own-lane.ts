/**
 * What a resume adds when the run's lane folder is a git repository of its own. The attempt's record alone decides the
 * form, never the setting and never what lies on the disk. For a worktree nothing here calls a port.
 *
 *  - A folder that is there is taken as it is when it is exactly the repository the record names. Any other answer is a
 *    refusal with its reason, and nothing is changed.
 *  - A folder that is gone is made again at the head the clone has received.
 *  - A replacement of the received commit that a stopped run left in its record is finished first, with the values of
 *    the record. The clean-up leaves such a folder alone, so the resume is the only step that ends one.
 */
import type { IsProxy } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';
import type { ActionJournalEntryRecord, AttemptRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import { WORKTREE_RELEASED_DETAIL_VERSION, formatWorktreeReleasedDetail, type WorktreeReleasedFact } from '../../domain/park-release.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneFolderNow, LaneRepositoryFailure, LaneRepositoryPort } from '../ports/out/LaneRepositoryPort.out-port.js';
import { PARK_PRESERVE_DETAIL } from './advance-lane-run/park-preserve.js';
import { ownLaneOf, ownLaneReason, type OwnLane } from './own-lane-cleanup.js';

export type OwnLaneResumePort = Pick<LaneRepositoryPort, 'readLaneFolder' | 'createLaneRepository' | 'replaceLaneCommit'>;

/** The lane of the attempt whose folder a resume goes on in, or is to be made again. */
export interface ResumedOwnLane {
  readonly lane: OwnLane<OwnLaneResumePort>;
  /** The attempt as it is stored now. */
  readonly attempt: AttemptRecord;
}

/** Runs one call under the caller's deadline and throws when it does not answer in time. */
type Call = <T>(work: () => Promise<T>) => Promise<T>;
/** One attempt as it is stored, or null when there is none. Throws when it cannot be read. */
type ReadRound = (attemptId: string) => Promise<AttemptRecord | null>;
/** Null when the step is done, or the reason why the resume is refused. */
type Stopped = string | null;

const HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The lane the attempt's record names; null for a worktree. */
export function resumedOwnLane(
  attempt: Readonly<Record<string, unknown>>,
  port: OwnLaneResumePort | undefined,
  place: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly branchName: string;
    readonly repositoryAddress: unknown;
    readonly recordedHost: AttemptRunnerRecord;
  },
): ResumedOwnLane | null | 'not-configured' | 'record-malformed' {
  const record = attempt as unknown as AttemptRecord;
  const own = ownLaneOf(record, port, place);
  if (own.kind === 'worktree') {
    return null;
  }
  return own.kind === 'refused' ? own.reason : { lane: own.lane, attempt: record };
}

/** What is at the lane's path. While a replacement is unfinished the clone may keep either of the two base commits. */
async function folderNow({ lane }: ResumedOwnLane, call: Call): Promise<LaneFolderNow | LaneRepositoryFailure> {
  try {
    const now = await call(() => lane.port.readLaneFolder(lane.target));
    const { nextBaseCommit } = lane;
    return now.outcome === 'refused' && now.reason === 'base-differs' && nextBaseCommit !== null
      ? await call(() => lane.port.readLaneFolder({ ...lane.target, baseCommit: nextBaseCommit }))
      : now;
  } catch {
    return { outcome: 'unknown', reason: 'lane-read' };
  }
}

/**
 * Finish a replacement the attempt's record still has, then record its end in one write. Both can be repeated: after a
 * crash between them the clone answers that the commit is replaced already. Returns the lane as it is recorded then.
 */
export async function finishReplacement(
  own: ResumedOwnLane,
  runId: string,
  save: AttemptRepositoryPort['saveAttempt'] | undefined,
  nowIso: string,
  callLane: Call,
  callStore: Call,
): Promise<ResumedOwnLane | string> {
  const { lane, attempt } = own;
  const folder = attempt.laneFolder;
  if (folder?.form !== 'own' || folder.replacing === undefined) {
    return own;
  }
  if (save === undefined) {
    return 'replace-unfinished';
  }
  const { replacedCommit, commit, newBaseCommit } = folder.replacing;
  try {
    const answer = await callLane(() => lane.port.replaceLaneCommit({ ...lane.target, runId, replacedCommit, commit, newBaseCommit }));
    if (answer.outcome !== 'replaced' && answer.outcome !== 'already-replaced') {
      return ownLaneReason(answer);
    }
  } catch {
    return 'unknown:lane-replace';
  }
  const finished: AttemptRecord = {
    ...attempt,
    laneFolder: { form: 'own', baseCommit: newBaseCommit, receivedHead: commit },
    revision: (attempt.revision ?? 0) + 1,
    updatedAtIso: nowIso,
  };
  try {
    await callStore(() => save(finished));
  } catch {
    return 'unknown:lane-record';
  }
  return { attempt: finished, lane: { ...lane, target: { ...lane.target, baseCommit: newBaseCommit }, nextBaseCommit: null } };
}

/**
 * Have the lane's folder at exactly `head`: the one that is there, or a new one. With `clean`, a folder that is there
 * must hold nothing besides that commit; without it, the step that applies the saved patch judges the files.
 */
export async function placeOwnLane(own: ResumedOwnLane, head: string, clean: boolean, call: Call): Promise<Stopped> {
  const { port, target } = own.lane;
  const now = await folderNow(own, call);
  if (now.outcome === 'present') {
    if (now.head !== head) {
      return 'lane-head-moved';
    }
    if (now.branch !== target.branchName) {
      return 'lane-branch-differs';
    }
    return clean && !now.clean ? 'lane-not-clean' : null;
  }
  if (now.outcome !== 'missing') {
    return ownLaneReason(now);
  }
  try {
    const made = await call(() => port.createLaneRepository({ ...target, headCommit: head }));
    return made.outcome === 'created' || made.outcome === 'already-created' ? null : ownLaneReason(made);
  } catch {
    return 'unknown:lane-create';
  }
}

/** The commit the clone has for the lane when nothing the lane committed is missing there, or the reason why not. */
function completeHead(attempt: AttemptRecord, tip: string | null): { readonly head: string } | string {
  const folder = attempt.laneFolder;
  if (folder?.form !== 'own') {
    return 'lane-work-missing';
  }
  const collected = attempt.artifacts?.headCommit;
  if (folder.replacing !== undefined) {
    // A rebuilt commit that the clone does not have was only in the folder.
    const { commit, replacedCommit } = folder.replacing;
    return tip === commit && (collected === commit || collected === replacedCommit) ? { head: commit } : 'replace-unfinished';
  }
  const head = tip ?? folder.baseCommit;
  const complete = collected === undefined
    // Nothing has run in this round, so the last round's commit is the lane's.
    ? attempt.state === 'intent-recorded' && head === (folder.receivedHead ?? folder.baseCommit)
    : head === collected;
  return complete ? { head } : 'lane-work-missing';
}

/** More rounds than any run has. */
const MAX_ROUNDS = 256;

/**
 * True when every earlier round in the folder handed its work over. A round that is only prepared says nothing about
 * the round before it: that one may have been stopped with commits that were in the folder and nowhere else. The walk
 * goes back over the prepared rounds to the first one that was collected, and that must be the clone's commit.
 */
async function roundsHandedOver(newest: AttemptRecord, head: string, readRound: ReadRound): Promise<boolean> {
  let round = newest;
  for (let count = 0; count < MAX_ROUNDS; count += 1) {
    const collected = round.artifacts?.headCommit;
    if (collected !== undefined) {
      return collected === head;
    }
    if (round.state !== 'intent-recorded') {
      return false;
    }
    const { priorAttemptId } = round;
    if (priorAttemptId === null) {
      const { resumedFromHead } = round;
      return resumedFromHead === undefined || resumedFromHead === head;
    }
    const prior = await readRound(priorAttemptId);
    if (prior === null) {
      return false;
    }
    if (prior.worktreePath !== newest.worktreePath) {
      // Another folder's round: what this one began with is all there is.
      const { resumedFromHead } = round;
      return resumedFromHead === undefined || resumedFromHead === head;
    }
    round = prior;
  }
  return false;
}

/**
 * For a run without a release to make good: `present` when its folder is there and is the recorded one, the fact that
 * stands for a release when the folder is gone and the clone has everything the lane is known to have committed, or the
 * reason why the resume is refused.
 */
export async function lostOwnLane(
  own: ResumedOwnLane,
  runId: string,
  { journal, released }: { readonly journal: readonly unknown[]; readonly released: WorktreeReleasedFact | null },
  readTip: () => Promise<unknown>,
  readRound: ReadRound,
  nowIso: string,
  isProxy: IsProxy,
  call: Call,
): Promise<'present' | WorktreeReleasedFact | { readonly refused: string }> {
  const { attempt, lane } = own;
  const now = await folderNow(own, call);
  if (now.outcome !== 'missing') {
    return now.outcome === 'present' ? 'present' : { refused: ownLaneReason(now) };
  }
  let tip: unknown;
  try {
    const read = snapshotPlainData(await call(readTip), isProxy);
    const answer = read.ok ? (read.value as { readonly outcome?: unknown; readonly headSha?: unknown } | null) : null;
    tip = answer?.outcome === 'read' ? answer.headSha : undefined;
  } catch {
    tip = undefined;
  }
  if (tip !== null && (typeof tip !== 'string' || !HEAD.test(tip))) {
    return { refused: 'unknown:lane-branch' };
  }
  const complete = completeHead(attempt, tip);
  if (typeof complete === 'string') {
    return { refused: complete };
  }
  try {
    // The commit of a replacement is checked against the collected one above.
    const replacing = attempt.laneFolder?.form === 'own' && attempt.laneFolder.replacing !== undefined;
    if (!replacing && !(await roundsHandedOver(attempt, complete.head, readRound))) {
      return { refused: 'lane-work-missing' };
    }
  } catch {
    return { refused: 'unknown:lane-rounds' };
  }
  // The folder held edits of this round that are in a saved patch. Whether that patch is the newest state is not known.
  const saved = (released?.attemptId === attempt.id && released.patchPath !== null) || (journal as readonly Partial<ActionJournalEntryRecord>[]).some(
    (entry) => entry.attemptId === attempt.id && entry.detail?.startsWith(PARK_PRESERVE_DETAIL) === true,
  );
  if (saved) {
    return { refused: 'lane-edits-saved' };
  }
  return {
    runId, attemptId: attempt.id, worktreePath: attempt.worktreePath, branchName: lane.target.branchName, headSha: complete.head,
    patchPath: null, releasedAtIso: nowIso,
  };
}

/** The journal entry of such a fact: the same one a release writes, so that every later step reads it as a release. */
export function lostLaneEntry(attempt: AttemptRecord, fact: WorktreeReleasedFact): ActionJournalEntryRecord | null {
  const detail = formatWorktreeReleasedDetail(fact);
  const version = WORKTREE_RELEASED_DETAIL_VERSION;
  return detail === null
    ? null
    : {
        id: [attempt.id, 'collect', version.slice(0, version.indexOf('/')), String(Date.parse(fact.releasedAtIso))].join(':'),
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'collect',
        baseCommit: attempt.baseCommit,
        recordedAtIso: fact.releasedAtIso,
        status: 'completed',
        sessionId: null,
        detail,
      };
}
