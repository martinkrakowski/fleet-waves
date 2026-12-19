import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { runAssignmentOfManifest, fixSeatForDispatch } from '../prepare-dispatch.js';
import { implementerSeatOf, runAssignmentOf } from '../facts.js';
import {
  escalationUnavailableCauseOf,
  seatEscalationPrecheck,
  tryEscalatePark,
  type GatheredLaneRunFacts,
} from '../step-context.js';
import { reviewFactsOf } from '../review-fix.js';
import {
  PrepareBriefPackageUseCase,
  type PrepareBriefPackageUseCaseRequest,
} from '../../PrepareBriefPackageUseCase.use-case.js';
import { seatSelectionRecord } from '../../../../domain/seat-selection.js';
import { nextLaneRunAction } from '../../../../domain/lane-run-decider.js';
import { LANE_RUN_RESULT_REASON_CODES, laneRunConductEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import type { AttemptRecord } from '../../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import type { SeatPlanProps } from '../../../../domain/value-objects/SeatPlan.vo.js';
import type { AdvanceLaneRunRequest } from '../../../ports/in/AdvanceLaneRunPort.in-port.js';

const RUN_ID = 'run-01MA6T29T8HWPXNHBE6D47GNAN';
const ATTEMPT_ID = 'attempt-01MA6T29T8HWPXNHBE6D47GNAN';
const NOW = '2026-12-19T10:00:00.000Z';

const OPENCODE_PLAN: SeatPlanProps = {
  version: 1,
  'first-pass': [{ id: 'first-opencode', model: 'first-model', tool: 'opencode', agent: 'lane' }],
  fix: [
    { id: 'fix-agy', model: 'fix-agy-model', tool: 'agy', agent: 'lane' },
    { id: 'fix-opencode', model: 'fix-opencode-model', tool: 'opencode', agent: 'lane' },
  ],
  review: [],
};

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    schemaVersion: 1,
    id: ATTEMPT_ID,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/fleet-fix-seat-expressibility',
    baseCommit: 'a'.repeat(40),
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatPlan: OPENCODE_PLAN,
    seatSelection: {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'first-opencode',
      model: 'first-model',
      tool: 'opencode',
      variant: 'default',
      agent: 'lane',
    },
    runner: {
      kind: 'opencode',
      remotePort: 1234,
      host: null,
      hostName: 'lane-host',
      agent: 'lane',
      model: 'first-model',
      variant: 'default',
    },
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-1',
    tier: 2,
    seatPlanRef: 'b'.repeat(64),
    cursors: { 'first-pass': 0, fix: 0, review: null },
    round: 1,
    attemptIds: [ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
    branchName: 'feat/fix-seat-expressibility',
    ...overrides,
  } as LaneRunRecord;
}

function stepResult(round: number, detail: string): LaneRunJournalEntryRecord {
  const key = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step: 'dispatch',
    seatIndex: 0,
    attemptOrdinal: 1,
    head12: null,
    retry: null,
  });
  if (!key.ok) {
    throw new Error('test step key is invalid');
  }
  return laneRunResultEntry('result-1', RUN_ID, key.key, 'refused', 'dispatch-refused', NOW, detail);
}

function escalationMarker(): LaneRunJournalEntryRecord {
  return laneRunConductEntry('marker-1', RUN_ID, 'fixing', NOW, 'escalation-seat');
}

function gatheredFacts(
  records: readonly (AttemptRecord | null)[],
  runAssignment: { readonly tool: string; readonly agent: string } | null,
): GatheredLaneRunFacts {
  return {
    facts: {
      state: 'parked',
      pendingIntent: null,
      stopMode: null,
      attempt: {
        attemptId: ATTEMPT_ID,
        round: 1,
        seatIndex: 0,
        phase: 'collected',
        stopsIssued: 0,
        dispatchResult: 'none',
      },
    },
    deadlineUnknown: false,
    latestAttempt: records[records.length - 1] ?? null,
    attemptRecords: records,
    runAssignment,
  } as unknown as GatheredLaneRunFacts;
}

function advanceRequest(): AdvanceLaneRunRequest {
  return {
    runId: RUN_ID,
    lease: { holderId: 'driver-1', fence: 1 },
    halted: false,
    nowIso: NOW,
  };
}

