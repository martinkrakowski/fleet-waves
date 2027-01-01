/**
 * GB3c tests for `InspectLaneRunsUseCase`: a GB2-shaped `step-refused`
 * dispatch park at round 0 shows the refusal detail (worktree-uncommitted /
 * worktree-untracked) of the park's own qualifier step, and never leaks a
 * later dispatch-step result whose detail is null or a `next-seat-` advance
 * token (shadowing guard). Fixtures are copied from
 * `src/application/use-cases/__tests__/lane-run-stop-and-status.test.ts`.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey, laneRunParkLabelKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry, type LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { PARK_CAUSES_ENTRIES_CAP, parkCausesOf, UNREADABLE_CAUSES } from '../../../domain/park-causes.js';
import type { ParkCausesReader } from '../../../domain/park-causes.js';
import { LaneRunParkNoticeAdapter } from '../../../infrastructure/adapters/LaneRunParkNoticeAdapter.adapter.js';
import { raiseParkNotice } from '../advance-lane-run/step-context.js';
import { InspectLaneRunsUseCase } from '../InspectLaneRunsUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1', 'attempt-example-2'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
  schemaVersion: 1,
};

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function stepKey(step: 'prepare' | 'dispatch', seatIndex: number, attemptOrdinal: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step,
    seatIndex,
    attemptOrdinal,
    head12: null,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

/** A result pair for one step key: its intent then its result (the journal requires the intent first). */
function resultPair(
  index: number,
  key: string,
  outcome: 'refused' | 'completed',
  reasonCode: LaneRunResultReasonCode,
  detail: string | null = null,
): [LaneRunJournalEntryRecord, LaneRunJournalEntryRecord] {
  const id = (n: number) => '01JB00000000000000000000' + String(n).padStart(2, '0');
  return [
    laneRunIntentEntry(id(index * 2), RUN_ID, key, 'attempt-example-' + (index + 2), NOW),
    laneRunResultEntry(id(index * 2 + 1), RUN_ID, key, outcome, reasonCode, NOW, detail),
  ];
}

async function inspectView(record: LaneRunRecord, pairs: readonly [LaneRunJournalEntryRecord, LaneRunJournalEntryRecord][]) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const created = await repo.create(record);
  expect(created.outcome).toBe('saved');
  for (const [intent, result] of pairs) {
    expect((await journal.append(intent)).outcome).toBe('appended');
    expect((await journal.append(result)).outcome).toBe('appended');
  }
  const useCase = new InspectLaneRunsUseCase({
    runRepo: repo,
    runJournal: journal,
    halt: new ConductorHaltAdapter(),
    driverLease: new ConductorDriverLeaseAdapter(),
  });
  const result = await useCase.inspectLaneRuns({ nowIso: NOW });
  expect(result.outcome).toBe('listed');
  if (result.outcome !== 'listed') {
    throw new Error('expected listed');
  }
  return result.runs[0];
}

/** The GB2-shaped park: step-refused at dispatch, parkedFrom seat-failed, round 0. */
function gb2Record(): LaneRunRecord {
  return runRecord({
    parked: { reason: 'step-refused', qualifier: 'dispatch', parkedFrom: 'seat-failed', questionId: null },
    parkCount: 1,
  });
}

/** The GB2-shaped journal: seat 0 runner-refused with an advance token, seat 1 prepare, seat 1 dispatch refused. */
function gb2Pairs(detail: string): readonly [LaneRunJournalEntryRecord, LaneRunJournalEntryRecord][] {
  return [
    resultPair(0, stepKey('dispatch', 0, 1), 'refused', 'runner-refused', 'next-seat-rate-limited-1'),
    resultPair(1, stepKey('prepare', 1, 2), 'completed', 'prepared'),
    resultPair(2, stepKey('dispatch', 1, 2), 'refused', 'dispatch-refused', detail),
  ];
}

