import { describe, expect, it, vi } from 'vitest';

import {
  ConductorOrchestratorActionAdapter,
  type ConductorOrchestratorActionAdapterDependencies,
} from './ConductorOrchestratorActionAdapter.adapter.js';
import type { CloseWorkOrderResult } from '../../application/ports/in/CloseWorkOrderPort.in-port.js';
import type { RequestLaneRunStopResult } from '../../application/ports/in/RequestLaneRunStopPort.in-port.js';
import type { RequestResumeResult } from '../../application/ports/in/ResumeLaneRunPort.in-port.js';
import type { StartLaneRunRequest, StartLaneRunResult } from '../../application/ports/in/StartLaneRunPort.in-port.js';
import type { OrchestratorTickActionRecord } from '../../application/ports/out/OrchestratorTickJournalPort.out-port.js';
import { laneRunParkLabelKey, laneRunResumeKey } from '../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { LaneRunRecord, LaneRunParkReason } from '../../domain/lane-run-records.js';
import type { OrchestratorProposal } from '../../domain/orchestrator-proposal.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';

const TICK_ID = 'tick-01MA5P0Y2ESBX4J0ZJJJRE8HS0';
const TICK_ID_2 = 'tick-01MA5P0Y2ESBX4J0ZJJJRE8HS1';
const RUN_ID = 'run-01MA5P0Y2ESBX4J0ZJJJRE8HS0';
const RUN_RESUME_ID = 'run-01MA5P0Y2ESBX4J0ZJJJRE8HS1';
const RUN_DISPATCH_ID = 'run-01MA5P0Y2ESBX4J0ZJJJRE8HS2';
const WORK_ORDER_ID = 'wo-fleet-v2-example';
const OTHER_WORK_ORDER_ID = 'wo-fleet-v2-other';
const ENTRY_ID = '01JB0000000000000000000001';
const ENTRY_ID_2 = '01JB0000000000000000000002';
const NOW = '2026-12-18T12:00:00.000Z';

const STOP: OrchestratorProposal = { kind: 'stop', runId: RUN_ID, reason: 'stuck' };
const RESUME: OrchestratorProposal = { kind: 'resume', runId: RUN_RESUME_ID, reason: 'retry' };
const CLOSE: OrchestratorProposal = { kind: 'close', workOrderId: WORK_ORDER_ID, as: 'stopped', reason: 'done' };
const DISPATCH: OrchestratorProposal = { kind: 'dispatch', lane: 'lane-alpha', reason: 'start work' };
const ACK: OrchestratorProposal = { kind: 'ackFinding', id: 'finding-1', reason: 'seen' };
const ESCALATE: OrchestratorProposal = { kind: 'escalateToOwner', text: 'need decision', reason: 'owner' };

const START_REQUEST = {
  runId: RUN_DISPATCH_ID,
  nowIso: NOW,
} as StartLaneRunRequest;

type DependencyOverrides = Pick<
  ConductorOrchestratorActionAdapterDependencies,
  'requestLaneRunStop' | 'requestResume' | 'closeWorkOrder' | 'startLaneRun' | 'nowIso' | 'newUlid'
>;

interface HarnessConfig {
  readonly records?: readonly OrchestratorTickActionRecord[];
  readonly runs?: readonly LaneRunRecord[];
  readonly journals?: Readonly<Record<string, readonly LaneRunJournalEntryRecord[]>>;
  readonly listMode?: 'ok' | 'throw' | 'non-array';
  readonly appendPlan?: readonly ('ok' | 'false' | 'throw')[];
  readonly requestLaneRunStop?: DependencyOverrides['requestLaneRunStop'];
  readonly requestResume?: DependencyOverrides['requestResume'];
  readonly closeWorkOrder?: DependencyOverrides['closeWorkOrder'];
  readonly startLaneRun?: DependencyOverrides['startLaneRun'];
  readonly resolveBriefRequest?: ConductorOrchestratorActionAdapterDependencies['resolveBriefRequest'] | null;
  readonly raiseAttention?: ConductorOrchestratorActionAdapterDependencies['raiseAttention'] | null;
  readonly nowIso?: DependencyOverrides['nowIso'];
  readonly newUlid?: DependencyOverrides['newUlid'];
}

