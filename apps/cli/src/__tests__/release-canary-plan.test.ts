import { describe, expect, it } from 'vitest';

import { LANE_RUN_STATES, SeatPlan, validateStaticBriefRequest } from '@fleet/work-execution';

import {
  buildCanaryRequests,
  canaryInstallationProblem,
  canaryVerdict,
  checkCanaryStateDir,
  MAX_CANARY_CONFIG_BYTES,
  readCanaryConfig,
  type CanaryConfig,
  type CanaryFacts,
  type CanaryInstallation,
} from '../release-canary-plan.js';

const BASE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const OTHER_HEAD = 'fedcba9876543210fedcba9876543210fedcba98';
const STAMP = '20260102t030405';
const BRIEF_PATH = '/sample/run/brief.md';
const OWNED = ['scripts/release-canary/sum.mjs', 'scripts/release-canary/sum.test.mjs'];

const FIRST_PASS = { id: 'seat-first', tool: 'opencode', model: 'alpha-model', variant: 'fast', agent: 'lane-sample' } as const;

const CONFIG: CanaryConfig = {
  version: 1,
  project: {
    projectId: 'sample-project',
    displayName: 'Sample Project',
    repository: 'sample-org/sample-project',
    designatedDispatcherHost: 'sample-host',
    policyRevision: 'policy-sample',
    defaultBranch: 'main',
    clone: { path: '/sample/clone', worktreeRoot: '/sample/worktrees' },
  },
  baseCommit: BASE_COMMIT,
  seats: { firstPass: FIRST_PASS, review: { id: 'seat-review', model: 'beta-model' } },
  timeLimitSeconds: 600,
  forbiddenStateDirs: ['/sample/live-state'],
};

/** The configuration's text with the value at a dotted path replaced; `undefined` removes the key. */
function textWith(path: string, value: unknown): string {
  const root = structuredClone(CONFIG) as unknown as Record<string, unknown>;
  const keys = path.split('.');
  const last = keys.pop()!;
  const parent = keys.reduce((node, key) => node[key] as Record<string, unknown>, root);
  // Defined, not assigned: `__proto__` must become a key of the text.
  Object.defineProperty(parent, last, { value, enumerable: true, configurable: true, writable: true });
  return JSON.stringify(root);
}

