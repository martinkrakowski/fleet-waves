// LB7-1: `derivePlanBacklog` — backlog stages and plan progress over a derived
// `WorkBoard` plus plan facts. Every input crosses `snapshotPlainData` with a
// required `types.isProxy` detector, so each hostile shape is a typed refusal
// with zero Proxy traps and zero getter invocations.
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  BACKLOG_STAGES,
  MAX_BACKLOG_LANES_PER_PLAN,
  MAX_BACKLOG_PLANS,
  derivePlanBacklog,
} from '../domain/plan-backlog.js';
import { BACKLOG_STAGES as BACKLOG_STAGES_ROOT, derivePlanBacklog as derivePlanBacklogRoot } from '../index.js';

const ISO = '2026-11-01T12:00:00.000Z';
const P = 'proj';
const PLAN = 'plan-1';

// --- Result typing ---------------------------------------------------------

type BacklogEntry = {
  laneId: string;
  stage: string;
  briefFailed: boolean;
  briefRead: boolean;
  blocked: boolean;
  blockedBy: { ref: { laneId: string }; reason: string }[];
};
type Progress = {
  done: number; inFlight: number; waiting: number; queued: number;
  dropped: number; deferred: number;
  stages: Record<string, number>;
  activeBlockers: number;
};
type Ok = {
  ok: true;
  backlog: {
    plansRead: boolean;
    plans: { projectId: string; planId: string; lanes: BacklogEntry[]; progress: Progress }[];
  };
};
type Refusal = { ok: false; reason: string };

// --- Fixtures --------------------------------------------------------------

function source(status: 'read' | 'not-read' = 'read'): Record<string, unknown> {
  return { source: 'plans', repository: null, readAtIso: ISO, status };
}

function planLane(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    laneId: 'l1',
    aliases: [],
    status: 'planned',
    scope: 'scope',
    packages: [],
    sharedFiles: [],
    tier: 1,
    after: [],
    decisions: [],
    brief: null,
    ...overrides,
  };
}

function planFact(
  lanes: Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    projectId: P,
    planId: PLAN,
    revision: 3,
    lanes,
    decisions: [],
    exclusiveOrder: [],
    ...overrides,
  };
}

function planCard(laneId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: `plan:${P}/${PLAN}/${laneId}`,
    ref: { kind: 'plan', projectId: P, planId: PLAN, laneId },
    label: laneId,
    projectId: P,
    planId: PLAN,
    planStatus: 'planned',
    tier: 1,
    scope: 'scope',
    packages: [],
    workOrderIds: [],
    started: false,
    placement: 'queued',
    done: null,
    waitingOn: [],
    notRead: [],
    step: null,
    stepText: null,
    seat: null,
    round: null,
    pullRequests: [],
    reviewCounts: null,
    badges: [],
    waitsOn: [],
    waitCounts: { blocked: 0, unknown: 0, clear: 0 },
    firstBlocker: null,
    summary: '',
    ...overrides,
  };
}

function board(
  lanes: Record<string, unknown>[] = [],
  sources: Record<string, unknown>[] = [source()],
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    readAtIso: ISO,
    doneCutoffIso: ISO,
    policy: { forgeStaleMinutes: 60 },
    sources,
    complete: true,
    lanes,
    columns: {
      done: { entries: [], hiddenByWindow: 0, notRead: [] },
      waiting: { entries: [], notRead: [] },
      inFlight: { keys: [], notRead: [] },
      queued: { keys: [], notRead: [] },
    },
    ownerItems: [],
  };
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    board: board(),
    plans: [planFact([planLane()])],
    ...overrides,
  };
}

function briefDeclaration(laneId: string, outcome: string | null, step = 'brief'): Record<string, unknown> {
  return {
    lane: { kind: 'plan', projectId: P, planId: PLAN, laneId },
    step,
    seatRole: 'implementer',
    model: 'model',
    declaredAtIso: ISO,
    outcome,
  };
}

function briefRead(laneId: string, outcome: 'read' | 'failed' = 'read'): Record<string, unknown> {
  return {
    lane: { kind: 'plan', projectId: P, planId: PLAN, laneId },
    path: `briefs/${laneId}.md`,
    outcome,
    sha256: null,
    bytes: null,
    readAtIso: ISO,
  };
}

function derive(raw: unknown, detector: unknown = types.isProxy): Ok | Refusal {
  return derivePlanBacklog(raw, detector as typeof types.isProxy) as Ok | Refusal;
}