function conductEntry(runId: string, state: LaneRunStateValue): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: ENTRY_ID,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state,
  };
}

function parkLabelEntry(runId: string, labelId: string, label: string): LaneRunJournalEntryRecord {
  const built = laneRunParkLabelKey(runId, labelId);
  if (!built.ok) {
    throw new Error(built.error);
  }
  return {
    version: 1,
    entryId: labelId,
    kind: 'result',
    key: built.key,
    runId,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: 'completed',
    reasonCode: 'park-labelled',
    detail: label,
    grantId: null,
    state: null,
  };
}

function resumeIntentEntry(runId: string, parkOrdinal: number): LaneRunJournalEntryRecord {
  const built = laneRunResumeKey(runId, parkOrdinal, 'orchestrator');
  if (!built.ok) {
    throw new Error(built.error);
  }
  return {
    version: 1,
    entryId: ENTRY_ID_2,
    kind: 'intent',
    key: built.key,
    runId,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: 1,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: RUN_ID,
    workOrderId: WORK_ORDER_ID,
    tier: 1,
    seatPlanRef: 'seat-plan-ref',
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 1,
    lease: null,
    revision: 3,
    runPolicyRevision: 'policy-1',
    ...overrides,
  };
}

function parkedRecord(
  reason: LaneRunParkReason,
  overrides: Partial<LaneRunRecord> = {},
): LaneRunRecord {
  return runRecord({
    parked: { reason, qualifier: null, parkedFrom: 'running', questionId: null },
    ...overrides,
  });
}

function actionRecord(
  overrides: Partial<OrchestratorTickActionRecord> = {},
): OrchestratorTickActionRecord {
  return {
    index: 0,
    kind: 'stop',
    ref: RUN_ID,
    result: 'applied',
    entryId: ENTRY_ID,
    ...overrides,
  };
}