describe('the operator file', () => {
  it('refuses an operator file that is too large, does not parse, or has a missing, unknown or reserved key', () => {
    const text = JSON.stringify(CONFIG);
    expect(readCanaryConfig(text)).toEqual({ ok: true, value: CONFIG });

    const atLimit = text.padEnd(MAX_CANARY_CONFIG_BYTES, ' ');
    expect(readCanaryConfig(atLimit).ok).toBe(true);
    expect(readCanaryConfig(`${atLimit} `)).toEqual({ ok: false, code: 'config-too-large' });
    // The limit counts bytes, not characters, and is checked before parsing.
    expect(readCanaryConfig('é'.repeat(MAX_CANARY_CONFIG_BYTES / 2 + 1))).toEqual({ ok: false, code: 'config-too-large' });

    for (const broken of ['', '{', 'not json', 'null', '[]', '"text"']) {
      expect(readCanaryConfig(broken), broken).toMatchObject({ ok: false, code: 'config-invalid' });
    }
    for (const path of ['version', 'baseCommit', 'timeLimitSeconds', 'forbiddenStateDirs', 'project.clone.worktreeRoot', 'seats.review.model']) {
      expect(readCanaryConfig(textWith(path, undefined)), path).toEqual({ ok: false, code: 'config-invalid', field: path });
    }
    for (const key of ['more', '__proto__', 'constructor', 'prototype']) {
      expect(readCanaryConfig(textWith(key, 'sample')), key).toMatchObject({ ok: false, code: 'config-invalid' });
      expect(readCanaryConfig(textWith(`project.${key}`, 'sample')), key).toMatchObject({ ok: false, code: 'config-invalid' });
    }
  });

  it.each([
    ['version', '1'],
    ['project', null],
    ['project.projectId', '   '],
    ['project.repository', 7],
    ['project.clone.path', 'sample/clone'],
    ['project.clone.worktreeRoot', '/sample/../worktrees'],
    ['baseCommit', BASE_COMMIT.toUpperCase()],
    ['baseCommit', BASE_COMMIT.slice(1)],
    ['timeLimitSeconds', null],
    ['timeLimitSeconds', '600'],
    ['timeLimitSeconds', 59],
    ['timeLimitSeconds', 1801],
    ['timeLimitSeconds', 60.5],
    ['forbiddenStateDirs', []],
    ['forbiddenStateDirs', { 0: '/sample/live-state', length: 1 }],
    ['forbiddenStateDirs', Array.from({ length: 9 }, (_, index) => `/sample/${String(index)}`)],
    ['seats.firstPass.tool', 'other'],
    ['seats.firstPass.variant', ' '],
    ['seats.firstPass.agent', 'two words'],
  ])('names the field %s and never its value when it holds %j', (field, value) => {
    expect(readCanaryConfig(textWith(field, value))).toEqual({ ok: false, code: 'config-invalid', field });
  });

  it('names the entry of the forbidden list that is not a resolved absolute path', () => {
    for (const bad of ['sample/live-state', '/sample/./live-state', '/sample/..']) {
      expect(readCanaryConfig(textWith('forbiddenStateDirs', ['/sample/live-state', bad])), bad).toEqual({
        ok: false,
        code: 'config-invalid',
        field: 'forbiddenStateDirs[1]',
      });
    }
  });

  it('refuses a review model that is the first-pass model or of its family', () => {
    for (const model of ['alpha-model', 'alpha-other']) {
      expect(readCanaryConfig(textWith('seats.review.model', model)), model).toEqual({
        ok: false,
        code: 'config-invalid',
        field: 'seats.review.model',
      });
    }
  });
});

describe('the guards', () => {
  it('refuses a state directory that equals, contains or lies inside a forbidden one, and an unknown live one', () => {
    const check = (candidate: string, ...forbidden: string[]) => checkCanaryStateDir({ candidate, forbidden });
    const refused = (field: string) => ({ ok: false, code: 'state-dir-refused', field });

    expect(check('/work/run', '/live/state')).toEqual({ ok: true });
    expect(check('/live/state-2', '/live/state')).toEqual({ ok: true });
    for (const candidate of ['/live/state', '/live/state/', '//live//state', '/live/state/run', '/live', '/']) {
      expect(check(candidate, '/other', '/live/state'), candidate).toEqual(refused('candidate'));
      expect(check(candidate, '/live/state/'), candidate).toEqual(refused('candidate'));
    }
    expect(check('/work/run', '/')).toEqual(refused('candidate'));
    for (const candidate of ['', 'work/run', '/work/./run', '/work/../live/state', '/work/run\0']) {
      expect(check(candidate, '/live/state'), JSON.stringify(candidate)).toEqual(refused('candidate'));
    }

    expect(check('/work/run')).toEqual(refused('forbidden'));
    for (const forbidden of ['', 'live/state', '/live/../state']) {
      expect(check('/work/run', '/live/state', forbidden), forbidden).toEqual(refused('forbidden'));
    }
    // A list with a hole holds an entry nobody can name.
    const withHole = ['/live/state'];
    withHole.length = 2;
    expect(check('/work/run', ...withHole)).toEqual(refused('forbidden'));
    expect(checkCanaryStateDir({ candidate: '/work/run', forbidden: withHole })).toEqual(refused('forbidden'));
  });

  it('refuses an installation that has a forge, merges by itself or has no conductor', () => {
    const conductor = { enabled: true };
    const autoMerge = { enabled: false, allowHighRisk: false, onBlocked: 'hold' } as const;
    const good: CanaryInstallation = { forge: { mode: 'none' }, policy: { conductor } };
    expect(canaryInstallationProblem(good)).toBeNull();
    expect(canaryInstallationProblem({ ...good, policy: { conductor, autoMerge } })).toBeNull();

    const refusals: readonly (readonly [string, CanaryInstallation | null | undefined])[] = [
      ['installation', null],
      ['installation', undefined],
      ['forge', { policy: { conductor } }],
      ['forge', { ...good, forge: {} }],
      ['forge', { ...good, forge: { mode: 'github', owner: 'sample-org', repo: 'sample' } }],
      ['forge', { ...good, forge: { owner: 'sample-org', repo: 'sample' } }],
      ['policy.autoMerge', { ...good, policy: { conductor, autoMerge: { ...autoMerge, enabled: true } } }],
      // An incomplete block that says "on" is not read as "off".
      ['policy.autoMerge', { ...good, policy: { conductor, autoMerge: { enabled: true } as never } }],
      ['policy.autoMerge', { ...good, policy: { conductor, autoMerge: {} as never } }],
      ['policy.conductor.enabled', { ...good, policy: undefined }],
      ['policy.conductor.enabled', { ...good, policy: { conductor: { enabled: false } } }],
    ];
    for (const [field, installation] of refusals) {
      expect(canaryInstallationProblem(installation), JSON.stringify(installation)).toEqual({ code: 'config-invalid', field });
    }
  });
});

