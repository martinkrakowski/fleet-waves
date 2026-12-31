/** The follow-ups in the status: the list for one run asked for by id, a flag from the journal for every run. */
import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { ReviewRequestFinding } from '../../ports/out/ReviewRequestPort.out-port.js';
import { InspectLaneRunsUseCase } from '../InspectLaneRunsUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const HEADS = ['a'.repeat(40), 'b'.repeat(40)];

const kept = (id: string, patch: Partial<ReviewRequestFinding> = {}): ReviewRequestFinding => ({
  findingId: id, severity: 'major', summary: `text of ${id}`, filePath: 'src/a.ts', line: 3, ...patch,
});
const many = (count: number): ReviewRequestFinding[] => Array.from({ length: count }, (_, index) => kept(`f-${index}`));

interface Options {
  readonly state?: LaneRunStateValue;
  /** `unreviewed`: the record of a further attempt, which no review names. */
  readonly failing?: 'attempt' | 'receipt' | 'unreviewed';
  readonly unwired?: boolean;
  /** No attempt reader at all: the follow-up view stays unwired too. */
  readonly noAttemptRepo?: boolean;
  readonly reasonCode?: LaneRunResultReasonCode;
  readonly detail?: string | null;
}

/** A run with one code review per round; each list holds the follow-ups of that round's review. */
async function statusOver(rounds: readonly (readonly ReviewRequestFinding[])[], options: Options = {}) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const record = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [
      ...rounds.map((_, index) => `attempt-${index}`), ...(options.failing === 'unreviewed' ? ['attempt-9'] : []),
    ],
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-example-1',
  });
  if (!record.success) {
    throw new Error('fixture must be a valid run');
  }
  await runRepo.create(record.value.toRecord());
  let count = 0;
  const entryId = (): string => `01JB${String((count += 1)).padStart(22, '0')}`;
  for (const [round, findings] of rounds.entries()) {
    const built = buildLaneRunStepKey({
      runId: RUN_ID, round, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12: HEADS[round]!.slice(0, 12), retry: null,
    });
    if (!built.ok) {
      throw new Error(built.error);
    }
    const reasonCode: LaneRunResultReasonCode = options.reasonCode ?? 'review-passed';
    const defaultDetail = findings.length > 0 ? 'follow-up-findings' : null;
    const detail = options.detail === undefined ? defaultDetail : options.detail;
    await runJournal.append(laneRunIntentEntry(entryId(), RUN_ID, built.key, `review-${round}`, NOW));
    await runJournal.append(laneRunResultEntry(entryId(), RUN_ID, built.key, 'completed', reasonCode, NOW, detail));
  }
  await runJournal.append(laneRunConductEntry(entryId(), RUN_ID, options.state ?? 'accepting', NOW));
  const reads: string[] = [];
  const useCase = new InspectLaneRunsUseCase({
    runRepo,
    runJournal,
    halt: new ConductorHaltAdapter(),
    driverLease: new ConductorDriverLeaseAdapter(),
    attemptRepo: options.noAttemptRepo === true ? undefined : {
      findAttemptById: async (id) => {
        reads.push(id);
        if ((options.failing === 'attempt' && id === 'attempt-0') || id === 'attempt-9') {
          throw new Error('attempts not readable');
        }
        return { id, artifacts: { headCommit: HEADS[Number(id.slice(-1))]! } } as unknown as AttemptRecord;
      },
    },
    reviewReceipts: {
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
      ...(options.unwired === true ? {} : {
        findReviewReceipt: async ({ requestId, candidateHeadSha }) => {
          reads.push(requestId);
          if (options.failing === 'receipt' && requestId === 'review-0') {
            throw new Error('receipts not readable');
          }
          const findings = rounds[Number(requestId.slice(-1))]!;
          return {
            outcome: 'found',
            receipt: {
              receiptId: `receipt-${requestId}`, requestId, kind: 'code-review', reviewerModel: 'model', candidateHeadSha,
              verdict: 'failed', findings, ...(findings.length > 0 ? { followUpFindingIds: findings.map((f) => f.findingId) } : {}),
            },
          };
        },
      }),
    },
  });
  const status = async (request: { readonly runId?: string; readonly live?: boolean }) => {
    const result = await useCase.inspectLaneRuns({ nowIso: NOW, ...request });
    if (result.outcome !== 'listed' || result.runs.length !== 1) {
      throw new Error('expected one listed run');
    }
    return result.runs[0]!;
  };
  return { one: () => status({ runId: RUN_ID }), all: (live = false) => status({ live }), reads };
}