function harness(config: HarnessConfig = {}) {
  const records = [...(config.records ?? [])];
  const recordsByTick = new Map<string, OrchestratorTickActionRecord[]>([[TICK_ID, records]]);
  const runs = new Map((config.runs ?? []).map((record) => [record.runId, record]));
  const journal = new Map<string, LaneRunJournalEntryRecord[]>(
    Object.entries(config.journals ?? {}).map(([runId, entries]) => [runId, [...entries]]),
  );
  let appendCalls = 0;

  const list = vi.fn(async (tickId: string) => {
    if (config.listMode === 'throw') {
      throw new Error('record store unavailable');
    }
    if (config.listMode === 'non-array') {
      return null as unknown as readonly OrchestratorTickActionRecord[];
    }
    const target = recordsByTick.get(tickId);
    return target === undefined ? [] : [...target];
  });

  const append = vi.fn(async (tickId: string, record: OrchestratorTickActionRecord) => {
    appendCalls += 1;
    const behavior = config.appendPlan?.[appendCalls - 1] ?? 'ok';
    if (behavior === 'throw') {
      throw new Error('record store unavailable');
    }
    if (behavior === 'false') {
      return false;
    }
    const target = recordsByTick.get(tickId);
    if (target === undefined) {
      recordsByTick.set(tickId, [record]);
    } else {
      target.push(record);
    }
    return true;
  });

  const defaultStop = async (request: Parameters<DependencyOverrides['requestLaneRunStop']>[0]): Promise<RequestLaneRunStopResult> => ({
    outcome: 'stop-recorded',
    runId: request.runId,
    mode: request.mode,
    key: `${request.runId}/stop@${request.via}`,
  });
  const defaultResume = async (request: Parameters<DependencyOverrides['requestResume']>[0]): Promise<RequestResumeResult> => {
    const record = runs.get(request.runId);
    const parkOrdinal = record?.parkCount ?? 1;
    const built = laneRunResumeKey(request.runId, parkOrdinal, request.via);
    if (built.ok) {
      const entries = journal.get(request.runId) ?? [];
      entries.push(resumeIntentEntry(request.runId, parkOrdinal));
      journal.set(request.runId, entries);
    }
    return {
      outcome: 'resume-recorded',
      runId: request.runId,
      to: 'running',
      key: built.ok ? built.key : 'unused',
    };
  };
  const defaultClose = async (request: Parameters<DependencyOverrides['closeWorkOrder']>[0]): Promise<CloseWorkOrderResult> => ({
    outcome: 'closed',
    workOrderId: request.workOrderId,
    state: request.state,
    revision: 2,
  });
  const defaultStart = async (request: Parameters<DependencyOverrides['startLaneRun']>[0]): Promise<StartLaneRunResult> => ({
    outcome: 'started',
    runId: request.runId,
    attemptId: 'attempt-1',
    hostName: 'host-a',
    worktreePath: '/tmp/worktree',
  });

  const requestLaneRunStop = vi.fn(config.requestLaneRunStop ?? defaultStop);
  const requestResume = vi.fn(config.requestResume ?? defaultResume);
  const closeWorkOrder = vi.fn(config.closeWorkOrder ?? defaultClose);
  const startLaneRun = vi.fn(config.startLaneRun ?? defaultStart);
  const resolveBriefRequest = config.resolveBriefRequest === null
    ? undefined
    : vi.fn(config.resolveBriefRequest ?? (async () => START_REQUEST));
  const raiseAttention = config.raiseAttention === null
    ? undefined
    : vi.fn(config.raiseAttention ?? (async () => ({ outcome: 'recorded' })));
  const nowIso = vi.fn(config.nowIso ?? (() => NOW));
  const newUlid = vi.fn(config.newUlid ?? (() => ENTRY_ID));

  const dependencies: ConductorOrchestratorActionAdapterDependencies = {
    actionRecords: { list, append },
    runRepo: {
      get: vi.fn(async (runId: string) => runs.get(runId) ?? null),
    },
    runJournal: {
      listForRun: vi.fn(async (runId: string) => journal.get(runId) ?? []),
    },
    requestLaneRunStop,
    requestResume,
    closeWorkOrder,
    startLaneRun,
    ...(resolveBriefRequest === undefined ? {} : { resolveBriefRequest }),
    ...(raiseAttention === undefined ? {} : { raiseAttention }),
    nowIso,
    newUlid,
  };

  const adapter = new ConductorOrchestratorActionAdapter(dependencies);

  return {
    adapter,
    dependencies,
    records,
    runs,
    journal,
    list,
    append,
    requestLaneRunStop,
    requestResume,
    closeWorkOrder,
    startLaneRun,
    resolveBriefRequest,
    raiseAttention,
    nowIso,
    newUlid,
  };
}

