/**
 * A fix seat may name another runner tool than the run started on. The override
 * carries the seat's tool, an agy seat carries no agent or variant, and the
 * reservation still has to agree with the tool that runs. Real use cases and
 * adapters; the only fake is the subprocess, repositories and workspace.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptSeatOverrideRecord,
  CapacityReservationRecord,
} from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunDecision } from '../../../domain/lane-run-decider.js';
import { AgyRunnerAdapter } from '../../../infrastructure/adapters/AgyRunnerAdapter.adapter.js';
import {
  AllowedSeatAdapter,
  type AllowedSeatCatalogueSeat,
} from '../../../infrastructure/adapters/AllowedSeatAdapter.adapter.js';
import type { CommandExecutorPort } from '../../ports/out/CommandExecutorPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerSelectorPort } from '../../ports/out/RunnerSelectorPort.out-port.js';
import type { DispatchAttemptRequest, DispatchAttemptResult } from '../../ports/in/DispatchAttemptPort.in-port.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { fixSeatForDispatch, performDispatch, performPrepare } from '../advance-lane-run/prepare-dispatch.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const PROSE = '# Frozen brief prose';
const NOW = '2026-10-15T08:00:00.000Z';
const LATER_EXPIRY = '2026-10-15T09:00:00.000Z';
const AGY_MODEL = 'gemini-example-high';
const OPEN_MODEL = 'vendor/model-example';

interface SeatShape {
  readonly tool: string;
  readonly agent?: string | null;
  readonly variant?: string | null;
  readonly model?: string;
}

function fixAttempt(seat: SeatShape): AttemptRecord {
  const model = seat.model ?? (seat.tool === 'agy' ? AGY_MODEL : OPEN_MODEL);
  const agent = seat.agent ?? null;
  const variant = seat.variant ?? null;
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'fix',
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp1', model: 'alpha-1', tool: 'opencode' }],
      fix: [{
        id: 'fx1', model, tool: seat.tool,
        ...(agent === null ? {} : { agent }),
        ...(variant === null ? {} : { variant }),
      }],
      review: [],
    },
    seatSelection: { seatId: 'fx1', role: 'fix', seatIndex: 0, model, tool: seat.tool, agent, variant },
  } as unknown as AttemptRecord;
}

const answerFor = (seat: SeatShape, assignment: Record<string, unknown>) =>
  fixSeatForDispatch(fixAttempt(seat), { modelAssignment: assignment }, types.isProxy);

const REFUSED = { kind: 'refused', detail: 'seat-not-expressible' };

describe('fixSeatForDispatch across tools', () => {
  it('fixSeatForDispatch allows opencode-to-agy and agy-to-opencode fix seats without agent or variant on agy', () => {
    const toAgy = answerFor({ tool: 'agy' }, { seatTool: 'opencode', agent: 'lane', variant: 'high' });
    expect(toAgy).toMatchObject({ kind: 'seat', seat: { tool: 'agy', agent: null, variant: null } });
    expect(toAgy).not.toHaveProperty('overrideVariant');
    const toOpencode = answerFor({ tool: 'opencode' }, { seatTool: 'agy', variant: 'high' });
    expect(toOpencode).toMatchObject({ kind: 'seat', seat: { tool: 'opencode' } });
    expect(toOpencode).not.toHaveProperty('overrideVariant');
    expect(answerFor({ tool: 'agy', variant: 'default' }, { seatTool: 'agy' })).toMatchObject({ kind: 'seat' });
  });

  it('fixSeatForDispatch refuses an agy fix seat with agent or variant and an opencode fix seat dropping an opencode agent', () => {
    for (const assignment of [{ seatTool: 'opencode' }, { seatTool: 'agy' }]) {
      expect(answerFor({ tool: 'agy', agent: 'lane' }, assignment)).toEqual(REFUSED);
      expect(answerFor({ tool: 'agy', variant: 'high' }, assignment)).toEqual(REFUSED);
      // Over-long facts are unreadable to the shared rule, so the fallback comparison answers.
      expect(answerFor({ tool: 'agy', agent: 'a'.repeat(257) }, assignment)).toEqual(REFUSED);
      expect(answerFor({ tool: 'agy', variant: 'v'.repeat(257) }, assignment)).toEqual(REFUSED);
    }
    // The plan check refuses a seat on an undeclared tool first; an undeclared brief tool reaches the rule.
    expect(answerFor({ tool: 'bash' }, { seatTool: 'opencode' })).toMatchObject({ kind: 'refused' });
    expect(answerFor({ tool: 'opencode' }, { seatTool: 'bash' })).toEqual(REFUSED);
    expect(answerFor({ tool: 'opencode', agent: 'a'.repeat(257) }, { seatTool: 'bash' })).toEqual(REFUSED);
    expect(answerFor({ tool: 'opencode' }, { seatTool: 'opencode', agent: 'lane' })).toEqual(REFUSED);
    expect(answerFor({ tool: 'opencode' }, { seatTool: 'opencode', agent: 'a'.repeat(257) })).toEqual(REFUSED);
  });
});

const RUN_ID = 'run-01JB0000000000000000000000';
const WORKTREE = '/lanes/attempt-1';

const runRecord: LaneRunRecord = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: 0, review: null },
  round: 1,
  attemptIds: ['attempt-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-1',
  branchName: 'feat/test',
};

const stepRequest: AdvanceLaneRunRequest = {
  runId: RUN_ID,
  lease: { holderId: 'holder', fence: 1 },
  halted: false,
  nowIso: NOW,
};

function stepContext(extra: Record<string, unknown>): AdvanceStepContext {
  return {
    deps: {
      runRepo: {
        save: async (record: LaneRunRecord) => ({ outcome: 'saved', record }),
        get: async () => null,
      },
      runJournal: {
        append: async (entry: unknown) => ({ outcome: 'appended', entry }),
        listForKey: async () => [],
        listForRun: async () => [],
      },
      executionJournal: {
        listActiveReservations: async () => [],
        listJournalEntriesForAttempt: async () => [],
        appendJournalEntry: async () => undefined,
      },
      isProxy: types.isProxy,
      newUlid: () => '01JBNEWULID00000000000000',
      ...extra,
    },
  } as unknown as AdvanceStepContext;
}

function stepFacts(state: string, latest: AttemptRecord): GatheredLaneRunFacts {
  return {
    facts: { state, costCeilingReached: false, attempt: null },
    deadlineUnknown: false,
    latestAttempt: latest,
    attemptRecords: [latest],
  } as unknown as GatheredLaneRunFacts;
}

/** The override the conductor's dispatch step hands the dispatch port for this fix seat. */
async function conductedOverride(
  seat: SeatShape,
  assignment: Record<string, unknown>,
  stored: Record<string, unknown> = {},
): Promise<AttemptSeatOverrideRecord | undefined> {
  const manifest = JSON.stringify({
    modelAssignment: assignment,
    stepLimit: 40,
    timeLimitSeconds: 3600,
    expectedArtifacts: [],
  });
  const latest = {
    ...fixAttempt(seat),
    state: 'intent-recorded',
    priorAttemptId: 'attempt-0',
    worktreePath: WORKTREE,
    baseCommit: '0'.repeat(40),
    briefPackagePath: '.lane/brief.md',
    briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + manifest),
    runner: { kind: 'opencode', hostName: 'lane-host', host: null, remotePort: 1234, agent: null, model: null, variant: null },
    ...stored,
  } as unknown as AttemptRecord;
  const requests: DispatchAttemptRequest[] = [];
  const ctx = stepContext({
    artifactPort: { readBriefManifest: async () => manifest, readBriefFile: async () => PROSE },
    dispatchAttempt: {
      dispatchAttempt: async (request: DispatchAttemptRequest): Promise<DispatchAttemptResult> => {
        requests.push(request);
        return { outcome: 'started', attempt: latest, sessionId: 'session-1' };
      },
    },
  });
  const decision = {
    kind: 'act', step: 'dispatch', key: `${RUN_ID}/r1/dispatch/0/a2`, round: 1, seatIndex: 0, head12: null, retry: null,
  } as Extract<LaneRunDecision, { kind: 'act' }>;
  await performDispatch(ctx, runRecord, stepFacts('fixing', latest), decision, stepRequest);
  expect(requests).toHaveLength(1);
  return requests[0]?.seatOverride;
}

