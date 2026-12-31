/**
 * The `act receive` step of AdvanceLaneRunUseCase: the collected head of a lane that works in a repository of its own
 * is received into the project's clone before anything reads it there. Worktree lanes never come here.
 */
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ReceiveLaneCommitRequest } from '../../ports/out/LaneRepositoryPort.out-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunDecision } from '../../../domain/lane-run-decider.js';
import type { LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import { LANE_RECEIVE_REFUSALS, type LaneReceiveRefusal, type LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import { parkReleaseBranchFor } from '../../../domain/park-release.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { changedNothingSinceBase, keptStopReason } from '../CollectAttemptArtifactsUseCase.use-case.js';
import { oversizeDetailToPark } from './collect-gate.js';
import { conductedRunnerOf } from './conducted-host.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';
import { appendRunIntent, appendRunResult, performPark, refusedResult } from './step-context.js';

type ReceiveDecision = Extract<LaneRunDecision, { kind: 'act' | 'reconcile' }>;
type OwnLaneFolder = Extract<NonNullable<AttemptRecord['laneFolder']>, { form: 'own' }>;
type ReceivePorts = Required<
  Pick<AdvanceLaneRunDependencies, 'laneRepository' | 'worktreeInspect' | 'workOrderRepo' | 'profileRead'>
>;

type ReceiveAnswer =
  | { readonly kind: 'received'; readonly attempt: AttemptRecord }
  | { readonly kind: 'refused'; readonly refusal: LaneReceiveRefusal }
  | { readonly kind: 'unknown'; readonly detail: string };

const DETAIL_TOKEN = /^[a-z][a-z0-9-]{0,63}$/;
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const unknown = (reason: unknown): ReceiveAnswer => ({
  kind: 'unknown',
  detail: typeof reason === 'string' && DETAIL_TOKEN.test(reason) ? reason : 'other',
});
const refused = (reason: string): ReceiveAnswer => ({
  kind: 'refused',
  refusal: LANE_RECEIVE_REFUSALS.find((known) => known === reason) ?? 'other',
});

function receivePortsOf({ deps }: AdvanceStepContext): ReceivePorts | null {
  const { laneRepository, worktreeInspect, workOrderRepo, profileRead } = deps;
  return laneRepository === undefined || worktreeInspect === undefined || workOrderRepo === undefined || profileRead === undefined
    ? null
    : { laneRepository, worktreeInspect, workOrderRepo, profileRead };
}

/** The `act receive` decision: the intent is journalled, then the body runs. */
export async function performReceive(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  if (receivePortsOf(ctx) === null) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
  return intentRefusal === null ? runReceiveBody(ctx, record, gathered, decision, request) : refusedResult(intentRefusal);
}

/**
 * The receive body after its intent. Every step of it can be repeated, so the reconcile of an interrupted receive runs
 * it again under the same key: a commit the clone already has is answered the same way, and a record that already names
 * it needs no call. Two checks of a collected head run here because only now the clone can answer them: whether a first
 * round changed anything, and its size.
 */
export async function runReceiveBody(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ReceiveDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const ports = receivePortsOf(ctx);
  if (ports === null) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  const folder = latest?.laneFolder;
  const head = latest?.artifacts?.headCommit;
  if (latest === null || folder?.form !== 'own' || head === undefined) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const finish = async (
    result: Extract<LaneRunJournalOutcome, 'completed' | 'refused'>, reasonCode: LaneRunResultReasonCode, detail: string | null,
  ): Promise<AdvanceLaneRunResult> => {
    const refusal = await appendRunResult(ctx, request, decision.key, result, reasonCode, detail);
    return refusal === null
      ? { outcome: 'acted', step: decision.step, key: decision.key, result, reasonCode }
      : refusedResult(refusal);
  };
  const answer = folder.receivedHead === head
    ? ({ kind: 'received', attempt: latest } as const)
    : await receiveHead(ctx, ports, record, latest, folder, head, request.nowIso);
  if (answer.kind === 'refused') {
    // The next pass parks on this result, so a crash in between loses nothing.
    return finish('refused', 'receive-refused', answer.refusal);
  }
  if (answer.kind === 'unknown') {
    // Final for its key: another try gets the next retry key.
    return finish('completed', 'receive-unknown', answer.detail);
  }
  if (await changedNothingSinceBase(ctx.deps.artifactPort, answer.attempt, head)) {
    // The next pass ends the round as it does for any lane whose collection found no result.
    await recordNoResult(ctx, answer.attempt, request.nowIso);
    return finish('completed', 'lane-received', null);
  }
  const oversize = await oversizeDetailToPark(ctx, record, gathered, answer.attempt, head);
  if (oversize === null) {
    return finish('completed', 'lane-received', null);
  }
  const journalled = await finish('completed', 'diff-too-large', oversize);
  return journalled.outcome === 'acted'
    ? performPark(ctx, record, 'diff-too-large', null, gathered.facts.state, request)
    : journalled;
}

/**
 * Record a first round that changed nothing as collection does. A save that fails is thrown and leaves the intent open:
 * a result would let the next pass take the round for one with a change.
 */
async function recordNoResult(ctx: AdvanceStepContext, attempt: AttemptRecord, nowIso: string): Promise<void> {
  await ctx.deps.attemptRepo.saveAttempt({
    ...attempt,
    outcome: 'no-commit',
    stopReason: keptStopReason(attempt.stopReason, 'no-commit'),
    revision: (attempt.revision ?? 0) + 1,
    updatedAtIso: nowIso,
  });
}

/**
 * Receive exactly `head` and record it. The clone is asked only when the lane still stands at that commit, or when its
 * folder is gone: then the clone has the commit from a call that stopped before it was recorded, or gives no answer.
 */
async function receiveHead(
  ctx: AdvanceStepContext,
  ports: ReceivePorts,
  record: LaneRunRecord,
  latest: AttemptRecord,
  folder: OwnLaneFolder,
  head: string,
  nowIso: string,
): Promise<ReceiveAnswer> {
  if (folder.replacing !== undefined) {
    return refused('replace-unfinished');
  }
  const target = await receiveRequestOf(ports, record, latest, folder, head);
  if (target === null) {
    return unknown('target-unreadable');
  }
  const laneHead = await laneHeadOf(ports, latest, target);
  if (laneHead === null && !(await laneFolderIsGone(ports, target))) {
    return unknown('head-unreadable');
  }
  if (laneHead !== null && laneHead !== head) {
    return refused('lane-head-moved');
  }
  try {
    const answer = await ports.laneRepository.receiveLaneCommit(target);
    if (answer.outcome === 'refused') {
      return refused(answer.reason);
    }
    if (answer.outcome === 'unknown') {
      return unknown(answer.reason);
    }
  } catch {
    return unknown('no-answer');
  }
  const attempt: AttemptRecord = {
    ...latest,
    laneFolder: { ...folder, receivedHead: head },
    revision: (latest.revision ?? 0) + 1,
    updatedAtIso: nowIso,
  };
  try {
    await ctx.deps.attemptRepo.saveAttempt(attempt);
  } catch {
    // The clone has the commit; the next try is answered `already-received` and records it.
    return unknown('record-not-saved');
  }
  return { kind: 'received', attempt };
}

/** What the port needs to know, from the run, the attempt and the project's profile; null when any of it is missing. */
async function receiveRequestOf(
  ports: ReceivePorts, record: LaneRunRecord, latest: AttemptRecord, folder: OwnLaneFolder, head: string,
): Promise<ReceiveLaneCommitRequest | null> {
  const recordedHost = conductedRunnerOf(latest);
  const branch = parkReleaseBranchFor(record.runId, record.branchName);
  if (typeof recordedHost?.hostName !== 'string' || !branch.ok) {
    return null;
  }
  try {
    const workOrder = await ports.workOrderRepo.findWorkOrderById(record.workOrderId);
    const profile = workOrder === null ? null : await ports.profileRead.readProjectProfile(workOrder.projectId);
    const clone = profile?.clones[recordedHost.hostName];
    if (profile === null || clone === undefined) {
      return null;
    }
    return {
      clonePath: clone.path,
      worktreeRoot: clone.worktreeRoot,
      worktreePath: latest.worktreePath,
      branchName: branch.branchName,
      baseCommit: folder.baseCommit,
      repositoryAddress: profile.repository,
      recordedHost,
      commit: head,
    };
  } catch {
    return null;
  }
}

/** True only when nothing is at the lane's path and no part of the folder was set aside next to it. */
async function laneFolderIsGone(ports: ReceivePorts, target: ReceiveLaneCommitRequest): Promise<boolean> {
  try {
    return (await ports.laneRepository.readLaneFolder(target)).outcome === 'missing';
  } catch {
    return false;
  }
}

/** The full id of the commit the lane's folder is at, or null when it cannot be read. */
async function laneHeadOf(
  ports: ReceivePorts, latest: AttemptRecord, target: ReceiveLaneCommitRequest,
): Promise<string | null> {
  try {
    const { checkedOutCommit } = await ports.worktreeInspect.inspectWorktree({
      worktreePath: target.worktreePath,
      baseCommit: latest.baseCommit,
      expectedArtifactPaths: [],
      recordedHost: target.recordedHost,
    });
    return FULL_COMMIT.test(checkedOutCommit) ? checkedOutCommit : null;
  } catch {
    return null;
  }
}
