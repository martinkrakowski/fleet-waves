import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  dirtyHandoverRequested,
  fixSeatForDispatch,
  performPrepare,
  worktreeRecoveryPatchInputsValid,
} from '../prepare-dispatch.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../step-context.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import type { LaneRunDecision } from '../../../../domain/lane-run-decider.js';
import type { AttemptRecord } from '../../../../domain/execution-records.js';
import type { AdvanceLaneRunRequest } from '../../../ports/in/AdvanceLaneRunPort.in-port.js';

describe('fixSeatForDispatch', () => {
  it('keeps the dispatch-time refusal byte for byte the same', () => {
    const attempt = {
      kind: 'fix',
      seatPlan: {
        version: 1,
        'first-pass': [{ id: 'fp1', model: 'alpha-1', tool: 'opencode' }],
        fix: [{ id: 'fx1', model: 'beta-1', tool: 'agy' }],
        review: [],
      },
      seatSelection: {
        seatId: 'fx1',
        role: 'fix',
        model: 'beta-1',
        tool: 'agy',
        agent: null,
        variant: null,
        seatIndex: 0,
      },
    } as unknown as AttemptRecord;

    expect(fixSeatForDispatch(attempt, {
      modelAssignment: { seatTool: 'opencode', agent: 'lane' },
    }, types.isProxy)).toMatchObject({ kind: 'seat' });

    const namedAgy = {
      ...attempt,
      seatPlan: { ...attempt.seatPlan, fix: [{ id: 'fx1', model: 'beta-1', tool: 'agy', agent: 'lane' }] },
      seatSelection: { ...attempt.seatSelection!, agent: 'lane' },
    } as unknown as AttemptRecord;
    expect(fixSeatForDispatch(namedAgy, {
      modelAssignment: { seatTool: 'opencode', agent: 'lane' },
    }, types.isProxy)).toEqual({ kind: 'refused', detail: 'seat-not-expressible' });

    const agentAttempt = {
      ...attempt,
      seatPlan: {
        ...attempt.seatPlan,
        fix: [{ id: 'fx1', model: 'beta-1', tool: 'opencode' }],
      },
      seatSelection: { ...attempt.seatSelection!, tool: 'opencode' },
    } as unknown as AttemptRecord;
    expect(fixSeatForDispatch(agentAttempt, {
      modelAssignment: { seatTool: 'opencode', agent: 'lane' },
    }, types.isProxy)).toEqual({ kind: 'refused', detail: 'seat-not-expressible' });
  });

  it('refuses a fix seat whose assignment facts cannot be read, never dispatching a seat with no agent', () => {
    const attempt = {
      kind: 'fix',
      seatPlan: {
        version: 1,
        'first-pass': [{ id: 'fp1', model: 'alpha-1', tool: 'opencode' }],
        fix: [{ id: 'fx1', model: 'beta-1', tool: 'opencode' }],
        review: [],
      },
      seatSelection: {
        seatId: 'fx1',
        role: 'fix',
        model: 'beta-1',
        tool: 'opencode',
        agent: null,
        variant: null,
        seatIndex: 0,
      },
    } as unknown as AttemptRecord;

    // The assignment names an agent, the seat names none, and the assignment
    // is too long to read: the seat is refused, exactly as a readable
    // assignment naming an agent refuses it.
    expect(fixSeatForDispatch(attempt, {
      modelAssignment: { seatTool: 'opencode', agent: 'a'.repeat(257) },
    }, types.isProxy)).toEqual({ kind: 'refused', detail: 'seat-not-expressible' });

    // An over-long seat agent name leaves the decision to the dispatch-time comparison: the
    // tools match and the seat names an agent, so the seat is dispatched, not refused early.
    const longAgent = {
      ...attempt,
      seatPlan: {
        ...attempt.seatPlan,
        fix: [{ id: 'fx1', model: 'beta-1', tool: 'opencode', agent: 'a'.repeat(257) }],
      },
      seatSelection: { ...attempt.seatSelection!, agent: 'a'.repeat(257) },
    } as unknown as AttemptRecord;
    expect(fixSeatForDispatch(longAgent, {
      modelAssignment: { seatTool: 'opencode', agent: 'lane' },
    }, types.isProxy)).toMatchObject({ kind: 'seat' });
    // ... and so is one in a run on another tool, while an agy seat with an over-long agent is refused.
    expect(fixSeatForDispatch(longAgent, {
      modelAssignment: { seatTool: 'agy', agent: 'lane' },
    }, types.isProxy)).toMatchObject({ kind: 'seat' });
    const longAgy = {
      ...attempt,
      seatPlan: {
        ...attempt.seatPlan,
        fix: [{ id: 'fx1', model: 'beta-1', tool: 'agy', agent: 'a'.repeat(257) }],
      },
      seatSelection: { ...attempt.seatSelection!, tool: 'agy', agent: 'a'.repeat(257) },
    } as unknown as AttemptRecord;
    expect(fixSeatForDispatch(longAgy, {
      modelAssignment: { seatTool: 'opencode' },
    }, types.isProxy)).toEqual({ kind: 'refused', detail: 'seat-not-expressible' });

    // The same seat under a readable assignment that names no agent is the
    // one seat this run can dispatch.
    expect(fixSeatForDispatch(attempt, {
      modelAssignment: { seatTool: 'opencode' },
    }, types.isProxy)).toMatchObject({ kind: 'seat' });
  });
});

