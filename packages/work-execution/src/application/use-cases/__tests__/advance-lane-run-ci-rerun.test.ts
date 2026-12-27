/**
 * The CI-rerun fact: while the failed jobs of a watched head's required workflow are rerun once at the
 * forge, the CI fact reads `pending`; every other answer keeps `failed`, so no fix or review round is spent.
 */

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunStopKey } from '../../../domain/lane-run-keys.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { acceptanceFactsOf } from '../advance-lane-run/merge.js';
import type { AdvanceStepContext } from '../advance-lane-run/step-context.js';
import type { HeadCiStateRead } from '../../ports/out/CiStatePort.out-port.js';
import type {
  CiFailureDetailsPort,
  RerunFailedJobsOnceOutcome,
  RerunFailedJobsOnceResult,
} from '../../ports/out/CiFailureDetailsPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const COMMIT_A = 'a'.repeat(40);
const HEAD12_A = 'a'.repeat(12);

const createdRun = LaneRun.create({
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: 7,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
});
if (!createdRun.success) {
  throw new Error('fixture must be a valid LaneRun record');
}
const RECORD: LaneRunRecord = createdRun.value.toRecord();

const LATEST: AttemptRecord = {
  id: 'attempt-example-1',
  workOrderId: 'wo-example-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
  baseCommit: COMMIT_A,
  state: 'collected',
  outcome: null,
  revision: 0,
  briefDigest: null,
  briefPackagePath: null,
  sessionId: null,
  completionReceipt: null,
  artifacts: { headCommit: COMMIT_A, commitsSinceBase: [COMMIT_A], collectedArtifactPaths: [], notes: 'present' },
  runner: null,
  seatPlan: null,
  seatSelection: null,
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function stopIntentEntry(): LaneRunJournalEntryRecord {
  const built = laneRunStopKey(RUN_ID);
  if (!built.ok) {
    throw new Error('fixture must build a stop key');
  }
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: 'entry-stop-1',
    kind: 'intent',
    key: built.key,
    runId: RUN_ID,
    recordedAtIso: NOW,
    mode: 'graceful',
    expectedRevision: 1,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

interface Wiring {
  readonly rerun?: (request: { readonly headSha: string }) => Promise<RerunFailedJobsOnceResult> | never;
  readonly ciRerunFailedOnce?: boolean;
  readonly entries?: readonly LaneRunJournalEntryRecord[];
  readonly state?: LaneRunStateValue;
  readonly halted?: boolean;
  /** The head the CI state answers; default the asked head. */
  readonly ciHead?: string;
}

/** A minimal context over the two CI ports, with a rerun port that records every head it is asked for. */
function harness(wiring: Wiring = {}): { readonly ctx: AdvanceStepContext; readonly rerunHeads: string[] } {
  const rerunHeads: string[] = [];
  const impl = wiring.rerun;
  const rerunFailedJobsOnce =
    impl === undefined
      ? undefined
      : async (request: { readonly headSha: string }): Promise<RerunFailedJobsOnceResult> => {
          rerunHeads.push(request.headSha);
          return await impl(request);
        };
  const ciFailureDetails: CiFailureDetailsPort = {
    readHeadCiFailureDetails: async () => ({ headSha: '', failureClass: 'unknown', issues: [] }),
    ...(rerunFailedJobsOnce === undefined ? {} : { rerunFailedJobsOnce }),
  };
  const ciAnswer: HeadCiStateRead = {
    headSha: wiring.ciHead ?? COMMIT_A,
    state: 'failed',
    reason: 'read',
  };
  const deps = {
    ciState: { readHeadCiState: async () => ciAnswer },
    ciFailureDetails,
    ...(wiring.ciRerunFailedOnce === undefined ? {} : { ciRerunFailedOnce: wiring.ciRerunFailedOnce }),
  } as unknown as AdvanceLaneRunDependencies;
  return { ctx: { deps }, rerunHeads };
}

async function factsOf(wiring: Wiring = {}) {
  const { ctx, rerunHeads } = harness(wiring);
  const facts = await acceptanceFactsOf(
    ctx,
    RECORD,
    wiring.state ?? 'watching-ci',
    wiring.entries ?? [],
    LATEST,
    HEAD12_A,
    wiring.halted ?? false,
  );
  return { facts, rerunHeads };
}

const rerunOutcome = (outcome: RerunFailedJobsOnceOutcome): Wiring => ({
  ciRerunFailedOnce: true,
  rerun: async () => ({ outcome }),
});

describe('acceptanceFactsOf CI rerun fact', () => {
  it('reads CI as pending while the rerun runs', async () => {
    const rerunning = await factsOf(rerunOutcome('rerunning'));
    expect(rerunning.facts.ci).toBe('pending');
    expect(rerunning.rerunHeads).toEqual([COMMIT_A]);

    const stillRunning = await factsOf(rerunOutcome('still-running'));
    expect(stillRunning.facts.ci).toBe('pending');
    expect(stillRunning.rerunHeads).toEqual([COMMIT_A]);
  });

  it('keeps the failed fact when the rerun is refused, unknown, absent or throws', async () => {
    for (const outcome of ['not-eligible', 'unknown'] as const) {
      const { facts, rerunHeads } = await factsOf(rerunOutcome(outcome));
      expect(facts.ci, outcome).toBe('failed');
      expect(rerunHeads).toEqual([COMMIT_A]);
    }
    // The dependency is on but the wired port carries no rerun method.
    const absent = await factsOf({ ciRerunFailedOnce: true });
    expect(absent.facts.ci).toBe('failed');
    expect(absent.rerunHeads).toEqual([]);

    const thrown = await factsOf({
      ciRerunFailedOnce: true,
      rerun: () => {
        throw new Error('forge down');
      },
    });
    expect(thrown.facts.ci).toBe('failed');
    expect(thrown.rerunHeads).toEqual([COMMIT_A]);
  });

  it('asks for no rerun when the dependency is off, under a halt, with a stop or outside watching-ci', async () => {
    const off = await factsOf({ rerun: async () => ({ outcome: 'rerunning' }) });
    expect(off.rerunHeads).toEqual([]);
    expect(off.facts.ci).toBe('failed');

    const halted = await factsOf({ ...rerunOutcome('rerunning'), halted: true });
    expect(halted.rerunHeads).toEqual([]);
    expect(halted.facts.ci).toBe('unknown');

    const stopped = await factsOf({ ...rerunOutcome('rerunning'), entries: [stopIntentEntry()] });
    expect(stopped.rerunHeads).toEqual([]);
    expect(stopped.facts.ci).toBe('failed');

    // These states read the CI fact too, so only the state condition keeps the rerun away.
    for (const state of ['awaiting-premerge', 'opening-pr', 'pushing', 'merging'] as const) {
      const otherState = await factsOf({ ...rerunOutcome('rerunning'), state });
      expect(otherState.rerunHeads, state).toEqual([]);
      expect(otherState.facts.ci, state).toBe('failed');
    }
    const unread = await factsOf({ ...rerunOutcome('rerunning'), state: 'accepting' });
    expect(unread.rerunHeads).toEqual([]);
    expect(unread.facts.ci).toBe('unknown');
  });

  it('asks a port whose rerun method reads its own fields', async () => {
    class OwnStatePort implements CiFailureDetailsPort {
      private readonly outcome = 'rerunning' as const;
      async readHeadCiFailureDetails() {
        return { headSha: '', failureClass: 'unknown' as const, issues: [] };
      }
      async rerunFailedJobsOnce(): Promise<RerunFailedJobsOnceResult> {
        return { outcome: this.outcome };
      }
    }
    const { ctx } = harness({ ciRerunFailedOnce: true });
    const facts = await acceptanceFactsOf(
      { ...ctx, deps: { ...ctx.deps, ciFailureDetails: new OwnStatePort() } },
      RECORD, 'watching-ci', [], LATEST, HEAD12_A, false,
    );
    expect(facts.ci).toBe('pending');
  });

  it('asks for no rerun when the CI state names another head', async () => {
    const { ctx, rerunHeads } = harness({ ...rerunOutcome('rerunning'), ciHead: 'b'.repeat(40) });
    const facts = await acceptanceFactsOf(ctx, RECORD, 'watching-ci', [], LATEST, HEAD12_A, false);
    expect(facts.ci).toBe('unknown');
    expect(rerunHeads).toEqual([]);
  });
});
