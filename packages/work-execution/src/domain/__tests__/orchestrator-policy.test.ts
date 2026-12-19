import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { OrchestratorProposal } from '../orchestrator-proposal.js';
import {
  ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES,
  ORCHESTRATOR_SNAPSHOT_FINDINGS_RENDER_MAX,
  ORCHESTRATOR_STOPPABLE_STATES,
  buildOrchestratorSnapshot,
} from '../orchestrator-snapshot.js';
import { LANE_RUN_STATES } from '../value-objects/LaneRunState.vo.js';
import type {
  OrchestratorSnapshot,
  OrchestratorSnapshotCapacity,
  OrchestratorSnapshotFinding,
  OrchestratorSnapshotRun,
  OrchestratorSnapshotUnit,
} from '../orchestrator-snapshot.js';
import {
  DEFAULT_ORCHESTRATOR_TICK_CAPS,
  ORCHESTRATOR_ACTION_FACTS,
  ORCHESTRATOR_TICK_TOTAL_CAP,
  evaluateProposals,
  type OrchestratorFact,
  type OrchestratorPolicyActionKind,
  type OrchestratorPolicyInput,
  type OrchestratorPolicyResult,
  type OrchestratorTickCaps,
  type OrchestratorTickMode,
  type OrchestratorVerdict,
} from '../orchestrator-policy.js';