describe('worktreeRecoveryPatchInputsValid', () => {
  it('accepts valid absolute normalised worktree path and safe attempt id', () => {
    expect(worktreeRecoveryPatchInputsValid('/home/user/worktree', 'attempt-01JB000')).toBe(true);
    expect(worktreeRecoveryPatchInputsValid('/var/lane/run_1', 'attempt.test_1-2')).toBe(true);
  });

  it('refuses non-string worktree paths', () => {
    expect(worktreeRecoveryPatchInputsValid(null, 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid(undefined, 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid(42, 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid({}, 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid(['/worktree'], 'attempt-1')).toBe(false);
  });

  it('refuses non-string attempt ids', () => {
    expect(worktreeRecoveryPatchInputsValid('/worktree', null)).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', undefined)).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', 42)).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', {})).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', ['attempt-1'])).toBe(false);
  });

  it('refuses invalid worktree paths (relative, root, NUL, double slash, trailing slash, traversal)', () => {
    expect(worktreeRecoveryPatchInputsValid('relative/path', 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/', 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/path/with\0nul', 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/path//double', 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/trailing/slash/', 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/path/./current', 'attempt-1')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/path/../escape', 'attempt-1')).toBe(false);
  });

  it('refuses attempt ids with traversal, slashes, NUL, empty or invalid characters', () => {
    expect(worktreeRecoveryPatchInputsValid('/worktree', '')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', '..')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', 'attempt..escape')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', 'attempt/slash')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', 'attempt\\backslash')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', 'attempt\0nul')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', '.hidden')).toBe(false);
    expect(worktreeRecoveryPatchInputsValid('/worktree', 'attempt space')).toBe(false);
  });
});

