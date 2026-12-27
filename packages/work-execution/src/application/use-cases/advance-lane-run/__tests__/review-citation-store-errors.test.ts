import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import { laneRunConductEntry } from '../../../../domain/lane-run-step-facts.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { sha256HexDigest } from '../../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type {
  RecordSupersessionResult,
  ReviewRequestPort,
} from '../../../ports/out/ReviewRequestPort.out-port.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { citationDecisionOf } from '../review-citation.js';
import type { AdvanceStepContext } from '../step-context.js';

const RUN = 'run-01JB0000000000000000000000';
const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const BASE = 'd'.repeat(40);
const NOW = '2026-10-27T10:00:00.000Z';
const HOLDER = 'driver';
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({ acceptanceChecks: ['check-1'] });
const FABRICATED = { findingId: 'rr-1:f-1', severity: 'blocker', summary: 's', filePath: 'src/missing.ts', line: 1 } as const;

const KEY = (() => {
  const built = buildLaneRunStepKey({
    runId: RUN, round: 0, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12: HEAD.slice(0, 12), retry: null,
  });
  if (!built.ok) throw new Error('fixture key');
  return built.key;
})();

type Supersede = NonNullable<ReviewRequestPort['recordSupersession']>;

const answering = (outcome: string): Supersede => async () => ({ outcome }) as RecordSupersessionResult;

const UNAVAILABLE: readonly Supersede[] = [
  answering('unavailable'),
  answering('something-else'),
  async () => {
    throw new Error('store unreadable');
  },
];

async function decide(recordSupersession: Supersede | undefined) {
  const ctx = {
    deps: {
      runJournal: {
        listForRun: async () => [
          { kind: 'intent', runId: RUN, key: KEY, mintedId: null, recordedAtIso: NOW, entryId: '01JA0000000000000000000001' },
        ],
      },
      artifactPort: { readTrackedPaths: async () => ['src/present.ts'], readFileLineCount: async () => 10 },
      reviewRequest: { recordSupersession },
    },
  } as unknown as AdvanceStepContext;
  const prior = { id: 'attempt-1', worktreePath: '/work/tree', runner: { hostName: 'host-1' } } as unknown as AttemptRecord;
  return citationDecisionOf(
    ctx, RUN, 'code-review', prior, HEAD, { receiptId: 'rr-1', findings: [FABRICATED] }, 'review-failed', KEY,
  );
}

const attempt: AttemptRecord = {
  id: 'attempt-1',
  workOrderId: 'wo-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/work/tree',
  baseCommit: BASE,
  state: 'collected',
  outcome: null,
  briefDigest: sha256HexDigest(`${PROSE}\n${MANIFEST}`),
  briefPackagePath: '.lane/brief-package',
  sessionId: null,
  completionReceipt: {
    attemptId: 'attempt-1', sessionId: 'session-1', endedAtIso: NOW, authoritative: true, exitStatus: 0, stoppedByRequest: false,
  },
  artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
  runner: { kind: 'opencode', remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: null, variant: null },
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'model-1', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'model-1', tool: 'opencode' }],
    review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
  },
  seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