describe('the conducted seat override', () => {
  it('seatOverrideFor stamps seatTool and strips agent and variant for agy', async () => {
    const toAgy = await conductedOverride({ tool: 'agy', variant: 'default' }, { seatTool: 'opencode', agent: 'lane', variant: 'high' });
    expect(toAgy).toMatchObject({ model: AGY_MODEL, seatTool: 'agy' });
    expect(toAgy).not.toHaveProperty('agent');
    expect(toAgy).not.toHaveProperty('variant');
    const toOpencode = await conductedOverride(
      { tool: 'opencode', agent: 'build', variant: 'high' }, { seatTool: 'agy' },
    );
    expect(toOpencode).toMatchObject({ model: OPEN_MODEL, seatTool: 'opencode', agent: 'build', variant: 'high' });
    const sameTool = await conductedOverride({ tool: 'opencode' }, { seatTool: 'opencode', variant: 'high' });
    expect(sameTool).toMatchObject({ seatTool: 'opencode', variant: 'default' });
  });
});

interface Setup {
  readonly reservationSeatTool?: CapacityReservationRecord['seatTool'];
  readonly assignment: Record<string, unknown>;
  readonly allowedSeats?: readonly AllowedSeatCatalogueSeat[];
  readonly runnerSelector?: RunnerSelectorPort;
}

