/**
 * A two-phase gate whose fast phase passes only on its targeted rerun still owes
 * the slow commands: the gate step records that, and the accept step reads it.
 */
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { GatePredicateResult, GatePredicateVerdict } from '../../ports/out/GatePredicatePort.out-port.js';
import type { RecordGateReceiptsRequest } from '../../ports/out/GateReceiptPort.out-port.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const HEAD = 'a'.repeat(40);
const PROSE = '# Task\n';
const MANIFEST = JSON.stringify({
  baseCommit: HEAD,
  acceptanceChecks: ['check-1', 'check-2'],
  acceptanceSpec: {
    commitRequired: true,
    diffCheck: true,
    commands: [{ argv: ['corepack', 'yarn', 'build'] }, { argv: ['corepack', 'yarn', 'test'] }],
  },
});

const ATTEMPT: AttemptRecord = {
  id: 'attempt-example-1',
  workOrderId: 'wo-example-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/tmp/example/wt',
  baseCommit: HEAD,
  state: 'collected',
  outcome: null,
  revision: 0,
  briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
  briefPackagePath: '.lane/brief-package',
  sessionId: null,
  completionReceipt: null,
  artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
  runner: {
    kind: 'opencode',
    remotePort: 4166,
    host: 'lane-alias-example',
    hostName: 'lane-host-example',
    agent: null,
    model: null,
    variant: null,
  },
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'fix-model-1', tool: 'opencode' }],
    review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
  },
  seatSelection: {
    role: 'first-pass',
    seatIndex: 0,
    seatId: 'fp-1',
    model: 'model-example-1',
    tool: 'opencode',
    variant: null,
    agent: null,
  },
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function predicate(name: string, verdict: GatePredicateVerdict): GatePredicateResult {
  const failingFiles = verdict === 'fail' ? { failingFiles: ['apps/unrelated/src/flaky.test.ts'] } : {};
  return { name, kind: 'command', verdict, exitCode: verdict === 'fail' ? 1 : 0, durationMs: 1, detail: verdict, ...failingFiles };
}

function stepKey(step: 'collect' | 'gate'): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step,
    seatIndex: 0,
    attemptOrdinal: step === 'collect' ? 1 : null,
    head12: step === 'collect' ? null : HEAD.slice(0, 12),
    retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

/**
 * Runs the gate step on a collected head: the gate fails on its first try and the targeted rerun passes.
 * `commandIndexes` is what the gate reports for the phase it ran; absent means it reported no numbers.
 */
async function passedOnSecondTry(gatePhases: boolean, commandIndexes: readonly number[] | undefined) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const run = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT.id],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  });
  if (!run.success) {
    throw new Error('fixture must be a valid run');
  }
  await runRepo.create(run.value.toRecord());
  await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-10-27T10:05:00.000Z', nowIso: NOW });
  await attemptRepo.saveAttempt(ATTEMPT);

  const names = (commandIndexes ?? [0, 1]).map((index) => `command ${index + 1}`);
  const receiptWrites: RecordGateReceiptsRequest[] = [];
  const slowRequests: unknown[] = [];
  let next = 0;
  const newUlid = () => '01JB00000000000000000000' + String(next++).padStart(2, '0');
  const deps = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    newUlid,
    isProxy: types.isProxy,
    gatePhases,
    sameModelFamily: (left: string, right: string) => left === right,
    artifactPort: {
      readBriefFile: async () => PROSE,
      readBriefManifest: async () => MANIFEST,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    },
    workOrderRepo: {
      findWorkOrderById: async () => ({
        projectId: 'project-example-1',
        repository: 'example/repo',
        ownedPaths: ['packages/example/src'],
      }),
    },
    reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
    gateReceipts: {
      recordGateReceipts: async (request: RecordGateReceiptsRequest) => {
        receiptWrites.push(request);
        return { outcome: 'recorded', count: request.receipts.length };
      },
    },
    evaluateAttemptGate: {
      evaluateAttemptGate: async (request: { readonly phase?: string }) => {
        if (request.phase === 'slow') {
          slowRequests.push(request);
          return { verdict: 'passed', results: [], commandIndexes: [] };
        }
        return {
          verdict: 'failed',
          results: names.map((name) => predicate(name, 'fail')),
          ...(commandIndexes === undefined ? {} : { commandIndexes }),
        };
      },
    },
    targetedGateRerun: {
      targetedGateRerun: async () => ({ verdict: 'passed', results: names.map((name) => predicate(name, 'pass')) }),
    },
    acceptanceAssessment: {
      assessHeadReceipts: async () => ({ outcome: 'passed', receiptsId: 'rcpt-1', assessedHeadSha: HEAD }),
    },
  } as unknown as AdvanceLaneRunDependencies;

  const conduct = async (state: LaneRunStateValue) => {
    await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, state, NOW));
  };
  const advance = () =>
    new AdvanceLaneRunUseCase(deps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: 'driver', fence: 1 },
      halted: false,
      nowIso: LATER,
    });
  await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, stepKey('collect'), null, NOW));
  await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, stepKey('collect'), 'completed', 'collected', NOW));
  await conduct('gating');
  const first = await advance();
  expect(first, JSON.stringify(first)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-passed' });
  const gateResults = (await runJournal.listForRun(RUN_ID)).filter(
    (entry) => entry.kind === 'result' && entry.key === stepKey('gate'),
  );

  /** The accept step, with the switch reading `phases` by then. */
  const accept = async (phases: boolean) => {
    (deps as { gatePhases?: boolean }).gatePhases = phases;
    await conduct('accepting');
    return advance();
  };
  const receipts = () =>
    receiptWrites.map((write) => write.receipts.map((receipt) => [receipt.procedureName, receipt.result]));
  return { accept, receipts, slowRequests, details: gateResults.map((entry) => ('detail' in entry ? entry.detail : null)) };
}

const OWED = { outcome: 'acted', step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' };
const ACCEPTED = { outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' };

describe('the gate phase after a targeted rerun', () => {
  it('a fast gate that passes on its second try still owes the slow commands', async () => {
    const on = await passedOnSecondTry(true, [0]);
    expect(on.details).toEqual(['phased-after-targeted-rerun']);
    expect(on.receipts()).toEqual([[['check-1', 'fail']], [['check-1', 'pass']]]);
    expect(await on.accept(true)).toMatchObject(ACCEPTED);
    expect(on.slowRequests).toMatchObject([{ phase: 'slow', candidateHeadSha: HEAD }]);

    const off = await passedOnSecondTry(true, [0]);
    expect(await off.accept(false)).toMatchObject(OWED);
    expect(off.slowRequests).toEqual([]);
  });

  it('an unclear phase counts as owed', async () => {
    const flow = await passedOnSecondTry(true, undefined);
    expect(flow.details).toEqual(['phased-after-targeted-rerun']);
    expect(await flow.accept(false)).toMatchObject(OWED);
  });

  it('with the switch off the second try is recorded as before', async () => {
    const flow = await passedOnSecondTry(false, undefined);
    expect(flow.details).toEqual(['passed-after-targeted-rerun']);
    expect(flow.receipts()).toEqual([
      [['check-1', 'fail'], ['check-2', 'fail']],
      [['check-1', 'pass'], ['check-2', 'pass']],
    ]);
    expect(await flow.accept(false)).toMatchObject(ACCEPTED);
    expect(flow.slowRequests).toEqual([]);
  });
});