describe('the requests', () => {
  it('builds a brief request that the real request check accepts, the same every time', () => {
    const requests = buildCanaryRequests({ config: CONFIG, stamp: STAMP, briefPath: BRIEF_PATH });
    expect(buildCanaryRequests({ config: CONFIG, stamp: STAMP, briefPath: BRIEF_PATH })).toEqual(requests);

    const { clone, ...project } = CONFIG.project;
    expect(requests.project).toEqual({
      ...project,
      clones: { 'sample-host': clone },
      maxConcurrentLanes: 1,
      runnerCapabilities: {},
      allowFreeSeats: false,
      gateProcedures: [],
      defaultAllowedPathPrefixes: ['scripts'],
    });

    const identity = {
      workOrderId: `wo-release-canary-${STAMP}`,
      projectId: 'sample-project',
      taskId: 'task-release-canary',
      laneId: `lane-release-canary-${STAMP}`,
      repository: 'sample-org/sample-project',
      baseCommit: BASE_COMMIT,
      policyRevision: 'policy-sample',
      ownedPaths: OWNED,
    };
    expect(requests.workOrder).toEqual({ ...identity, prerequisiteWorkOrderIds: [], risk: 'standard' });
    // The exact form also shows that `worktreePath` and `attemptId` are absent: a start refuses both.
    expect(requests.briefRequest).toEqual({
      ...identity,
      modelAssignment: { model: 'alpha-model', variant: 'fast', fallbackModel: 'alpha-model', seatTool: 'opencode', agent: 'lane-sample' },
      seatPlan: { version: 1, 'first-pass': [FIRST_PASS], fix: [FIRST_PASS], review: [CONFIG.seats.review] },
      independentReviewer: 'beta-model',
      allowedPathPrefixes: OWNED,
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', '--test', OWNED[1]] }] },
      acceptanceChecks: ['release canary test'],
      prNotes: {
        hardToUndo: expect.stringMatching(/\.$/),
        assumptions: expect.stringMatching(/\.$/),
        challengeThis: expect.stringMatching(/\.$/),
      },
      stepLimit: 40,
      timeLimitSeconds: 600,
      permissions: [],
      resourceBounds: {},
      expectedArtifacts: [],
      ownerDecisionReferences: [],
      contextDecisions: [],
      handWrittenBriefPath: BRIEF_PATH,
    });
    expect(validateStaticBriefRequest(requests.briefRequest)).toEqual({ ok: true });
    expect(SeatPlan.create(requests.briefRequest.seatPlan!).success).toBe(true);
    for (const path of OWNED) expect(requests.briefText).toContain(path);
  });

  it('changes only the ids with the stamp, and leaves out a variant and an agent that are not given', () => {
    const { id, tool, model } = FIRST_PASS;
    const config: CanaryConfig = { ...CONFIG, seats: { ...CONFIG.seats, firstPass: { id, tool, model } } };
    const requests = buildCanaryRequests({ config, stamp: '20270102t030405', briefPath: BRIEF_PATH });

    expect(requests.workOrder).toMatchObject({
      workOrderId: 'wo-release-canary-20270102t030405',
      laneId: 'lane-release-canary-20270102t030405',
      taskId: 'task-release-canary',
    });
    expect(requests.briefText).toBe(buildCanaryRequests({ config: CONFIG, stamp: STAMP, briefPath: BRIEF_PATH }).briefText);
    expect(requests.briefRequest.modelAssignment).toEqual({ model, variant: 'default', fallbackModel: model, seatTool: tool });
    expect(requests.briefRequest.seatPlan?.['first-pass']).toEqual([{ id, tool, model }]);
    expect(validateStaticBriefRequest(requests.briefRequest)).toEqual({ ok: true });
  });
});