function dispatchSetup(options: Setup) {
  const manifestRaw = JSON.stringify({ modelAssignment: options.assignment, independentReviewer: 'acme/grok-4.7' });
  const entries: ActionJournalEntryRecord[] = [];
  const attempts = new Map<string, AttemptRecord>();
  const argvs: string[][] = [];
  const executor: CommandExecutorPort = {
    async run(argv: readonly string[]) {
      argvs.push([...argv]);
      return {
        exitCode: 0, signal: null, stderr: '',
        stdout: JSON.stringify({ conversation_id: 'conv-1', status: 'SUCCESS', response: 'done' }),
      };
    },
  };
  const agyRunner = new AgyRunnerAdapter({ executor, agyRunBin: '/opt/agy-run' });
  const starts: Parameters<ExecutionRunnerPort['startSession']>[0][] = [];
  const opencode = {
    describeCapabilities: () => agyRunner.describeCapabilities(),
    describeRunner: () => ({ kind: 'opencode', remotePort: 4166, host: null, agent: null, model: null, variant: null }),
    startSession: async (request: Parameters<ExecutionRunnerPort['startSession']>[0]) => {
      starts.push(request);
      return { outcome: 'started', sessionId: 'session-1' };
    },
  } as unknown as ExecutionRunnerPort;
  const reservation: CapacityReservationRecord = {
    id: 'res-1', attemptId: 'attempt-1', hostId: 'host-1', slotIndex: 0, held: true,
    seatTool: options.reservationSeatTool ?? null, reservedAtIso: NOW, releasedAtIso: null,
  };
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo: {
      findWorkOrderById: async () => ({ id: 'wo-1', projectId: 'proj-1', state: 'implementing' }),
    } as never,
    attemptRepo: {
      findAttemptById: async (id: string) => attempts.get(id) ?? null,
      saveAttempt: async (record: AttemptRecord) => { attempts.set(record.id, record); },
      listAttemptsByWorkOrder: async () => [...attempts.values()],
    } as never,
    journal: {
      appendJournalEntry: async (entry: ActionJournalEntryRecord) => { entries.push(entry); },
      listJournalEntriesForAttempt: async () => entries,
      listActiveReservations: async () => [reservation],
    } as never,
    workspace: {
      inspectWorktree: async (request: { worktreePath: string; baseCommit: string }) => ({
        worktreePath: request.worktreePath, checkedOutCommit: request.baseCommit, matchesBaseCommit: true,
        uncommittedPaths: [], untrackedPaths: [], residueFromEarlierAttempts: [], missingExpectedArtifacts: [],
      }),
      readWorktreeFile: async (_path: string, relative: string) =>
        relative === '.lane/brief-manifest.json' ? manifestRaw : PROSE,
    } as never,
    runner: opencode,
    agyRunner,
    ...(options.runnerSelector ? { runnerSelector: options.runnerSelector } : {}),
    ...(options.allowedSeats
      ? { allowedSeats: new AllowedSeatAdapter({ seats: options.allowedSeats, policy: { useFreeSeats: false } }) }
      : {}),
  });
  const dispatch = (seatOverride?: unknown) =>
    useCase.dispatchAttempt({
      attemptId: 'attempt-1', workOrderId: 'wo-1', worktreePath: WORKTREE, briefPackagePath: '.lane/brief.md',
      briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + manifestRaw), baseCommit: 'abc123',
      stepLimit: 40, timeLimitSeconds: 3600, expectedArtifacts: [], nowIso: NOW,
      ...(seatOverride === undefined ? {} : { seatOverride: seatOverride as AttemptSeatOverrideRecord }),
    });
  return { dispatch, entries, attempts, argvs, starts };
}

