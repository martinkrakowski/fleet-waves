import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { OrchestratorProposal } from '../orchestrator-proposal.js';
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
      snapshot: snapshot({ runs: [run({ state: 'running' })] }),
    });
    expect(verdict(running, 0)).toEqual({ index: 0, accepted: false, code: 'run-not-parked' });

    const stopped = evaluate([resume(RUN_ID)], {
      snapshot: snapshot({ runs: [run({ state: 'stopped' })] }),
    });
    expect(verdict(stopped, 0)).toEqual({ index: 0, accepted: false, code: 'run-not-parked' });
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
        dispatch: ['units', 'runs'],
        stop: ['runs'],
        resume: ['runs'],
        close: ['runs'],
        ackFinding: ['findings'],
        escalateToOwner: [],
      });
    });

    it('matrix: action x fact x {available, unavailable, truncated, duplicate with a conflict, missing field}: only the known column accepts', () => {
      for (const kind of KINDS) {
        const { proposal, base } = known(kind);
        expect(codes(evaluate([proposal], { snapshot: base })), `${kind} known`).toEqual(['accepted']);
        for (const fact of ORCHESTRATOR_ACTION_FACTS[kind]) {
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
});