describe('the follow-ups in the run status', () => {
  it('the status of one run lists every finding kept for later', async () => {
    const run = await (await statusOver([[kept('f-1')], [kept('f-2', { filePath: null, line: null })]])).one();
    expect(run.hasFollowUps).toBe(true);
    expect(run.followUpFindings).toEqual({
      total: 2, complete: true, findings: [kept('f-1'), kept('f-2', { filePath: null, line: null })],
    });
    const empty = await (await statusOver([[]])).one();
    expect(empty).not.toHaveProperty('followUpFindings');
    const unwired = await (await statusOver([[kept('f-1')]], { unwired: true })).one();
    expect(unwired).not.toHaveProperty('hasFollowUps');
    expect(unwired).not.toHaveProperty('followUpFindings');
  });

  it('omits hasFollowUps when the journal lacks a review-passed follow-up detail', async () => {
    const empty = await statusOver([[]], { detail: null });
    expect(await empty.one()).not.toHaveProperty('hasFollowUps');
    expect(await empty.one()).not.toHaveProperty('followUpFindings');
    for (const unwired of [false, true]) {
      const noRounds = await statusOver([[]], { detail: null, unwired });
      expect(await noRounds.one(), `one unwired=${unwired}`).not.toHaveProperty('hasFollowUps');
      expect(await noRounds.one(), `one unwired=${unwired}`).not.toHaveProperty('followUpFindings');
      expect(await noRounds.all(), `all unwired=${unwired}`).not.toHaveProperty('hasFollowUps');
      expect(await noRounds.all(), `all unwired=${unwired}`).not.toHaveProperty('followUpFindings');
    }
    for (const options of [
      { reasonCode: 'review-failed', detail: 'follow-up-findings' },
      { reasonCode: 'review-passed', detail: 'prior-verdict-missing' },
    ] as const) {
      const harness = await statusOver([[kept('f-1')]], { ...options, unwired: true });
      expect(await harness.one(), options.reasonCode).not.toHaveProperty('hasFollowUps');
      expect(await harness.one(), options.reasonCode).not.toHaveProperty('followUpFindings');
      expect(await harness.all(), options.reasonCode).not.toHaveProperty('hasFollowUps');
      expect(await harness.all(), options.reasonCode).not.toHaveProperty('followUpFindings');
    }
  });

  it('lists more than five findings and counts those over the limit', async () => {
    const six = await (await statusOver([many(6)])).one();
    expect(six.followUpFindings).toEqual({ total: 6, complete: true, findings: many(6) });
    const over = await (await statusOver([many(51)])).one();
    expect(over.followUpFindings).toEqual({ total: 51, complete: true, findings: many(50) });
  });

  it('keeps the major when a follow-up id is both minor and major and marks a minor-only follow-up incomplete', async () => {
    const minorThenMajor = [
      kept('f-1', { severity: 'minor' }),
      kept('f-1', { severity: 'major', summary: 'text of f-1 major' }),
    ];
    const run = await (await statusOver([minorThenMajor])).one();
    expect(run.followUpFindings).toEqual({
      total: 1, complete: true,
      findings: [kept('f-1', { severity: 'major', summary: 'text of f-1 major' })],
    });
    // A kept id backed only by a minor never reads as a complete empty list.
    const minorOnly = await (await statusOver([[kept('f-1', { severity: 'minor' })]])).one();
    expect(minorOnly.followUpFindings).toEqual({ total: 0, complete: false, findings: [] });
    expect(minorOnly.hasFollowUps).toBe(true);
  });

  it('gives distinct synthesized ids to multiple out-of-pattern follow-up ids', async () => {
    const run = await (await statusOver([
      [kept('a b', { severity: 'major' }), kept('c/d', { severity: 'major' })],
    ])).one();
    expect(run.followUpFindings).toEqual({
      total: 2, complete: true,
      findings: [
        { findingId: 'finding-1', severity: 'major', summary: 'text of a b', filePath: 'src/a.ts', line: 3 },
        { findingId: 'finding-2', severity: 'major', summary: 'text of c/d', filePath: 'src/a.ts', line: 3 },
      ],
    });
  });

  it('omits hasFollowUps and followUpFindings when the follow-up reader is unwired', async () => {
    for (const options of [{ unwired: true }, { noAttemptRepo: true }] as const) {
      const harness = await statusOver([[kept('f-1')]], options);
      expect(await harness.one(), JSON.stringify(options)).not.toHaveProperty('hasFollowUps');
      expect(await harness.one(), JSON.stringify(options)).not.toHaveProperty('followUpFindings');
      expect(await harness.all(), JSON.stringify(options)).not.toHaveProperty('hasFollowUps');
      expect(await harness.all(), JSON.stringify(options)).not.toHaveProperty('followUpFindings');
    }
  });

  it('the status of all runs carries only the flag', async () => {
    const harness = await statusOver([[kept('f-1')]]);
    for (const live of [false, true]) {
      const run = await harness.all(live);
      expect(run.hasFollowUps).toBe(true);
      expect(run).not.toHaveProperty('followUpFindings');
    }
    expect(harness.reads).toEqual([]);
    expect(await (await statusOver([[]])).all()).not.toHaveProperty('hasFollowUps');
  });

  it('a merged run still lists its kept findings', async () => {
    const run = await (await statusOver([[kept('f-1')]], { state: 'merged' })).one();
    expect(run.state).toBe('merged');
    expect(run.followUpFindings).toEqual({ total: 1, complete: true, findings: [kept('f-1')] });
  });

  it('a finding that cannot be shown is redacted and still counted', async () => {
    const secret = ['sk', 'live', '0123456789abcdef0123456789abcdef'].join('-');
    const run = await (await statusOver([[kept('f-1', { summary: `uses ${secret}` }), kept('f-2')]])).one();
    expect(run.followUpFindings).toEqual({
      total: 2, complete: true, findings: [kept('f-1', { summary: 'redacted blocking finding' }), kept('f-2')],
    });
  });

  it('an unreadable store gives an incomplete list and the status still answers', async () => {
    for (const failing of ['attempt', 'receipt'] as const) {
      const run = await (await statusOver([[kept('f-1')], [kept('f-2')]], { failing })).one();
      expect(run.followUpFindings, failing).toEqual({ total: 1, complete: false, findings: [kept('f-2')] });
      const nothing = await (await statusOver([[kept('f-1')]], { failing })).one();
      expect(nothing.followUpFindings, failing).toEqual({ total: 0, complete: false, findings: [] });
    }
    const further = await (await statusOver([[kept('f-1')]], { failing: 'unreviewed' })).one();
    expect(further.followUpFindings).toEqual({ total: 1, complete: false, findings: [kept('f-1')] });
  });
});