const override = (fields: Record<string, unknown>) => ({
  reason: 'fix seat fx1', setBy: 'conductor', expiresAtIso: LATER_EXPIRY, ...fields,
});

describe('dispatch across tools', () => {
  it('DispatchAttemptUseCase dispatches an opencode-manifest fix attempt on agyRunner via seatOverride.seatTool without inheriting agent or variant', async () => {
    const selected: unknown[] = [];
    const setup = dispatchSetup({
      reservationSeatTool: 'agy',
      assignment: { model: OPEN_MODEL, seatTool: 'opencode', agent: 'lane', variant: 'high' },
      runnerSelector: {
        selectRunner: (request) => {
          selected.push(request);
          return { ok: true } as never;
        },
      },
    });
    const result = await setup.dispatch(override({ model: AGY_MODEL, seatTool: 'agy' }));
    expect(result.outcome).toBe('started');
    expect(selected).toEqual([{ seatTool: 'agy' }]);
    expect(setup.starts).toHaveLength(0);
    expect(setup.argvs).toHaveLength(1);
    expect(setup.argvs[0]).toContain(AGY_MODEL);
    for (const forbidden of ['--agent', '--variant', 'lane', 'high']) {
      expect(setup.argvs[0]).not.toContain(forbidden);
    }
    expect(setup.attempts.get('attempt-1')?.runner).toMatchObject({ kind: 'agy', agent: null, variant: null });
  });

  it('DispatchAttemptUseCase dispatches an agy-manifest fix attempt on opencode runner via seatOverride.seatTool without inheriting manifest agent or variant', async () => {
    const setup = dispatchSetup({
      reservationSeatTool: 'opencode',
      assignment: { model: AGY_MODEL, seatTool: 'agy', agent: 'manifest-agent', variant: 'default' },
    });
    const result = await setup.dispatch(override({ model: OPEN_MODEL, seatTool: 'opencode' }));
    expect(result.outcome).toBe('started');
    expect(setup.argvs).toHaveLength(0);
    expect(setup.starts).toHaveLength(1);
    expect(setup.starts[0]).toMatchObject({ model: OPEN_MODEL });
    expect(setup.starts[0]?.agent).toBeUndefined();
    expect(setup.starts[0]?.variant).toBeUndefined();
    expect(setup.attempts.get('attempt-1')?.runner).toMatchObject({ agent: null, variant: null });

    const named = dispatchSetup({
      reservationSeatTool: 'opencode',
      assignment: { model: AGY_MODEL, seatTool: 'agy', agent: 'manifest-agent' },
    });
    await named.dispatch(override({ model: OPEN_MODEL, seatTool: 'opencode', agent: 'build', variant: 'high' }));
    expect(named.starts[0]).toMatchObject({ agent: 'build', variant: 'high' });
  });

  it('DispatchAttemptUseCase refuses invalid seatTool, agy agent or variant, and reservation seatTool mismatch before any journal write', async () => {
    const opencodeBrief = { model: OPEN_MODEL, seatTool: 'opencode' };
    const mismatch = 'Seat override tool does not match the reservation seat tool';
    const cases: readonly [Setup['reservationSeatTool'], Record<string, unknown>, string, RunnerSelectorPort?][] = [
      ['agy', { seatTool: 'bash' }, 'Seat override declares an unknown seat tool'],
      ['agy', { seatTool: 'agy', agent: 'lane' }, 'agy seat override must not specify an agent'],
      ['agy', { seatTool: 'agy', variant: 'high' }, 'agy seat override must not specify a variant'],
      ['opencode', { seatTool: 'agy' }, mismatch],
      ['agy', { seatTool: 'opencode' }, mismatch],
      [null, { seatTool: 'agy' }, mismatch],
      // The mismatch answers before the selector is asked.
      ['opencode', { seatTool: 'agy' }, mismatch, { selectRunner: () => ({ ok: false, reason: 'runner-not-available' }) }],
      ['agy', {}, 'Frozen brief seat tool does not match the reservation seat tool'],
      ['agy', { seatTool: 'agy' }, 'runner-not-available', { selectRunner: () => ({ ok: false, reason: 'runner-not-available' }) }],
    ];
    for (const [reservationSeatTool, fields, reason, runnerSelector] of cases) {
      const setup = dispatchSetup({
        reservationSeatTool,
        assignment: opencodeBrief,
        ...(runnerSelector ? { runnerSelector } : {}),
      });
      expect(await setup.dispatch(override({ model: AGY_MODEL, ...fields }))).toEqual({ outcome: 'refused', reason });
      expect(setup.entries).toHaveLength(0);
      expect(setup.attempts.size).toBe(0);
      expect(setup.argvs).toHaveLength(0);
      expect(setup.starts).toHaveLength(0);
    }
    // `default` names no variant, which agy accepts.
    const plain = dispatchSetup({ reservationSeatTool: 'agy', assignment: opencodeBrief });
    expect((await plain.dispatch(override({ model: AGY_MODEL, seatTool: 'agy', variant: 'default' }))).outcome).toBe('started');
    expect(plain.attempts.get('attempt-1')?.runner?.variant).toBeNull();
  });

  it('a stored override that lost its seatTool leaves the reservation to decide, and a brief on another tool is refused', async () => {
    const assignment = { model: OPEN_MODEL, seatTool: 'opencode' };
    // The record as an earlier build rewrites it: the override is kept, its seatTool is not.
    const rewritten = {
      id: 'attempt-1', workOrderId: 'wo-1', kind: 'initial', state: 'intent-recorded', revision: 1,
      reviewerSeat: null, seatOverride: override({ model: AGY_MODEL }),
    } as unknown as AttemptRecord;

    const resumed = dispatchSetup({ reservationSeatTool: 'agy', assignment });
    resumed.attempts.set('attempt-1', rewritten);
    expect(await resumed.dispatch()).toEqual({
      outcome: 'refused',
      reason: 'Frozen brief seat tool does not match the reservation seat tool',
    });
    expect(resumed.entries).toHaveLength(0);
    expect(resumed.argvs).toHaveLength(0);
    expect(resumed.starts).toHaveLength(0);
    expect(resumed.attempts.get('attempt-1')).toBe(rewritten);

    // The conductor builds the override again from the stored seat selection, so the fix round runs that seat's tool.
    const again = dispatchSetup({ reservationSeatTool: 'agy', assignment });
    again.attempts.set('attempt-1', rewritten);
    const seatOverride = await conductedOverride({ tool: 'agy' }, assignment);
    expect((await again.dispatch(seatOverride)).outcome).toBe('started');
    expect(again.argvs).toHaveLength(1);
    expect(again.starts).toHaveLength(0);
  });

  it('a stored opencode selection with an absent or blank tool overrides an agy brief and runs on opencode', async () => {
    const assignment = { model: AGY_MODEL, seatTool: 'agy' };
    for (const tool of [null, '', '  ']) {
      const selection = { seatId: 'fx1', role: 'first-pass', seatIndex: 0, model: OPEN_MODEL, tool, agent: null, variant: null };
      // A pivot attempt dispatches its stored selection with no seat-plan check in between.
      const seatOverride = await conductedOverride({ tool: 'opencode' }, assignment, { kind: 'initial', seatSelection: selection });
      expect(seatOverride).toMatchObject({ model: OPEN_MODEL, seatTool: 'opencode' });
      // Admission reads an absent or blank tool as opencode, so the reservation is taken for it.
      const setup = dispatchSetup({ reservationSeatTool: 'opencode', assignment });
      expect((await setup.dispatch(seatOverride)).outcome).toBe('started');
      expect(setup.starts).toHaveLength(1);
      expect(setup.argvs).toHaveLength(0);
    }
  });

  it('a fix seat with an absent or blank tool is refused by the seat plan before any override is built', () => {
    for (const tool of [undefined, '', '  ']) {
      expect(answerFor({ tool: tool as string }, { seatTool: 'agy' })).toEqual({ kind: 'refused', detail: 'seat-not-in-plan' });
    }
  });

  it('DispatchAttemptUseCase checks allowedSeats with effective seatTool and no variant for agy', async () => {
    const assignment = { model: OPEN_MODEL, seatTool: 'opencode', variant: 'high' };
    const seatOf = (tool: string): AllowedSeatCatalogueSeat => ({ id: `${tool}-paid`, tool, model: AGY_MODEL, costClass: 'paid' });
    const agy = override({ model: AGY_MODEL, seatTool: 'agy' });

    const allowed = dispatchSetup({ reservationSeatTool: 'agy', assignment, allowedSeats: [seatOf('agy')] });
    expect((await allowed.dispatch(agy)).outcome).toBe('started');

    const refused = dispatchSetup({ reservationSeatTool: 'agy', assignment, allowedSeats: [seatOf('opencode')] });
    expect((await refused.dispatch(agy)).outcome).toBe('refused');
    expect(refused.entries.map((entry) => entry.status)).toEqual(['refused']);
    expect(refused.entries[0]?.detail).toContain('tool agy');
    expect(refused.entries[0]?.detail).toContain('variant none');
    expect(refused.attempts.size).toBe(0);
    expect(refused.argvs).toHaveLength(0);
  });
});