describe('performPrepare fix-round recovery boundary (Finding 1)', () => {
  const RUN_ID = 'run-01JB0000000000000000000000';
  const ATTEMPT_ID = 'attempt-01JB0000000000000000000001';
  const WORKTREE = '/var/lane/run-01JB0000000000000000000000';

  const mockRecord: LaneRunRecord = {
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: 0, review: null },
    round: 1,
    attemptIds: [ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
    branchName: 'feat/test',
  };

  const mockCancelledAttempt: AttemptRecord = {
    schemaVersion: 1,
    id: ATTEMPT_ID,
    workOrderId: 'wo-1',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: 'attempt-01JB0000000000000000000000',
    state: 'cancelled',
    worktreePath: WORKTREE,
    baseCommit: '0'.repeat(40),
    outcome: null,
    briefPackagePath: '.lane/brief.md',
    briefDigest: 'b'.repeat(64),
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp1', model: 'alpha-1', tool: 'opencode' }],
      fix: [{ id: 'fx1', model: 'beta-1', tool: 'opencode' }],
      review: [],
    },
    seatSelection: { seatId: 'fx1', role: 'fix', model: 'beta-1', tool: 'opencode', agent: null, variant: null, seatIndex: 0 },
    runner: { kind: 'opencode', hostName: 'lane-host', host: null, remotePort: 1234, agent: null, model: null, variant: null },
    completionReceipt: null,
    artifacts: null,
    sessionId: null,
    stopReason: 'runner-refused',
    createdAtIso: '2026-11-01T00:00:00.000Z',
    updatedAtIso: '2026-11-01T00:01:00.000Z',
  };

  const mockRequest: AdvanceLaneRunRequest = {
    runId: RUN_ID,
    lease: { holderId: 'test-holder', fence: 1 },
    halted: false,
    nowIso: '2026-11-01T00:02:00.000Z',
  };

  const fixDecision: Extract<LaneRunDecision, { kind: 'act' }> = {
    kind: 'act',
    step: 'prepare',
    key: `${RUN_ID}/r1/prepare/0/a2`,
    round: 1,
    seatIndex: 0,
    head12: null,
    retry: null,
  };

  it('reconciles incomplete recovery in a fix round before preparing next attempt', async () => {
    const journalEntries: Array<{ action: string; status: string; detail: string | null }> = [
      {
        action: 'dispatch',
        status: 'intent-recorded',
        detail: `preserved uncommitted edits: ${WORKTREE}.${ATTEMPT_ID}.patch`,
      },
    ];

    const appendJournalEntry = vi.fn().mockImplementation(async (entry) => {
      journalEntries.push(entry);
    });

    const preserveWorktreeEdits = vi.fn().mockResolvedValue({
      outcome: 'refused',
      reason: 'destination-exists',
    });

    const resetWorktreeToHead = vi.fn().mockResolvedValue({
      outcome: 'reset',
      headCommit: '0'.repeat(40),
    });

    const cancelPreparedAttempt = vi.fn();
    const revertSavedPatch = vi.fn().mockResolvedValue({ outcome: 'applied' });

    const ctx: AdvanceStepContext = {
      deps: {
        runRepo: {
          save: vi.fn().mockImplementation(async (r: LaneRunRecord) => ({ outcome: 'saved', record: r })),
          get: vi.fn().mockResolvedValue(null),
        } as never,
        runJournal: {
          append: vi.fn().mockImplementation(async (e: unknown) => ({ outcome: 'appended', entry: e })),
          listForKey: vi.fn().mockResolvedValue([]),
          listForRun: vi.fn().mockResolvedValue([]),
        } as never,
        attemptRepo: { findAttemptById: vi.fn(), saveAttempt: vi.fn() } as never,
        executionJournal: {
          listActiveReservations: vi.fn().mockResolvedValue([]),
          listJournalEntriesForAttempt: vi.fn().mockImplementation(async () => journalEntries),
          appendJournalEntry,
        },
        worktreeRecovery: {
          preserveWorktreeEdits,
          resetWorktreeToHead,
          verifySavedPatchExact: vi.fn().mockResolvedValue(true),
        },
        savedEdits: { readStagedDifference: vi.fn().mockResolvedValue({ outcome: 'none' }), revertSavedPatch },
        cancelPreparedAttempt: {
          cancelPreparedAttempt,
        } as never,
        reconcileAttempt: {} as never,
        admission: {} as never,
        newUlid: () => '01JBNEWULID00000000000000',
        artifactPort: {} as never,
      },
    };

    const gathered: GatheredLaneRunFacts = {
      facts: {
        state: 'ready',
        halted: false,
        stopMode: null,
        stopRequestedAtIso: null,
        stopGraceMinutes: 45,
        pendingIntent: null,
        admission: 'admitted',
        costCeilingReached: false,
        implementerSeat: { ok: true, seatIndex: 0 },
        reviewSeat: { ok: true, seatIndex: 0 },
        roundSeatIndexes: [],
        attempt: null,
        head12: null,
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
        ci: 'pending',
        pr: null,
        refusedStep: null,
        merge: { oneWayDoor: false, policyGrant: true },
      },
      deadlineUnknown: false,
      latestAttempt: mockCancelledAttempt,
      attemptRecords: [mockCancelledAttempt],
    };

    // When recovery preservation fails, it parks step-refused prepare rather than preparing next seat
    preserveWorktreeEdits.mockResolvedValueOnce({
      outcome: 'refused',
      reason: 'git-refused',
    });

    const result = await performPrepare(ctx, mockRecord, gathered, fixDecision, mockRequest);
    expect(result.outcome).toBe('parked');
    if (result.outcome === 'parked') {
      expect(result.reason).toBe('step-refused');
      expect(result.qualifier).toBe('prepare');
    }
    expect(resetWorktreeToHead).not.toHaveBeenCalled();
    expect(revertSavedPatch).not.toHaveBeenCalled();
    expect(cancelPreparedAttempt).not.toHaveBeenCalled();
  });

  it('appends completed journal entry and prepares attempt when reconciliation succeeds', async () => {
    const journalEntries: Array<{ action: string; status: string; detail: string | null }> = [
      {
        action: 'dispatch',
        status: 'intent-recorded',
        detail: `preserved uncommitted edits: ${WORKTREE}.${ATTEMPT_ID}.patch`,
      },
    ];

    const appendJournalEntry = vi.fn().mockImplementation(async (entry) => {
      journalEntries.push(entry);
    });

    const preserveWorktreeEdits = vi.fn().mockResolvedValue({
      outcome: 'refused',
      reason: 'destination-exists',
    });

    const resetWorktreeToHead = vi.fn().mockResolvedValue({
      outcome: 'reset',
      headCommit: '0'.repeat(40),
    });

    const savedAttempts: AttemptRecord[] = [];
    const saveAttempt = vi.fn().mockImplementation(async (attempt) => {
      savedAttempts.push(attempt);
    });

    const worktreeRecovery = {
      preserveWorktreeEdits,
      resetWorktreeToHead,
      verifySavedPatchExact: vi.fn().mockResolvedValue(true),
    };
    const revertSavedPatch = vi.fn().mockResolvedValue({ outcome: 'applied' });

    const ctx: AdvanceStepContext = {
      deps: {
        runRepo: {
          save: vi.fn().mockImplementation(async (r: LaneRunRecord) => ({ outcome: 'saved', record: r })),
          get: vi.fn().mockResolvedValue(null),
        } as never,
        runJournal: {
          append: vi.fn().mockImplementation(async (e: unknown) => ({ outcome: 'appended', entry: e })),
          listForKey: vi.fn().mockResolvedValue([]),
          listForRun: vi.fn().mockResolvedValue([]),
        } as never,
        attemptRepo: { findAttemptById: vi.fn(), saveAttempt } as never,
        executionJournal: {
          listActiveReservations: vi.fn().mockResolvedValue([]),
          listJournalEntriesForAttempt: vi.fn().mockImplementation(async () => journalEntries),
          appendJournalEntry,
        },
        worktreeRecovery,
        savedEdits: { readStagedDifference: vi.fn().mockResolvedValue({ outcome: 'none' }), revertSavedPatch },
        reconcileAttempt: {} as never,
        admission: {} as never,
        newUlid: () => '01JBNEWULID00000000000000',
        artifactPort: {} as never,
      },
    };

    const round0Record: LaneRunRecord = { ...mockRecord, round: 0 };
    const round0Attempt: AttemptRecord = {
      ...mockCancelledAttempt,
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
    };
    const round0Decision: Extract<LaneRunDecision, { kind: 'act' }> = {
      ...fixDecision,
      round: 0,
      key: `${RUN_ID}/r0/prepare/0/a2`,
    };

    const gathered: GatheredLaneRunFacts = {
      facts: {
        state: 'ready',
        halted: false,
        stopMode: null,
        stopRequestedAtIso: null,
        stopGraceMinutes: 45,
        pendingIntent: null,
        admission: 'admitted',
        costCeilingReached: false,
        implementerSeat: { ok: true, seatIndex: 0 },
        reviewSeat: { ok: true, seatIndex: 0 },
        roundSeatIndexes: [],
        attempt: null,
        head12: null,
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
        ci: 'pending',
        pr: null,
        refusedStep: null,
        merge: { oneWayDoor: false, policyGrant: true },
      },
      deadlineUnknown: false,
      latestAttempt: round0Attempt,
      attemptRecords: [round0Attempt],
    };

    const result = await performPrepare(ctx, round0Record, gathered, round0Decision, mockRequest);
    expect(result.outcome).toBe('acted');
    if (result.outcome === 'acted') {
      expect(result.result).toBe('completed');
      expect(result.reasonCode).toBe('prepared');
    }
    expect(resetWorktreeToHead).not.toHaveBeenCalled();
    expect(revertSavedPatch).not.toHaveBeenCalled();
    expect(journalEntries.some((e) => e.status === 'completed' && e.action === 'dispatch')).toBe(true);
    expect(savedAttempts.length).toBe(1);
  });

  interface ReconcileWiring {
    readonly missing?: 'savedEdits' | 'verifySavedPatchExact';
    readonly revert?: 'applied' | 'unknown';
  }

  async function reconcile(wiring: ReconcileWiring = {}) {
    const journalEntries: Array<{ action: string; status: string; detail: string | null }> = [
      { action: 'dispatch', status: 'intent-recorded', detail: `preserved uncommitted edits: ${WORKTREE}.${ATTEMPT_ID}.patch` },
    ];
    const preserveWorktreeEdits = vi.fn().mockResolvedValue({ outcome: 'preserved' });
    const resetWorktreeToHead = vi.fn();
    const revertSavedPatch = vi.fn().mockResolvedValue({ outcome: wiring.revert ?? 'applied' });
    const ctx: AdvanceStepContext = {
      deps: {
        runRepo: {
          save: vi.fn().mockImplementation(async (r: LaneRunRecord) => ({ outcome: 'saved', record: r })),
          get: vi.fn().mockResolvedValue(null),
        } as never,
        runJournal: {
          append: vi.fn().mockImplementation(async (e: unknown) => ({ outcome: 'appended', entry: e })),
          listForKey: vi.fn().mockResolvedValue([]),
          listForRun: vi.fn().mockResolvedValue([]),
        } as never,
        attemptRepo: { findAttemptById: vi.fn(), saveAttempt: vi.fn() } as never,
        executionJournal: {
          listActiveReservations: vi.fn().mockResolvedValue([]),
          listJournalEntriesForAttempt: vi.fn().mockImplementation(async () => journalEntries),
          appendJournalEntry: vi.fn().mockImplementation(async (entry) => {
            journalEntries.push(entry);
          }),
        },
        worktreeRecovery: {
          preserveWorktreeEdits,
          resetWorktreeToHead,
          ...(wiring.missing === 'verifySavedPatchExact'
            ? {}
            : { verifySavedPatchExact: vi.fn().mockResolvedValue(true) }),
        },
        ...(wiring.missing === 'savedEdits'
          ? {}
          : {
              savedEdits: { readStagedDifference: vi.fn().mockResolvedValue({ outcome: 'none' }), revertSavedPatch },
            }),
        reconcileAttempt: {} as never,
        admission: {} as never,
        newUlid: () => '01JBNEWULID00000000000000',
        artifactPort: {} as never,
      },
    };
    const gathered = {
      facts: { state: 'ready' },
      deadlineUnknown: false,
      latestAttempt: mockCancelledAttempt,
      attemptRecords: [mockCancelledAttempt],
    } as unknown as GatheredLaneRunFacts;
    const result = await performPrepare(ctx, mockRecord, gathered, fixDecision, mockRequest);
    const closed = journalEntries.some((entry) => entry.status === 'completed');
    return { result, closed, preserveWorktreeEdits, resetWorktreeToHead, revertSavedPatch };
  }

  it('reconciles a newly preserved recovery once through take-out without resetting', async () => {
    const run = await reconcile();
    // One preserve only: the take-out is told the patch is already saved.
    expect(run.preserveWorktreeEdits).toHaveBeenCalledTimes(1);
    expect(run.revertSavedPatch).toHaveBeenCalledTimes(1);
    expect(run.resetWorktreeToHead).not.toHaveBeenCalled();
    expect(run.closed).toBe(true);
  });

  it('leaves the recovery open when the newly preserved edits are not taken out', async () => {
    const run = await reconcile({ revert: 'unknown' });
    expect(run.result).toMatchObject({ outcome: 'parked', reason: 'step-refused', qualifier: 'prepare' });
    expect(run.resetWorktreeToHead).not.toHaveBeenCalled();
    expect(run.closed).toBe(false);
  });

  it.each(['savedEdits', 'verifySavedPatchExact'] as const)(
    'parks at prepare without preserving when savedEdits or verifySavedPatchExact is missing (%s)',
    async (missing) => {
      const run = await reconcile({ missing });
      expect(run.result).toMatchObject({ outcome: 'parked', reason: 'step-refused', qualifier: 'prepare' });
      expect(run.preserveWorktreeEdits).not.toHaveBeenCalled();
      expect(run.revertSavedPatch).not.toHaveBeenCalled();
      expect(run.resetWorktreeToHead).not.toHaveBeenCalled();
      expect(run.closed).toBe(false);
    },
  );
});