function escalationContext(
  entries: LaneRunJournalEntryRecord[],
  options: {
    readonly attempt?: AttemptRecord;
    readonly manifest?: Record<string, unknown>;
  } = {},
): {
  readonly ctx: { readonly deps: Record<string, unknown> };
  readonly append: ReturnType<typeof vi.fn>;
} {
  const append = vi.fn(async (entry: LaneRunJournalEntryRecord) => {
    entries.push(entry);
    return { outcome: 'appended' as const };
  });
  const manifestRaw = options.manifest === undefined ? null : JSON.stringify(options.manifest);
  const recordedAttempt = options.attempt ?? attempt();
  const ctx = {
    deps: {
      runJournal: {
        append,
        listForRun: vi.fn(async () => entries),
        listForKey: vi.fn(async () => entries),
      },
      runRepo: {
        save: vi.fn(async (record: LaneRunRecord) => ({ outcome: 'saved' as const, record })),
      },
      attemptRepo: {
        findAttemptById: vi.fn(async (_id: string) => recordedAttempt),
      },
      artifactPort: {
        readBriefFile: vi.fn(async () => manifestRaw === null ? null : 'frozen prose'),
        readBriefManifest: vi.fn(async () => manifestRaw),
      },
      computeDigest: vi.fn(() => 'digest'),
      newUlid: vi.fn(() => '01MA6T29T8HWPXNHBE6D47GNAN'),
      escalationSeat: 'fix-agy',
      freeSeatBar: vi.fn(async () => []),
      isProxy: types.isProxy,
    },
  };
  return { ctx, append };
}