describe('the verdict', () => {
  const review = (result: string, kind = 'code-review', headSha = HEAD) => ({ kind, result, headSha });
  const GOOD: CanaryFacts = {
    guard: 'ok',
    api: 'ready',
    registered: true,
    hostReachable: true,
    start: { outcome: 'started', reason: null },
    run: { state: 'accepting', round: 0, parkReason: null },
    headSha: HEAD,
    commits: 1,
    gate: 'pass',
    reviews: [review('pass')],
    timedOut: false,
    passBroken: false,
    laneSessionActive: false,
    leftRunning: false,
    interrupted: 'no',
  };
  /** A run that has started and has produced nothing yet. */
  const EMPTY: CanaryFacts = { ...GOOD, headSha: null, commits: null, gate: null, reviews: [] };
  const run = (state: string, parkReason: string | null = null, round = 0) => ({ run: { state, round, parkReason } });

  it('passes only when every fact is present and belongs to one head', () => {
    const pass = { result: 'pass', reason: null, review: 'pass' };
    expect(canaryVerdict(GOOD)).toEqual(pass);
    // The caller reads the facts before it stops the run, so any state of an unmerged first round will do.
    for (const state of LANE_RUN_STATES.filter((name) => !['merged', 'fixing', 'parked'].includes(name))) {
      expect(canaryVerdict({ ...GOOD, ...run(state) }), state).toEqual(pass);
    }
    expect(canaryVerdict({ ...GOOD, ...run('parked', 'step-refused') })).toEqual(pass);
    expect(canaryVerdict({ ...GOOD, reviews: [review('pass'), review('fail', 'code-review', OTHER_HEAD)] })).toEqual(pass);

    // One commit was asked for; a second one is the lane's doing and not the build's.
    expect(canaryVerdict({ ...GOOD, commits: 2 })).toEqual({ result: 'unable', reason: 'lane-output-wrong', review: 'pass' });

    for (const name of Object.keys(GOOD)) {
      expect(canaryVerdict({ ...GOOD, [name]: name === 'reviews' ? [] : null }).result, name).toBe('fail');
    }
    expect(canaryVerdict({ ...GOOD, gate: 'unknown' })).toMatchObject({ result: 'fail', reason: 'facts-missing' });
    expect(canaryVerdict({ ...GOOD, leftRunning: true })).toEqual({ result: 'fail', reason: 'stop-unconfirmed', review: 'pass' });
    const interrupted = { result: 'unable', reason: 'interrupted' };
    expect(canaryVerdict({ ...GOOD, interrupted: 'end' })).toMatchObject(interrupted);
    // What a cut step left says nothing about the build; a failure that was seen before the signal does.
    expect(canaryVerdict({ ...EMPTY, interrupted: 'steps', api: 'error', registered: false, start: null })).toMatchObject(interrupted);
    expect(canaryVerdict({ ...GOOD, interrupted: 'end', gate: 'fail' })).toMatchObject({ result: 'fail', reason: 'gate-failed' });
    expect(canaryVerdict({ ...GOOD, passBroken: true })).toEqual({ result: 'fail', reason: 'pass-failed', review: 'pass' });
    expect(canaryVerdict({ ...GOOD, headSha: OTHER_HEAD })).toEqual({ result: 'fail', reason: 'review-missing', review: 'none' });
    expect(canaryVerdict({ ...GOOD, reviews: [review('pass', 'pre-merge')] })).toEqual({
      result: 'fail',
      reason: 'review-missing',
      review: 'pass',
    });
  });

  it('never passes when a review of the same head failed, and shows what the review said', () => {
    for (const reviews of [
      [review('fail')],
      [review('pass'), review('fail')],
      [review('pass'), review('fail', 'pre-merge')],
      [review('unknown'), review('fail')],
    ]) {
      expect(canaryVerdict({ ...GOOD, reviews })).toEqual({ result: 'fail', reason: 'review-failed', review: 'fail' });
    }
    for (const reviews of [[review('unknown')], [review('pass'), review('unknown', 'pre-merge')], [review('surprise')]]) {
      expect(canaryVerdict({ ...GOOD, reviews })).toEqual({ result: 'fail', reason: 'facts-missing', review: 'unknown' });
    }
    // An outside cause seen at the same time does not hide a failure of the change.
    const late = { timedOut: true, passBroken: true, laneSessionActive: true } as const;
    expect(canaryVerdict({ ...GOOD, ...late, reviews: [review('fail')] })).toMatchObject({ result: 'fail', reason: 'review-failed' });
    expect(canaryVerdict({ ...GOOD, ...late, reviews: [], gate: 'fail' })).toMatchObject({ result: 'fail', reason: 'gate-failed' });
    expect(canaryVerdict({ ...GOOD, ...run('parked', 'review-seat-unavailable'), reviews: [], gate: 'fail' })).toMatchObject({
      result: 'fail',
      reason: 'gate-failed',
    });
  });

  it('reports a cause outside the build as unable, and an unknown or contradictory fact as a failure', () => {
    const refusedStart = (outcome: string, reason: string | null = null) => ({ start: { outcome, reason }, run: null });
    const cases: readonly (readonly ['unable' | 'fail', string, Partial<CanaryFacts>])[] = [
      ['unable', 'config-invalid', { guard: 'config-invalid' }],
      ['unable', 'state-dir-refused', { guard: 'state-dir-refused' }],
      ['unable', 'host-unreachable', { hostReachable: false }],
      ['unable', 'host-unreachable', { hostReachable: false, registered: false }],
      ['unable', 'no-free-slot', refusedStart('no-capacity')],
      ['unable', 'seat-refused', refusedStart('refused', 'no-active-seat')],
      ['unable', 'seat-refused', refusedStart('refused', 'free-seats-not-allowed-for-project')],
      ['unable', 'seat-refused', refusedStart('refused', 'no-review-route')],
      ['unable', 'seat-refused', run('parked', 'seat-plan-exhausted')],
      ['unable', 'seat-refused', { ...run('parked', 'review-seat-unavailable'), headSha: HEAD, commits: 1, gate: 'pass' }],
      ['unable', 'lane-output-wrong', { commits: 0 }],
      ['unable', 'lane-output-wrong', { commits: 0, headSha: BASE_COMMIT }],
      ['unable', 'time-limit-in-lane', { timedOut: true, laneSessionActive: true }],

      ['fail', 'build-incomplete', { api: 'build-incomplete', registered: false, hostReachable: null, start: null, run: null }],
      ['fail', 'api-not-ready', { api: 'not-ready', registered: false, hostReachable: null, start: null, run: null }],
      ['fail', 'api-error', { api: 'error', registered: false, hostReachable: null, start: null, run: null }],
      ['fail', 'registration-refused', { registered: false, hostReachable: null, start: null, run: null }],
      ['fail', 'start-refused', refusedStart('refused', 'invalid-request')],
      ['fail', 'start-refused', refusedStart('refused', 'no-seat-plan')],
      ['fail', 'start-refused', refusedStart('refused')],
      ['fail', 'start-refused', refusedStart('incomplete', 'brief')],
      ['fail', 'pass-failed', { passBroken: true }],
      ['fail', 'pass-failed', { passBroken: true, timedOut: true, laneSessionActive: true }],
      ['fail', 'pass-failed', { ...run('parked', 'seat-plan-exhausted'), passBroken: true }],
      ['fail', 'time-limit', { timedOut: true }],
      ['fail', 'time-limit', { timedOut: true, laneSessionActive: null }],

      ['fail', 'facts-missing', {}],
      ['fail', 'facts-missing', { hostReachable: null }],
      ['fail', 'facts-missing', { start: null }],
      ['fail', 'facts-missing', { run: null }],
      ['fail', 'facts-missing', { commits: 0, laneSessionActive: null }],
      ['fail', 'facts-missing', run('parked', 'ambiguous')],
      ['fail', 'facts-contradict', refusedStart('surprise')],
      ['fail', 'facts-contradict', { commits: 0, laneSessionActive: true }],
      ['fail', 'facts-contradict', { commits: 0, gate: 'pass' }],
      ['fail', 'facts-contradict', { commits: -1 }],
      ['fail', 'facts-contradict', { commits: 1.5 }],
      ['fail', 'facts-contradict', { headSha: 'not-a-sha' }],
      ['fail', 'facts-contradict', { laneSessionActive: true }],
      ['fail', 'facts-contradict', run('surprise')],
      ['fail', 'facts-contradict', run('merged')],
      ['fail', 'facts-contradict', run('fixing')],
      ['fail', 'facts-contradict', run('accepting', null, 1)],
      ['fail', 'facts-contradict', run('parked')],
      ['fail', 'facts-contradict', run('accepting', 'halted')],
    ];
    for (const [result, reason, facts] of cases) {
      expect(canaryVerdict({ ...EMPTY, ...facts }), JSON.stringify(facts)).toEqual({ result, reason, review: 'none' });
    }
  });

  it('counts a start without a first-pass seat as a failure of the build, although its reason names a seat', () => {
    // The request always carries a plan with a first-pass seat, so a build that finds none has misread it. A seat that is
    // only turned off is another refusal, `no-active-seat`, and that one is outside the build.
    const refusedFor = (reason: string) => canaryVerdict({ ...EMPTY, start: { outcome: 'refused', reason }, run: null });
    expect(refusedFor('no-first-pass-seat')).toEqual({ result: 'fail', reason: 'start-refused', review: 'none' });
    expect(refusedFor('no-active-seat')).toEqual({ result: 'unable', reason: 'seat-refused', review: 'none' });
  });

  it('does not pass a contradiction that comes with an otherwise complete set of facts', () => {
    const wrong: readonly Partial<CanaryFacts>[] = [
      { start: { outcome: 'started', reason: 'no-review-route' } },
      { commits: 0 },
      { laneSessionActive: true },
      { headSha: 'short', reviews: [review('pass', 'code-review', 'short')] },
      { commits: 2, ...run('merged') },
      run('merged'),
      run('fixing'),
      run('surprise'),
      run('accepting', null, 1),
      run('parked'),
    ];
    for (const facts of wrong) {
      expect(canaryVerdict({ ...GOOD, ...facts }), JSON.stringify(facts)).toEqual({
        result: 'fail',
        reason: 'facts-contradict',
        review: 'pass',
      });
    }
  });
});
