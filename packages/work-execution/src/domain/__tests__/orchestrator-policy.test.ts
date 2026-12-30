import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { snapshotPlainData } from '@fleet/shared';

import type { OrchestratorProposal } from '../orchestrator-proposal.js';
import {
  ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES,
  ORCHESTRATOR_SNAPSHOT_FINDINGS_RENDER_MAX,
  ORCHESTRATOR_SNAPSHOT_MINUTES_MAX,
  ORCHESTRATOR_STOPPABLE_STATES,
  buildOrchestratorSnapshot,
} from '../orchestrator-snapshot.js';
import { LANE_RUN_STATES } from '../value-objects/LaneRunState.vo.js';
import type {
  OrchestratorSnapshot,
  OrchestratorSnapshotFinding,
  OrchestratorSnapshotRun,
  OrchestratorSnapshotUnit,
} from '../orchestrator-snapshot.js';
import {
  DEFAULT_ORCHESTRATOR_TICK_CAPS,
  ORCHESTRATOR_ACTION_FACTS,
  evaluateProposals,
  type OrchestratorFact,
  type OrchestratorPolicyActionKind,
  type OrchestratorPolicyInput,
  type OrchestratorPolicyResult,
  type OrchestratorTickCaps,
  type OrchestratorTickMode,
  type OrchestratorVerdict,
} from '../orchestrator-policy.js';

vi.mock('@fleet/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/shared')>();
  return {
    ...actual,
    snapshotPlainData: vi.fn(actual.snapshotPlainData),
  };
});

const RUN_ID = `run-${'A'.repeat(26)}`;
const SECOND_RUN_ID = `run-${'B'.repeat(26)}`;
const PARKED_RUN_ID = `run-${'C'.repeat(26)}`;
const TERMINAL_RUN_ID = `run-${'D'.repeat(26)}`;
const WORK_ORDER_ID = 'wo-fleet-v2-lane-c-cb10-n26a';
const VIA_WORK_ORDER_ID = 'wo-fleet-v2-ot-act-via-cb10-n26a';
const INVALID_MODE = 'live' as unknown as OrchestratorTickMode;

function snapshot(overrides: Partial<OrchestratorSnapshot> = {}): OrchestratorSnapshot {
  return {
    schema: 1,
    takenAt: '2026-12-18T12:00:00.000Z',
    halt: 'clear',
    runs: [],
    crashedStarts: 0,
    openPrs: [],
    units: [],
    findings: [],
    sourcesUnavailable: [],
    ops: readyOps(),
    truncated: false,
    dropped: 0,
    ...overrides,
  };
}

function run(overrides: Partial<OrchestratorSnapshotRun> = {}): OrchestratorSnapshotRun {
  return {
    runId: RUN_ID,
    workOrderId: WORK_ORDER_ID,
    state: 'running',
    round: 0,
    parkReason: null,
    ownerHold: false,
    prNumber: null,
    minutesInState: 100,
    minutesSinceActivity: 20,
    stageLimitMinutes: 60,
    pendingIntent: 'none',
    stopMode: 'none',
    ...overrides,
  };
}

function unit(overrides: Partial<OrchestratorSnapshotUnit> = {}): OrchestratorSnapshotUnit {
  return {
    lane: 'lane-a',
    ready: true,
    hold: false,
    tier2: false,
    fableReviewedBrief: false,
    ...overrides,
  };
}

function finding(overrides: Partial<OrchestratorSnapshotFinding> = {}): OrchestratorSnapshotFinding {
  return { id: 'finding-1', acked: false, ...overrides };
}

function capacityRow(overrides: Partial<{ host: string; lanesInUse: number | null; lanesMax: number | null }> = {}): {
  host: string;
  lanesInUse: number | null;
  lanesMax: number | null;
  gateSlots: number | null;
} {
  return { host: 'host-a', lanesInUse: 0, lanesMax: 2, gateSlots: null, ...overrides };
}

/** The operations facts of a free release and one free host. */
function readyOps(): { releaseRunning: boolean; capacity: ReturnType<typeof capacityRow>[] } {
  return { releaseRunning: false, capacity: [capacityRow()] };
}

function dispatch(lane: string): OrchestratorProposal {
  return { kind: 'dispatch', lane, reason: 'the lane is ready' };
}

function stop(runId: string): OrchestratorProposal {
  return { kind: 'stop', runId, reason: 'the run is stuck' };
}

function resume(runId: string): OrchestratorProposal {
  return { kind: 'resume', runId, reason: 'the park is curable' };
}

function close(workOrderId: string): OrchestratorProposal {
  return { kind: 'close', workOrderId, as: 'stopped', reason: 'the work order is done' };
}

function ack(id: string): OrchestratorProposal {
  return { kind: 'ackFinding', id, reason: 'the finding is read' };
}

function escalate(text: string): OrchestratorProposal {
  return { kind: 'escalateToOwner', text, reason: 'the owner must decide' };
}

function evaluate(
  proposals: readonly OrchestratorProposal[],
  overrides: Partial<Omit<OrchestratorPolicyInput, 'proposals'>> = {},
): OrchestratorPolicyResult {
  return evaluateProposals(
    {
      proposals,
      snapshot: overrides.snapshot ?? snapshot(),
      mode: overrides.mode ?? 'shadow',
      caps: overrides.caps ?? DEFAULT_ORCHESTRATOR_TICK_CAPS,
    },
    types.isProxy,
  );
}

function verdicts(result: OrchestratorPolicyResult): readonly OrchestratorVerdict[] {
  if (!result.ok) {
    throw new Error(`unexpected refusal: ${result.reason}`);
  }
  return result.verdicts;
}

function verdict(result: OrchestratorPolicyResult, index = 0): OrchestratorVerdict {
  const found = verdicts(result).at(index);
  if (found === undefined) {
    throw new Error(`no verdict at index ${index}`);
  }
  return found;
}

function codes(result: OrchestratorPolicyResult): string[] {
  return verdicts(result).map((entry) => entry.code);
}

function readyUnits(...lanes: readonly string[]): OrchestratorSnapshotUnit[] {
  return lanes.map((lane) => unit({ lane }));
}

/** A hostile input the policy must refuse, typed as the input it pretends to be. */
function asInput(value: unknown): OrchestratorPolicyInput {
  return value as OrchestratorPolicyInput;
}