describe('dirtyHandoverRequested after a stop-timeout (CB3)', () => {
  const RUN_ID = 'run-01JB0000000000000000000000';
  const ATTEMPT_ID = 'attempt-01JB0000000000000000000001';
  const STOP_KEY = `${RUN_ID}/r1/stop/0`;
  const DISPATCH_KEY = `${RUN_ID}/r1/dispatch/0/a1`;
  const COLLECT_KEY = `${RUN_ID}/r1/collect/0/a1`;

  let entryCounter = 0;

  function journalEntry(overrides: {
    key?: string | null;
    runId?: string | null;
    outcome?: 'completed' | 'refused' | 'ambiguous' | null;
    reasonCode?: string | null;
  }): Record<string, unknown> {
    entryCounter += 1;
    return {
      version: 1,
      entryId: `01JB00000000000000000000${String(entryCounter).padStart(2, '0')}`,
      kind: 'result',
      key: overrides.key ?? null,
      runId: overrides.runId ?? RUN_ID,
      recordedAtIso: '2026-11-20T00:00:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: overrides.outcome ?? null,
      reasonCode: overrides.reasonCode ?? null,
      detail: null,
      grantId: null,
      state: null,
    };
  }

  const fixAttempt: AttemptRecord = {
    schemaVersion: 1,
    id: ATTEMPT_ID,
    workOrderId: 'wo-1',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: 'attempt-01JB0000000000000000000000',
    state: 'intent-recorded',
    worktreePath: '/var/lane/run-01JB0000000000000000000000',
    baseCommit: '0'.repeat(40),
    outcome: null,
    briefPackagePath: '.lane/brief.md',
    briefDigest: 'b'.repeat(64),
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp1', model: 'alpha-1', tool: 'opencode' }],
      fix: [{ id: 'fx1', model: 'beta-1', tool: 'opencode' }],
      review: [],
    },
    seatSelection: { seatId: 'fx1', role: 'fix', model: 'beta-1', tool: 'opencode', agent: null, variant: null, seatIndex: 0 },
    runner: { kind: 'opencode', hostName: 'lane-host', host: null, remotePort: 1234, agent: null, model: null, variant: null },
    completionReceipt: null,
    artifacts: null,
    sessionId: null,
    stopReason: 'runner-refused',
    createdAtIso: '2026-11-20T00:00:00.000Z',
    updatedAtIso: '2026-11-20T00:01:00.000Z',
  };

  const record: LaneRunRecord = {
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: 0, review: null },
    round: 1,
    attemptIds: [ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
    branchName: 'feat/test',
  };

  function ctxOf(entries: readonly unknown[]): AdvanceStepContext {
    return {
      deps: {
        runJournal: { listForRun: vi.fn().mockResolvedValue(entries) },
      },
    } as never;
  }

  it('dirtyHandoverRequested reads true for a fix attempt after a stop-timeout (the handover decision only; the dispatch wiring is not exercised here)', async () => {
    const stopTimeout = journalEntry({ key: STOP_KEY, outcome: 'completed', reasonCode: 'stop-timeout' });
    const result = await dirtyHandoverRequested(ctxOf([stopTimeout]), fixAttempt, record);
    expect(result).toBe(true);
  });

  it('a fix attempt without any stop-timeout keeps the worktree-uncommitted refusal and recovery path (handover false)', async () => {
    const result = await dirtyHandoverRequested(ctxOf([]), fixAttempt, record);
    expect(result).toBe(false);
  });

  it('a collect result after the stop-timeout clears the handover flag', async () => {
    const entries = [
      journalEntry({ key: STOP_KEY, outcome: 'completed', reasonCode: 'stop-timeout' }),
      journalEntry({ key: COLLECT_KEY, outcome: 'completed' }),
    ];
    expect(await dirtyHandoverRequested(ctxOf(entries), fixAttempt, record)).toBe(false);
  });

  it('a completed dispatch result after the stop-timeout clears the handover flag', async () => {
    const entries = [
      journalEntry({ key: STOP_KEY, outcome: 'completed', reasonCode: 'stop-timeout' }),
      journalEntry({ key: DISPATCH_KEY, outcome: 'completed' }),
    ];
    expect(await dirtyHandoverRequested(ctxOf(entries), fixAttempt, record)).toBe(false);
  });

  it('an initial first-pass attempt (priorAttemptId null) never hands over on a stop-timeout', async () => {
    const initialAttempt: AttemptRecord = {
      ...fixAttempt,
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
    };
    const stopTimeout = journalEntry({ key: STOP_KEY, outcome: 'completed', reasonCode: 'stop-timeout' });
    expect(await dirtyHandoverRequested(ctxOf([stopTimeout]), initialAttempt, record)).toBe(false);
  });
});