describe('ConductorOrchestratorActionAdapter', () => {
  it('maps each accepted proposal kind to its use case', async () => {
    const stop = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
    });
    expect(await stop.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('applied');
    expect(stop.requestLaneRunStop).toHaveBeenCalledTimes(1);

    const resume = harness({
      runs: [parkedRecord('ambiguous', { runId: RUN_RESUME_ID })],
      journals: { [RUN_RESUME_ID]: [conductEntry(RUN_RESUME_ID, 'parked')] },
    });
    expect(await resume.adapter.apply({ tickId: TICK_ID, index: 0, proposal: RESUME })).toBe('applied');
    expect(resume.requestResume).toHaveBeenCalledTimes(1);

    const close = harness({
      records: [actionRecord({ kind: 'stop', ref: RUN_ID, result: 'applied' })],
      runs: [runRecord()],
    });
    expect(await close.adapter.apply({ tickId: TICK_ID, index: 1, proposal: CLOSE })).toBe('applied');
    expect(close.closeWorkOrder).toHaveBeenCalledTimes(1);

    const dispatch = harness();
    expect(await dispatch.adapter.apply({ tickId: TICK_ID, index: 0, proposal: DISPATCH })).toBe('applied');
    expect(dispatch.startLaneRun).toHaveBeenCalledTimes(1);

    const ack = harness();
    expect(await ack.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ACK })).toBe('applied');
    expect(ack.requestLaneRunStop).not.toHaveBeenCalled();
    expect(ack.requestResume).not.toHaveBeenCalled();
    expect(ack.closeWorkOrder).not.toHaveBeenCalled();
    expect(ack.startLaneRun).not.toHaveBeenCalled();
    expect(ack.records.at(-1)).toEqual({
      index: 0,
      kind: 'ackFinding',
      ref: 'finding-1',
      result: 'applied',
      entryId: null,
    });

    const escalate = harness();
    expect(await escalate.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE })).toBe('applied');
    expect(escalate.raiseAttention).toHaveBeenCalledTimes(1);
  });

  it('passes via orchestrator and a fresh entry id and records it', async () => {
    const stop = harness({
      runs: [runRecord({ revision: 4 })],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
    });
    expect(await stop.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('applied');
    expect(stop.newUlid).toHaveBeenCalled();
    expect(stop.nowIso).toHaveBeenCalled();
    expect(stop.requestLaneRunStop).toHaveBeenCalledWith({
      runId: RUN_ID,
      mode: 'graceful',
      via: 'orchestrator',
      expectedRevision: 4,
      entryId: ENTRY_ID,
      nowIso: NOW,
    });
    expect(stop.records).toEqual([
      { index: 0, kind: 'stop', ref: RUN_ID, result: 'queued', entryId: ENTRY_ID },
      { index: 0, kind: 'stop', ref: RUN_ID, result: 'applied', entryId: ENTRY_ID },
    ]);

    const resume = harness({
      runs: [parkedRecord('ambiguous', { runId: RUN_RESUME_ID, revision: 7 })],
      journals: { [RUN_RESUME_ID]: [conductEntry(RUN_RESUME_ID, 'parked')] },
    });
    expect(await resume.adapter.apply({ tickId: TICK_ID, index: 0, proposal: RESUME })).toBe('applied');
    expect(resume.newUlid).toHaveBeenCalled();
    expect(resume.requestResume).toHaveBeenCalledWith({
      runId: RUN_RESUME_ID,
      via: 'orchestrator',
      expectedRevision: 7,
      entryId: ENTRY_ID,
      nowIso: NOW,
    });
    expect(resume.records).toEqual([
      { index: 0, kind: 'resume', ref: RUN_RESUME_ID, result: 'queued', entryId: ENTRY_ID },
      { index: 0, kind: 'resume', ref: RUN_RESUME_ID, result: 'applied', entryId: ENTRY_ID },
    ]);
  });

  it('refuses a resume of a capped or uncountable park', async () => {
    const capped = harness({
      runs: [parkedRecord('review-seat-unavailable', { runId: RUN_RESUME_ID })],
      journals: {
        [RUN_RESUME_ID]: [
          conductEntry(RUN_RESUME_ID, 'parked'),
          parkLabelEntry(RUN_RESUME_ID, ENTRY_ID, 'seat-park-cap-review'),
        ],
      },
    });
    expect(await capped.adapter.apply({ tickId: TICK_ID, index: 0, proposal: RESUME })).toBe('refused');
    expect(capped.requestResume).not.toHaveBeenCalled();
    expect(capped.records).toEqual([
      { index: 0, kind: 'resume', ref: RUN_RESUME_ID, result: 'refused', entryId: null },
    ]);

    const uncountable = harness({
      runs: [parkedRecord('second-review-unavailable', { runId: RUN_RESUME_ID })],
      journals: { [RUN_RESUME_ID]: [conductEntry(RUN_RESUME_ID, 'parked')] },
    });
    expect(await uncountable.adapter.apply({ tickId: TICK_ID, index: 0, proposal: RESUME })).toBe('refused');
    expect(uncountable.requestResume).not.toHaveBeenCalled();
    expect(uncountable.records).toEqual([
      { index: 0, kind: 'resume', ref: RUN_RESUME_ID, result: 'refused', entryId: null },
    ]);
  });

  it('allows one orchestrator resume per run and park', async () => {
    const duplicate = harness({
      runs: [parkedRecord('ambiguous', { runId: RUN_RESUME_ID, parkCount: 1 })],
      journals: { [RUN_RESUME_ID]: [conductEntry(RUN_RESUME_ID, 'parked')] },
      requestResume: async (request) => ({
        outcome: 'already-requested',
        runId: request.runId,
        key: `${request.runId}/resume@1@${request.via}`,
      }),
    });
    expect(await duplicate.adapter.apply({ tickId: TICK_ID, index: 0, proposal: RESUME })).toBe('refused');
    expect(duplicate.records).toEqual([
      { index: 0, kind: 'resume', ref: RUN_RESUME_ID, result: 'queued', entryId: ENTRY_ID },
      { index: 0, kind: 'resume', ref: RUN_RESUME_ID, result: 'refused', entryId: ENTRY_ID },
    ]);

    const h = harness({
      runs: [parkedRecord('ambiguous', { runId: RUN_RESUME_ID, parkCount: 1 })],
      journals: { [RUN_RESUME_ID]: [conductEntry(RUN_RESUME_ID, 'parked')] },
    });
    expect(await h.adapter.apply({ tickId: TICK_ID, index: 0, proposal: RESUME })).toBe('applied');
    expect(h.requestResume).toHaveBeenCalledTimes(1);

    expect(await h.adapter.apply({ tickId: TICK_ID, index: 1, proposal: RESUME })).toBe('refused');
    expect(h.requestResume).toHaveBeenCalledTimes(1);
    expect(h.records.at(-1)).toEqual({
      index: 1,
      kind: 'resume',
      ref: RUN_RESUME_ID,
      result: 'refused',
      entryId: null,
    });

    h.runs.set(RUN_RESUME_ID, parkedRecord('ambiguous', { runId: RUN_RESUME_ID, parkCount: 2 }));
    expect(await h.adapter.apply({ tickId: TICK_ID_2, index: 0, proposal: RESUME })).toBe('applied');
    expect(h.requestResume).toHaveBeenCalledTimes(2);
  });

  it('applies the same tick and index once', async () => {
    const h = harness();
    expect(await h.adapter.apply({ tickId: TICK_ID, index: 3, proposal: ACK })).toBe('applied');
    expect(h.records).toHaveLength(2);

    expect(await h.adapter.apply({ tickId: TICK_ID, index: 3, proposal: ACK })).toBe('already-applied');
    expect(h.records).toHaveLength(2);
    expect(h.append).toHaveBeenCalledTimes(2);
  });

  it('applies nothing when the action record cannot be read or written', async () => {
    const unreadable = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
      listMode: 'throw',
    });
    expect(await unreadable.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(unreadable.requestLaneRunStop).not.toHaveBeenCalled();
    expect(unreadable.append).not.toHaveBeenCalled();

    const nonArray = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
      listMode: 'non-array',
    });
    expect(await nonArray.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(nonArray.requestLaneRunStop).not.toHaveBeenCalled();
    expect(nonArray.append).not.toHaveBeenCalled();

    const unwritten = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
      appendPlan: ['false'],
    });
    expect(await unwritten.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(unwritten.requestLaneRunStop).not.toHaveBeenCalled();
    expect(unwritten.records).toHaveLength(0);

    const throwing = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
      appendPlan: ['throw'],
    });
    expect(await throwing.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(throwing.requestLaneRunStop).not.toHaveBeenCalled();
    expect(throwing.records).toHaveLength(0);

    const malformed = harness({
      records: [actionRecord({ index: '0' as unknown as number })],
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
    });
    expect(await malformed.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(malformed.requestLaneRunStop).not.toHaveBeenCalled();
    expect(malformed.append).not.toHaveBeenCalled();
  });

  it('answers failed when an escalation response is not recognized', async () => {
    for (const answer of [undefined, null, { outcome: 'not-found' }, { outcome: 'unknown' }, 'recorded']) {
      const h = harness({ raiseAttention: async () => answer });
      expect(await h.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE })).toBe('failed');
      expect(h.records.map((record) => record.result)).toEqual(['queued', 'failed']);
    }
  });

  it('answers applied for every answer that says the attention item is on record', async () => {
    for (const outcome of ['recorded', 'raised', 'refreshed', 'reopened']) {
      const h = harness({ raiseAttention: async () => ({ outcome }) });
      expect(await h.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE })).toBe('applied');
      expect(h.records.map((record) => record.result)).toEqual(['queued', 'applied']);
    }
  });

  it('serializes concurrent actions on the same tick and index', async () => {
    const h = harness();
    const [first, second] = await Promise.all([
      h.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE }),
      h.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE }),
    ]);
    expect(first).toBe('applied');
    expect(second).toBe('already-applied');
    expect(h.raiseAttention).toHaveBeenCalledTimes(1);
    expect(h.records.filter((record) => record.result === 'applied')).toHaveLength(1);
  });

  it('serializes concurrent actions on the same tick and index across adapter instances', async () => {
    const h = harness();
    const other = new ConductorOrchestratorActionAdapter(h.dependencies);
    const [first, second] = await Promise.all([
      h.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE }),
      other.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE }),
    ]);
    expect(first).toBe('applied');
    expect(second).toBe('already-applied');
    expect(h.raiseAttention).toHaveBeenCalledTimes(1);
    expect(h.records.filter((record) => record.result === 'applied')).toHaveLength(1);
  });

  it('answers failed when the final record cannot be written', async () => {
    const rejected = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
      appendPlan: ['ok', 'false'],
    });
    expect(await rejected.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(rejected.requestLaneRunStop).toHaveBeenCalledTimes(1);
    expect(rejected.records).toEqual([
      { index: 0, kind: 'stop', ref: RUN_ID, result: 'queued', entryId: ENTRY_ID },
    ]);

    const thrown = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
      appendPlan: ['ok', 'throw'],
    });
    expect(await thrown.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(thrown.requestLaneRunStop).toHaveBeenCalledTimes(1);
    expect(thrown.records).toEqual([
      { index: 0, kind: 'stop', ref: RUN_ID, result: 'queued', entryId: ENTRY_ID },
    ]);
  });

  it('does not repeat an action whose earlier outcome is unknown', async () => {
    const h = harness({
      records: [actionRecord({ result: 'queued' })],
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
    });
    expect(await h.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(h.requestLaneRunStop).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
    expect(h.records).toEqual([actionRecord({ result: 'queued' })]);
  });

  it('answers failed when a use case throws or does not finish', async () => {
    const thrown = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
      requestLaneRunStop: async () => {
        throw new Error('store failed');
      },
    });
    expect(await thrown.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('failed');
    expect(thrown.records.map((record) => record.result)).toEqual(['queued', 'failed']);

    const incomplete = harness({
      startLaneRun: async (request) => ({
        outcome: 'incomplete',
        runId: request.runId,
        attemptId: 'attempt-1',
        step: 'worktree',
        reason: 'not-finished',
      }),
    });
    expect(await incomplete.adapter.apply({ tickId: TICK_ID, index: 0, proposal: DISPATCH })).toBe('failed');
    expect(incomplete.records.map((record) => record.result)).toEqual(['queued', 'failed']);
    expect(incomplete.records.at(-1)).toEqual({
      index: 0,
      kind: 'dispatch',
      ref: RUN_DISPATCH_ID,
      result: 'failed',
      entryId: null,
    });
  });

  it('refuses an action when the run changed state', async () => {
    const stop = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'parked')] },
    });
    expect(await stop.adapter.apply({ tickId: TICK_ID, index: 0, proposal: STOP })).toBe('refused');
    expect(stop.requestLaneRunStop).not.toHaveBeenCalled();
    expect(stop.records).toEqual([
      { index: 0, kind: 'stop', ref: RUN_ID, result: 'refused', entryId: null },
    ]);

    const resume = harness({
      runs: [parkedRecord('ambiguous', { runId: RUN_RESUME_ID })],
      journals: { [RUN_RESUME_ID]: [conductEntry(RUN_RESUME_ID, 'running')] },
    });
    expect(await resume.adapter.apply({ tickId: TICK_ID, index: 0, proposal: RESUME })).toBe('refused');
    expect(resume.requestResume).not.toHaveBeenCalled();
    expect(resume.records).toEqual([
      { index: 0, kind: 'resume', ref: RUN_RESUME_ID, result: 'refused', entryId: null },
    ]);
  });

  it('refuses a close when the stop before it did not apply', async () => {
    const h = harness({
      records: [actionRecord({ kind: 'stop', ref: RUN_ID, result: 'refused' })],
      runs: [runRecord({ workOrderId: WORK_ORDER_ID })],
    });
    expect(await h.adapter.apply({ tickId: TICK_ID, index: 1, proposal: CLOSE })).toBe('refused');
    expect(h.closeWorkOrder).not.toHaveBeenCalled();
    expect(h.records.at(-1)).toEqual({
      index: 1,
      kind: 'close',
      ref: WORK_ORDER_ID,
      result: 'refused',
      entryId: null,
    });

    const otherWorkOrder = harness({
      records: [actionRecord({ kind: 'stop', ref: RUN_ID, result: 'applied' })],
      runs: [runRecord({ workOrderId: OTHER_WORK_ORDER_ID })],
    });
    expect(await otherWorkOrder.adapter.apply({ tickId: TICK_ID, index: 1, proposal: CLOSE })).toBe('refused');
    expect(otherWorkOrder.closeWorkOrder).not.toHaveBeenCalled();
  });

  it('reports a missing resolver as not-wired', async () => {
    const missingResolver = harness({ resolveBriefRequest: null });
    expect(await missingResolver.adapter.apply({ tickId: TICK_ID, index: 0, proposal: DISPATCH })).toBe('not-wired');
    expect(missingResolver.startLaneRun).not.toHaveBeenCalled();
    expect(missingResolver.records).toEqual([
      { index: 0, kind: 'dispatch', ref: 'lane-alpha', result: 'not-wired', entryId: null },
    ]);

    const noAnswer = harness({ resolveBriefRequest: async () => null });
    expect(await noAnswer.adapter.apply({ tickId: TICK_ID, index: 0, proposal: DISPATCH })).toBe('not-wired');
    expect(noAnswer.startLaneRun).not.toHaveBeenCalled();
    expect(noAnswer.records).toEqual([
      { index: 0, kind: 'dispatch', ref: 'lane-alpha', result: 'not-wired', entryId: null },
    ]);

    const missingAttention = harness({ raiseAttention: null });
    expect(await missingAttention.adapter.apply({ tickId: TICK_ID, index: 0, proposal: ESCALATE })).toBe('not-wired');
    expect(missingAttention.records).toEqual([
      { index: 0, kind: 'escalateToOwner', ref: 'owner', result: 'not-wired', entryId: null },
    ]);
  });

  it('has no mapping for merge, attest or force stop', async () => {
    const h = harness({
      runs: [runRecord()],
      journals: { [RUN_ID]: [conductEntry(RUN_ID, 'running')] },
    });
    const unsupported = [
      { kind: 'merge', workOrderId: WORK_ORDER_ID, reason: 'merge' },
      { kind: 'attest', runId: RUN_ID, reason: 'attest' },
      { kind: 'stop', runId: RUN_ID, reason: 'force', mode: 'force' },
      { kind: 'forceStop', runId: RUN_ID, reason: 'force' },
      { kind: 'configuration', key: 'slowSuites', value: 'ci' },
    ] as unknown as OrchestratorProposal[];

    for (const proposal of unsupported) {
      expect(await h.adapter.apply({ tickId: TICK_ID, index: 0, proposal })).toBe('refused');
    }
    expect(h.list).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
    expect(h.requestLaneRunStop).not.toHaveBeenCalled();
    expect(h.records).toHaveLength(0);
  });
});