describe('orchestrator proposal policy', () => {
  it('accepts each of the six proposal kinds against a ready snapshot', () => {
    const result = evaluate(
      [
        dispatch('lane-ready'),
        stop(RUN_ID),
        resume(PARKED_RUN_ID),
        close(WORK_ORDER_ID),
        ack('finding-1'),
        escalate('the owner must decide'),
      ],
      {
        snapshot: snapshot({
          units: readyUnits('lane-ready'),
          runs: [
            run({ runId: RUN_ID, workOrderId: 'wo-fleet-v2-lane-a-cb10-n26a', state: 'running' }),
            run({
              runId: PARKED_RUN_ID,
              workOrderId: 'wo-fleet-v2-lane-b-cb10-n26a',
              state: 'parked',
              parkReason: 'stale-base',
            }),
            run({ runId: TERMINAL_RUN_ID, workOrderId: WORK_ORDER_ID, state: 'stopped' }),
          ],
          findings: [finding({ id: 'finding-1' })],
        }),
      },
    );

    expect(codes(result)).toEqual(['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'accepted']);
    expect(verdicts(result).map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(verdicts(result).every((entry) => entry.accepted)).toBe(true);
  });

  it('refuses every dispatch while the conductor is halted', () => {
    const result = evaluate([dispatch('lane-a'), stop(RUN_ID)], {
      snapshot: snapshot({
        halt: 'halted',
        units: readyUnits('lane-a'),
        runs: [run({ workOrderId: 'wo-fleet-v2-lane-b-cb10-n26a' })],
      }),
    });

    expect(verdict(result, 0)).toEqual({ index: 0, accepted: false, code: 'halted' });
    expect(verdict(result, 1)).toEqual({ index: 1, accepted: true, code: 'accepted' });
  });

  it('refuses a dispatch for a lane that is not ready or on hold', () => {
    const notReady = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({ units: [unit({ lane: 'lane-a', ready: false })] }),
    });
    expect(verdict(notReady, 0)).toEqual({ index: 0, accepted: false, code: 'lane-not-ready' });

    const onHold = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({ units: [unit({ lane: 'lane-a', hold: true })] }),
    });
    expect(verdict(onHold, 0)).toEqual({ index: 0, accepted: false, code: 'lane-not-ready' });
  });

  it('refuses a dispatch for a lane held by a non-terminal run and attributes a run to the longest matching lane', () => {
    const viaRun = run({ runId: SECOND_RUN_ID, workOrderId: VIA_WORK_ORDER_ID, state: 'running' });

    const bothLanes = evaluate([dispatch('ot-act'), dispatch('ot-act-via')], {
      snapshot: snapshot({ units: readyUnits('ot-act', 'ot-act-via'), runs: [viaRun] }),
    });
    expect(verdict(bothLanes, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
    expect(verdict(bothLanes, 1)).toEqual({ index: 1, accepted: false, code: 'lane-busy' });

    const shorterLaneOnly = evaluate([dispatch('ot-act')], {
      snapshot: snapshot({ units: readyUnits('ot-act'), runs: [viaRun] }),
    });
    expect(verdict(shorterLaneOnly, 0)).toEqual({ index: 0, accepted: false, code: 'lane-busy' });

    const withoutWorkOrder = evaluate([dispatch('ot-act')], {
      snapshot: snapshot({ units: readyUnits('ot-act'), runs: [run({ workOrderId: null })] }),
    });
    expect(verdict(withoutWorkOrder, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });

    const terminalRun = evaluate([dispatch('ot-act')], {
      snapshot: snapshot({
        units: readyUnits('ot-act'),
        runs: [run({ workOrderId: 'wo-fleet-v2-ot-act-cb10-n26a', state: 'stopped' })],
      }),
    });
    expect(verdict(terminalRun, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
  });

  it('refuses a lane used twice in one tick', () => {
    const result = evaluate([dispatch('lane-a'), dispatch('lane-a')], {
      snapshot: snapshot({ units: readyUnits('lane-a') }),
    });

    expect(verdict(result, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
    expect(verdict(result, 1)).toEqual({ index: 1, accepted: false, code: 'lane-busy' });
  });

  it('refuses a Tier 2 dispatch without a Fable-reviewed brief marker', () => {
    const withoutBrief = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({ units: [unit({ lane: 'lane-a', tier2: true, fableReviewedBrief: false })] }),
    });
    expect(verdict(withoutBrief, 0)).toEqual({ index: 0, accepted: false, code: 'tier2-needs-fable-brief' });

    const withBrief = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({ units: [unit({ lane: 'lane-a', tier2: true, fableReviewedBrief: true })] }),
    });
    expect(verdict(withBrief, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
  });

  it('refuses a run whose ownerHold is true or unknown', () => {
    const heldStop = evaluate([stop(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ ownerHold: true })] }),
    });
    expect(verdict(heldStop, 0)).toEqual({ index: 0, accepted: false, code: 'owner-hold' });

    const unknownHoldStop = evaluate([stop(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ ownerHold: null })] }),
    });
    expect(verdict(unknownHoldStop, 0)).toEqual({ index: 0, accepted: false, code: 'owner-hold' });

    const unknownHoldResume = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ ownerHold: null, state: 'parked', parkReason: 'stale-base' })] }),
    });
    expect(verdict(unknownHoldResume, 0)).toEqual({ index: 0, accepted: false, code: 'owner-hold' });

    const unknownHoldClose = evaluate([close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [run({ ownerHold: null, state: 'stopped' })] }),
    });
    expect(verdict(unknownHoldClose, 0)).toEqual({ index: 0, accepted: false, code: 'owner-hold' });
  });

  it('refuses to close a run with an open pull request unless a stop was accepted in the same tick', () => {
    const runWithPr = run({ state: 'stopped', prNumber: 42 });

    const withoutStop = evaluate([close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [runWithPr] }),
    });
    expect(verdict(withoutStop, 0)).toEqual({ index: 0, accepted: false, code: 'close-open-pr' });

    const withStop = evaluate([stop(RUN_ID), close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [runWithPr] }),
    });
    expect(verdict(withStop, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
    expect(verdict(withStop, 1)).toEqual({ index: 1, accepted: true, code: 'accepted' });

    const withRefusedStop = evaluate([stop('run-ZZZ'), close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [runWithPr] }),
    });
    expect(verdict(withRefusedStop, 0)).toEqual({ index: 0, accepted: false, code: 'unknown-id' });
    expect(verdict(withRefusedStop, 1)).toEqual({ index: 1, accepted: false, code: 'close-open-pr' });
  });

  it('refuses to close a run that is not terminal', () => {
    const live = evaluate([close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'running' })] }),
    });
    expect(verdict(live, 0)).toEqual({ index: 0, accepted: false, code: 'run-not-terminal' });

    const terminal = evaluate([close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'merged' })] }),
    });
    expect(verdict(terminal, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
  });

  it('refuses to resume a run that is not parked', () => {
    const running = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'running', parkReason: 'stale-base' })] }),
    });
    expect(verdict(running, 0)).toEqual({ index: 0, accepted: false, code: 'run-not-parked' });

    const stopped = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'stopped', parkReason: 'no-worktree' })] }),
    });
    expect(verdict(stopped, 0)).toEqual({ index: 0, accepted: false, code: 'run-not-parked' });

    // The park reason is judged first, as the order of precedence says: a run
    // that is not parked and has no reason reads as handled by the conductor.
    const noReason = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'running', parkReason: null })] }),
    });
    expect(verdict(noReason, 0)).toEqual({ index: 0, accepted: false, code: 'park-handled-by-conductor' });
  });

  it('refuses to resume a park reason the conductor handles itself', () => {
    const handled = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'parked', parkReason: 'ci-failed-no-rounds' })] }),
    });
    expect(verdict(handled, 0)).toEqual({ index: 0, accepted: false, code: 'park-handled-by-conductor' });

    const unknownReason = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'parked', parkReason: null })] }),
    });
    expect(verdict(unknownReason, 0)).toEqual({ index: 0, accepted: false, code: 'park-handled-by-conductor' });

    const curable = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'parked', parkReason: 'no-worktree' })] }),
    });
    expect(verdict(curable, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
  });

  it('refuses to acknowledge a finding that is missing or already acknowledged', () => {
    const missing = evaluate([ack('finding-9')], {
      snapshot: snapshot({ findings: [finding({ id: 'finding-1' })] }),
    });
    expect(verdict(missing, 0)).toEqual({ index: 0, accepted: false, code: 'finding-not-open' });

    const alreadyAcked = evaluate([ack('finding-1')], {
      snapshot: snapshot({ findings: [finding({ id: 'finding-1', acked: true })] }),
    });
    expect(verdict(alreadyAcked, 0)).toEqual({ index: 0, accepted: false, code: 'finding-not-open' });
  });

  it('refuses every proposal when the mode is neither shadow nor act', () => {
    const result = evaluate([dispatch('lane-a'), stop(RUN_ID), escalate('the owner must decide')], {
      mode: INVALID_MODE,
      snapshot: snapshot({ units: readyUnits('lane-a'), runs: [run()] }),
    });

    expect(codes(result)).toEqual(['mode-invalid', 'mode-invalid', 'mode-invalid']);
    expect(verdicts(result).every((entry) => !entry.accepted)).toBe(true);

    const inActMode = evaluate([dispatch('lane-a')], {
      mode: 'act',
      snapshot: snapshot({ units: readyUnits('lane-a') }),
    });
    expect(verdict(inActMode, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
  });

  it('refuses the proposal past its per-tick cap and clamps configured caps to the defaults', () => {
    const lanes = ['lane-a', 'lane-b', 'lane-c', 'lane-d', 'lane-e'];
    const proposals = lanes.map((lane) => dispatch(lane));

    const atTheDefault = evaluate(proposals, { snapshot: snapshot({ units: readyUnits(...lanes) }) });
    expect(verdict(atTheDefault, 3)).toEqual({ index: 3, accepted: true, code: 'accepted' });
    expect(verdict(atTheDefault, 4)).toEqual({ index: 4, accepted: false, code: 'cap-exceeded' });

    const clamped = evaluate(proposals, {
      caps: { ...DEFAULT_ORCHESTRATOR_TICK_CAPS, dispatch: 99 } as OrchestratorTickCaps,
      snapshot: snapshot({ units: readyUnits(...lanes) }),
    });
    expect(verdict(clamped, 3)).toEqual({ index: 3, accepted: true, code: 'accepted' });
    expect(verdict(clamped, 4)).toEqual({ index: 4, accepted: false, code: 'cap-exceeded' });

    const tightened = evaluate(proposals, {
      caps: { ...DEFAULT_ORCHESTRATOR_TICK_CAPS, dispatch: 2 } as OrchestratorTickCaps,
      snapshot: snapshot({ units: readyUnits(...lanes) }),
    });
    expect(verdict(tightened, 1)).toEqual({ index: 1, accepted: true, code: 'accepted' });
    expect(verdict(tightened, 2)).toEqual({ index: 2, accepted: false, code: 'cap-exceeded' });
  });

  it('refuses actions whose snapshot source is unavailable', () => {
    const units = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({ units: readyUnits('lane-a'), sourcesUnavailable: ['units'] }),
    });
    expect(verdict(units, 0)).toEqual({ index: 0, accepted: false, code: 'source-unavailable' });

    const findings = evaluate([ack('finding-1')], {
      snapshot: snapshot({ findings: [finding()], sourcesUnavailable: ['findings'] }),
    });
    expect(verdict(findings, 0)).toEqual({ index: 0, accepted: false, code: 'source-unavailable' });

    const stopWithoutRuns = evaluate([stop(RUN_ID)], {
      snapshot: snapshot({ runs: [run()], sourcesUnavailable: ['runs'] }),
    });
    expect(verdict(stopWithoutRuns, 0)).toEqual({ index: 0, accepted: false, code: 'source-unavailable' });

    const resumeWithoutRuns = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run()], sourcesUnavailable: ['runs'] }),
    });
    expect(verdict(resumeWithoutRuns, 0)).toEqual({ index: 0, accepted: false, code: 'source-unavailable' });

    const closeWithoutRuns = evaluate([close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [run()], sourcesUnavailable: ['runs'] }),
    });
    expect(verdict(closeWithoutRuns, 0)).toEqual({ index: 0, accepted: false, code: 'source-unavailable' });

    const pullRequestsUnavailable = evaluate([dispatch('lane-a'), stop(RUN_ID)], {
      snapshot: snapshot({
        units: readyUnits('lane-a'),
        runs: [run({ workOrderId: 'wo-fleet-v2-lane-b-cb10-n26a' })],
        sourcesUnavailable: ['prs'],
      }),
    });
    expect(codes(pullRequestsUnavailable)).toEqual(['accepted', 'accepted']);
  });

  it('refuses an id that is not in the snapshot', () => {
    const unknownLane = evaluate([dispatch('lane-z')], {
      snapshot: snapshot({ units: readyUnits('lane-a') }),
    });
    expect(verdict(unknownLane, 0)).toEqual({ index: 0, accepted: false, code: 'unknown-id' });

    const unknownRun = evaluate([stop('run-ZZZ')], {
      snapshot: snapshot({ runs: [run()] }),
    });
    expect(verdict(unknownRun, 0)).toEqual({ index: 0, accepted: false, code: 'unknown-id' });

    const unknownResume = evaluate([resume('run-ZZZ')], {
      snapshot: snapshot({ runs: [run()] }),
    });
    expect(verdict(unknownResume, 0)).toEqual({ index: 0, accepted: false, code: 'unknown-id' });

    const unknownWorkOrder = evaluate([close('wo-fleet-v2-unknown-cb10')], {
      snapshot: snapshot({ runs: [run()] }),
    });
    expect(verdict(unknownWorkOrder, 0)).toEqual({ index: 0, accepted: false, code: 'unknown-id' });
  });

  it('refuses a getter, Proxy or non-plain policy input', () => {
    let getterRan = false;
    const withGetter = {
      get proposals(): readonly OrchestratorProposal[] {
        getterRan = true;
        return [];
      },
      snapshot: snapshot(),
      mode: 'shadow',
      caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
    };
    const getterResult = evaluateProposals(asInput(withGetter), types.isProxy);
    expect(getterResult).toEqual({ ok: false, reason: 'malformed-input' });
    expect(getterRan).toBe(false);

    const plain = {
      proposals: [],
      snapshot: snapshot(),
      mode: 'shadow',
      caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
    };
    const proxied = evaluateProposals(asInput(new Proxy(plain, {})), types.isProxy);
    expect(proxied).toEqual({ ok: false, reason: 'malformed-input' });

    const nestedProxy = evaluateProposals(asInput({ ...plain, snapshot: new Proxy(snapshot(), {}) }), types.isProxy);
    expect(nestedProxy).toEqual({ ok: false, reason: 'malformed-input' });

    const notPlain = evaluateProposals(asInput('not an object'), types.isProxy);
    expect(notPlain).toEqual({ ok: false, reason: 'malformed-input' });

    const absent = evaluateProposals(asInput(null), types.isProxy);
    expect(absent).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('refuses a malformed proposal, an unknown proposal kind and a wrong primitive', () => {
    const unknownKind = evaluate([{ kind: 'merge', reason: 'merge it' } as unknown as OrchestratorProposal]);
    expect(unknownKind).toEqual({ ok: false, reason: 'malformed-input' });

    const wrongPrimitive = evaluate([{ kind: 'dispatch', lane: 7, reason: 'r' } as unknown as OrchestratorProposal]);
    expect(wrongPrimitive).toEqual({ ok: false, reason: 'malformed-input' });

    const notStopped = evaluate([
      { kind: 'close', workOrderId: WORK_ORDER_ID, as: 'merged', reason: 'r' } as unknown as OrchestratorProposal,
    ]);
    expect(notStopped).toEqual({ ok: false, reason: 'malformed-input' });

    const notAnArray = evaluateProposals(
      asInput({ proposals: 'dispatch', snapshot: snapshot(), mode: 'shadow', caps: DEFAULT_ORCHESTRATOR_TICK_CAPS }),
      types.isProxy,
    );
    expect(notAnArray).toEqual({ ok: false, reason: 'malformed-input' });

    const badCap = evaluateProposals(
      asInput({
        proposals: [],
        snapshot: snapshot(),
        mode: 'shadow',
        caps: { ...DEFAULT_ORCHESTRATOR_TICK_CAPS, dispatch: -1 },
      }),
      types.isProxy,
    );
    expect(badCap).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('refuses a snapshot whose run omits a nullable field instead of reading it as null', () => {
    // A run whose `prNumber` was dropped from the snapshot must not read as
    // "no open pull request": a terminal run that still carries an open PR
    // may not be closed without a same-tick stop, so the omission is malformed.
    const missingPr = { ...run({ state: 'stopped' }) } as Record<string, unknown>;
    delete missingPr.prNumber;
    const omittedPr = evaluateProposals(
      asInput({
        proposals: [close(WORK_ORDER_ID)],
        snapshot: snapshot({ runs: [missingPr as unknown as OrchestratorSnapshotRun] }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      }),
      types.isProxy,
    );
    expect(omittedPr).toEqual({ ok: false, reason: 'malformed-input' });

    // An explicit null is the legitimate "no open pull request", not malformed.
    const explicitNull = evaluate([close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'stopped', prNumber: null })] }),
    });
    expect(verdict(explicitNull, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });

    const missingOwnerHold = { ...run() } as Record<string, unknown>;
    delete missingOwnerHold.ownerHold;
    const omittedOwnerHold = evaluateProposals(
      asInput({
        proposals: [stop(RUN_ID)],
        snapshot: snapshot({ runs: [missingOwnerHold as unknown as OrchestratorSnapshotRun] }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      }),
      types.isProxy,
    );
    expect(omittedOwnerHold).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('refuses a snapshot whose halt value is neither clear nor halted', () => {
    // A garbled halt must fail closed as malformed input, never be read as a
    // silently assumed "halted" conductor.
    const garbled = evaluateProposals(
      asInput({
        proposals: [dispatch('lane-a'), stop(RUN_ID)],
        snapshot: snapshot({
          halt: 'paused' as unknown as 'clear' | 'halted',
          units: readyUnits('lane-a'),
          runs: [run()],
        }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      }),
      types.isProxy,
    );
    expect(garbled).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('reports the first refusing rule in the fixed order of precedence and counts only accepted proposals against a cap', () => {
    const modeFirst = evaluate([dispatch('lane-a')], {
      mode: INVALID_MODE,
      snapshot: snapshot({ units: readyUnits('lane-a'), sourcesUnavailable: ['units'] }),
    });
    expect(verdict(modeFirst, 0)).toEqual({ index: 0, accepted: false, code: 'mode-invalid' });

    const sourceFirst = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({ halt: 'halted', units: readyUnits('lane-a'), sourcesUnavailable: ['units'] }),
    });
    expect(verdict(sourceFirst, 0)).toEqual({ index: 0, accepted: false, code: 'source-unavailable' });

    const haltFirst = evaluate([dispatch('lane-z')], {
      snapshot: snapshot({ halt: 'halted', units: readyUnits('lane-a') }),
    });
    expect(verdict(haltFirst, 0)).toEqual({ index: 0, accepted: false, code: 'halted' });

    const unknownIdFirst = evaluate([stop('run-ZZZ')], {
      snapshot: snapshot({ runs: [run({ ownerHold: true })] }),
    });
    expect(verdict(unknownIdFirst, 0)).toEqual({ index: 0, accepted: false, code: 'unknown-id' });

    const ownerHoldFirst = evaluate([stop(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ ownerHold: true })] }),
    });
    expect(verdict(ownerHoldFirst, 0)).toEqual({ index: 0, accepted: false, code: 'owner-hold' });

    const findingFirst = evaluate([ack('finding-9')], {
      snapshot: snapshot({ findings: [finding()], sourcesUnavailable: ['findings'] }),
    });
    expect(verdict(findingFirst, 0)).toEqual({ index: 0, accepted: false, code: 'source-unavailable' });

    const readyFirst = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({
        units: [unit({ lane: 'lane-a', ready: false })],
        runs: [run({ workOrderId: 'wo-fleet-v2-lane-a-cb10-n26a', state: 'running' })],
      }),
    });
    expect(verdict(readyFirst, 0)).toEqual({ index: 0, accepted: false, code: 'lane-not-ready' });

    const busyFirst = evaluate([dispatch('lane-a')], {
      snapshot: snapshot({
        units: [unit({ lane: 'lane-a', tier2: true })],
        runs: [run({ workOrderId: 'wo-fleet-v2-lane-a-cb10-n26a', state: 'running' })],
      }),
    });
    expect(verdict(busyFirst, 0)).toEqual({ index: 0, accepted: false, code: 'lane-busy' });

    const terminalFirst = evaluate([close(WORK_ORDER_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'running', prNumber: 42 })] }),
    });
    expect(verdict(terminalFirst, 0)).toEqual({ index: 0, accepted: false, code: 'run-not-terminal' });

    const lanes = ['lane-a', 'lane-b', 'lane-c', 'lane-d', 'lane-e'];
    const capped = evaluate(
      [dispatch('lane-a'), dispatch('lane-a'), dispatch('lane-b'), dispatch('lane-c'), dispatch('lane-d'), dispatch('lane-e')],
      { snapshot: snapshot({ units: readyUnits(...lanes) }) },
    );
    expect(verdict(capped, 0)).toEqual({ index: 0, accepted: true, code: 'accepted' });
    expect(verdict(capped, 1)).toEqual({ index: 1, accepted: false, code: 'lane-busy' });
    expect(verdict(capped, 2)).toEqual({ index: 2, accepted: true, code: 'accepted' });
    expect(verdict(capped, 3)).toEqual({ index: 3, accepted: true, code: 'accepted' });
    expect(verdict(capped, 4)).toEqual({ index: 4, accepted: true, code: 'accepted' });
    expect(verdict(capped, 5)).toEqual({ index: 5, accepted: false, code: 'cap-exceeded' });
  });
  describe('an action is allowed only when every fact it depends on is known, complete and unique', () => {
    const KINDS = ['dispatch', 'stop', 'resume', 'close', 'ackFinding', 'escalateToOwner'] as const;

    /** One fully known snapshot and the proposal it accepts, per action. */
    function known(kind: OrchestratorPolicyActionKind): {
      readonly proposal: OrchestratorProposal;
      readonly base: OrchestratorSnapshot;
    } {
      switch (kind) {
        case 'dispatch':
          return {
            proposal: dispatch('lane-ready'),
            base: snapshot({
              units: readyUnits('lane-ready'),
              runs: [run({ runId: RUN_ID, workOrderId: 'wo-fleet-v2-lane-a-cb10-n26a' })],
            }),
          };
        case 'stop':
          return { proposal: stop(RUN_ID), base: snapshot({ runs: [run()] }) };
        case 'resume':
          return {
            proposal: resume(PARKED_RUN_ID),
            base: snapshot({ runs: [run({ runId: PARKED_RUN_ID, state: 'parked', parkReason: 'stale-base' })] }),
          };
        case 'close':
          return {
            proposal: close(WORK_ORDER_ID),
            base: snapshot({ runs: [run({ runId: TERMINAL_RUN_ID, state: 'stopped' })] }),
          };
        case 'ackFinding':
          return { proposal: ack('finding-1'), base: snapshot({ findings: [finding()] }) };
        case 'escalateToOwner':
          return { proposal: escalate('the owner must decide'), base: snapshot() };
      }
    }

    /** The same snapshot with one fact degraded in one of the four ways. */
    function degrade(
      base: OrchestratorSnapshot,
      fact: OrchestratorFact,
      column: 'unavailable' | 'truncated' | 'conflict' | 'missing-field' | 'unknown-operations',
    ): unknown {
      const copy = JSON.parse(JSON.stringify(base)) as Record<string, unknown> & {
        sourcesUnavailable: string[];
        ops: Record<string, unknown>;
      };
      const list = copy[fact] as unknown as Record<string, unknown>[];
      if (column === 'unavailable') {
        copy.sourcesUnavailable = [fact] as unknown as string[];
      } else if (column === 'unknown-operations') {
        const ops = copy.ops ?? {};
        copy.ops = fact === 'release' ? { ...ops, releaseRunning: true } : { ...ops, capacity: null };
      } else if (column === 'truncated') {
        copy.truncated = true;
        copy.dropped = 1;
      } else if (column === 'conflict') {
        const row = list[0] as Record<string, unknown>;
        const changed: Record<string, unknown> =
          fact === 'runs'
            ? { ...row, ownerHold: true, state: 'running', parkReason: 'other', prNumber: 7 }
            : fact === 'units'
              ? { ...row, ready: false }
              : { ...row, acked: true };
        list.push(changed);
      } else {
        const row = list[0] as Record<string, unknown>;
        delete row[fact === 'runs' ? 'round' : fact === 'units' ? 'fableReviewedBrief' : 'acked'];
      }
      return copy;
    }

    const EXPECTED = {
      unavailable: 'source-unavailable',
      truncated: 'snapshot-truncated',
      conflict: 'snapshot-conflict',
    } as const;

    it('lists the facts of every action in one table: dispatch needs units, runs, release and capacity; stop, resume and close need runs and release', () => {
      expect(ORCHESTRATOR_ACTION_FACTS).toEqual({
        dispatch: ['units', 'runs', 'release', 'capacity'],
        stop: ['runs', 'release'],
        resume: ['runs', 'release'],
        close: ['runs', 'release'],
        ackFinding: ['findings'],
        escalateToOwner: [],
      });
    });

    it('matrix: each action accepts its known facts and refuses a needed list that is unavailable, truncated, in conflict or missing a field, and a needed release or capacity that is unknown', () => {
      for (const kind of KINDS) {
        const { proposal, base } = known(kind);
        expect(codes(evaluate([proposal], { snapshot: base })), `${kind} known`).toEqual(['accepted']);
        for (const fact of ORCHESTRATOR_ACTION_FACTS[kind]) {
          // The release and capacity facts are not lists: they skip the four
          // list columns and get one column of their own, unknown, which
          // answers facts-unknown.
          if (fact === 'release' || fact === 'capacity') {
            const unknown = degrade(base, fact, 'unknown-operations') as OrchestratorSnapshot;
            expect(codes(evaluate([proposal], { snapshot: unknown })), `${kind} ${fact} unknown`).toEqual([
              'facts-unknown',
            ]);
            continue;
          }
          for (const column of ['unavailable', 'truncated', 'conflict'] as const) {
            const degraded = degrade(base, fact, column) as OrchestratorSnapshot;
            expect(codes(evaluate([proposal], { snapshot: degraded })), `${kind} ${fact} ${column}`).toEqual([
              EXPECTED[column],
            ]);
          }
          const missing = degrade(base, fact, 'missing-field') as OrchestratorSnapshot;
          expect(evaluate([proposal], { snapshot: missing }), `${kind} ${fact} missing-field`).toEqual({
            ok: false,
            reason: 'malformed-input',
          });
        }
      }
    });

    it('a fact the action does not depend on never refuses it', () => {
      for (const kind of KINDS) {
        const { proposal, base } = known(kind);
        const needed = new Set<string>(ORCHESTRATOR_ACTION_FACTS[kind]);
        for (const fact of ['runs', 'units', 'findings'] as const) {
          if (needed.has(fact)) {
            continue;
          }
          const unavailable = { ...base, sourcesUnavailable: [fact] } as OrchestratorSnapshot;
          expect(codes(evaluate([proposal], { snapshot: unavailable })), `${kind} ${fact}`).toEqual(['accepted']);
        }
        const capacity = [capacityRow()];
        const operations = {
          release: [{ capacity }, { releaseRunning: null, capacity }, { releaseRunning: true, capacity }],
          capacity: [
            { releaseRunning: false },
            { releaseRunning: false, capacity: null },
            { releaseRunning: false, capacity: [capacityRow({ lanesInUse: null })] },
            { releaseRunning: false, capacity: [capacityRow({ lanesInUse: 2, lanesMax: 2 })] },
          ],
        };
        for (const fact of ['release', 'capacity'] as const) {
          if (needed.has(fact)) {
            continue;
          }
          for (const ops of operations[fact]) {
            expect(
              codes(evaluate([proposal], { snapshot: { ...base, ops } })),
              `${kind} ${fact} ${JSON.stringify(ops)}`,
            ).toEqual(['accepted']);
          }
        }
      }
      // An escalation depends on no fact: even a cut, conflicted snapshot lets it through.
      const cut = snapshot({ truncated: true, dropped: 3, sourcesUnavailable: ['runs', 'units', 'findings'] });
      expect(codes(evaluate([escalate('the owner must decide')], { snapshot: cut }))).toEqual(['accepted']);
    });

    it('refuses a dispatch while the run inventory is unavailable even though a running run holds the lane', () => {
      const result = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          runs: [],
          sourcesUnavailable: ['runs'],
        }),
      });
      expect(codes(result)).toEqual(['source-unavailable']);
    });

    it('refuses a dispatch when the snapshot cut a run, so the lane of a cut run never looks free', () => {
      const result = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), runs: [], truncated: true, dropped: 1 }),
      });
      expect(codes(result)).toEqual(['snapshot-truncated']);
      const countOnly = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), runs: [], dropped: 2 }),
      });
      expect(codes(countOnly)).toEqual(['snapshot-truncated']);
      const perSection = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), runs: [], droppedRuns: 1 } as Partial<OrchestratorSnapshot>),
      });
      expect(codes(perSection)).toEqual(['snapshot-truncated']);
    });

    it('refuses a stop or close when a later duplicate run row sets ownerHold, and collapses an identical duplicate', () => {
      const held = [run({ ownerHold: false }), run({ ownerHold: true })];
      expect(codes(evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: held }) }))).toEqual(['snapshot-conflict']);
      const terminal = [
        run({ runId: TERMINAL_RUN_ID, state: 'stopped', ownerHold: false }),
        run({ runId: TERMINAL_RUN_ID, state: 'stopped', ownerHold: true }),
      ];
      expect(codes(evaluate([close(WORK_ORDER_ID)], { snapshot: snapshot({ runs: terminal }) }))).toEqual([
        'snapshot-conflict',
      ]);
      const identical = [run(), run()];
      expect(codes(evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: identical }) }))).toEqual(['accepted']);
    });

    it('refuses a stop for a run in accepting, opening-pr or merging and accepts it for a run that is stuck', () => {
      for (const state of ['accepting', 'opening-pr', 'merging']) {
        expect(codes(evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: [run({ state })] }) })), state).toEqual([
          'run-not-stoppable',
        ]);
      }
      for (const state of ['running', 'gating', 'fixing']) {
        expect(codes(evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: [run({ state })] }) })), state).toEqual([
          'accepted',
        ]);
      }
    });

    it('decides a close against every run of the work order, so one held, live or unstopped retry refuses it', () => {
      const retry = (overrides: Partial<OrchestratorSnapshotRun>): OrchestratorSnapshot =>
        snapshot({
          runs: [run({ runId: TERMINAL_RUN_ID, state: 'stopped' }), run({ runId: SECOND_RUN_ID, state: 'stopped', ...overrides })],
        });
      expect(codes(evaluate([close(WORK_ORDER_ID)], { snapshot: retry({}) }))).toEqual(['accepted']);
      expect(codes(evaluate([close(WORK_ORDER_ID)], { snapshot: retry({ ownerHold: true }) }))).toEqual(['owner-hold']);
      expect(codes(evaluate([close(WORK_ORDER_ID)], { snapshot: retry({ state: 'running' }) }))).toEqual([
        'run-not-terminal',
      ]);
      expect(codes(evaluate([close(WORK_ORDER_ID)], { snapshot: retry({ prNumber: 12 }) }))).toEqual(['close-open-pr']);
    });

    it('refuses a snapshot that lacks a required field instead of reading it as a default', () => {
      const base = known('stop').base as unknown as Record<string, unknown>;
      for (const key of ['schema', 'takenAt', 'crashedStarts', 'openPrs', 'truncated', 'dropped', 'halt', 'runs']) {
        const copy = { ...base };
        delete copy[key];
        expect(evaluate([stop(RUN_ID)], { snapshot: copy as unknown as OrchestratorSnapshot }), key).toEqual({
          ok: false,
          reason: 'malformed-input',
        });
      }
      const garbled = { ...base, dropped: -1 };
      expect(evaluate([stop(RUN_ID)], { snapshot: garbled as unknown as OrchestratorSnapshot })).toEqual({
        ok: false,
        reason: 'malformed-input',
      });
      const roundless = { ...base, runs: [{ ...run(), round: 'x' }] };
      expect(evaluate([stop(RUN_ID)], { snapshot: roundless as unknown as OrchestratorSnapshot })).toEqual({
        ok: false,
        reason: 'malformed-input',
      });
    });
  });
  describe('the release and capacity facts of the operations block', () => {
    const everyAction = [
      dispatch('lane-a'),
      stop(RUN_ID),
      resume(PARKED_RUN_ID),
      close(WORK_ORDER_ID),
      ack('finding-1'),
      escalate('the owner must decide'),
    ];

    /** The six actions, each acceptable but for the operations facts; `undefined` leaves the block out. */
    function againstOps(ops: unknown): OrchestratorPolicyResult {
      const base: Record<string, unknown> = {
        ...snapshot({
          units: readyUnits('lane-a'),
          runs: [
            run({ workOrderId: 'wo-fleet-v2-lane-z-cb10-n26a' }),
            run({
              runId: PARKED_RUN_ID,
              workOrderId: 'wo-fleet-v2-lane-b-cb10-n26a',
              state: 'parked',
              parkReason: 'stale-base',
            }),
            run({ runId: TERMINAL_RUN_ID, state: 'stopped' }),
          ],
          findings: [finding()],
        }),
        ops,
      };
      if (ops === undefined) {
        delete base.ops;
      }
      return evaluate(everyAction, { snapshot: base as unknown as OrchestratorSnapshot });
    }

    it('refuses dispatch, stop, resume and close when the operations facts are absent or the release state is not known to be free', () => {
      const expected = [
        'facts-unknown',
        'facts-unknown',
        'facts-unknown',
        'facts-unknown',
        'accepted',
        'accepted',
      ];
      const withoutRelease = { capacity: [capacityRow()] };
      for (const ops of [
        undefined,
        null,
        { ...readyOps(), releaseRunning: true },
        { ...readyOps(), releaseRunning: null },
        withoutRelease,
      ]) {
        expect(codes(againstOps(ops)), JSON.stringify(ops)).toEqual(expected);
      }
      // The same six proposals pass once the release is known to be free.
      expect(codes(againstOps(readyOps()))).toEqual(everyAction.map(() => 'accepted'));
    });

    it('refuses a dispatch when every host is full and when the capacity is unknown', () => {
      const full = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          ops: { releaseRunning: false, capacity: [capacityRow({ lanesInUse: 2, lanesMax: 2 })] },
        }),
      });
      expect(verdict(full, 0)).toEqual({ index: 0, accepted: false, code: 'no-capacity' });
      const bothFull = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          ops: {
            releaseRunning: false,
            capacity: [capacityRow({ lanesInUse: 2, lanesMax: 2 }), capacityRow({ host: 'host-b', lanesInUse: 1, lanesMax: 1 })],
          },
        }),
      });
      expect(verdict(bothFull, 0)).toEqual({ index: 0, accepted: false, code: 'no-capacity' });
      // Zero is a known count, and more lanes in use than the bound is full too.
      for (const row of [capacityRow({ lanesInUse: 0, lanesMax: 0 }), capacityRow({ lanesInUse: 3, lanesMax: 2 })]) {
        const result = evaluate([dispatch('lane-a')], {
          snapshot: snapshot({ units: readyUnits('lane-a'), ops: { releaseRunning: false, capacity: [row] } }),
        });
        expect(codes(result), JSON.stringify(row)).toEqual(['no-capacity']);
      }
      for (const capacity of [
        null,
        [],
        [capacityRow({ lanesInUse: null })],
        [capacityRow({ lanesMax: null })],
        [capacityRow({ lanesInUse: 2, lanesMax: 2 }), capacityRow({ host: 'host-b', lanesInUse: null, lanesMax: 2 })],
        [capacityRow({ lanesInUse: null, lanesMax: 2 }), capacityRow({ host: 'host-b', lanesInUse: 2, lanesMax: 2 })],
      ]) {
        const unknown = evaluate([dispatch('lane-a')], {
          snapshot: snapshot({ units: readyUnits('lane-a'), ops: { releaseRunning: false, capacity } }),
        });
        expect(verdict(unknown, 0), JSON.stringify(capacity)).toEqual({
          index: 0,
          accepted: false,
          code: 'facts-unknown',
        });
      }
      // An absent capacity list reads the same as a null one.
      const absentCapacity = { releaseRunning: false } as Record<string, unknown>;
      const absent = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), ops: absentCapacity as OrchestratorSnapshot['ops'] }),
      });
      expect(verdict(absent, 0)).toEqual({ index: 0, accepted: false, code: 'facts-unknown' });
    });

    it('accepts a dispatch when one host is free although another is unknown', () => {
      const free = capacityRow({ lanesInUse: 1, lanesMax: 2 });
      const unknown = capacityRow({ host: 'host-b', lanesInUse: null, lanesMax: 2 });
      const full = capacityRow({ host: 'host-c', lanesInUse: 2, lanesMax: 2 });
      const lanes = ['lane-a', 'lane-b', 'lane-c', 'lane-d', 'lane-e'];
      // The free host counts wherever it stands in the list. Its one free lane
      // is enough for every dispatch of the tick, up to the cap: the
      // conductor's own admission decides each start.
      for (const capacity of [[free, unknown], [unknown, free], [full, unknown, free]]) {
        const result = evaluate(lanes.map(dispatch), {
          snapshot: snapshot({ units: readyUnits(...lanes), ops: { releaseRunning: false, capacity } }),
        });
        expect(codes(result), JSON.stringify(capacity)).toEqual([
          'accepted',
          'accepted',
          'accepted',
          'accepted',
          'cap-exceeded',
        ]);
      }
    });

    it('reports the release and capacity refusals at their place in the fixed order', () => {
      // facts-unknown is read before halted.
      const beforeHalted = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ halt: 'halted', units: readyUnits('lane-a'), ops: null }),
      });
      expect(codes(beforeHalted)).toEqual(['facts-unknown']);
      // but after source-unavailable, snapshot-truncated and snapshot-conflict.
      const afterSource = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), sourcesUnavailable: ['runs'], ops: null }),
      });
      expect(codes(afterSource)).toEqual(['source-unavailable']);
      const afterTruncated = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), truncated: true, dropped: 1, ops: null }),
      });
      expect(codes(afterTruncated)).toEqual(['snapshot-truncated']);
      const afterConflict = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: [...readyUnits('lane-a'), unit({ lane: 'lane-a', ready: false })],
          ops: null,
        }),
      });
      expect(codes(afterConflict)).toEqual(['snapshot-conflict']);
      const afterMode = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), ops: null }),
        mode: INVALID_MODE,
      });
      expect(codes(afterMode)).toEqual(['mode-invalid']);
      // An unknown capacity stands at the same early place, before halted.
      const unknownCapacity = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ halt: 'halted', units: readyUnits('lane-a'), ops: { releaseRunning: false, capacity: null } }),
      });
      expect(codes(unknownCapacity)).toEqual(['facts-unknown']);
      // An unknown release answers before a full capacity on the same dispatch.
      const releaseBeforeFull = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          ops: { releaseRunning: null, capacity: [capacityRow({ lanesInUse: 2, lanesMax: 2 })] },
        }),
      });
      expect(codes(releaseBeforeFull)).toEqual(['facts-unknown']);
      // facts-unknown before owner-hold.
      const beforeOwnerHold = evaluate([stop(RUN_ID)], {
        snapshot: snapshot({ runs: [run({ ownerHold: true })], ops: null }),
      });
      expect(codes(beforeOwnerHold)).toEqual(['facts-unknown']);
      // facts-unknown before unknown-id: an unknown lane with an unknown release.
      const beforeUnknownId = evaluate([dispatch('lane-z')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), ops: { releaseRunning: true, capacity: [capacityRow()] } }),
      });
      expect(codes(beforeUnknownId)).toEqual(['facts-unknown']);
      // halted before no-capacity, and the lane rules before it.
      const fullCapacity = { releaseRunning: false, capacity: [capacityRow({ lanesInUse: 2, lanesMax: 2 })] };
      const haltedFirst = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ halt: 'halted', units: readyUnits('lane-a'), ops: fullCapacity }),
      });
      expect(codes(haltedFirst)).toEqual(['halted']);
      const unitRulesFirst = evaluate([dispatch('lane-z'), dispatch('lane-a')], {
        snapshot: snapshot({ units: [unit({ lane: 'lane-a', ready: false })], ops: fullCapacity }),
      });
      expect(codes(unitRulesFirst)).toEqual(['unknown-id', 'lane-not-ready']);
      const busyFirst = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          runs: [run({ workOrderId: 'wo-fleet-v2-lane-a-cb10-n26a', state: 'running' })],
          ops: fullCapacity,
        }),
      });
      expect(codes(busyFirst)).toEqual(['lane-busy']);
      const tier2First = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: [unit({ lane: 'lane-a', tier2: true, fableReviewedBrief: false })],
          ops: fullCapacity,
        }),
      });
      expect(codes(tier2First)).toEqual(['tier2-needs-fable-brief']);
      // no-capacity before cap-exceeded: the cap is spent from the start.
      const capped = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ units: readyUnits('lane-a'), ops: fullCapacity }),
        caps: { ...DEFAULT_ORCHESTRATOR_TICK_CAPS, dispatch: 0 },
      });
      expect(codes(capped)).toEqual(['no-capacity']);
      // A full capacity refuses nothing but a dispatch.
      const stopStill = evaluate([stop(RUN_ID), resume(PARKED_RUN_ID), close(WORK_ORDER_ID), ack('finding-1')], {
        snapshot: snapshot({
          runs: [
            run({ workOrderId: 'wo-fleet-v2-lane-z-cb10-n26a' }),
            run({ runId: PARKED_RUN_ID, workOrderId: 'wo-fleet-v2-lane-b-cb10-n26a', state: 'parked', parkReason: 'stale-base' }),
            run({ runId: TERMINAL_RUN_ID, state: 'stopped' }),
          ],
          findings: [finding()],
          ops: fullCapacity,
        }),
      });
      expect(codes(stopStill)).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
    });

    it('decides the release and capacity facts in act mode as in shadow mode', () => {
      const full = [capacityRow({ lanesInUse: 2, lanesMax: 2 })];
      for (const [ops, code] of [
        [readyOps(), 'accepted'],
        [{ ...readyOps(), releaseRunning: null }, 'facts-unknown'],
        [{ releaseRunning: false, capacity: full }, 'no-capacity'],
      ] as const) {
        for (const mode of ['shadow', 'act'] as const) {
          const result = evaluate([dispatch('lane-a')], {
            mode,
            snapshot: snapshot({ units: readyUnits('lane-a'), ops }),
          });
          expect(codes(result), `${mode} ${code}`).toEqual([code]);
        }
      }
    });

    it('reads a release the builder dropped as a cut snapshot', () => {
      const build = (ops?: Record<string, unknown> | null): OrchestratorSnapshot => {
        const result = buildOrchestratorSnapshot(
          {
            takenAt: '2026-12-18T12:00:00.000Z',
            halt: 'clear',
            runs: [run()],
            crashedStarts: 0,
            openPrs: [],
            units: [{ lane: 'lane-a', ready: true, hold: false, tier2: false, fableReviewedBrief: false }],
            findings: [],
            sourcesUnavailable: [],
            ...(ops === undefined ? {} : { ops }),
          },
          types.isProxy,
        );
        if (!result.ok) {
          throw new Error('the builder refused its input');
        }
        return result.snapshot;
      };
      // A release that is not known to be free is dropped to a null fact and
      // counted in `dropped`; no list explains that count, so it cuts every
      // list and answers snapshot-truncated before the release rule is reached.
      const running = build({ releaseRunning: true, capacity: [capacityRow()] });
      expect(running.ops?.releaseRunning).toBeNull();
      expect(running.dropped).toBe(1);
      expect(codes(evaluate([dispatch('lane-a'), stop(RUN_ID)], { snapshot: running }))).toEqual([
        'snapshot-truncated',
        'snapshot-truncated',
      ]);
      expect(codes(evaluate([escalate('the owner must decide')], { snapshot: running }))).toEqual(['accepted']);
      const garbled = build({ releaseRunning: 'yes' });
      expect(garbled.ops?.releaseRunning).toBeNull();
      expect(codes(evaluate([dispatch('lane-a')], { snapshot: garbled }))).toEqual(['snapshot-truncated']);
      // A fact the builder never got drops nothing, so it answers facts-unknown.
      for (const ops of [undefined, null, {}, { releaseRunning: null, capacity: null }]) {
        const without = build(ops);
        expect(without.dropped, JSON.stringify(ops)).toBe(0);
        expect(codes(evaluate([dispatch('lane-a'), stop(RUN_ID)], { snapshot: without })), JSON.stringify(ops)).toEqual([
          'facts-unknown',
          'facts-unknown',
        ]);
      }
      // A well-formed block with a free release keeps the release and no drop.
      const kept = build({ releaseRunning: false, capacity: [capacityRow()] });
      expect(kept.dropped).toBe(0);
      expect(codes(evaluate([dispatch('lane-a'), stop(RUN_ID)], { snapshot: kept }))).toEqual(['accepted', 'accepted']);
    });

    it('refuses operations facts of a wrong type as malformed', () => {
      // The same input is accepted while its operations facts are well formed.
      expect(codes(againstOps(readyOps()))).toEqual(everyAction.map(() => 'accepted'));
      for (const ops of ['free', 7, true, []]) {
        expect(againstOps(ops), JSON.stringify(ops)).toEqual({ ok: false, reason: 'malformed-input' });
      }
      for (const releaseRunning of ['false', 0, 1, {}]) {
        expect(againstOps({ releaseRunning }), JSON.stringify(releaseRunning)).toEqual({
          ok: false,
          reason: 'malformed-input',
        });
      }
      const malformedCapacity = (
        capacity: unknown,
        label: string,
      ): void => {
        const result = evaluate([dispatch('lane-a')], {
          snapshot: snapshot({ units: readyUnits('lane-a'), ops: { releaseRunning: false, capacity } as OrchestratorSnapshot['ops'] }),
        });
        expect(result, label).toEqual({ ok: false, reason: 'malformed-input' });
      };
      const badCount = (overrides: Record<string, unknown>, label: string): void =>
        malformedCapacity([capacityRow(overrides as Parameters<typeof capacityRow>[0])], label);
      malformedCapacity('two hosts', 'a string is not a list');
      malformedCapacity(7, 'a number is not a list');
      malformedCapacity({ 0: capacityRow(), length: 1 }, 'an array-like object is not a list');
      malformedCapacity([null], 'a null row is not a record');
      malformedCapacity([[0, 2]], 'a list is not a record');
      malformedCapacity(['host-a'], 'a bare host name is not a record');
      badCount({ lanesInUse: '3' }, 'a string lane count');
      badCount({ lanesInUse: -1 }, 'a negative lane count');
      badCount({ lanesInUse: 1.5 }, 'a fractional lane count');
      badCount({ lanesMax: '2' }, 'a string lane bound');
      badCount({ lanesMax: -2 }, 'a negative lane bound');
      badCount({ lanesMax: 2.5 }, 'a fractional lane bound');
      for (const count of [Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
        badCount({ lanesInUse: count }, `${count} lanes in use`);
        badCount({ lanesMax: count }, `a lane bound of ${count}`);
      }
      malformedCapacity([{}], 'a row without its lane counts');
      malformedCapacity([{ host: 'host-a', lanesInUse: 0 }], 'a row without its lane bound');
      malformedCapacity([{ host: 'host-a', lanesMax: 2 }], 'a row without its lanes in use');
      malformedCapacity([capacityRow(), capacityRow({ lanesInUse: -1 })], 'a malformed row after a free one');
    });
  });
  describe('the untrusted input is read once through the plain-data snapshot', () => {
    function refuse(label: string, value: unknown): void {
      expect(evaluateProposals(asInput(value), types.isProxy), label).toEqual({ ok: false, reason: 'malformed-input' });
    }

    /** An input that is well formed apart from the operations facts it is given. */
    function inputWithOps(ops: unknown): OrchestratorPolicyInput {
      return asInput({
        proposals: [dispatch('lane-a')],
        snapshot: { ...snapshot({ units: readyUnits('lane-a') }), ops },
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
    }

    function capacityRows(count: number): ReturnType<typeof capacityRow>[] {
      return Array.from({ length: count }, (_, index) => capacityRow({ host: `host-${index}` }));
    }

    it('refuses null and undefined input as a typed result, never a throw', () => {
      expect(codes(evaluateProposals(inputWithOps(readyOps()), types.isProxy))).toEqual(['accepted']);
      refuse('null', null);
      refuse('undefined', undefined);
    });

    it('refuses a non-iterable, a sparse array and a lying array-like where an array is declared', () => {
      expect(codes(evaluateProposals(inputWithOps(readyOps()), types.isProxy))).toEqual(['accepted']);
      refuse('a string where the proposals list is declared', {
        proposals: 'dispatch',
        snapshot: snapshot(),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      refuse('a number where the proposals list is declared', {
        proposals: 7,
        snapshot: snapshot(),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      const holedRows = [capacityRow(), capacityRow({ host: 'host-b' })];
      delete holedRows[0];
      for (const [label, capacity] of [
        ['a sparse capacity list', holedRows],
        ['a capacity list of an enormous length', new Array(2 ** 32 - 1)],
        ['an array-like capacity of an enormous length', { length: Number.MAX_SAFE_INTEGER, 0: capacityRow() }],
      ] as const) {
        refuse(label, inputWithOps({ releaseRunning: false, capacity }));
      }
      const holed = [run(), run({ runId: SECOND_RUN_ID, workOrderId: 'wo-fleet-v2-lane-z-n1' })];
      delete holed[0];
      refuse('a sparse runs list', {
        proposals: [],
        snapshot: snapshot({ runs: holed as unknown as OrchestratorSnapshotRun[] }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      refuse('an array-like object where the proposals list is declared', {
        proposals: { length: Number.MAX_SAFE_INTEGER, 0: dispatch('lane-a') } as unknown as OrchestratorProposal[],
        snapshot: snapshot(),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
    });

    it('refuses a wrong primitive in either direction and a throwing getter inside the snapshot', () => {
      expect(codes(evaluateProposals(inputWithOps(readyOps()), types.isProxy))).toEqual(['accepted']);
      refuse('a number where a string is declared', {
        proposals: [],
        snapshot: snapshot({ takenAt: 5 as unknown as string }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      refuse('a string where a number is declared', {
        proposals: [],
        snapshot: snapshot({ crashedStarts: '0' as unknown as number }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      refuse('a getter inside the snapshot', {
        proposals: [],
        snapshot: {
          ...snapshot(),
          get takenAt(): string {
            throw new Error('hostile getter');
          },
        },
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      let getterRuns = 0;
      refuse('a throwing getter in the operations facts', inputWithOps({
        releaseRunning: false,
        get capacity(): never {
          getterRuns += 1;
          throw new Error('hostile getter');
        },
      }));
      expect(getterRuns).toBe(0);
    });

    it('refuses own prototype-polluting keys and a Proxy wrapping a valid-looking record', () => {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        const polluted = JSON.parse(JSON.stringify(snapshot())) as Record<string, unknown>;
        Object.defineProperty(polluted, key, {
          value: 'polluted',
          enumerable: true,
          writable: true,
          configurable: true,
        });
        refuse(`an own ${key} key in the snapshot`, {
          proposals: [],
          snapshot: polluted as unknown as OrchestratorSnapshot,
          mode: 'shadow',
          caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
        });
        const nested = JSON.parse(JSON.stringify(snapshot())) as {
          ops: { capacity: Record<string, unknown>[] };
        };
        Object.defineProperty(nested.ops.capacity[0], key, {
          value: 'polluted',
          enumerable: true,
          writable: true,
          configurable: true,
        });
        refuse(`an own ${key} key in a capacity row`, {
          proposals: [],
          snapshot: nested as unknown as OrchestratorSnapshot,
          mode: 'shadow',
          caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
        });
        const pollutedOps = Object.defineProperty(readyOps(), key, { value: {}, enumerable: true });
        refuse(`an own ${key} key in the operations facts`, inputWithOps(pollutedOps));
      }
      expect(codes(evaluateProposals(inputWithOps(readyOps()), types.isProxy))).toEqual(['accepted']);
      refuse('a Proxy as the operations facts', inputWithOps(new Proxy(readyOps(), {})));
      refuse('a Proxy as the capacity list', inputWithOps({ releaseRunning: false, capacity: new Proxy([capacityRow()], {}) }));
      const plain = {
        proposals: [],
        snapshot: snapshot(),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      };
      refuse('a Proxy wrapping a valid-looking record', new Proxy(plain, {}));
    });

    it('refuses a hostile stop fact as a typed result without running any getter', () => {
      expect(codes(evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: [run()] }) }))).toEqual(['accepted']);
      let getterRuns = 0;
      const withGetter = run();
      Object.defineProperty(withGetter, 'minutesInState', {
        get(): never {
          getterRuns += 1;
          throw new Error('hostile getter');
        },
        enumerable: true,
        configurable: true,
      });
      refuse('a throwing getter in a stop fact', {
        proposals: [stop(RUN_ID)],
        snapshot: snapshot({ runs: [withGetter] }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      expect(getterRuns).toBe(0);
      refuse('a Proxy as a pending intent record', {
        proposals: [stop(RUN_ID)],
        snapshot: snapshot({
          runs: [run({ pendingIntent: new Proxy({ step: 'stop', reconciliation: 'unread' } as const, {}) })],
        }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
      const polluted = Object.defineProperty({ step: 'stop', reconciliation: 'unread' }, '__proto__', {
        value: 'polluted',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      refuse('a prototype-polluting key in a pending intent record', {
        proposals: [stop(RUN_ID)],
        snapshot: snapshot({
          runs: [run({ pendingIntent: polluted as unknown as OrchestratorSnapshotRun['pendingIntent'] })],
        }),
        mode: 'shadow',
        caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
      });
    });

    /** The same plain data with every object wrapped so that any operation on it calls `touched`. */
    function watched(value: unknown, touched: () => void): unknown {
      if (typeof value !== 'object' || value === null) {
        return value;
      }
      const copy = Array.isArray(value)
        ? value.map((item) => watched(item, touched))
        : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, watched(item, touched)]));
      return new Proxy(copy, {
        get: (target, key, receiver) => (touched(), Reflect.get(target, key, receiver)),
        has: (target, key) => (touched(), Reflect.has(target, key)),
        ownKeys: (target) => (touched(), Reflect.ownKeys(target)),
        getPrototypeOf: (target) => (touched(), Reflect.getPrototypeOf(target)),
        getOwnPropertyDescriptor: (target, key) => (touched(), Reflect.getOwnPropertyDescriptor(target, key)),
      });
    }

    it('reads the raw input only inside the one plain-data snapshot, for an accepted and for a refused capacity list', async () => {
      const shared = await vi.importActual<typeof import('@fleet/shared')>('@fleet/shared');
      const snapshotSpy = vi.mocked(snapshotPlainData);
      for (const count of [8, 9]) {
        let touches = 0;
        let before = -1;
        let after = -1;
        // The detector below reports no Proxy, so the watched input is read
        // like plain data and every read of it is counted.
        const input = watched(inputWithOps({ releaseRunning: false, capacity: capacityRows(count) }), () => {
          touches += 1;
        });
        snapshotSpy.mockClear();
        snapshotSpy.mockImplementationOnce((...args) => {
          before = touches;
          const result = shared.snapshotPlainData(...args);
          after = touches;
          return result;
        });
        const result = evaluateProposals(asInput(input), () => false);
        expect(result.ok, `${count} rows`).toBe(count === 8);
        expect(snapshotSpy).toHaveBeenCalledTimes(1);
        expect(snapshotSpy.mock.calls[0]?.[0]).toBe(input);
        expect(before, 'nothing is read before the snapshot').toBe(0);
        expect(after, 'the snapshot reads the input').toBeGreaterThan(0);
        expect(touches, 'nothing is read after the snapshot').toBe(after);
      }
    });

    /** Evaluates `count` capacity rows and counts the key reads of the copied rows after the snapshot. */
    function rowReads(count: number): { result: OrchestratorPolicyResult; copied: number; reads: number } {
      const snapshotSpy = vi.mocked(snapshotPlainData);
      snapshotSpy.mockClear();
      const keys = vi.spyOn(Object, 'keys');
      const hasOwn = vi.spyOn(Object, 'hasOwn');
      try {
        const result = evaluateProposals(
          inputWithOps({ releaseRunning: false, capacity: capacityRows(count) }),
          types.isProxy,
        );
        const taken = snapshotSpy.mock.results[0]?.value as ReturnType<typeof snapshotPlainData>;
        if (!taken.ok) {
          throw new Error('the snapshot refused the input');
        }
        const copy = taken.value as { snapshot: { ops: { capacity: object[] } } };
        const rows = new Set<unknown>(copy.snapshot.ops.capacity);
        const reads = [...keys.mock.calls, ...hasOwn.mock.calls].filter(([target]) => rows.has(target)).length;
        return { result, copied: rows.size, reads };
      } finally {
        keys.mockRestore();
        hasOwn.mockRestore();
      }
    }

    it('accepts eight capacity rows and refuses nine from the length of the copy, before a row of it is read', () => {
      const eight = rowReads(8);
      expect(codes(eight.result)).toEqual(['accepted']);
      expect(eight.copied).toBe(8);
      // One key walk and two lane counts for each row.
      expect(eight.reads).toBe(24);
      const nine = rowReads(9);
      expect(nine.result).toEqual({ ok: false, reason: 'malformed-input' });
      expect(nine.copied).toBe(9);
      expect(nine.reads).toBe(0);
    });
  });
  describe('a snapshot built by the real builder', () => {
    function builtSnapshot(overrides: { findings?: number; dayStateBytes?: number; runs?: number } = {}): OrchestratorSnapshot {
      const runCount = overrides.runs ?? 12;
      const result = buildOrchestratorSnapshot(
        {
          takenAt: '2026-12-18T12:00:00.000Z',
          halt: 'clear',
          runs: Array.from({ length: runCount }, (_, index) => ({
            runId: `run-${String(index).padStart(26, '0')}`,
            workOrderId: `wo-fleet-v2-busy-${index}-n26a`,
            state: 'running',
            round: 0,
            parkReason: null,
            ownerHold: false,
            prNumber: null,
            minutesInState: 100,
            minutesSinceActivity: 20,
            stageLimitMinutes: 60,
            pendingIntent: 'none',
            stopMode: 'none',
          })),
          crashedStarts: 0,
          openPrs: [],
          units: [{ lane: 'lane-ready', ready: true, hold: false, tier2: false, fableReviewedBrief: false }],
          findings: Array.from({ length: overrides.findings ?? 20 }, (_, index) => ({ id: `finding-${index}`, acked: false })),
          sourcesUnavailable: [],
          ops: {
            // A letter that is no hexadecimal digit, so the text is plain text and keeps its length.
            dayState: 'x'.repeat(overrides.dayStateBytes ?? ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES),
            releaseRunning: false,
            capacity: [capacityRow()],
          },
        },
        types.isProxy,
      );
      if (!result.ok) {
        throw new Error('the builder refused its input');
      }
      return result.snapshot;
    }

    it('accepts a sensible dispatch, stop and acknowledgement against 20 findings, an 8 KiB day state and 12 runs', () => {
      const snap = builtSnapshot();
      expect(snap.findings).toHaveLength(20);
      expect(snap.runs).toHaveLength(12);
      expect(snap.ops?.dayState?.length).toBe(ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES);
      // The rendered text leaves findings out; every finding is still in the list.
      expect((snap.findingsOmitted ?? 0) > 0).toBe(true);
      const result = evaluate(
        [dispatch('lane-ready'), stop(`run-${'0'.repeat(26)}`), ack('finding-19')],
        { snapshot: snap },
      );
      expect(codes(result)).toEqual(['accepted', 'accepted', 'accepted']);
    });

    it('refuses an acknowledgement only when the findings list itself lost an item', () => {
      const snap = builtSnapshot({ findings: 20 });
      const cutFindings = { ...snap, findingsOmitted: (snap.findingsOmitted ?? 0) + 1 } as OrchestratorSnapshot;
      expect(codes(evaluate([ack('finding-3')], { snapshot: cutFindings }))).toEqual(['snapshot-truncated']);
      const fewFindings = builtSnapshot({ findings: ORCHESTRATOR_SNAPSHOT_FINDINGS_RENDER_MAX });
      expect(fewFindings.findingsOmitted).toBe(0);
      expect(codes(evaluate([ack('finding-3')], { snapshot: fewFindings }))).toEqual(['accepted']);
    });

    it('decides a cut per list: runs and units refuse a dispatch, findings do not, a cut no list explains refuses all', () => {
      const snap = builtSnapshot();
      const plan = (patch: Record<string, unknown>): OrchestratorSnapshot => ({ ...snap, ...patch }) as OrchestratorSnapshot;
      const dispatchLane = dispatch('lane-ready');
      expect(codes(evaluate([dispatchLane], { snapshot: plan({ runsOmitted: 1 }) }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([dispatchLane], { snapshot: plan({ droppedRuns: 1 }) }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([dispatchLane], { snapshot: plan({ unitsOmitted: 1 }) }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([stop(`run-${'0'.repeat(26)}`)], { snapshot: plan({ unitsOmitted: 1 }) }))).toEqual(['accepted']);
      expect(codes(evaluate([ack('finding-1')], { snapshot: plan({ runsOmitted: 5, unitsOmitted: 5 }) }))).toEqual(['accepted']);
      expect(codes(evaluate([dispatchLane], { snapshot: plan({ prsOmitted: 4, truncated: true }) }))).toEqual(['accepted']);
      expect(codes(evaluate([dispatchLane], { snapshot: plan({ truncated: true }) }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([ack('finding-1')], { snapshot: plan({ truncated: true }) }))).toEqual(['snapshot-truncated']);
    });

    it('refuses every list-dependent action for a dropped count no list accounts for, and only the named lists when it is explained', () => {
      const snap = builtSnapshot();
      const plan = (patch: Record<string, unknown>): OrchestratorSnapshot => ({ ...snap, ...patch }) as OrchestratorSnapshot;
      const runId = `run-${'0'.repeat(26)}`;
      // `dropped` above zero with every omission count at zero: lost, unexplained.
      const unexplained = plan({ truncated: false, dropped: 1 });
      expect(codes(evaluate([dispatch('lane-ready')], { snapshot: unexplained }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([stop(runId)], { snapshot: unexplained }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([ack('finding-1')], { snapshot: unexplained }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([escalate('the owner must decide')], { snapshot: unexplained }))).toEqual(['accepted']);
      // A loss the counts explain refuses only the lists they name.
      const explained = plan({ dropped: 3, droppedRuns: 2, droppedUnits: 1, runsOmitted: 2, unitsOmitted: 1 });
      expect(codes(evaluate([stop(runId)], { snapshot: explained }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([dispatch('lane-ready')], { snapshot: explained }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([ack('finding-1')], { snapshot: explained }))).toEqual(['accepted']);
      // One more dropped than the counts explain is unexplained again, so even the acknowledgement refuses.
      const partly = plan({ dropped: 4, droppedRuns: 2, droppedUnits: 1, runsOmitted: 2, unitsOmitted: 1 });
      expect(codes(evaluate([ack('finding-1')], { snapshot: partly }))).toEqual(['snapshot-truncated']);
      // A real snapshot with more than six findings and nothing lost still passes.
      expect(builtSnapshot({ findings: 20 }).dropped).toBe(0);
    });

    it('reads a string at the day-state bound and refuses one above it as malformed', () => {
      const atBound = builtSnapshot({ dayStateBytes: ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES });
      expect(codes(evaluate([escalate('the owner must decide')], { snapshot: atBound }))).toEqual(['accepted']);
      const above = {
        ...atBound,
        ops: { ...atBound.ops, dayState: 'd'.repeat(ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES + 1) },
      } as unknown as OrchestratorSnapshot;
      expect(evaluate([escalate('the owner must decide')], { snapshot: above })).toEqual({
        ok: false,
        reason: 'malformed-input',
      });
    });
  });

  describe('a stop is proposed only in a stoppable state', () => {
    it('accepts a stoppable state, a terminal state only with a recorded pull request, and refuses every other state and an unknown one', () => {
      const stoppable = new Set<string>(ORCHESTRATOR_STOPPABLE_STATES);
      for (const state of [...LANE_RUN_STATES, 'unheard-of-state']) {
        const terminal = state === 'merged' || state === 'stopped';
        const bare = codes(evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: [run({ state })] }) }));
        expect(bare, `${state} without a pull request`).toEqual([stoppable.has(state) ? 'accepted' : 'run-not-stoppable']);
        const withPr = codes(evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: [run({ state, prNumber: 9 })] }) }));
        expect(withPr, `${state} with a pull request`).toEqual([
          stoppable.has(state) || terminal ? 'accepted' : 'run-not-stoppable',
        ]);
      }
    });
  });

  describe('a stop is accepted only for a stuck run', () => {
    /** One stop proposal against one run built from the well-over fixture plus overrides. */
    function stopOn(overrides: Record<string, unknown> = {}): OrchestratorPolicyResult {
      return evaluate([stop(RUN_ID)], {
        snapshot: snapshot({ runs: [run(overrides as Partial<OrchestratorSnapshotRun>)] }),
      });
    }

    /** One stop proposal against two rows of the same run. */
    function stopOnRows(first: OrchestratorSnapshotRun, second: OrchestratorSnapshotRun): OrchestratorPolicyResult {
      return evaluate([stop(RUN_ID)], { snapshot: snapshot({ runs: [first, second] }) });
    }

    /** The fixture with one key deleted rather than set to null. */
    function withoutFact(base: OrchestratorSnapshotRun, key: string): OrchestratorSnapshotRun {
      const copy = { ...base } as Record<string, unknown>;
      delete copy[key];
      return copy as unknown as OrchestratorSnapshotRun;
    }

    it('refuses to stop a run whose timing, pending intent or stop mode is unknown', () => {
      expect(codes(stopOn())).toEqual(['accepted']);
      for (const key of ['minutesInState', 'minutesSinceActivity', 'stageLimitMinutes', 'pendingIntent', 'stopMode'] as const) {
        expect(codes(stopOn({ [key]: null })), `${key} null`).toEqual(['facts-unknown']);
        expect(codes(evaluate([stop(RUN_ID)], {
          snapshot: snapshot({ runs: [withoutFact(run(), key)] }),
        })), `${key} absent`).toEqual(['facts-unknown']);
      }
      // A minute count above the snapshot's bound is well typed but unknown to the stuck rule.
      for (const key of ['minutesInState', 'minutesSinceActivity', 'stageLimitMinutes'] as const) {
        expect(codes(stopOn({ [key]: ORCHESTRATOR_SNAPSHOT_MINUTES_MAX + 1 })), `${key} above bound`).toEqual([
          'facts-unknown',
        ]);
      }
      // The text 'none' is a known value in both facts.
      expect(codes(stopOn({ pendingIntent: 'none', stopMode: 'none' }))).toEqual(['accepted']);
    });

    it('stops only a run that is well over its limit and idle', () => {
      const cases: readonly [number, number, number, string][] = [
        [60, 60, 20, 'not-stuck'],
        [80, 60, 20, 'not-stuck'],
        [90, 60, 20, 'not-stuck'],
        [100, 60, 14, 'run-active'],
        [100, 60, 0, 'run-active'],
        [100, 60, 15, 'accepted'],
        [100, 60, 20, 'accepted'],
        [91, 60, 15, 'accepted'],
      ];
      for (const [minutesInState, stageLimitMinutes, minutesSinceActivity, expected] of cases) {
        expect(
          codes(stopOn({ minutesInState, stageLimitMinutes, minutesSinceActivity })),
          JSON.stringify([minutesInState, stageLimitMinutes, minutesSinceActivity]),
        ).toEqual([expected]);
      }
    });

    it('refuses a second stop of a run that is already stopping', () => {
      for (const stopMode of ['graceful', 'force'] as const) {
        expect(codes(stopOn({ stopMode })), stopMode).toEqual(['run-not-stoppable']);
        // A known stop mode wins over unknown run facts.
        expect(codes(stopOn({ stopMode, minutesInState: null, pendingIntent: null })), `${stopMode} with unknown facts`).toEqual([
          'run-not-stoppable',
        ]);
      }
      // A known pending intent other than 'none' refuses nothing by itself.
      for (const reconciliation of ['unread', 'ambiguous'] as const) {
        expect(codes(stopOn({ pendingIntent: { step: 'stop', reconciliation } })), reconciliation).toEqual(['accepted']);
      }
    });

    it('lets a stop of a terminal run with a pull request skip the stuck check', () => {
      for (const state of ['stopped', 'merged'] as const) {
        expect(codes(stopOn({ state, prNumber: 9 })), `${state} with pr`).toEqual(['accepted']);
        expect(codes(stopOn({ state, prNumber: null })), `${state} without pr`).toEqual(['run-not-stoppable']);
        expect(codes(stopOn({
          state,
          prNumber: 9,
          minutesInState: null,
          minutesSinceActivity: null,
          stageLimitMinutes: null,
          pendingIntent: null,
          stopMode: 'force',
        })), `${state} with unknown stop facts`).toEqual(['accepted']);
      }
      const terminal = run({ state: 'stopped', prNumber: 9, stopMode: 'force', minutesInState: null });
      const sequence = evaluate([stop(RUN_ID), close(WORK_ORDER_ID)], { snapshot: snapshot({ runs: [terminal] }) });
      expect(codes(sequence)).toEqual(['accepted', 'accepted']);
    });

    it('reads two rows of one run that differ only in a stop fact as a conflict', () => {
      const facts: readonly [string, unknown][] = [
        ['minutesInState', 101],
        ['minutesSinceActivity', 21],
        ['stageLimitMinutes', 61],
        ['pendingIntent', { step: 'stop', reconciliation: 'unread' }],
        ['stopMode', 'graceful'],
      ];
      for (const [key, changed] of facts) {
        expect(codes(stopOnRows(run(), run({ [key]: changed } as Partial<OrchestratorSnapshotRun>))), key).toEqual([
          'snapshot-conflict',
        ]);
      }
      // Equal rows collapse even when the pending-intent record is a distinct object.
      expect(codes(stopOnRows(
        run({ pendingIntent: { step: 'stop', reconciliation: 'ambiguous' } }),
        run({ pendingIntent: { step: 'stop', reconciliation: 'ambiguous' } }),
      ))).toEqual(['accepted']);
      expect(codes(stopOnRows(
        run({ pendingIntent: { step: 'stop', reconciliation: 'ambiguous' } }),
        run({ pendingIntent: { step: 'stop', reconciliation: 'unread' } }),
      ))).toEqual(['snapshot-conflict']);
    });

    it('reports the stop refusals at their place in the fixed order', () => {
      const unknownFacts = { minutesInState: null };
      const notStuck = { minutesInState: 60 };
      const active = { minutesSinceActivity: 14 };
      const stopping = { stopMode: 'force' as const };
      expect(codes(evaluate([stop(RUN_ID)], {
        mode: INVALID_MODE,
        snapshot: snapshot({ runs: [run(unknownFacts)] }),
      }))).toEqual(['mode-invalid']);
      expect(codes(evaluate([stop(RUN_ID)], {
        snapshot: snapshot({ runs: [run(unknownFacts)], sourcesUnavailable: ['runs'] }),
      }))).toEqual(['source-unavailable']);
      expect(codes(evaluate([stop('run-ZZZ')], {
        snapshot: snapshot({ runs: [run({ ownerHold: true, state: 'accepting', ...stopping })], ops: null }),
      }))).toEqual(['facts-unknown']);
      expect(codes(evaluate([stop('run-ZZZ')], {
        snapshot: snapshot({ runs: [run({ ownerHold: true, state: 'accepting', ...stopping })] }),
      }))).toEqual(['unknown-id']);
      expect(codes(stopOn({ ownerHold: true, state: 'accepting', ...stopping, ...unknownFacts }))).toEqual(['owner-hold']);
      expect(codes(stopOn({ state: 'accepting', ...stopping, ...unknownFacts }))).toEqual(['run-not-stoppable']);
      expect(codes(stopOn({ ...stopping, ...unknownFacts }))).toEqual(['run-not-stoppable']);
      expect(codes(stopOn({ ...notStuck, ...unknownFacts }))).toEqual(['facts-unknown']);
      expect(codes(stopOn({ ...active, ...unknownFacts }))).toEqual(['facts-unknown']);
      const caps = { ...DEFAULT_ORCHESTRATOR_TICK_CAPS, stop: 1 };
      const THIRD_RUN_ID = `run-${'E'.repeat(26)}`;
      const FOURTH_RUN_ID = `run-${'F'.repeat(26)}`;
      expect(codes(evaluate(
        [stop(RUN_ID), stop(SECOND_RUN_ID), stop(SECOND_RUN_ID), stop(THIRD_RUN_ID), stop(FOURTH_RUN_ID)],
        {
          snapshot: snapshot({
            runs: [
              run(),
              run({ runId: SECOND_RUN_ID, workOrderId: 'wo-fleet-v2-lane-y-n1', ...notStuck }),
              run({ runId: THIRD_RUN_ID, workOrderId: 'wo-fleet-v2-lane-z-n1', ...active }),
              run({ runId: FOURTH_RUN_ID, workOrderId: 'wo-fleet-v2-lane-w-n1' }),
            ],
          }),
          caps,
        },
      ))).toEqual(['accepted', 'not-stuck', 'not-stuck', 'run-active', 'cap-exceeded']);
      expect(codes(evaluate(
        [stop(RUN_ID), stop(RUN_ID), stop(SECOND_RUN_ID)],
        {
          snapshot: snapshot({
            runs: [run(), run({ runId: SECOND_RUN_ID, workOrderId: 'wo-fleet-v2-lane-z-n1' })],
          }),
          caps,
        },
      ))).toEqual(['accepted', 'duplicate-proposal', 'cap-exceeded']);
    });

    it('refuses a stop fact of a wrong type as malformed', () => {
      const badMinutes: unknown[] = ['100', 100.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, true, {}, []];
      for (const key of ['minutesInState', 'minutesSinceActivity', 'stageLimitMinutes'] as const) {
        for (const bad of badMinutes) {
          expect(stopOn({ [key]: bad }), `${key} ${String(bad)}`).toEqual({ ok: false, reason: 'malformed-input' });
        }
      }
      for (const bad of ['none ', 'forced', 0, false, {}, []]) {
        expect(stopOn({ stopMode: bad }), `stopMode ${String(bad)}`).toEqual({ ok: false, reason: 'malformed-input' });
      }
      for (const bad of [
        7,
        'unread',
        true,
        [],
        {},
        { step: 7, reconciliation: 'unread' },
        { step: 'stop', reconciliation: 'done' },
        { step: 'stop' },
        { reconciliation: 'unread' },
      ]) {
        expect(stopOn({ pendingIntent: bad }), `pendingIntent ${JSON.stringify(bad)}`).toEqual({
          ok: false,
          reason: 'malformed-input',
        });
      }
      // A malformed stop fact refuses the input even for a proposal that never stops the run.
      expect(evaluate([escalate('the owner must decide')], {
        snapshot: snapshot({ runs: [run({ stopMode: 'forced' } as unknown as Partial<OrchestratorSnapshotRun>)] }),
      })).toEqual({ ok: false, reason: 'malformed-input' });
    });
  });

  describe('one answer may not repeat or contradict an action', () => {
    it('refuses the second stop, resume, close or acknowledgement of the same target', () => {
      const snap = snapshot({
        runs: [
          run({ runId: RUN_ID, workOrderId: 'wo-fleet-v2-lane-a-n1', state: 'running' }),
          run({ runId: PARKED_RUN_ID, workOrderId: 'wo-fleet-v2-lane-b-n1', state: 'parked', parkReason: 'stale-base' }),
          run({ runId: TERMINAL_RUN_ID, workOrderId: WORK_ORDER_ID, state: 'stopped' }),
        ],
        findings: [finding()],
      });
      const result = evaluate(
        [
          stop(RUN_ID), stop(RUN_ID),
          resume(PARKED_RUN_ID), resume(PARKED_RUN_ID),
          close(WORK_ORDER_ID), close(WORK_ORDER_ID),
          ack('finding-1'), ack('finding-1'),
        ],
        { snapshot: snap },
      );
      expect(codes(result)).toEqual([
        'accepted', 'duplicate-proposal',
        'accepted', 'duplicate-proposal',
        'accepted', 'duplicate-proposal',
        'accepted', 'duplicate-proposal',
      ]);
    });

    it('refuses the second of a stop and a resume of one run, and a refused duplicate spends no cap', () => {
      const parkedRunning = snapshot({
        runs: [run({ runId: RUN_ID, state: 'running', parkReason: 'stale-base' })],
      });
      const stopFirst = evaluate([stop(RUN_ID), resume(RUN_ID)], { snapshot: parkedRunning });
      expect(verdict(stopFirst, 0).code).toBe('accepted');
      expect(verdict(stopFirst, 1).code).toBe('run-not-parked');
      const parked = snapshot({ runs: [run({ runId: PARKED_RUN_ID, state: 'parked', parkReason: 'stale-base' })] });
      const resumeFirst = evaluate([resume(PARKED_RUN_ID), stop(PARKED_RUN_ID)], { snapshot: parked });
      expect(verdict(resumeFirst, 0).code).toBe('accepted');
      expect(verdict(resumeFirst, 1).code).toBe('run-not-stoppable');
      // No state is both stoppable and parked, so the state rules alone refuse the
      // second of a stop and a resume of one run; no separate conflict code exists.
      const caps = { ...DEFAULT_ORCHESTRATOR_TICK_CAPS, stop: 1 };
      const capped = evaluate([stop(RUN_ID), stop(RUN_ID), stop(SECOND_RUN_ID)], {
        snapshot: snapshot({ runs: [run(), run({ runId: SECOND_RUN_ID, workOrderId: 'wo-fleet-v2-lane-z-n1' })] }),
        caps,
      });
      expect(codes(capped)).toEqual(['accepted', 'duplicate-proposal', 'cap-exceeded']);
    });
  });
});