/** A run in code review whose reviewer answers one failed receipt that cites a file the head does not have. */
async function harnessOf(recordSupersession: Supersede) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  let minted = 0;
  const newUlid = (): string => `01JB00000000000000000000${String(minted++).padStart(2, '0')}`;
  const created = LaneRun.create({
    version: 1, runId: RUN, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [attempt.id], prNumber: null,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-1',
  });
  if (!created.success) throw new Error('fixture run');
  await runRepo.create(created.value.toRecord());
  await runRepo.acquireLease(RUN, { holderId: HOLDER, observedFence: 0, leaseUntilIso: '2026-10-27T10:09:00.000Z', nowIso: NOW });
  await attemptRepo.saveAttempt(attempt);
  await runJournal.append(laneRunConductEntry(newUlid(), RUN, 'code-review', NOW));
  const receiptOf = (requestId: string) => ({
    receiptId: 'rr-1', requestId, kind: 'code-review' as const, reviewerModel: 'review-model-1',
    candidateHeadSha: HEAD, verdict: 'failed' as const, findings: [FABRICATED],
  });
  const port = { supersede: recordSupersession };
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    artifactPort: {
      readTrackedPaths: async () => ['src/present.ts'],
      readChangedPaths: async () => ['src/present.ts'],
      readFileLineCount: async () => 10,
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt,
        status: {
          runnerReachable: 'reachable', workspacePreparation: 'prepared', workerCommand: 'active',
          completionReceipt: null, artifactsCollected: false,
        },
      }),
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid,
    computeDigest: sha256HexDigest,
    sameModelFamily: (left, right) => left === right,
    reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
    workOrderRepo: {
      findWorkOrderById: async () => ({
        id: 'wo-1', projectId: 'project-1', taskId: 'task-1', laneId: 'lane-1', repository: 'example/repo',
        baseCommit: BASE, ownedPaths: [], policyRevision: 'policy-1', prerequisiteWorkOrderIds: [],
        state: 'reviewing', revision: 1, createdAtIso: NOW, updatedAtIso: NOW,
      }),
    },
    reviewRequest: {
      requestReview: async (request) => ({ outcome: 'receipt', receipt: receiptOf(request.requestId) }),
      findReviewReceipt: async (request) => ({ outcome: 'found', receipt: receiptOf(request.requestId) }),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
      recordSupersession: (request) => port.supersede(request),
    },
  };
  return {
    port,
    results: async () => (await runJournal.listForRun(RUN)).filter((entry) => entry.kind === 'result'),
    record: async () => (await runRepo.get(RUN))!,
    saveRecord: async (patch: object) => {
      const current = (await runRepo.get(RUN))!;
      const saved = await runRepo.save(
        { ...current, ...patch, revision: current.revision + 1 } as never,
        { holderId: HOLDER, fence: 1, nowIso: NOW } as never,
      );
      expect(saved.outcome).toBe('saved');
    },
    advance: async () => {
      const { fence } = (await runRepo.get(RUN))!.lease!;
      return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
        runId: RUN, lease: { holderId: HOLDER, fence }, halted: false, nowIso: NOW,
      });
    },
  };
}

describe('citation check against an unreadable supersession store', () => {
  it('marks storeUnavailable when supersession fails due to an unreadable store', async () => {
    for (const supersede of UNAVAILABLE) {
      expect(await decide(supersede)).toStrictEqual({ reReview: false, stands: false, storeUnavailable: true });
    }
  });

  it('lets the receipt stand when supersession is domain-refused', async () => {
    expect(await decide(answering('refused'))).toStrictEqual({ reReview: false, stands: false });
    expect(await decide(undefined)).toStrictEqual({ reReview: false, stands: false });
    expect(await decide(answering('recorded'))).toStrictEqual({ reReview: true, stands: false });
  });

  it('keeps live review pending and marks reconciled review ambiguous when supersession store is unavailable', async () => {
    const harness = await harnessOf(answering('unavailable'));
    const unknown = { outcome: 'acted', step: 'code-review', result: 'ambiguous', reasonCode: 'review-unknown' };

    expect(await harness.advance()).toMatchObject(unknown);
    expect(await harness.results()).toEqual([]);

    const retry = { step: 'code-review', head12: HEAD.slice(0, 12), count: 1, nextRetryAtIso: NOW, firstBusyAtIso: NOW };
    await harness.saveRecord({ reviewTransportRetry: retry });
    expect(await harness.advance()).toMatchObject(unknown);
    expect((await harness.results()).map(({ outcome, reasonCode }) => ({ outcome, reasonCode }))).toEqual([
      { outcome: 'ambiguous', reasonCode: 'review-unknown' },
    ]);
    expect((await harness.record()).reviewTransportRetry).toEqual(retry);

    // The journalled ambiguous result is then handled as any other: the run parks for the owner.
    expect(await harness.advance()).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
  });

  it('asks for the re-review on the next pass when the store is readable again', async () => {
    const harness = await harnessOf(answering('unavailable'));
    expect(await harness.advance()).toMatchObject({ result: 'ambiguous', reasonCode: 'review-unknown' });
    harness.port.supersede = answering('recorded');
    expect(await harness.advance()).toMatchObject({ result: 'reconciled', reasonCode: 'review-unknown', detail: 'citation-invalid' });
  });
});