describe('fix round dispatch and first-pass pivot', () => {
  it('fix-round performDispatch emits seatOverride with seatTool for cross-tool fix while round-0 pivot still refuses seat-tool-differs', async () => {
    expect(await conductedOverride({ tool: 'agy' }, { seatTool: 'opencode' })).toMatchObject({ seatTool: 'agy' });

    const source = {
      ...fixAttempt({ tool: 'opencode' }),
      kind: 'initial',
      priorAttemptId: null,
      state: 'cancelled',
      seatPlan: {
        version: 1,
        'first-pass': [{ id: 'fp1', model: AGY_MODEL, tool: 'agy' }],
        fix: [{ id: 'fx1', model: OPEN_MODEL, tool: 'opencode' }],
        review: [{ id: 'rev1', model: 'review-model-1', tool: 'opencode' }],
      },
      seatSelection: { seatId: 'fp0', role: 'first-pass', seatIndex: 0, model: OPEN_MODEL, tool: 'opencode', agent: null, variant: null },
    } as unknown as AttemptRecord;
    const decision = {
      kind: 'act', step: 'prepare', key: `${RUN_ID}/r0/prepare/0/a2`, round: 0, seatIndex: 0, head12: null, retry: null,
    } as Extract<LaneRunDecision, { kind: 'act' }>;
    const ctx = stepContext({
      attemptRepo: { saveAttempt: async () => { throw new Error('no attempt may be saved'); } },
    });
    const result = await performPrepare(ctx, { ...runRecord, round: 0 }, stepFacts('ready', source), decision, stepRequest);
    expect(result).toMatchObject({ outcome: 'acted', result: 'refused', reasonCode: 'seat-tool-differs' });
  });
});