describe('InspectLaneRunsUseCase parkDetail (GB3c)', () => {
  it('7. a GB2-shaped dispatch park shows the refusal detail (worktree-uncommitted)', async () => {
    const view = await inspectView(gb2Record(), gb2Pairs('worktree-uncommitted'));
    expect(view.parkDetail).toBe('worktree-uncommitted');
  });

  it('7b. the untracked refusal detail shows the same way', async () => {
    const view = await inspectView(gb2Record(), gb2Pairs('worktree-untracked'));
    expect(view.parkDetail).toBe('worktree-untracked');
  });

  it('CB2b 7c. an admission refusal for a project no host serves shows no-project-host', async () => {
    const view = await inspectView(gb2Record(), [resultPair(0, stepKey('dispatch', 0, 1), 'refused', 'dispatch-refused', 'no-project-host')]);
    expect(view.parkDetail).toBe('no-project-host');
  });

  it('a branch-behind park shows its merge conflict', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const parked = { reason: 'branch-behind', qualifier: null, parkedFrom: 'merging', questionId: null } as const;
    expect((await repo.create(runRecord({ parked, parkCount: 1 }))).outcome).toBe('saved');
    const label = laneRunParkLabelKey(RUN_ID, '01JB0000000000000000000077');
    if (!label.ok) throw new Error('fixture key');
    await journal.append(laneRunConductEntry('01JB0000000000000000000071', RUN_ID, 'parked', NOW));
    await journal.append(laneRunIntentEntry('01JB0000000000000000000072', RUN_ID, label.key, null, NOW));
    await journal.append(laneRunResultEntry('01JB0000000000000000000073', RUN_ID, label.key, 'completed', 'park-labelled', NOW, 'pr-merge-conflict'));
    const result = await new InspectLaneRunsUseCase({
      runRepo: repo, runJournal: journal, halt: new ConductorHaltAdapter(), driverLease: new ConductorDriverLeaseAdapter(),
    }).inspectLaneRuns({ nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'listed', runs: [{ parkDetail: 'pr-merge-conflict' }] });
  });

  it('8. a later dispatch-step result with a next-seat token does not shadow the refusal detail', async () => {
    const view = await inspectView(gb2Record(), [
      ...gb2Pairs('worktree-uncommitted'),
      resultPair(3, stepKey('dispatch', 2, 3), 'refused', 'runner-refused', 'next-seat-rate-limited-2'),
    ]);
    expect(view.parkDetail).toBe('worktree-uncommitted');
  });

  it('8b. a later dispatch-step result with a null detail does not shadow the refusal detail', async () => {
    const view = await inspectView(gb2Record(), [
      ...gb2Pairs('worktree-uncommitted'),
      resultPair(3, stepKey('dispatch', 2, 3), 'refused', 'dispatch-inputs-unreadable'),
    ]);
    expect(view.parkDetail).toBe('worktree-uncommitted');
  });
});

/** A gate step key for one head: `<runId>/r0/gate/<seatIndex>@<head12>` (no attempt ordinal). */
function gateKey(seatIndex: number, head12: string): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'gate',
    seatIndex,
    attemptOrdinal: null,
    head12,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a gate step key');
  }
  return built.key;
}