function expectOk(result: Ok | Refusal): Ok {
  expect(result.ok).toBe(true);
  return result as Ok;
}

// --- Tests -----------------------------------------------------------------

describe('derivePlanBacklog', () => {
  it('exports the package-root contract: derivePlanBacklog and BACKLOG_STAGES from ../index.js', () => {
    expect(derivePlanBacklogRoot).toBe(derivePlanBacklog);
    expect(BACKLOG_STAGES_ROOT).toEqual(BACKLOG_STAGES);
    expect([...BACKLOG_STAGES]).toEqual([
      'no-brief-recorded', 'drafted', 'edited', 'reviewed', 'dispatched',
    ]);
  });

  it('derives all five backlog stages from the §5.2 rules', () => {
    // no-brief-recorded: null brief, no declaration, no 'read' brief read.
    expect(expectOk(derive(input())).backlog.plans[0]!.lanes[0]!.stage).toBe('no-brief-recorded');
    // drafted: brief path recorded.
    expect(expectOk(derive(input({
      plans: [planFact([planLane({ brief: 'briefs/l1.md' })])],
    }))).backlog.plans[0]!.lanes[0]!.stage).toBe('drafted');
    // drafted: a 'read' brief read without review or dispatch.
    expect(expectOk(derive(input({
      plans: [planFact([planLane()])],
      briefReads: [briefRead('l1')],
    }))).backlog.plans[0]!.lanes[0]!.stage).toBe('drafted');
    // drafted: 'writing' and 'written' declarations.
    for (const outcome of ['writing', 'written']) {
      expect(expectOk(derive(input({
        plans: [planFact([planLane()])],
        declarations: [briefDeclaration('l1', outcome)],
      }))).backlog.plans[0]!.lanes[0]!.stage).toBe('drafted');
    }
    // edited: 'in-review' and 'changes-requested'.
    for (const outcome of ['in-review', 'changes-requested']) {
      expect(expectOk(derive(input({
        plans: [planFact([planLane()])],
        declarations: [briefDeclaration('l1', outcome)],
      }))).backlog.plans[0]!.lanes[0]!.stage).toBe('edited');
    }
    // reviewed: declaration outcome 'reviewed', display-only, not briefFailed.
    const reviewed = expectOk(derive(input({
      plans: [planFact([planLane()])],
      declarations: [briefDeclaration('l1', 'reviewed')],
    }))).backlog.plans[0]!.lanes[0]!;
    expect(reviewed.stage).toBe('reviewed');
    expect(reviewed.briefFailed).toBe(false);
    // dispatched: card.started === true beats even a 'reviewed' declaration.
    expect(expectOk(derive(input({
      board: board([planCard('l1', { started: true, placement: 'in-flight' })]),
      plans: [planFact([planLane()])],
      declarations: [briefDeclaration('l1', 'reviewed')],
    }))).backlog.plans[0]!.lanes[0]!.stage).toBe('dispatched');
  });

  it('derives dispatched only from started true, in-flight, or done — never waiting with started false', () => {
    const cases: [Record<string, unknown>, boolean][] = [
      [{ started: true, placement: 'queued' }, true],
      [{ started: false, placement: 'in-flight' }, true],
      [{ started: false, placement: 'done' }, true],
      [{ started: false, placement: 'waiting' }, false],
      [{ started: false, placement: 'queued' }, false],
      [{ started: false, placement: 'dropped' }, false],
      [{ started: false, placement: 'deferred' }, false],
    ];
    for (const [cardOverrides, expected] of cases) {
      const entry = expectOk(derive(input({
        board: board([planCard('l1', cardOverrides)]),
        plans: [planFact([planLane()])],
      }))).backlog.plans[0]!.lanes[0]!;
      if (expected) expect(entry.stage).toBe('dispatched');
      else expect(entry.stage).not.toBe('dispatched');
    }
  });

  it('reads brief === null as no-brief-recorded, never a "needed" stage', () => {
    expect([...BACKLOG_STAGES]).not.toContain('needed');
    expect(expectOk(derive(input())).backlog.plans[0]!.lanes[0]!.stage).toBe('no-brief-recorded');
  });

  it('selects the latest brief declaration by declaredAtIso, not array order', () => {
    const newer = { ...briefDeclaration('l1', 'changes-requested'), declaredAtIso: '2026-11-02T00:00:00.000Z' };
    const older = { ...briefDeclaration('l1', 'reviewed'), declaredAtIso: '2026-11-01T00:00:00.000Z' };
    const stage = (declarations: unknown[]) => expectOk(derive(input({
      plans: [planFact([planLane()])],
      declarations,
    }))).backlog.plans[0]!.lanes[0]!.stage;
    expect(stage([newer, older])).toBe('edited');
    expect(stage([older, newer])).toBe('edited');
  });

  it('keeps a failed brief declaration at drafted (or no-brief-recorded) with briefFailed, never reviewed or dispatched', () => {
    const withPath = expectOk(derive(input({
      plans: [planFact([planLane({ brief: 'b.md' })])],
      declarations: [briefDeclaration('l1', 'failed')],
    }))).backlog.plans[0]!.lanes[0]!;
    expect(withPath.stage).toBe('drafted');
    expect(withPath.briefFailed).toBe(true);

    const withoutPath = expectOk(derive(input({
      plans: [planFact([planLane()])],
      declarations: [briefDeclaration('l1', 'failed')],
    }))).backlog.plans[0]!.lanes[0]!;
    expect(withoutPath.stage).toBe('no-brief-recorded');
    expect(withoutPath.briefFailed).toBe(true);
    expect(withoutPath.stage).not.toBe('reviewed');
    expect(withoutPath.stage).not.toBe('dispatched');

    // A failed declaration never promotes to dispatched, even past a started
    // in-flight card: failure takes precedence over dispatch.
    const withStartedCard = expectOk(derive(input({
      board: board([planCard('l1', { started: true, placement: 'in-flight' })]),
      plans: [planFact([planLane({ brief: 'b.md' })])],
      declarations: [briefDeclaration('l1', 'failed')],
    }))).backlog.plans[0]!.lanes[0]!;
    expect(withStartedCard.stage).toBe('drafted');
    expect(withStartedCard.briefFailed).toBe(true);
    expect(withStartedCard.stage).not.toBe('dispatched');
  });

  it('carries after blockers: after-not-done, after-dropped, after-unresolved', () => {
    const result = expectOk(derive(input({
      board: board([
        planCard('done-lane', { placement: 'done', started: true }),
        planCard('drop-lane', { planStatus: 'dropped', placement: 'dropped' }),
      ]),
      plans: [planFact([
        planLane({ laneId: 'done-lane' }),
        planLane({ laneId: 'drop-lane', status: 'dropped' }),
        planLane({ laneId: 'status-drop-lane', status: 'dropped' }),
        planLane({
          laneId: 'target',
          after: [
            { projectId: P, planId: PLAN, laneId: 'done-lane' },
            { projectId: P, planId: PLAN, laneId: 'queued-lane' },
            { projectId: P, planId: PLAN, laneId: 'drop-lane' },
            { projectId: P, planId: PLAN, laneId: 'status-drop-lane' },
            { projectId: P, planId: PLAN, laneId: 'missing-lane' },
          ],
        }),
        planLane({ laneId: 'queued-lane' }),
      ])],
    })));
    const lanes = result.backlog.plans[0]!.lanes;
    const target = lanes.find((lane) => lane.laneId === 'target')!;
    expect(target.blocked).toBe(true);
    expect(target.blockedBy).toEqual([
      { ref: { projectId: P, planId: PLAN, laneId: 'queued-lane' }, reason: 'after-not-done' },
      { ref: { projectId: P, planId: PLAN, laneId: 'drop-lane' }, reason: 'after-dropped' },
      { ref: { projectId: P, planId: PLAN, laneId: 'status-drop-lane' }, reason: 'after-dropped' },
      { ref: { projectId: P, planId: PLAN, laneId: 'missing-lane' }, reason: 'after-unresolved' },
    ]);
    // A done predecessor resolves: no blocker on its own row.
    expect(lanes.find((lane) => lane.laneId === 'queued-lane')!.blocked).toBe(false);
  });

  it('reports per-plan progress counts by placement, stage, and active blockers', () => {
    const progress = expectOk(derive(input({
      board: board([
        planCard('a', { started: true, placement: 'in-flight' }),
        planCard('b', { placement: 'waiting' }),
        planCard('c', { placement: 'done', started: true }),
        planCard('d', { planStatus: 'dropped', placement: 'dropped' }),
      ]),
      plans: [planFact([
        planLane({ laneId: 'a' }),
        planLane({ laneId: 'b' }),
        planLane({ laneId: 'c' }),
        planLane({ laneId: 'd', status: 'dropped' }),
        planLane({ laneId: 'e', status: 'deferred' }),
        planLane({ laneId: 'f', after: [{ projectId: P, planId: PLAN, laneId: 'a' }] }),
        planLane({ laneId: 'g', after: [{ projectId: P, planId: PLAN, laneId: 'missing' }] }),
      ])],
    }))).backlog.plans[0]!.progress;
    expect(progress.done).toBe(1);
    expect(progress.inFlight).toBe(1);
    expect(progress.waiting).toBe(1);
    expect(progress.queued).toBe(2); // f and g; e has no card and a deferred status
    expect(progress.dropped).toBe(1);
    expect(progress.deferred).toBe(1);
    expect(progress.stages['dispatched']).toBe(2); // a (in-flight), c (done)
    expect(progress.stages['no-brief-recorded']).toBe(5);
    expect(progress.activeBlockers).toBe(2); // f after-not-done, g after-unresolved
  });

  it('sorts plans by (projectId, planId) and lanes in plan order', () => {
    const plans = expectOk(derive(input({
      plans: [
        planFact([planLane({ laneId: 'second' }), planLane({ laneId: 'first' })], { planId: 'b-plan' }),
        planFact([planLane({ laneId: 'only' })], { planId: 'a-plan' }),
      ],
    }))).backlog.plans;
    expect(plans.map((plan) => plan.planId)).toEqual(['a-plan', 'b-plan']);
    expect(plans[1]!.lanes.map((lane) => lane.laneId)).toEqual(['second', 'first']);
    const byProject = expectOk(derive(input({
      plans: [
        planFact([planLane()], { projectId: 'z-proj', planId: 'a-plan' }),
        planFact([planLane()], { projectId: 'a-proj', planId: 'z-plan' }),
      ],
    }))).backlog.plans;
    expect(byProject.map((plan) => `${plan.projectId}/${plan.planId}`)).toEqual(['a-proj/z-plan', 'z-proj/a-plan']);
  });

  it('refuses null, undefined, primitive, and array inputs', () => {
    for (const bad of [null, undefined, 7, 'text', true, []]) {
      expect(derive(bad)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('refuses non-array, sparse array, and array-like collections without coercing to empty', () => {
    // plans is a plain array-like object, not an array.
    expect(derive(input({ plans: { length: 1, 0: planFact([]) } })))
      .toEqual({ ok: false, reason: 'invalid-input' });
    // plans is a sparse array (a hole).
    const sparse: unknown[] = new Array(3);
    sparse[1] = planFact([]);
    expect(derive(input({ plans: sparse }))).toEqual({ ok: false, reason: 'invalid-input' });
    // declarations and briefReads must be arrays when present.
    expect(derive(input({ declarations: null }))).toEqual({ ok: false, reason: 'invalid-input' });
    expect(derive(input({ briefReads: 'nope' }))).toEqual({ ok: false, reason: 'invalid-input' });
    // board.lanes not an array.
    expect(derive(input({ board: { ...board(), lanes: 'nope' }, plans: [] })))
      .toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses malformed board, plan, or lane records', () => {
    const missingBoardField = board();
    delete missingBoardField['readAtIso'];
    expect(derive(input({ board: missingBoardField }))).toEqual({ ok: false, reason: 'invalid-record' });

    const missingPlanField = planFact([planLane()]);
    delete missingPlanField['revision'];
    expect(derive(input({ plans: [missingPlanField] }))).toEqual({ ok: false, reason: 'invalid-record' });

    expect(derive(input({ plans: [planFact([planLane({ tier: 1.5 })])] })))
      .toEqual({ ok: false, reason: 'invalid-record' });
    expect(derive(input({ plans: [planFact([planLane({ tier: 7 })])] })))
      .toEqual({ ok: false, reason: 'invalid-record' });

    const laneMissingAfter = planLane();
    delete laneMissingAfter['after'];
    expect(derive(input({ plans: [planFact([laneMissingAfter])] })))
      .toEqual({ ok: false, reason: 'invalid-record' });

    const cardMissingStarted = planCard('l1');
    delete cardMissingStarted['started'];
    expect(derive(input({ board: board([cardMissingStarted]) })))
      .toEqual({ ok: false, reason: 'invalid-record' });
  });

  it('refuses records missing required board, plan, or lane fields', () => {
    // Board: policy, columns, ownerItems.
    for (const key of ['policy', 'columns', 'ownerItems', 'doneCutoffIso']) {
      const missing = board();
      delete missing[key];
      expect(derive(input({ board: missing }))).toEqual({ ok: false, reason: 'invalid-record' });
    }
    const badColumns = board();
    badColumns['columns'] = { ...badColumns['columns'] as Record<string, unknown>, queued: {} };
    expect(derive(input({ board: badColumns }))).toEqual({ ok: false, reason: 'invalid-record' });
    // Plan: decisions and exclusiveOrder.
    for (const key of ['decisions', 'exclusiveOrder']) {
      const missing = planFact([planLane()]);
      delete missing[key];
      expect(derive(input({ plans: [missing] }))).toEqual({ ok: false, reason: 'invalid-record' });
    }
    // Lane: aliases, scope, packages, sharedFiles, decisions.
    for (const key of ['aliases', 'scope', 'packages', 'sharedFiles', 'decisions']) {
      const lane = planLane();
      delete lane[key];
      expect(derive(input({ plans: [planFact([lane])] })))
        .toEqual({ ok: false, reason: 'invalid-record' });
    }
  });

  it('refuses proxy with zero traps, throwing getter without invoking it, and non-function detector', () => {
    let traps = 0;
    const target: Record<string, unknown> = {};
    const proxy = new Proxy(target, {
      get: () => { traps += 1; return undefined; },
      has: () => { traps += 1; return false; },
      ownKeys: () => { traps += 1; return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor: () => { traps += 1; return undefined; },
    });
    expect(derive(proxy)).toEqual({ ok: false, reason: 'unreadable-input' });
    expect(traps).toBe(0);

    // An own accessor is refused by descriptor: the getter never runs.
    let getterRuns = 0;
    const withGetter: Record<string, unknown> = {};
    Object.defineProperty(withGetter, 'board', {
      enumerable: true,
      get: () => { getterRuns += 1; throw new Error('must not run'); },
    });
    expect(derive(withGetter)).toEqual({ ok: false, reason: 'unreadable-input' });
    expect(getterRuns).toBe(0);

    // A nested throwing getter on the root record is also refused without a run.
    let nestedRuns = 0;
    const nested: Record<string, unknown> = input();
    Object.defineProperty(nested, 'plans', {
      enumerable: true,
      get: () => { nestedRuns += 1; throw new Error('must not run'); },
    });
    expect(derive(nested)).toEqual({ ok: false, reason: 'unreadable-input' });
    expect(nestedRuns).toBe(0);

    for (const badDetector of [undefined, null, 'x', 42]) {
      // Direct call: `derive`'s default detector would mask an `undefined`
      // argument, and the refusal must not depend on any fallback.
      expect(derivePlanBacklog(input(), badDetector as never))
        .toEqual({ ok: false, reason: 'unreadable-input' });
    }
  });

  it('refuses prototype-polluting keys and non-plain prototypes', () => {
    const protoKey: Record<string, unknown> = JSON.parse('{"board": null, "__proto__": {"polluted": true}}');
    protoKey['plans'] = [];
    expect(derive(protoKey)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    const notPlain: Record<string, unknown> = Object.create({ inherited: true });
    notPlain['board'] = board();
    notPlain['plans'] = [];
    expect(derive(notPlain)).toEqual({ ok: false, reason: 'invalid-input' });

    // A polluting key beside valid fields is still refused by validation.
    const nested: Record<string, unknown> = JSON.parse('{"plans": [], "__proto__": 1}');
    nested['board'] = board();
    expect(derive(nested)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses inputs exceeding plan, lane, or snapshot limits', () => {
    const manyPlans: Record<string, unknown>[] = [];
    for (let i = 0; i <= MAX_BACKLOG_PLANS; i += 1) {
      manyPlans.push(planFact([], { planId: `plan-${i}` }));
    }
    expect(derive(input({ plans: manyPlans }))).toEqual({ ok: false, reason: 'limit-exceeded' });

    const manyLanes: Record<string, unknown>[] = [];
    for (let i = 0; i <= MAX_BACKLOG_LANES_PER_PLAN; i += 1) {
      manyLanes.push(planLane({ laneId: `lane-${i}` }));
    }
    expect(derive(input({ plans: [planFact(manyLanes)] }))).toEqual({ ok: false, reason: 'limit-exceeded' });

    // Snapshot string limit: an enormous brief path.
    expect(derive(input({ plans: [planFact([planLane({ brief: 'b'.repeat(20_000) })])] })))
      .toEqual({ ok: false, reason: 'limit-exceeded' });

    // Snapshot array limit: one item beyond the snapshot's maxArrayLength.
    const wide: unknown[] = [];
    for (let i = 0; i <= 600_000; i += 1) wide.push({ a: 1 });
    expect(derive({ board: board(wide as Record<string, unknown>[]), plans: [] }))
      .toEqual({ ok: false, reason: 'limit-exceeded' });
  });

  it('refuses unknown lane status, placement, or declaration outcome', () => {
    expect(derive(input({ plans: [planFact([planLane({ status: 'archived' })])] })))
      .toEqual({ ok: false, reason: 'unknown-state' });

    expect(derive(input({ board: board([planCard('l1', { placement: 'later' })]) })))
      .toEqual({ ok: false, reason: 'unknown-state' });

    expect(derive(input({
      plans: [planFact([planLane()])],
      declarations: [briefDeclaration('l1', 'shipped')],
    }))).toEqual({ ok: false, reason: 'unknown-state' });

    // A string outcome on a step that takes none is a newer-writer token.
    expect(derive(input({
      plans: [planFact([planLane()])],
      declarations: [briefDeclaration('l1', 'done', 'brief-check')],
    }))).toEqual({ ok: false, reason: 'unknown-state' });

    // An unknown brief-read outcome is refused, never treated as 'read'.
    expect(derive(input({
      plans: [planFact([planLane()])],
      briefReads: [{ ...briefRead('l1'), outcome: 'skimmed' }],
    }))).toEqual({ ok: false, reason: 'unknown-state' });
  });

  it('refuses secret-shaped identifiers and brief paths without echoing them', () => {
    // The fixtures below are assembled from pieces so this file's own text
    // never contains a literal secret shape (the lane-diff check scans the
    // source); each runtime string still matches the shared registry exactly.
    const slack = ['xox', 'a-', 'abcdefghij'].join('');
    const openai = ['sk-', 'abcdefghijklmnopqrst'].join('');
    const homeCredential = ['x /home/', 'me/.ssh/id_rsa'].join('');
    const github = ['ghp_', 'abcdefghijklmnopqrst'].join('');

    expect(derive(input({ plans: [planFact([planLane({ laneId: slack })])] })))
      .toEqual({ ok: false, reason: 'secret-shaped' });

    expect(derive(input({ plans: [planFact([planLane()], { projectId: openai })] })))
      .toEqual({ ok: false, reason: 'secret-shaped' });

    // A secret-shaped identifier on a card's own reference is refused too,
    // not only the card's display fields.
    expect(derive(input({
      board: board([planCard('clean-lane', {
        ref: { kind: 'plan', projectId: P, planId: PLAN, laneId: slack },
      })]),
      plans: [planFact([planLane({ laneId: 'clean-lane' })])],
    }))).toEqual({ ok: false, reason: 'secret-shaped' });

    // The canonical seventeen: a home-credential-shaped brief path.
    expect(derive(input({ plans: [planFact([planLane({ brief: homeCredential })])] })))
      .toEqual({ ok: false, reason: 'secret-shaped' });

    // A token-shaped brief-read path is refused too.
    expect(derive(input({
      plans: [planFact([planLane()])],
      briefReads: [{ ...briefRead('l1'), path: github }],
    }))).toEqual({ ok: false, reason: 'secret-shaped' });
  });

  it('preserves plansRead false when the plans source is not-read', () => {
    expect(derive(input({ board: board([], [source('not-read')]), plans: [] }))).toEqual({
      ok: true,
      backlog: { plansRead: false, plans: [] },
    });
    expect(expectOk(derive(input())).backlog.plansRead).toBe(true);
  });

  it('accepts omitted optional declarations and briefReads while refusing null', () => {
    // input() itself omits both optionals; an explicit undefined is refused by the snapshot.
    expect(expectOk(derive(input())).backlog.plans).toHaveLength(1);
    expect(derive(input({ declarations: undefined }))).toEqual({ ok: false, reason: 'invalid-input' });
    expect(derive(input({ briefReads: undefined }))).toEqual({ ok: false, reason: 'invalid-input' });
    expect(derive(input({ briefReads: null }))).toEqual({ ok: false, reason: 'invalid-input' });
  });
});