describe('fix-seat expressibility', () => {
  it('goes on to the next expressible fix seat when the chain\'s seat needs another tool', () => {
    const first = attempt();
    const selected = implementerSeatOf(
      runRecord(),
      'code-review',
      [],
      [first],
      undefined,
      'fix-agy',
      [],
      { tool: 'opencode', agent: 'lane' },
      types.isProxy,
    );

    expect(selected).toEqual({ ok: true, seatIndex: 1 });
  });

  it('parks fix-seats-exhausted when every remaining fix seat needs another tool', () => {
    const first = attempt({
      seatPlan: {
        ...OPENCODE_PLAN,
        fix: [{ id: 'fix-agy', model: 'fix-agy-model', tool: 'agy', agent: 'lane' }],
      },
    });
    const seat = implementerSeatOf(
      runRecord(),
      'code-review',
      [],
      [first],
      undefined,
      'fix-agy',
      [],
      { tool: 'opencode', agent: 'lane' },
      types.isProxy,
    );
    const facts = {
      state: 'fixing',
      halted: false,
      stopMode: null,
      stopRequestedAtIso: null,
      stopGraceMinutes: 45,
      pendingIntent: null,
      admission: 'admitted',
      costCeilingReached: false,
      implementerSeat: seat,
      reviewSeat: { ok: false },
      roundSeatIndexes: [],
      attempt: {
        attemptId: ATTEMPT_ID,
        round: 1,
        seatIndex: 0,
        phase: 'collected',
        stopReason: 'unknown',
        deadlineIso: null,
        stopsIssued: 0,
        dispatchResult: 'none',
        collection: { commits: 1, manifest: 'sealed', headUnchanged: false },
      },
      head12: null,
      headSha: null,
      acceptedHead12: null,
      gate: 'none',
      gateCongestion: null,
      briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
      codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
      preMerge: 'none',
      premergePost: 'none',
      mergeEnqueue: 'none',
      acceptance: 'none',
      acceptanceRetry: null,
      ci: 'unknown',
      pr: null,
      refusedStep: null,
      collectRefusalNormalized: false,
      prepareRefusedAtFixRound: false,
      worktreePhantom: false,
      merge: { oneWayDoor: false, policyGrant: false },
    };

    expect(nextLaneRunAction(runRecord(), facts as never, NOW)).toEqual({
      kind: 'park',
      reason: 'fix-seats-exhausted',
      qualifier: null,
      parkedFrom: 'fixing',
    });
  });

  it('reads a recorded advance onto an inexpressible seat as no seat, not as a transient block', () => {
    const first = attempt();
    const selected = implementerSeatOf(
      runRecord(),
      'code-review',
      [stepResult(1, 'next-seat-provider-error-0')],
      [first],
      undefined,
      'fix-agy',
      [],
      { tool: 'opencode', agent: 'lane' },
      types.isProxy,
    );

    expect(selected).toEqual({ ok: false });
  });

  it('refuses the escalation before the marker is written and journals escalation-seat-not-expressible', async () => {
    const first = attempt();
    const entries: LaneRunJournalEntryRecord[] = [];
    const { ctx, append } = escalationContext(entries);
    const result = await tryEscalatePark(
      ctx as never,
      runRecord({
        round: 2,
        attemptIds: [
          ATTEMPT_ID,
          'attempt-01MA6T29T8HWPXNHBE6D47GNAN01',
          'attempt-01MA6T29T8HWPXNHBE6D47GNAN02',
        ],
        parked: {
          reason: 'fix-no-progress',
          qualifier: null,
          parkedFrom: 'fixing',
          questionId: null,
          class: 'other',
        },
      }),
      gatheredFacts([first], { tool: 'opencode', agent: 'lane' }),
      advanceRequest(),
    );

    expect(result).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.mode === 'escalation-seat')).toEqual(false);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'escalation-refused')).toEqual([
      expect.objectContaining({ detail: 'escalation-seat-not-expressible' }),
    ]);
    expect(append).toHaveBeenCalledTimes(2);
  });

  it('refuses the escalation before the marker when the recorded assignment is unknown', async () => {
    const first = attempt({ seatSelection: null, runner: null });
    const second = attempt({ id: 'attempt-01MA6T29T8HWPXNHBE6D47GNAN01' });
    const third = attempt({ id: 'attempt-01MA6T29T8HWPXNHBE6D47GNAN02' });
    const entries: LaneRunJournalEntryRecord[] = [];
    const { ctx, append } = escalationContext(entries, { attempt: first });
    const result = await tryEscalatePark(
      ctx as never,
      runRecord({
        round: 2,
        attemptIds: [first.id, second.id, third.id],
        parked: {
          reason: 'fix-no-progress',
          qualifier: null,
          parkedFrom: 'fixing',
          questionId: null,
          class: 'other',
        },
      }),
      gatheredFacts([first, second, third], null),
      advanceRequest(),
    );

    expect(result).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.mode === 'escalation-seat')).toEqual(false);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'escalation-refused')).toEqual([
      expect.objectContaining({ detail: 'escalation-seat-unknown' }),
    ]);
    expect(append).toHaveBeenCalledTimes(2);
  });

  it('refuses the escalation before the marker when the latest manifest disagrees with the first attempt', async () => {
    const first = attempt();
    const latest = attempt({
      id: 'attempt-01MA6T29T8HWPXNHBE6D47GNAN01',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: ATTEMPT_ID,
      briefDigest: 'digest',
      briefPackagePath: '.lane/brief-package.md',
      seatSelection: {
        role: 'fix',
        seatIndex: 0,
        seatId: 'fix-agy',
        model: 'fix-agy-model',
        tool: 'agy',
        variant: 'default',
        agent: 'lane',
      },
      runner: {
        kind: 'agy',
        remotePort: null,
        host: null,
        hostName: 'lane-host',
        agent: 'lane',
        model: 'fix-agy-model',
        variant: 'default',
      },
    });
    const third = attempt({
      id: 'attempt-01MA6T29T8HWPXNHBE6D47GNAN02',
      kind: 'fix',
      fixNumber: 2,
      priorAttemptId: latest.id,
      briefDigest: 'digest',
      briefPackagePath: '.lane/brief-package.md',
      seatSelection: latest.seatSelection,
      runner: latest.runner,
    });
    const manifest = { modelAssignment: { seatTool: 'agy', agent: 'lane' } };
    expect(runAssignmentOf([first, latest], manifest)).toEqual(null);
    const entries: LaneRunJournalEntryRecord[] = [];
    const { ctx, append } = escalationContext(entries, { attempt: latest, manifest });
    const result = await tryEscalatePark(
      ctx as never,
      runRecord({
        round: 2,
        attemptIds: [ATTEMPT_ID, latest.id, third.id],
        parked: {
          reason: 'fix-no-progress',
          qualifier: null,
          parkedFrom: 'fixing',
          questionId: null,
          class: 'other',
        },
      }),
      gatheredFacts([first, latest, third], null),
      advanceRequest(),
    );

    expect(result).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.mode === 'escalation-seat')).toEqual(false);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'escalation-refused')).toEqual([
      expect.objectContaining({ detail: 'escalation-seat-unknown' }),
    ]);
    expect(append).toHaveBeenCalledTimes(2);
  });

  it('names escalation-seat-not-expressible for a run whose escalation marker was already written', async () => {
    const { ctx } = escalationContext([escalationMarker()]);

    await expect(escalationUnavailableCauseOf(ctx as never, runRecord({ round: 2 }))).resolves.toEqual(
      'escalation-seat-not-expressible',
    );
  });

  it('names escalation-seat-unknown for a run whose recorded assignment cannot be read', async () => {
    const first = attempt({ seatSelection: null, runner: null });
    const { ctx } = escalationContext([escalationMarker()], { attempt: first });

    await expect(escalationUnavailableCauseOf(ctx as never, runRecord({ round: 2 }))).resolves.toEqual(
      'escalation-seat-unknown',
    );
  });

  it('filters nothing when the run\'s tool cannot be read', () => {
    const first = attempt({ seatSelection: null, runner: null });
    const assignment = runAssignmentOf([first]);
    expect(assignment).toEqual(null);
    const selected = implementerSeatOf(
      runRecord(),
      'code-review',
      [],
      [first],
      undefined,
      'fix-agy',
      [],
      assignment,
      types.isProxy,
    );

    expect(selected).toEqual({ ok: true, seatIndex: 0 });
  });

  it('keeps first-pass and review selection unchanged', () => {
    const plan: SeatPlanProps = {
      version: 1,
      'first-pass': [{ id: 'first-agy', model: 'first-agy-model', tool: 'agy', agent: 'lane' }],
      fix: [{ id: 'fix-agy', model: 'fix-agy-model', tool: 'agy', agent: 'lane' }],
      review: [{ id: 'review-opencode', model: 'review-model', tool: 'opencode', agent: 'reviewer' }],
    };
    const first = attempt({
      seatPlan: plan,
      seatSelection: {
        role: 'first-pass',
        seatIndex: 0,
        seatId: 'first-agy',
        model: 'first-agy-model',
        tool: 'agy',
        variant: 'default',
        agent: 'lane',
      },
      runner: {
        kind: 'agy',
        remotePort: null,
        host: null,
        hostName: 'lane-host',
        agent: 'lane',
        model: 'first-agy-model',
        variant: 'default',
      },
    });
    const implementer = implementerSeatOf(
      runRecord({ round: 0 }),
      'ready',
      [],
      [first],
      (left: string, right: string) => left === right,
      'fix-agy',
      [],
      { tool: 'agy', agent: 'lane' },
      types.isProxy,
    );
    const review = reviewFactsOf(
      { deps: { sameModelFamily: (left: string, right: string) => left === right } } as never,
      runRecord({ round: 0 }),
      'code-review',
      [],
      'c'.repeat(12),
      [first],
    );

    expect(implementer).toEqual({ ok: true, seatIndex: 0 });
    expect(review.reviewSeat).toEqual({ ok: true, seatIndex: 0 });
  });

  it('the chain filter and the dispatch-time check agree on a table of manifests and seats', () => {
    const cases = [
      { tool: 'opencode', agent: 'lane', seatTool: 'opencode', seatAgent: 'lane' },
      { tool: 'opencode', agent: 'lane', seatTool: 'agy', seatAgent: 'lane' },
      { tool: 'opencode', agent: 'lane', seatTool: 'opencode', seatAgent: null },
      { tool: 'agy', agent: 'lane', seatTool: 'agy', seatAgent: 'lane' },
      { tool: 'agy', agent: 'lane', seatTool: 'opencode', seatAgent: 'lane' },
    ];

    for (const item of cases) {
      const manifest = { modelAssignment: { seatTool: item.tool, agent: item.agent } };
      const candidate = {
        id: 'candidate',
        model: 'candidate-model',
        tool: item.seatTool,
        ...(item.seatAgent === null ? {} : { agent: item.seatAgent }),
      };
      const fallback = { id: 'fallback', model: 'fallback-model', tool: item.tool, agent: item.agent };
      const plan: SeatPlanProps = {
        version: 1,
        'first-pass': [{ id: 'first', model: 'first-model', tool: item.tool, agent: item.agent }],
        fix: [candidate, fallback],
        review: [],
      };
      const first = attempt({
        seatPlan: plan,
        seatSelection: {
          role: 'first-pass',
          seatIndex: 0,
          seatId: 'first',
          model: 'first-model',
          tool: item.tool,
          variant: 'default',
          agent: item.agent,
        },
        runner: {
          kind: item.tool as 'opencode' | 'agy',
          remotePort: item.tool === 'opencode' ? 1234 : null,
          host: null,
          hostName: 'lane-host',
          agent: item.agent,
          model: 'first-model',
          variant: 'default',
        },
      });
      const assignment = runAssignmentOf([first], manifest);
      const selected = implementerSeatOf(
        runRecord(),
        'code-review',
        [],
        [first],
        undefined,
        'fix-agy',
        [],
        assignment,
        types.isProxy,
      );
      const dispatchAttempt = attempt({
        kind: 'fix',
        fixNumber: 1,
        priorAttemptId: ATTEMPT_ID,
        seatPlan: plan,
        seatSelection: {
          role: 'fix',
          seatIndex: 0,
          seatId: candidate.id,
          model: candidate.model,
          tool: candidate.tool,
          variant: 'default',
          agent: candidate.agent ?? null,
        },
      });
      const dispatch = fixSeatForDispatch(dispatchAttempt, manifest, types.isProxy);

      expect({ selected, dispatch }).toEqual({
        selected: { ok: true, seatIndex: dispatch.kind === 'refused' ? 1 : 0 },
        dispatch,
      });
    }
  });

  it('reads unknown when the latest fix-round manifest disagrees with the first attempt\'s tool', () => {
    const first = attempt();
    const manifest = { modelAssignment: { seatTool: 'agy', agent: 'lane' } };

    expect(runAssignmentOf([first], manifest)).toEqual(null);
    expect(implementerSeatOf(
      runRecord(),
      'code-review',
      [],
      [first],
      undefined,
      'fix-agy',
      [],
      runAssignmentOf([first], manifest),
      types.isProxy,
    )).toEqual({ ok: true, seatIndex: 0 });
  });

  it('a recorded advance onto an inexpressible seat is final, and the free-seat bar is not widened', () => {
    const first = attempt();
    const freeSeatBar: readonly string[] = [];
    const selected = implementerSeatOf(
      runRecord(),
      'code-review',
      [stepResult(1, 'next-seat-provider-error-0')],
      [first],
      undefined,
      'fix-agy',
      freeSeatBar,
      { tool: 'opencode', agent: 'lane' },
      types.isProxy,
    );

    expect(selected).toEqual({ ok: false });
    expect(freeSeatBar).toEqual([]);
  });

  it('an escalated fixing run whose seat is inexpressible answers no seat with escalation true', () => {
    const first = attempt();
    const selected = implementerSeatOf(
      runRecord({ round: 2, seatEscalation: { seat: 'fix-agy', freshSession: true, findings: [] } }),
      'fixing',
      [escalationMarker()],
      [first],
      undefined,
      'fix-agy',
      [],
      { tool: 'opencode', agent: 'lane' },
      types.isProxy,
    );

    expect(selected).toEqual({ ok: false, escalation: true });
  });

  it('a refused escalation appends one refusal row over repeated passes and escalates once the seat becomes expressible', async () => {
    const first = attempt();
    const entries: LaneRunJournalEntryRecord[] = [];
    const { ctx, append } = escalationContext(entries);
    const record = runRecord({
      round: 2,
      attemptIds: [
        ATTEMPT_ID,
        'attempt-01MA6T29T8HWPXNHBE6D47GNAN01',
        'attempt-01MA6T29T8HWPXNHBE6D47GNAN02',
      ],
      parked: {
        reason: 'fix-no-progress',
        qualifier: null,
        parkedFrom: 'fixing',
        questionId: null,
        class: 'other',
      },
    });
    const gathered = gatheredFacts([first], { tool: 'opencode', agent: 'lane' });

    await tryEscalatePark(ctx as never, record, gathered, advanceRequest());
    await tryEscalatePark(ctx as never, record, gathered, advanceRequest());

    expect(entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'escalation-refused')).toHaveLength(1);

    const refreshed = attempt({
      id: 'attempt-01MA6T29T8HWPXNHBE6D47GNAN01',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: ATTEMPT_ID,
      seatPlan: {
        ...OPENCODE_PLAN,
        fix: [{ id: 'fix-agy', model: 'fix-agy-model', tool: 'opencode', agent: 'lane' }],
      },
    });
    const refreshedGathered = gatheredFacts([first, refreshed], { tool: 'opencode', agent: 'lane' });
    const result = await tryEscalatePark(ctx as never, record, refreshedGathered, advanceRequest());

    expect(result).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.mode === 'escalation-seat')).toEqual(true);
    expect(append).toHaveBeenCalled();
  });

  it('the seat chosen after a skip passes the reviewer-family rule', () => {
    const plan: SeatPlanProps = {
      ...OPENCODE_PLAN,
      review: [{ id: 'review-opencode', model: 'review-model', tool: 'opencode', agent: 'reviewer' }],
    };
    const first = attempt({ seatPlan: plan });
    const selected = implementerSeatOf(
      runRecord(),
      'code-review',
      [],
      [first],
      (left: string, right: string) => left === right,
      'fix-agy',
      [],
      { tool: 'opencode', agent: 'lane' },
      types.isProxy,
    );

    expect(selected).toEqual({ ok: true, seatIndex: 1 });
    expect(plan.fix[1]?.model).not.toEqual(plan.review[0]?.model);
  });

  it('reads the run\'s tool from the first attempt the way the frozen manifest was stamped', async () => {
    let manifestJson = '';
    const useCase = new PrepareBriefPackageUseCase({
      briefAuthoring: {
        authorBrief: async () => ({
          outcome: 'authored',
          brief: { proseMarkdown: '# Frozen brief', provenance: 'orchestrator' },
        }),
      },
      artifactPort: {
        verifyIgnoredPaths: async (request: { readonly candidatePaths: readonly string[] }) => ({
          outcome: 'ignored',
          checkedPaths: request.candidatePaths,
        }),
        placeFrozenBrief: async (request: { readonly manifestJson: string }) => {
          manifestJson = request.manifestJson;
          return {
            outcome: 'placed',
            prosePath: '.lane/brief.md',
            manifestPath: '.lane/brief-manifest.json',
          };
        },
      },
    } as never);
    const request: PrepareBriefPackageUseCaseRequest = {
      workOrderId: 'wo-1',
      projectId: 'fleet-v2',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.org/fleet-v2.git',
      baseCommit: 'a'.repeat(40),
      policyRevision: 'policy-1',
      modelAssignment: {
        model: 'first-model',
        variant: 'default',
        fallbackModel: 'first-model',
        seatTool: 'opencode',
        agent: 'lane',
      },
      seatPlan: OPENCODE_PLAN,
      independentReviewer: 'review-model',
      ownedPaths: ['packages/app-a/**'],
      allowedPathPrefixes: ['packages/app-a'],
      permissions: [],
      acceptanceChecks: ['yarn test'],
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn', 'test'] }] },
      stepLimit: 40,
      timeLimitSeconds: 3600,
      resourceBounds: {},
      expectedArtifacts: [],
      ownerDecisionReferences: [],
      contextDecisions: [],
      attemptId: ATTEMPT_ID,
      worktreePath: '/tmp/fleet-fix-seat-expressibility',
      proseMarkdown: '# Frozen brief',
    };

    expect(await useCase.prepareBriefPackage(request)).toMatchObject({ outcome: 'prepared' });
    const manifest = JSON.parse(manifestJson) as Record<string, unknown>;
    const first = attempt({
      seatSelection: seatSelectionRecord('first-pass', 0, OPENCODE_PLAN['first-pass'][0]!),
    });

    expect(runAssignmentOf([first], manifest)).toEqual({ tool: 'opencode', agent: 'lane' });
    expect(runAssignmentOf([first], manifest)).toEqual(runAssignmentOfManifest(manifest));
  });

  it('adds no new journal result code', () => {
    expect(LANE_RUN_RESULT_REASON_CODES).toContain('escalation-refused');
    expect(LANE_RUN_RESULT_REASON_CODES).not.toContain('escalation-seat-not-expressible');
  });

  it('seatEscalationPrecheck refuses an inexpressible configured escalation seat', () => {
    const first = attempt();
    const gathered = gatheredFacts([first], { tool: 'opencode', agent: 'lane' });

    expect(seatEscalationPrecheck(gathered, 'fix-agy', { tool: 'opencode', agent: 'lane' }, types.isProxy)).toEqual({
      ok: false,
      reason: 'escalation-seat-not-expressible',
    });
  });
});