describe('InspectLaneRunsUseCase parkDetail: latest head only (CX7a)', () => {
  it('reports the newer head gate- reason code when its result carries no detail, never an older head detail', async () => {
    const record = runRecord({
      parked: { reason: 'step-refused', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    const pairs = [
      resultPair(0, gateKey(0, 'ffffffffffff'), 'completed', 'gate-failed', 'gate-unknown'),
      resultPair(1, gateKey(0, '0123456789ab'), 'completed', 'gate-congested', null),
    ];
    const view = await inspectView(record, pairs);
    expect(view.parkDetail).toBe('gate-congested');
    expect(view.parkDetail).not.toBe('gate-unknown');
  });
});

describe('InspectLaneRunsUseCase parkDetail: ambiguous gate (GATERETRY1)', () => {
  it('shows a changed .git folder of a gate-infrastructure park, and no other detail of one', async () => {
    const record = runRecord({
      parked: { reason: 'gate-infrastructure', qualifier: null, parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    const key = gateKey(0, '0123456789ab');
    const changed = await inspectView(record, [resultPair(0, key, 'completed', 'gate-run-refused', 'git-folder-changed-before-the-command')]);
    expect(changed.parkDetail).toBe('git-folder-changed-before-the-command');
    const other = await inspectView(record, [resultPair(0, key, 'completed', 'gate-failed', 'command-not-found')]);
    expect(other.parkDetail ?? null).toBeNull();
  });

  it('shows the ambiguous gate result detail of an ambiguous/gate park', async () => {
    const record = runRecord({
      parked: { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    const key = gateKey(0, '0123456789ab');
    const view = await inspectView(record, [
      [
        laneRunIntentEntry('01JB0000000000000000000010', RUN_ID, key, 'attempt-example-2', NOW),
        laneRunResultEntry('01JB0000000000000000000011', RUN_ID, key, 'ambiguous', 'gate-unknown', NOW, 'assessment-store-unreadable'),
      ],
    ]);
    expect(view.parkDetail).toBe('assessment-store-unreadable');
  });

  it('shows no cause when the highest-retry gate key has no detail (never a stale earlier-retry token)', async () => {
    const record = runRecord({
      parked: { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    const retry1 = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: '0123456789ab', retry: 1,
    });
    if (!retry1.ok) {
      throw new Error('fixture must build a retry key');
    }
    const key0 = gateKey(0, '0123456789ab');
    const view = await inspectView(record, [
      [
        laneRunIntentEntry('01JB0000000000000000000020', RUN_ID, key0, 'attempt-example-2', NOW),
        laneRunResultEntry('01JB0000000000000000000021', RUN_ID, key0, 'ambiguous', 'gate-unknown', NOW, 'assessment-store-unreadable'),
      ],
      [
        laneRunIntentEntry('01JB0000000000000000000022', RUN_ID, retry1.key, 'attempt-example-3', NOW),
        laneRunResultEntry('01JB0000000000000000000023', RUN_ID, retry1.key, 'completed', 'gate-congested', NOW, null),
      ],
    ]);
    expect(view.parkDetail ?? null).toBeNull();
  });

  it('reads only the latest round of the same head (a later round re-gating it never shows an earlier round detail)', async () => {
    const record = runRecord({
      parked: { reason: 'ambiguous', qualifier: 'gate', parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    });
    const keyOf = (round: number, retry: number | null) => {
      const built = buildLaneRunStepKey({
        runId: RUN_ID, round, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: '0123456789ab', retry,
      });
      if (!built.ok) {
        throw new Error('fixture must build a gate key');
      }
      return built.key;
    };
    const view = await inspectView(record, [
      [
        laneRunIntentEntry('01JB0000000000000000000030', RUN_ID, keyOf(0, 1), 'attempt-example-2', NOW),
        laneRunResultEntry('01JB0000000000000000000031', RUN_ID, keyOf(0, 1), 'ambiguous', 'gate-unknown', NOW, 'receipt-unrecorded'),
      ],
      [
        laneRunIntentEntry('01JB0000000000000000000032', RUN_ID, keyOf(1, null), 'attempt-example-3', NOW),
        laneRunResultEntry('01JB0000000000000000000033', RUN_ID, keyOf(1, null), 'ambiguous', 'gate-unknown', NOW, null),
      ],
    ]);
    expect(view.parkDetail ?? null).toBeNull();
  });
});

/** The causes of a park (REM-PARKREASON): derived from the journal, shown in the inspect view and in the notice. */
describe('InspectLaneRunsUseCase parkCauses', () => {
  type Pair = [LaneRunJournalEntryRecord, LaneRunJournalEntryRecord];

  function roundKey(round: number, step: 'collect' | 'dispatch' | 'accept' | 'gate'): string {
    const built = buildLaneRunStepKey({
      runId: RUN_ID,
      round,
      step,
      seatIndex: 0,
      attemptOrdinal: step === 'collect' || step === 'dispatch' ? 1 : null,
      head12: step === 'accept' || step === 'gate' ? 'abcdef012345' : null,
      retry: null,
    });
    if (!built.ok) {
      throw new Error('fixture must build a step key');
    }
    return built.key;
  }

  let labelCounter = 0;
  function labelPair(index: number, reasonCode: LaneRunResultReasonCode, detail: string): Pair {
    labelCounter += 1;
    const key = laneRunParkLabelKey(RUN_ID, '01JB00000000000000000000' + String(50 + labelCounter));
    if (!key.ok) {
      throw new Error('fixture must build a park-label key');
    }
    return resultPair(index, key.key, 'completed', reasonCode, detail);
  }

  function parkedRecord(reason: 'blocker-after-round-2' | 'step-refused' | 'owner-merge', extra: Partial<LaneRunRecord> = {}): LaneRunRecord {
    return runRecord({
      round: 2,
      attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'],
      parked: { reason, qualifier: reason === 'step-refused' ? 'dispatch' : null, parkedFrom: 'fixing', questionId: 'question-example-1' },
      parkCount: 1,
      ...extra,
    });
  }

  const reader: ParkCausesReader = (entries, runId, round) => parkCausesOf(entries, runId, round, types.isProxy);

  async function harness(record: LaneRunRecord, pairs: readonly Pair[], unwired = false, read: ParkCausesReader = reader) {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    expect((await repo.create(record)).outcome).toBe('saved');
    for (const [intent, result] of pairs) {
      expect((await journal.append(intent)).outcome).toBe('appended');
      expect((await journal.append(result)).outcome).toBe('appended');
    }
    const inspect = async () => {
      const listed = await new InspectLaneRunsUseCase({
        runRepo: repo, runJournal: journal, halt: new ConductorHaltAdapter(), driverLease: new ConductorDriverLeaseAdapter(),
        ...(unwired ? {} : { parkCauses: read }),
      }).inspectLaneRuns({ nowIso: NOW });
      if (listed.outcome !== 'listed') {
        throw new Error('expected listed');
      }
      return listed.runs[0];
    };
    return { journal, inspect };
  }

  it('names a refused collect as the cause of a round-2 park with no findings, and the inspect view adds the later escalation refusal', async () => {
    const atPark: Pair[] = [resultPair(0, roundKey(2, 'collect'), 'refused', 'edit-only-diff-findings')];
    const parked = await harness(parkedRecord('blocker-after-round-2'), atPark);
    expect((await parked.inspect()).parkCauses).toEqual({
      state: 'listed',
      readable: true,
      causes: [{ step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false }],
      escalation: null,
    });
    const later = await harness(parkedRecord('blocker-after-round-2'), [
      ...atPark,
      labelPair(1, 'escalation-refused', 'prior-not-collected-or-cancelled'),
    ]);
    expect((await later.inspect()).parkCauses?.escalation).toBe('prior-not-collected-or-cancelled');
    expect((await later.inspect()).parkCauses?.causes).toHaveLength(1);
  });

  it('keeps the review findings for a finding-caused park and adds only its refusals', async () => {
    const findings = [{ findingId: 'f-1', severity: 'blocker' as const, summary: 'Missing check', filePath: 'src/a.ts', line: 3 }];
    const view = await (await harness(
      parkedRecord('blocker-after-round-2', { parked: { reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'fixing', questionId: 'question-example-1', findings } }),
      [resultPair(0, roundKey(2, 'gate'), 'completed', 'gate-failed', 'command-not-found')],
    )).inspect();
    expect(view.reviewFindings).toEqual(findings);
    expect(view.parkCauses?.causes).toEqual([
      { step: 'gate', reasonCode: 'gate-failed', detail: 'command-not-found', resumeHelps: true },
    ]);
  });

  it('shows a slow-gate rejection and the refused provider start that followed, in the inspect view', async () => {
    const view = await (await harness(parkedRecord('step-refused'), [
      resultPair(0, roundKey(2, 'accept'), 'completed', 'acceptance-rejected', 'slow-gate'),
      resultPair(1, roundKey(2, 'dispatch'), 'refused', 'runner-refused', 'next-seat-provider-error-none'),
      labelPair(2, 'provider-refused', 'provider-billing'),
    ])).inspect();
    expect(view.parkCauses?.causes.map((cause) => `${cause.step}/${cause.reasonCode}/${cause.detail}`)).toEqual([
      'dispatch/runner-refused/provider-billing',
      'accept/acceptance-rejected/slow-gate',
    ]);
  });

  it('adds no causes to a park of a reason that does not carry them, or to a run that is not parked', async () => {
    const pairs: Pair[] = [resultPair(0, roundKey(2, 'collect'), 'refused', 'collect-refused')];
    expect((await (await harness(parkedRecord('owner-merge'), pairs)).inspect()).parkCauses).toBeUndefined();
    expect((await (await harness(runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] }), pairs)).inspect()).parkCauses).toBeUndefined();
  });

  it('says none recorded for a covered park whose journal names no cause', async () => {
    const view = await (await harness(parkedRecord('step-refused'), [])).inspect();
    expect(view.parkCauses).toEqual({ state: 'none', readable: true, causes: [], escalation: null });
  });

  it('says unreadable when the reader reports an unreadable journal or throws, never none', async () => {
    const pairs: Pair[] = [resultPair(0, roundKey(2, 'collect'), 'refused', 'collect-refused')];
    const unreadable = await (await harness(parkedRecord('step-refused'), pairs, false, () => UNREADABLE_CAUSES)).inspect();
    expect(unreadable.parkCauses).toMatchObject({ state: 'unreadable', readable: false, causes: [] });
    const throwing = await (await harness(parkedRecord('step-refused'), pairs, false, () => { throw new Error('boom'); })).inspect();
    expect(throwing.parkCauses).toMatchObject({ state: 'unreadable', causes: [] });
  });

  it('says unreadable for a journal list over the limit', async () => {
    const huge = await (await harness(parkedRecord('step-refused'), [], false, (_entries, runId, round) => parkCausesOf(new Array(PARK_CAUSES_ENTRIES_CAP + 1).fill(null), runId, round, types.isProxy))).inspect();
    expect(huge.parkCauses?.state).toBe('unreadable');
  });

  it('says unwired, with no cause, when the reader is not wired', async () => {
    const pairs: Pair[] = [resultPair(0, roundKey(2, 'collect'), 'refused', 'collect-refused')];
    const wired = await (await harness(parkedRecord('step-refused'), pairs)).inspect();
    const unwired = await (await harness(parkedRecord('step-refused'), pairs, true)).inspect();
    expect(wired.parkCauses?.causes).toHaveLength(1);
    expect(unwired.parkCauses).toEqual({ state: 'unwired', readable: true, causes: [], escalation: null });
  });

  it('names a recorded escalation refusal on a re-raised notice and says none only when both are empty', async () => {
    const record = parkedRecord('blocker-after-round-2');
    const run = await harness(record, [labelPair(0, 'escalation-refused', 'prior-not-collected-or-cancelled')]);
    const attention: Record<string, unknown>[] = [];
    const questions: Record<string, unknown>[] = [];
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async (body) => {
        attention.push(body as Record<string, unknown>);
        return { outcome: 'raised' };
      },
      askOwnerQuestion: async (body) => {
        questions.push(body as Record<string, unknown>);
        return { outcome: 'asked', question: { questionId: 'q-1' } };
      },
    });
    const ctx = {
      deps: { parkNotice: adapter, workOrderRepo: { findWorkOrderById: async () => ({ projectId: 'proj-1' }) }, runJournal: run.journal, parkCauses: reader },
    } as unknown as Parameters<typeof raiseParkNotice>[0];
    await raiseParkNotice(ctx, record, 'blocker-after-round-2', null, { runId: RUN_ID, nowIso: NOW } as never);
    expect(String(questions[0]!['body'])).toContain('- escalation refused: prior-not-collected-or-cancelled');
    expect(String(questions[0]!['body'])).not.toContain('none recorded');
    expect(String(attention[0]!['summary'])).toContain('escalation refused: prior-not-collected-or-cancelled');
    expect((await run.inspect()).parkCauses?.escalation).toBe('prior-not-collected-or-cancelled');
    // Nothing recorded at all still says none.
    const empty = await harness(record, []);
    await raiseParkNotice({ deps: { ...(ctx.deps as unknown as Record<string, unknown>), runJournal: empty.journal } } as unknown as typeof ctx, record, 'blocker-after-round-2', null, { runId: RUN_ID, nowIso: NOW } as never);
    expect(String(questions[questions.length - 1]!['body'])).toContain('causes: none recorded');
  });

  it('shows the park-time causes in the owner question and every cause in the inspect view', async () => {
    const pairs: Pair[] = [
      resultPair(0, roundKey(2, 'accept'), 'completed', 'acceptance-rejected', 'slow-gate'),
      resultPair(1, roundKey(2, 'dispatch'), 'refused', 'runner-refused', 'next-seat-provider-error-none'),
      labelPair(2, 'provider-refused', 'provider-billing'),
    ];
    const record = parkedRecord('blocker-after-round-2');
    const run = await harness(record, pairs);
    const attention: Record<string, unknown>[] = [];
    const questions: Record<string, unknown>[] = [];
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async (body) => {
        attention.push(body as Record<string, unknown>);
        return { outcome: 'raised' };
      },
      askOwnerQuestion: async (body) => {
        questions.push(body as Record<string, unknown>);
        return { outcome: 'asked', question: { questionId: 'q-1' } };
      },
    });
    const ctx = {
      deps: {
        parkNotice: adapter,
        workOrderRepo: { findWorkOrderById: async () => ({ projectId: 'proj-1' }) },
        runJournal: run.journal,
        parkCauses: reader,
      },
    } as unknown as Parameters<typeof raiseParkNotice>[0];
    await raiseParkNotice(ctx, record, 'blocker-after-round-2', null, { runId: RUN_ID, nowIso: NOW } as never);
    expect(questions).toHaveLength(1);
    const body = String(questions[0]!['body']);
    expect(body).toContain('no review findings; last refusals:');
    expect(body).toContain('- cause: dispatch/runner-refused (provider-billing), resume does not help');
    expect(body).toContain('- cause: accept/acceptance-rejected (slow-gate), resume does not help');
    expect(String(attention[0]!['summary'])).toMatch(/causes: dispatch\/runner-refused \(provider-billing\), resume does not help; .*accept\/acceptance-rejected \(slow-gate\).* \(park 1\)\.$/);
    // The four ways of having no cause to list read differently, each as a fixed line and never a cause.
    const withReader = async (parkCauses: ParkCausesReader | undefined, journal: unknown = run.journal) => {
      questions.length = 0;
      attention.length = 0;
      const other = { deps: { ...(ctx.deps as unknown as Record<string, unknown>), parkCauses, runJournal: journal } } as unknown as typeof ctx;
      await raiseParkNotice(other, record, 'blocker-after-round-2', null, { runId: RUN_ID, nowIso: NOW } as never);
      return { body: String(questions[0]!['body']), summary: String(attention[0]!['summary']) };
    };
    const empty = await harness(record, []);
    const none = await withReader(reader, empty.journal);
    expect(none.body).toContain('no review findings; causes: none recorded');
    expect(none.summary).toContain('; causes: none recorded (park 1).');
    const unreadable = await withReader(() => UNREADABLE_CAUSES);
    expect(unreadable.body).toContain('causes: could not be read');
    const throwingJournal = { listForRun: async () => { throw new Error('boom'); } };
    const thrown = await withReader(reader, throwingJournal);
    expect(thrown.body).toContain('causes: could not be read');
    const overLimit = await withReader(() => parkCausesOf(new Array(PARK_CAUSES_ENTRIES_CAP + 1).fill(null), RUN_ID, 2, types.isProxy));
    expect(overLimit.body).toContain('causes: could not be read');
    const unwired = await withReader(undefined);
    expect(unwired.body).toContain('causes: not available');
    for (const text of [none, unreadable, thrown, overLimit, unwired]) {
      expect(text.body).not.toContain('- cause:');
    }
    expect(new Set([none.body, unreadable.body, unwired.body]).size).toBe(3);
    // The inspect view names the same causes.
    const view = await run.inspect();
    expect(view.parkCauses?.causes).toHaveLength(2);
  });
});