const RUN_ID = `run-${'A'.repeat(26)}`;
const SECOND_RUN_ID = `run-${'B'.repeat(26)}`;
const PARKED_RUN_ID = `run-${'C'.repeat(26)}`;
const TERMINAL_RUN_ID = `run-${'D'.repeat(26)}`;
const THIRD_RUN_ID = `run-${'E'.repeat(26)}`;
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
    truncated: false,
    dropped: 0,
    ops: {
      releaseRunning: false,
      // Eight free lanes: the per-tick caps, not the capacity, decide the base
      // rows that dispatch several lanes.
      capacity: [{ host: 'host-a', lanesInUse: 0, lanesMax: 8, gateSlots: 4 }],
    },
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
    minutesInState: 31,
    minutesSinceActivity: 15,
    stageLimitMinutes: 20,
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
    const proposals = [
      dispatch('lane-ready'),
      stop(RUN_ID),
      resume(PARKED_RUN_ID),
      close(WORK_ORDER_ID),
      ack('finding-1'),
      escalate('the owner must decide'),
    ];
    const ready = snapshot({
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
    });
    const results = proposals.map((proposal) => evaluate([proposal], { snapshot: ready }));

    expect(results.map((result) => codes(result))).toEqual([
      ['accepted'],
      ['accepted'],
      ['accepted'],
      ['accepted'],
      ['accepted'],
      ['accepted'],
    ]);
    expect(results.flatMap((result) => verdicts(result)).map((entry) => entry.index)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(results.flatMap((result) => verdicts(result)).every((entry) => entry.accepted)).toBe(true);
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
      column: 'unavailable' | 'truncated' | 'conflict' | 'missing-field',
    ): unknown {
      const copy = JSON.parse(JSON.stringify(base)) as Record<string, unknown> & {
        sourcesUnavailable: string[];
      };
      const list = copy[fact] as Record<string, unknown>[];
      if (column === 'unavailable') {
        copy.sourcesUnavailable = [fact];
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

    it('lists the facts of every action in one table: dispatch needs units and runs, nothing else needs more than its list', () => {
      expect(ORCHESTRATOR_ACTION_FACTS).toEqual({
        dispatch: ['units', 'runs', 'release', 'capacity'],
        stop: ['runs', 'release'],
        resume: ['runs', 'release'],
        close: ['runs', 'release'],
        ackFinding: ['findings'],
        escalateToOwner: [],
      });
    });

    it('matrix: action x fact x {available, unavailable, truncated, duplicate with a conflict, missing field}: only the known column accepts', () => {
      for (const kind of KINDS) {
        const { proposal, base } = known(kind);
        expect(codes(evaluate([proposal], { snapshot: base })), `${kind} known`).toEqual(['accepted']);
        for (const fact of ['runs', 'units', 'findings'] as const) {
          if (!ORCHESTRATOR_ACTION_FACTS[kind].includes(fact)) {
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
            minutesInState: 31,
            minutesSinceActivity: 15,
            stageLimitMinutes: 20,
            pendingIntent: 'none',
            stopMode: 'none',
          })),
          crashedStarts: 0,
          openPrs: [],
          units: [{ lane: 'lane-ready', ready: true, hold: false, tier2: false, fableReviewedBrief: false }],
          findings: Array.from({ length: overrides.findings ?? 20 }, (_, index) => ({ id: `finding-${index}`, acked: false })),
          sourcesUnavailable: [],
          ops: {
            releaseRunning: false,
            capacity: [{ host: 'host-a', lanesInUse: 0, lanesMax: 2, gateSlots: 4 }],
            dayState: 'd'.repeat(overrides.dayStateBytes ?? ORCHESTRATOR_SNAPSHOT_DAY_STATE_MAX_BYTES),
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
  describe('operations facts, capacity, the tick cap and stuck stops', () => {
    type OptionalRunFact =
      'minutesInState' | 'minutesSinceActivity' | 'stageLimitMinutes' | 'pendingIntent' | 'stopMode';

    function withoutOperations(): OrchestratorSnapshot {
      const copy = { ...snapshot() };
      delete copy.ops;
      return copy;
    }

    function withoutRunFact(key: OptionalRunFact): OrchestratorSnapshotRun {
      const copy: Partial<OrchestratorSnapshotRun> = { ...run() };
      delete copy[key];
      return copy as OrchestratorSnapshotRun;
    }

    function fourOperationsProposals(): readonly OrchestratorProposal[] {
      return [dispatch('lane-a'), stop(RUN_ID), resume(PARKED_RUN_ID), close(WORK_ORDER_ID)];
    }

    function operationsSnapshot(
      releaseRunning: boolean | null,
      capacity: readonly OrchestratorSnapshotCapacity[] | null | undefined,
    ): OrchestratorSnapshot {
      return snapshot({
        ops: { releaseRunning, capacity },
        units: readyUnits('lane-a'),
        runs: [
          run({ runId: RUN_ID, workOrderId: 'wo-fleet-v2-lane-a-n1' }),
          run({
            runId: PARKED_RUN_ID,
            workOrderId: 'wo-fleet-v2-lane-b-n1',
            state: 'parked',
            parkReason: 'stale-base',
          }),
          run({
            runId: TERMINAL_RUN_ID,
            workOrderId: WORK_ORDER_ID,
            state: 'stopped',
          }),
        ],
      });
    }

    it('refuses dispatch, stop, resume and close when the operations facts are absent', () => {
      const result = evaluate(fourOperationsProposals(), {
        snapshot: withoutOperations(),
      });

      expect(codes(result)).toEqual(['facts-unknown', 'facts-unknown', 'facts-unknown', 'facts-unknown']);
    });

    it('refuses dispatch, stop, resume and close when the release state is unknown', () => {
      const capacity = [{ host: 'host-a', lanesInUse: 0, lanesMax: 2, gateSlots: 4 }];
      const unknown = evaluate(fourOperationsProposals(), {
        snapshot: operationsSnapshot(null, capacity),
      });
      expect(codes(unknown)).toEqual(['facts-unknown', 'facts-unknown', 'facts-unknown', 'facts-unknown']);

      const running = evaluate([dispatch('lane-a')], {
        snapshot: operationsSnapshot(true, capacity),
      });
      expect(codes(running)).toEqual(['facts-unknown']);
    });

    it('refuses a dispatch when every host is full and when the capacity is unknown', () => {
      const full = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          ops: {
            releaseRunning: false,
            capacity: [
              { host: 'host-a', lanesInUse: 2, lanesMax: 2, gateSlots: 4 },
              { host: 'host-b', lanesInUse: 3, lanesMax: 3, gateSlots: 4 },
            ],
          },
        }),
      });
      expect(codes(full)).toEqual(['no-capacity']);

      const unknownCount = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          ops: {
            releaseRunning: false,
            capacity: [{ host: 'host-a', lanesInUse: null, lanesMax: 2, gateSlots: 4 }],
          },
        }),
      });
      expect(codes(unknownCount)).toEqual(['facts-unknown']);

      const empty = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          ops: { releaseRunning: false, capacity: [] },
        }),
      });
      expect(codes(empty)).toEqual(['facts-unknown']);

      const free = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          units: readyUnits('lane-a'),
          ops: {
            releaseRunning: false,
            capacity: [
              { host: 'host-a', lanesInUse: 2, lanesMax: 2, gateSlots: 0 },
              { host: 'host-b', lanesInUse: 0, lanesMax: 1, gateSlots: 0 },
            ],
          },
        }),
      });
      expect(codes(free)).toEqual(['accepted']);
    });

    it('counts the dispatches of this tick against the free lanes of the hosts', () => {
      const oneFreeLane = snapshot({
        units: readyUnits('lane-a', 'lane-b'),
        ops: {
          releaseRunning: false,
          capacity: [{ host: 'host-a', lanesInUse: 1, lanesMax: 2, gateSlots: 4 }],
        },
      });
      expect(codes(evaluate([dispatch('lane-a'), dispatch('lane-b')], { snapshot: oneFreeLane }))).toEqual([
        'accepted',
        'no-capacity',
      ]);

      const twoFreeLanes = snapshot({
        units: readyUnits('lane-a', 'lane-b'),
        ops: {
          releaseRunning: false,
          capacity: [
            { host: 'host-a', lanesInUse: 1, lanesMax: 2, gateSlots: 4 },
            { host: 'host-b', lanesInUse: 0, lanesMax: 1, gateSlots: 4 },
          ],
        },
      });
      expect(codes(evaluate([dispatch('lane-a'), dispatch('lane-b')], { snapshot: twoFreeLanes }))).toEqual([
        'accepted',
        'accepted',
      ]);
    });

    it('counts each host only once, so a duplicate host does not inflate the free-lane pool', () => {
      const duplicateHost = snapshot({
        units: readyUnits('lane-a', 'lane-b'),
        ops: {
          releaseRunning: false,
          // host-a appears twice, each claiming one free lane. The host has only
          // one free lane, so the second dispatch must be refused.
          capacity: [
            { host: 'host-a', lanesInUse: 0, lanesMax: 1, gateSlots: 4 },
            { host: 'host-a', lanesInUse: 0, lanesMax: 1, gateSlots: 4 },
          ],
        },
      });
      expect(
        codes(evaluate([dispatch('lane-a'), dispatch('lane-b')], { snapshot: duplicateHost })),
      ).toEqual(['accepted', 'no-capacity']);
    });

    it('never lets an unknown operations fact explain a loss of another list', () => {
      const lostRun = snapshot({
        dropped: 1,
        runsOmitted: 0,
        unitsOmitted: 0,
        findingsOmitted: 0,
        prsOmitted: 0,
        units: readyUnits('lane-a'),
        ops: { releaseRunning: false, capacity: null },
        runs: [
          run({ runId: TERMINAL_RUN_ID, workOrderId: WORK_ORDER_ID, state: 'stopped' }),
          run({ runId: RUN_ID, workOrderId: null, state: 'running' }),
        ],
      });
      // The close depends on the runs and the release state, both known here:
      // the lost work-order id of the active run is accounted for by nothing,
      // so the runs are cut and the close is refused.
      expect(codes(evaluate([close(WORK_ORDER_ID)], { snapshot: lostRun }))).toEqual(['snapshot-truncated']);
      // The dispatch depends on the unknown capacity fact, so the loss is
      // accounted for by it and the dispatch is refused for the unknown fact.
      expect(codes(evaluate([dispatch('lane-a')], { snapshot: lostRun }))).toEqual(['facts-unknown']);
      // A known capacity leaves the loss unexplained for every action.
      const knownCapacity = {
        ...lostRun,
        ops: { releaseRunning: false, capacity: [{ host: 'host-a', lanesInUse: 0, lanesMax: 1, gateSlots: 4 }] },
      };
      expect(codes(evaluate([close(WORK_ORDER_ID)], { snapshot: knownCapacity }))).toEqual(['snapshot-truncated']);
      expect(codes(evaluate([dispatch('lane-a')], { snapshot: knownCapacity }))).toEqual(['snapshot-truncated']);
    });

    it('refuses the sixth accepted proposal of a tick and counts only accepted ones', () => {
      expect(ORCHESTRATOR_TICK_TOTAL_CAP).toBe(5);
      const result = evaluate(
        [
          dispatch('lane-a'),
          dispatch('lane-b'),
          stop(RUN_ID),
          resume(PARKED_RUN_ID),
          dispatch('lane-unknown'),
          ack('finding-1'),
          escalate('the owner must decide'),
        ],
        {
          snapshot: snapshot({
            units: readyUnits('lane-a', 'lane-b'),
            runs: [
              run({ runId: RUN_ID, workOrderId: 'wo-fleet-v2-lane-c-n1' }),
              run({
                runId: PARKED_RUN_ID,
                workOrderId: 'wo-fleet-v2-lane-d-n1',
                state: 'parked',
                parkReason: 'stale-base',
              }),
            ],
            findings: [finding()],
          }),
        },
      );

      expect(codes(result)).toEqual([
        'accepted',
        'accepted',
        'accepted',
        'accepted',
        'unknown-id',
        'accepted',
        'total-cap-exceeded',
      ]);
    });

    it('refuses to stop a run whose time in state, limit or activity is unknown', () => {
      for (const key of ['minutesInState', 'minutesSinceActivity', 'stageLimitMinutes'] as const) {
        const absent = evaluate([stop(RUN_ID)], {
          snapshot: snapshot({ runs: [withoutRunFact(key)] }),
        });
        expect(codes(absent), `${key} absent`).toEqual(['facts-unknown']);

        const nullValue = evaluate([stop(RUN_ID)], {
          snapshot: snapshot({ runs: [run({ [key]: null })] }),
        });
        expect(codes(nullValue), `${key} null`).toEqual(['facts-unknown']);
      }
    });

    it('refuses to stop a run whose pending intent or stop mode is unknown', () => {
      for (const key of ['pendingIntent', 'stopMode'] as const) {
        const absent = evaluate([stop(RUN_ID)], {
          snapshot: snapshot({ runs: [withoutRunFact(key)] }),
        });
        expect(codes(absent), `${key} absent`).toEqual(['facts-unknown']);

        const nullValue = evaluate([stop(RUN_ID)], {
          snapshot: snapshot({ runs: [run({ [key]: null })] }),
        });
        expect(codes(nullValue), `${key} null`).toEqual(['facts-unknown']);
      }

      for (const stopMode of ['graceful', 'force'] as const) {
        const result = evaluate([stop(RUN_ID)], {
          snapshot: snapshot({ runs: [run({ stopMode })] }),
        });
        expect(codes(result), stopMode).toEqual(['run-not-stoppable']);
      }
    });

    it('refuses to stop a run that is within its limit, only just over it, or still active, and accepts one that is over 1.5 times its limit and idle', () => {
      const within = evaluate([stop(RUN_ID)], {
        snapshot: snapshot({
          runs: [run({ minutesInState: 20, stageLimitMinutes: 20 })],
        }),
      });
      expect(codes(within)).toEqual(['not-stuck']);

      const justOver = evaluate([stop(RUN_ID)], {
        snapshot: snapshot({
          runs: [run({ minutesInState: 21, stageLimitMinutes: 20 })],
        }),
      });
      expect(codes(justOver)).toEqual(['not-stuck']);

      const active = evaluate([stop(RUN_ID)], {
        snapshot: snapshot({
          runs: [run({ minutesInState: 40, minutesSinceActivity: 14 })],
        }),
      });
      expect(codes(active)).toEqual(['run-active']);

      const wellOver = evaluate([stop(RUN_ID)], {
        snapshot: snapshot({
          runs: [run({ minutesInState: 31, minutesSinceActivity: 15 })],
        }),
      });
      expect(codes(wellOver)).toEqual(['accepted']);
    });

    it('lets a stop of a terminal run with a pull request skip the stuck check', () => {
      const terminal = evaluate([stop(RUN_ID)], {
        snapshot: snapshot({
          runs: [
            run({
              state: 'stopped',
              prNumber: 42,
              minutesInState: null,
              minutesSinceActivity: null,
              stageLimitMinutes: null,
            }),
          ],
        }),
      });
      expect(codes(terminal)).toEqual(['accepted']);

      const parked = evaluate([stop(RUN_ID)], {
        snapshot: snapshot({
          runs: [run({ state: 'parked', parkReason: 'stale-base' })],
        }),
      });
      expect(codes(parked)).toEqual(['run-not-stoppable']);
    });

    it('reports exactly one code for a proposal in the fixed order of precedence', () => {
      const modeFirst = evaluate([dispatch('lane-a')], {
        mode: INVALID_MODE,
        snapshot: { ...withoutOperations(), halt: 'halted' },
      });
      expect(codes(modeFirst)).toEqual(['mode-invalid']);

      const sourceFirst = evaluate([dispatch('lane-a')], {
        snapshot: {
          ...withoutOperations(),
          halt: 'halted',
          sourcesUnavailable: ['units'],
        },
      });
      expect(codes(sourceFirst)).toEqual(['source-unavailable']);

      const factsFirst = evaluate([dispatch('lane-a')], {
        snapshot: { ...withoutOperations(), halt: 'halted' },
      });
      expect(codes(factsFirst)).toEqual(['facts-unknown']);

      const haltFirst = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({ halt: 'halted', units: readyUnits('lane-a') }),
      });
      expect(codes(haltFirst)).toEqual(['halted']);
    });

    it('keeps the base unit rows accepted once their fixtures carry the operations facts', () => {
      const proposals = [
        dispatch('lane-ready'),
        stop(RUN_ID),
        resume(PARKED_RUN_ID),
        close(WORK_ORDER_ID),
        ack('finding-1'),
        escalate('the owner must decide'),
      ];
      const ready = snapshot({
        units: readyUnits('lane-ready'),
        runs: [
          run({ runId: RUN_ID, workOrderId: 'wo-fleet-v2-lane-a-n1' }),
          run({
            runId: PARKED_RUN_ID,
            workOrderId: 'wo-fleet-v2-lane-b-n1',
            state: 'parked',
            parkReason: 'stale-base',
          }),
          run({
            runId: TERMINAL_RUN_ID,
            workOrderId: WORK_ORDER_ID,
            state: 'stopped',
          }),
        ],
        findings: [finding()],
      });
      const results = proposals.map((proposal) => evaluate([proposal], { snapshot: ready }));

      expect(results.map((result) => codes(result))).toEqual([
        ['accepted'],
        ['accepted'],
        ['accepted'],
        ['accepted'],
        ['accepted'],
        ['accepted'],
      ]);
    });

    it('extends the base fact table instead of adding a second one', () => {
      expect(ORCHESTRATOR_ACTION_FACTS).toEqual({
        dispatch: ['units', 'runs', 'release', 'capacity'],
        stop: ['runs', 'release'],
        resume: ['runs', 'release'],
        close: ['runs', 'release'],
        ackFinding: ['findings'],
        escalateToOwner: [],
      });
      expect(Object.keys(ORCHESTRATOR_ACTION_FACTS)).toHaveLength(6);
    });

    it('decides a proposal list against a real snapshot built by buildOrchestratorSnapshot', () => {
      const build = (
        releaseRunning: boolean,
        lanesInUse: number,
        extraRuns: readonly unknown[] = [],
      ): OrchestratorSnapshot => {
        const result = buildOrchestratorSnapshot(
          {
            takenAt: '2026-12-18T12:00:00.000Z',
            halt: 'clear',
            runs: [
              {
                runId: RUN_ID,
                workOrderId: 'wo-fleet-v2-lane-a-n1',
                state: 'running',
                round: 0,
                parkReason: null,
                ownerHold: false,
                prNumber: null,
                minutesInState: 31,
                minutesSinceActivity: 15,
                stageLimitMinutes: 20,
                pendingIntent: 'none',
                stopMode: 'none',
              },
              {
                runId: SECOND_RUN_ID,
                workOrderId: 'wo-fleet-v2-lane-b-n1',
                state: 'running',
                round: 0,
                parkReason: null,
                ownerHold: false,
                prNumber: null,
                minutesInState: 31,
                minutesSinceActivity: 15,
                stageLimitMinutes: 20,
                pendingIntent: 'none',
                stopMode: 'none',
              },
              {
                runId: THIRD_RUN_ID,
                workOrderId: 'wo-fleet-v2-lane-c-n1',
                state: 'running',
                round: 0,
                parkReason: null,
                ownerHold: false,
                prNumber: null,
                minutesInState: 20,
                minutesSinceActivity: 15,
                stageLimitMinutes: 20,
                pendingIntent: 'none',
                stopMode: 'none',
              },
              ...extraRuns,
            ],
            crashedStarts: 0,
            openPrs: [],
            units: [
              {
                lane: 'lane-ready',
                ready: true,
                hold: false,
                tier2: false,
                fableReviewedBrief: false,
              },
              {
                lane: 'lane-second',
                ready: true,
                hold: false,
                tier2: false,
                fableReviewedBrief: false,
              },
            ],
            findings: [
              { id: 'finding-1', acked: false },
              { id: 'finding-2', acked: false },
            ],
            sourcesUnavailable: [],
            ops: {
              releaseRunning,
              capacity: [{ host: 'host-a', lanesInUse, lanesMax: 2, gateSlots: 4 }],
            },
          },
          types.isProxy,
        );
        if (!result.ok) {
          throw new Error('the builder refused its input');
        }
        return result.snapshot;
      };

      const known = build(false, 0);
      expect(
        codes(
          evaluate(
            [
              dispatch('lane-ready'),
              dispatch('lane-second'),
              stop(RUN_ID),
              stop(SECOND_RUN_ID),
              stop(THIRD_RUN_ID),
              ack('finding-1'),
              ack('finding-2'),
            ],
            { snapshot: known },
          ),
        ),
      ).toEqual(['accepted', 'accepted', 'accepted', 'accepted', 'not-stuck', 'accepted', 'total-cap-exceeded']);

      const releaseUnknown = build(true, 0);
      expect(
        codes(
          evaluate([dispatch('lane-ready'), stop(RUN_ID)], {
            snapshot: releaseUnknown,
          }),
        ),
      ).toEqual(['facts-unknown', 'facts-unknown']);

      const full = build(false, 2);
      expect(codes(evaluate([dispatch('lane-ready')], { snapshot: full }))).toEqual(['no-capacity']);
    });
  });

  describe('hostile operations input', () => {
    it('refuses malformed operations and run facts instead of reading them as known', () => {
      const malformedSnapshots: OrchestratorSnapshot[] = [
        { ...snapshot(), ops: 7 } as unknown as OrchestratorSnapshot,
        {
          ...snapshot(),
          ops: { releaseRunning: false, capacity: {} },
        } as unknown as OrchestratorSnapshot,
        {
          ...snapshot(),
          ops: {
            releaseRunning: false,
            capacity: { 0: { host: 'host-a', lanesInUse: 0, lanesMax: 1 }, length: 1 },
          },
        } as unknown as OrchestratorSnapshot,
        {
          ...snapshot(),
          ops: {
            releaseRunning: false,
            capacity: [{ host: 'host-a', lanesInUse: 'one', lanesMax: 2 }],
          },
        } as unknown as OrchestratorSnapshot,
      ];
      for (const malformed of malformedSnapshots) {
        expect(evaluate([dispatch('lane-a')], { snapshot: malformed })).toEqual({
          ok: false,
          reason: 'malformed-input',
        });
      }

      for (const malformedRun of [
        run({ minutesInState: 'many' as unknown as number }),
        run({ pendingIntent: 'later' as unknown as 'none' }),
        run({ stopMode: 'later' as unknown as 'none' }),
      ]) {
        expect(
          evaluate([stop(RUN_ID)], {
            snapshot: snapshot({ runs: [malformedRun] }),
          }),
        ).toEqual({
          ok: false,
          reason: 'malformed-input',
        });
      }
    });

    it('refuses an accessor, Proxy, prototype-polluting key, array hole or enormous capacity list', () => {
      let getterRan = false;
      const accessor = {
        get releaseRunning(): boolean {
          getterRan = true;
          return false;
        },
        capacity: [],
      };
      const accessorResult = evaluateProposals(
        asInput({
          proposals: [dispatch('lane-a')],
          snapshot: snapshot({
            ops: accessor as unknown as OrchestratorSnapshot['ops'],
          }),
          mode: 'shadow',
          caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
        }),
        types.isProxy,
      );
      expect(accessorResult).toEqual({ ok: false, reason: 'malformed-input' });
      expect(getterRan).toBe(false);

      const proxied = evaluateProposals(
        asInput({
          proposals: [dispatch('lane-a')],
          snapshot: snapshot({
            ops: new Proxy({ releaseRunning: false, capacity: [] }, {}),
          }),
          mode: 'shadow',
          caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
        }),
        types.isProxy,
      );
      expect(proxied).toEqual({ ok: false, reason: 'malformed-input' });

      const polluting = { releaseRunning: false, capacity: [] } as Record<string, unknown>;
      Object.defineProperty(polluting, '__proto__', {
        value: { polluted: true },
        enumerable: true,
      });
      const pollutedResult = evaluateProposals(
        asInput({
          proposals: [dispatch('lane-a')],
          snapshot: snapshot({
            ops: polluting as unknown as OrchestratorSnapshot['ops'],
          }),
          mode: 'shadow',
          caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
        }),
        types.isProxy,
      );
      expect(pollutedResult).toEqual({ ok: false, reason: 'malformed-input' });

      const hole = new Array(1);
      const holeResult = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          ops: {
            releaseRunning: false,
            capacity: hole,
          } as unknown as OrchestratorSnapshot['ops'],
        }),
      });
      expect(holeResult).toEqual({ ok: false, reason: 'malformed-input' });

      const enormous = new Array(100_000);
      const enormousResult = evaluate([dispatch('lane-a')], {
        snapshot: snapshot({
          ops: {
            releaseRunning: false,
            capacity: enormous,
          } as unknown as OrchestratorSnapshot['ops'],
        }),
      });
      expect(enormousResult).toEqual({ ok: false, reason: 'malformed-input' });
    });
  });
});
