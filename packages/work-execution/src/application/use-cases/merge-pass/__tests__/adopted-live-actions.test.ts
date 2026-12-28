import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { RunMergePassRequest } from '../../../ports/in/RunMergePassPort.in-port.js';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../../../domain/lane-run-journal.js';
import type { LandAdoptionRecord } from '../../../../domain/land-adoption.js';
import type { MergeRepoPolicy, MergeStepDecision } from '../../../../domain/merge-queue-decider.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../../domain/merge-queue-records.js';
import {
  executeAdoptedLiveAction,
  isLiveAdopted,
  isLiveAdoptedPark,
  type AdoptedLiveActionDependencies,
  type AdoptedLiveDoctorPort,
} from '../adopted-live-actions.js';
const HEAD = 'a'.repeat(40), REVIEWED_HEAD = 'b'.repeat(40), OTHER_HEAD = 'c'.repeat(40);
const ADOPTION_DIGEST = 'd'.repeat(64), REPO_DIGEST = '0123456789ab', PULL_REQUEST = 42;
const NOW_ISO = '2026-12-28T12:00:00.000Z', LATE_ISO = '2026-12-28T12:01:00.000Z';
const DEADLINE_ISO = '2026-12-28T12:01:00.000Z', ENTRY_ID = '01JB00000000000000000000AA';
const GRANT_ID = 'grant-for-adopted-entry';
/** The installation's trusted Proxy detector, injected by the composition root. */
const DETECTOR = types.isProxy;
type ActDecision = Extract<MergeStepDecision, { kind: 'act' }>;
interface HarnessOptions {
  readonly adoption?: LandAdoptionRecord;
  readonly adoptions?: readonly unknown[];
  readonly doctor?: AdoptedLiveDoctorPort | null;
  readonly doctorAnswer?: unknown;
  readonly prAnswer?: unknown;
  readonly grantAnswer?: unknown;
  readonly grantThrows?: boolean;
  readonly authorLogin?: AdoptedLiveActionDependencies['authorLogin'];
  readonly nowIso?: () => string;
  readonly journalEntries?: readonly LaneRunJournalEntryRecord[];
}
function makePolicy(overrides: Partial<MergeRepoPolicy> = {}): MergeRepoPolicy {
  return { policyRevision: 'rev-1', shadow: false, landAdoption: 'live', updateBranch: true, veto: { mode: 'off' }, ...overrides };
}
function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: ENTRY_ID,
    repository: { owner: 'fleet', repo: 'fleet-v2' },
    repoDigest: REPO_DIGEST,
    pullRequest: PULL_REQUEST,
    headOid: HEAD,
    state: 'ready',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: NOW_ISO,
    enqueuedBy: 'cli',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: HEAD,
    verifiedBy: 'contexts',
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  };
}
function makeDecision(overrides: Partial<ActDecision> = {}): ActDecision {
  return { kind: 'act', action: 'merge-pr', execution: 'live', shadowReason: null, expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null, ...overrides };
}
function makeAdoption(overrides: Partial<LandAdoptionRecord> = {}): LandAdoptionRecord {
  return {
    schemaVersion: 1,
    repositoryDigest: ADOPTION_DIGEST,
    pullRequest: PULL_REQUEST,
    baseBranch: 'main',
    tier: 2,
    reviewedHeadOid: REVIEWED_HEAD,
    receiptDigest: 'e'.repeat(64),
    receiptKind: 'land-receipt',
    receiptModelFamily: 'review-family',
    reviewedPaths: ['src/example.ts'],
    ownerOk: [{ flag: 'one-way-door', reference: 'owner-approval', dateIso: NOW_ISO }],
    adopter: 'owner',
    adoptedAtIso: NOW_ISO,
    status: 'adopted',
    mode: 'live',
    ...overrides,
  };
}
function makePullRequestAnswer(overrides: Record<string, unknown> = {}): unknown {
  return { outcome: 'found', pullRequest: { number: PULL_REQUEST, state: 'open', mergeState: 'clean', headSha: HEAD, headRef: 'feature/adopted', baseRef: 'main', isCrossRepository: false, headRepositoryOwner: 'fleet', mergedAtIso: null, closedAtIso: null, mergeCommitSha: null, ...overrides } };
}
function makeGrantAnswer(overrides: Record<string, unknown> = {}): unknown {
  return { outcome: 'issued', requestId: 'request-1', grantId: GRANT_ID, decisionRevision: 'rev-1', cancelledGrantIds: [], ...overrides };
}
function harness(options: HarnessOptions = {}) {
  const state = {
    adoptionAnswers: options.adoptions ?? [{ status: 'ok', record: options.adoption ?? makeAdoption() }],
    doctorAnswer: options.doctorAnswer ?? { ok: true },
    grantAnswer: options.grantAnswer ?? makeGrantAnswer(),
    grantThrows: options.grantThrows ?? false,
    prAnswer: options.prAnswer ?? makePullRequestAnswer(),
    adoptionReads: 0,
    doctorCalls: 0,
    grantCalls: 0,
  };
  const events: string[] = [];
  const journalEntries = [...(options.journalEntries ?? [])];
  const grants: unknown[] = [];
  const forgeActions: unknown[] = [];
  const ids = ['01JB00000000000000000000A1', '01JB00000000000000000000A2', '01JB00000000000000000000A3'];
  let idIndex = 0;
  const doctor: AdoptedLiveDoctorPort = {
    check: async () => {
      events.push('doctor');
      state.doctorCalls += 1;
      return state.doctorAnswer as { readonly ok: true };
    },
  };
  const deps: AdoptedLiveActionDependencies = {
    landAdoptionRepository: {
      read: async () => {
        events.push('adoption-read');
        const index = Math.min(state.adoptionReads, state.adoptionAnswers.length - 1);
        state.adoptionReads += 1;
        const answer = state.adoptionAnswers[index];
        if (answer instanceof Error) {
          throw answer;
        }
        return answer as never;
      },
    },
    adoptionRepositoryDigest: () => ADOPTION_DIGEST,
    doctor: options.doctor === undefined ? doctor : options.doctor,
    mergeGrant: {
      issueMergeGrant: async (request) => {
        events.push('grant');
        state.grantCalls += 1;
        grants.push(request);
        if (state.grantThrows) {
          throw new Error('grant transport failed');
        }
        return state.grantAnswer as never;
      },
    },
    forgePrRead: {
      readPullRequest: async () => {
        events.push('pr-read');
        return state.prAnswer as never;
      },
    },
    forgeAction: {
      performMergeForgeAction: async (request) => {
        events.push('forge-action');
        forgeActions.push(request);
        return { outcome: 'executed', headSha: HEAD };
      },
      readMergeBranchHead: async () => ({ outcome: 'not-found' }),
      isConfigured: () => true,
    },
    forgeRead: {
      readForgeMerge: async () => ({ outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'clean', contexts: [], unresolvedThreads: 0 }),
      isConfigured: () => true,
    },
    journal: {
      append: async (entry) => {
        events.push(entry.kind === 'intent' ? 'intent' : 'result');
        journalEntries.push(entry);
        return { outcome: 'appended', entry };
      },
      listForRun: async () => [],
      listForKey: async (key) => journalEntries.filter((entry) => entry.key === key),
    },
    halt: { read: async () => ({ state: 'clear', record: null }) },
    authorLogin: options.authorLogin === undefined ? 'fleet-bot' : options.authorLogin,
    mintId: () => ids[idIndex++] ?? '01JB00000000000000000000A4',
    nowIso: options.nowIso ?? (() => NOW_ISO),
  };
  return { deps, state, events, journalEntries, grants, forgeActions };
}
function makeRequest(policy: MergeRepoPolicy): RunMergePassRequest {
  return { repository: { owner: 'fleet', repo: 'fleet-v2' }, repoDigest: REPO_DIGEST, projectId: 'fleet-v2', policy, deadlineIso: DEADLINE_ISO };
}
type Harness = ReturnType<typeof harness>;
function makeInput(_h: Harness, entry = makeEntry(), decision = makeDecision()) {
  return { request: makeRequest(makePolicy()), entry, decision };
}
function reportOf(result: Awaited<ReturnType<typeof executeAdoptedLiveAction>>) {
  if (result.kind !== 'report') {
    throw new Error('expected a report');
  }
  return result.report;
}
function intentCount(h: Harness): number {
  return h.journalEntries.filter((entry) => entry.kind === 'intent').length;
}
function seedJournal(settled: boolean): LaneRunJournalEntryRecord[] {
  const intent: LaneRunJournalEntryRecord = {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: '01JB00000000000000000000B1',
    kind: 'intent',
    key: `merge/${REPO_DIGEST}/${PULL_REQUEST}/aaaaaaaaaaaa/merge-pr`,
    runId: null,
    recordedAtIso: NOW_ISO,
    mode: null,
    expectedRevision: null,
    mintedId: '01JB00000000000000000000B2',
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
  return settled ? [intent, { ...intent, entryId: '01JB00000000000000000000B3', kind: 'result', recordedAtIso: '2026-12-28T11:59:00.000Z', mintedId: null, outcome: 'completed' }] : [intent];
}
describe('adopted live actions', () => {
  it('live merge uses a fresh attempt-less grant and journals the intent before the forge write', async () => {
    const h = harness();
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(result.kind).toBe('report');
    expect(reportOf(result)).toMatchObject({ decision: 'recorded', reasonCode: 'merge-pr' });
    expect(h.grants).toEqual([expect.objectContaining({
      kind: 'attempt-less',
      forgeKind: 'merge-pr',
      projectId: 'fleet-v2',
      pullRequestNumber: PULL_REQUEST,
      expectedHeadSha: HEAD,
    })]);
    expect(h.events.indexOf('doctor')).toBeLessThan(h.events.indexOf('grant'));
    expect(h.events.indexOf('grant')).toBeLessThan(h.events.indexOf('intent'));
    expect(h.events.indexOf('intent')).toBeLessThan(h.events.indexOf('forge-action'));
  });
  it('tier mismatch between adoption and entry refuses before grant', async () => {
    const h = harness({ adoption: makeAdoption({ tier: 2 }) });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h, makeEntry({ tier: 1 })), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'tier-mismatch' });
    expect(h.state.doctorCalls).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('doctor not ok refuses with no intent', async () => {
    const h = harness({ doctorAnswer: { ok: false, reason: 'unavailable' } });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'doctor-unverified' });
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('doctor absent or throwing refuses doctor-unverified', async () => {
    const absent = harness({ doctor: null });
    const absentResult = await executeAdoptedLiveAction(absent.deps, makeInput(absent), DETECTOR);
    const throwing = harness({ doctor: { check: async () => { throw new Error('doctor failed'); } } });
    const throwingResult = await executeAdoptedLiveAction(throwing.deps, makeInput(throwing), DETECTOR);
    expect(reportOf(absentResult).reasonCode).toBe('doctor-unverified');
    expect(reportOf(throwingResult).reasonCode).toBe('doctor-unverified');
    expect(absent.state.grantCalls + throwing.state.grantCalls).toBe(0);
    expect(intentCount(absent) + intentCount(throwing)).toBe(0);
  });
  it('adoption re-read immediately before the action; a mode flip mid-pass refuses', async () => {
    const h = harness({ adoptions: [
      { status: 'ok', record: makeAdoption() },
      { status: 'ok', record: makeAdoption({ mode: 'shadow' }) },
    ] });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'adoption-changed' });
    expect(h.state.adoptionReads).toBe(2);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('tier 2 live refuses when authorLogin is unbound or unreadable', async () => {
    const cases: readonly unknown[] = [null, '', 'bad login', 'AKIAIOSFODNN7EXAMPLE', new Proxy(() => 'fleet-bot', {})];
    for (const authorLogin of cases) {
      const h = harness({ authorLogin: authorLogin as AdoptedLiveActionDependencies['authorLogin'] });
      const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
      expect(reportOf(result).reasonCode).toBe('author-login-unbound');
      expect(h.state.grantCalls).toBe(0);
      expect(intentCount(h)).toBe(0);
    }
    const throwing = harness({ authorLogin: () => { throw new Error('login failed'); } });
    const result = await executeAdoptedLiveAction(throwing.deps, makeInput(throwing), DETECTOR);
    expect(reportOf(result).reasonCode).toBe('author-login-unbound');
    expect(throwing.state.grantCalls).toBe(0);
  });
  it('pinned head mismatch refuses before any write', async () => {
    const h = harness();
    const decision = makeDecision({ expectedHeadOid: OTHER_HEAD });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h, makeEntry(), decision), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'head-mismatch' });
    expect(h.state.adoptionReads).toBe(0);
    expect(h.state.doctorCalls).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('second actor on the same key refused (intent in flight / already settled)', async () => {
    const inFlight = harness({ journalEntries: seedJournal(false) });
    const settled = harness({ journalEntries: seedJournal(true) });
    const first = await executeAdoptedLiveAction(inFlight.deps, makeInput(inFlight), DETECTOR);
    const second = await executeAdoptedLiveAction(settled.deps, makeInput(settled), DETECTOR);
    expect(reportOf(first).reasonCode).toBe('intent-in-flight');
    expect(reportOf(second).reasonCode).toBe('already-settled');
    expect(inFlight.forgeActions).toHaveLength(0);
    expect(settled.forgeActions).toHaveLength(0);
  });
  it('grant refusal or throw prevents intent and forge action', async () => {
    const answers: readonly unknown[] = [
      { outcome: 'refused', reason: 'not-authorized' },
      { outcome: 'superseded', requestId: 'r', grantId: 'g', cancelledGrantIds: [], unresolvedGrantIds: [] },
      makeGrantAnswer({ grantId: '' }),
      new Proxy(makeGrantAnswer() as object, {}),
    ];
    for (const answer of answers) {
      const h = harness({ grantAnswer: answer });
      const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
      expect(reportOf(result).reasonCode).toBe('grant-refused');
      expect(intentCount(h)).toBe(0);
      expect(h.forgeActions).toHaveLength(0);
    }
    const throwing = harness({ grantThrows: true });
    const result = await executeAdoptedLiveAction(throwing.deps, makeInput(throwing), DETECTOR);
    expect(reportOf(result).reasonCode).toBe('grant-refused');
    expect(intentCount(throwing)).toBe(0);
    expect(throwing.forgeActions).toHaveLength(0);
  });
  it('malformed and hostile inputs are refused without throwing', async () => {
    let getterCalls = 0;
    const getterInput = {};
    Object.defineProperty(getterInput, 'request', { enumerable: true, get: () => { getterCalls += 1; return {}; } });
    const invalidInputs: readonly unknown[] = [null, 7, [], new Proxy({}, {}), getterInput];
    for (const invalid of invalidInputs) {
      const h = harness();
      const result = await executeAdoptedLiveAction(h.deps, invalid as never, DETECTOR);
      expect(reportOf(result).reasonCode).toBe('invalid-request');
    }
    expect(getterCalls).toBe(0);
    expect(DETECTOR(new Proxy({}, {}))).toBe(true);
    const hostileAdoption = harness({ adoptions: [new Proxy({ status: 'ok', record: makeAdoption() }, {})] });
    const adoptionResult = await executeAdoptedLiveAction(hostileAdoption.deps, makeInput(hostileAdoption), DETECTOR);
    expect(reportOf(adoptionResult).reasonCode).toBe('adoption-unreadable');
    const hostileDoctor = harness({ doctorAnswer: new Proxy({ ok: true }, {}) });
    const doctorResult = await executeAdoptedLiveAction(hostileDoctor.deps, makeInput(hostileDoctor), DETECTOR);
    expect(reportOf(doctorResult).reasonCode).toBe('doctor-unverified');
    const hostilePr = harness({ prAnswer: new Proxy(makePullRequestAnswer() as object, {}) });
    const prResult = await executeAdoptedLiveAction(hostilePr.deps, makeInput(hostilePr), DETECTOR);
    expect(reportOf(prResult).reasonCode).toBe('pr-unreadable');
    const hostileGrant = harness({ grantAnswer: new Proxy(makeGrantAnswer() as object, {}) });
    const grantResult = await executeAdoptedLiveAction(hostileGrant.deps, makeInput(hostileGrant), DETECTOR);
    expect(reportOf(grantResult).reasonCode).toBe('grant-refused');
  });
  it('imported non-adopted entry (runId null, no adoption) stays live-deferred, no intent', async () => {
    const h = harness({ adoptions: [{ status: 'missing' }] });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'live-deferred', reasonCode: 'merge-pr' });
    expect(h.state.doctorCalls).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
  });
  it('policy live with adoption mode absent stays deferred', async () => {
    const adoption = makeAdoption();
    const withoutMode = Object.fromEntries(Object.entries(adoption).filter(([key]) => key !== 'mode')) as LandAdoptionRecord;
    const h = harness({ adoption: withoutMode as LandAdoptionRecord });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'live-deferred', reasonCode: 'merge-pr' });
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
  });
  it('tier 2 review-stale never acts live', async () => {
    const h = harness({ adoption: makeAdoption({ status: 'review-stale', reReviewKind: 'luna-recheck' }) });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'review-stale' });
    expect(h.state.doctorCalls).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('tier<2 review-stale re-posts premerge on the carried head, no receipt', async () => {
    const h = harness({
      adoption: makeAdoption({
        tier: 1,
        receiptDigest: null,
        receiptKind: null,
        receiptModelFamily: null,
        status: 'review-stale',
        reReviewKind: 'luna-recheck',
      }),
    });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(
      h,
      makeEntry({ tier: 1 }),
      makeDecision({ action: 'premerge-carry' }),
    ), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'recorded', reasonCode: 'post-status' });
    expect((h.state.adoptionAnswers[0] as { record: LandAdoptionRecord }).record.receiptDigest).toBeNull();
    expect(h.forgeActions).toEqual([expect.objectContaining({
      kind: 'post-status',
      expectedHeadSha: HEAD,
      status: { context: 'premerge', state: 'success', description: 'not required for tier 1' },
    })]);
  });
  it('adoption and pull-request failures stay typed and grantless', async () => {
    const cases: readonly [HarnessOptions, string][] = [
      [{ adoptions: [{ status: 'unreadable' }] }, 'adoption-unreadable'],
      [{ prAnswer: makePullRequestAnswer({ state: 'closed' }) }, 'pr-unreadable'],
      [{ prAnswer: makePullRequestAnswer({ headSha: OTHER_HEAD }) }, 'head-mismatch'],
    ];
    for (const [options, reason] of cases) {
      const h = harness(options);
      const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
      expect(reportOf(result).reasonCode).toBe(reason);
      expect(h.state.grantCalls).toBe(0);
    }
  });
  it('a spent call budget stops the pass without a grant', async () => {
    const h = harness({ nowIso: () => LATE_ISO });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(result).toEqual({ kind: 'budget-exhausted' });
    expect(h.state.adoptionReads).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
  });
  it('a getter dependency is never invoked and the call is refused', async () => {
    const h = harness();
    let getterCalls = 0;
    const deps = { ...h.deps };
    Object.defineProperty(deps, 'nowIso', { enumerable: true, get: () => { getterCalls += 1; return NOW_ISO; } });
    const result = await executeAdoptedLiveAction(deps as never, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'invalid-request' });
    expect(getterCalls).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
  });
  it('a proxy dependency bag is refused before its own traps run', async () => {
    const h = harness();
    let trapCalls = 0;
    const hostile = new Proxy(h.deps, {
      getOwnPropertyDescriptor: (target, key) => { trapCalls += 1; return Reflect.getOwnPropertyDescriptor(target, key); },
      getPrototypeOf: (target) => { trapCalls += 1; return Reflect.getPrototypeOf(target); },
    });
    const result = await executeAdoptedLiveAction(hostile, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'invalid-request' });
    expect(trapCalls).toBe(0);
    expect(h.state.adoptionReads).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('entry repoDigest differing from the request repoDigest is refused before grant', async () => {
    const h = harness();
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h, makeEntry({ repoDigest: 'fedcba987654' })), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'invalid-request' });
    expect(h.state.adoptionReads).toBe(0);
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
  });
  it('tier 2 premerge-carry with a null receipt head is refused record-mismatch', async () => {
    const h = harness();
    const result = await executeAdoptedLiveAction(h.deps, makeInput(
      h,
      makeEntry({ tier: 2 }),
      makeDecision({ action: 'premerge-carry', receiptHeadOid: null }),
    ), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'record-mismatch' });
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('a throwing pull-request read answers pr-unreadable without throwing', async () => {
    const h = harness();
    h.deps.forgePrRead.readPullRequest = async () => { throw new Error('read failed'); };
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'pr-unreadable' });
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
  });
  it('a pull request retargeted away from the adoption base is refused pr-unreadable', async () => {
    const h = harness({ prAnswer: makePullRequestAnswer({ baseRef: 'release' }) });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'pr-unreadable' });
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('an adoption mode flip after grant refuses adoption-changed with no intent or forge write', async () => {
    const h = harness();
    const issue = h.deps.mergeGrant.issueMergeGrant;
    h.deps.mergeGrant.issueMergeGrant = async (request) => {
      const answer = await issue(request);
      h.state.adoptionAnswers = [{ status: 'ok', record: makeAdoption({ mode: 'shadow' }) }];
      return answer;
    };
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'adoption-changed' });
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('an adoption status change in the re-read refuses adoption-changed before any forge write', async () => {
    const h = harness({ adoptions: [
      { status: 'ok', record: makeAdoption({ tier: 1, status: 'adopted' }) },
      { status: 'ok', record: makeAdoption({ tier: 1, status: 'review-stale', reReviewKind: 'luna-recheck' }) },
    ] });
    const result = await executeAdoptedLiveAction(h.deps, makeInput(h, makeEntry({ tier: 1 })), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'adoption-changed' });
    expect(h.state.grantCalls).toBe(0);
    expect(intentCount(h)).toBe(0);
    expect(h.forgeActions).toHaveLength(0);
  });
  it('an expired budget at the final pre-forge check stops the pass', async () => {
    const h = harness();
    let intentAppended = false;
    const deps: AdoptedLiveActionDependencies = {
      ...h.deps,
      nowIso: () => (intentAppended ? LATE_ISO : NOW_ISO),
      journal: {
        ...h.deps.journal,
        append: async (entry) => {
          intentAppended = true;
          return h.deps.journal.append(entry);
        },
      },
    };
    const result = await executeAdoptedLiveAction(deps, makeInput(h), DETECTOR);
    expect(result).toEqual({ kind: 'budget-exhausted' });
    expect(h.forgeActions).toHaveLength(0);
    expect(h.journalEntries.filter((entry) => entry.kind === 'result')).toEqual([
      expect.objectContaining({ outcome: 'not-started', reasonCode: 'budget-exhausted' }),
    ]);
  });
  it('an adoption mode flip during the intent append stops the forge action', async () => {
    const h = harness();
    let changed = false;
    const deps: AdoptedLiveActionDependencies = {
      ...h.deps,
      landAdoptionRepository: {
        read: async () => {
          h.state.adoptionReads += 1;
          return (changed ? { status: 'ok', record: makeAdoption({ mode: 'shadow' }) } : { status: 'ok', record: makeAdoption() }) as never;
        },
      },
      journal: {
        ...h.deps.journal,
        append: async (entry) => {
          if (entry.kind === 'intent') {
            changed = true;
          }
          return h.deps.journal.append(entry);
        },
      },
    };
    const result = await executeAdoptedLiveAction(deps, makeInput(h), DETECTOR);
    expect(reportOf(result)).toMatchObject({ decision: 'no-action', reasonCode: 'adoption-changed' });
    expect(h.forgeActions).toHaveLength(0);
  });
  it('eligibility and park helpers require a matching live adoption', async () => {
    const base = {
      entry: makeEntry(),
      adoption: makeAdoption(),
      policy: makePolicy(),
      halted: false,
      doctorOk: true,
    };
    expect(isLiveAdopted(base)).toBe(true);
    expect(isLiveAdopted({ ...base, entry: makeEntry({ runId: 'run-1' }) })).toBe(false);
    expect(isLiveAdopted({ ...base, doctorOk: false })).toBe(false);
    expect(isLiveAdopted({ ...base, halted: true })).toBe(false);
    expect(isLiveAdopted({ ...base, policy: makePolicy({ shadow: true }) })).toBe(false);
    expect(isLiveAdopted({ ...base, adoption: makeAdoption({ tier: 1 }) })).toBe(false);
    expect(isLiveAdopted({ ...base, adoption: makeAdoption({ mode: 'shadow' }) })).toBe(false);
    expect(isLiveAdopted(new Proxy(base, {}) as never, DETECTOR)).toBe(false);
    const h = harness();
    expect(await isLiveAdoptedPark(h.deps, { request: makeRequest(makePolicy()), entry: makeEntry() }, DETECTOR)).toBe(true);
    const missing = harness({ adoptions: [{ status: 'missing' }] });
    expect(await isLiveAdoptedPark(missing.deps, { request: makeRequest(makePolicy()), entry: makeEntry() }, DETECTOR)).toBe(false);
  });
  it('the eligibility helper answers its declared input contract alone', () => {
    const declared = {
      entry: makeEntry(),
      adoption: makeAdoption(),
      policy: makePolicy(),
      halted: false,
      doctorOk: true,
    };
    expect(Object.keys(declared)).toEqual(['entry', 'adoption', 'policy', 'halted', 'doctorOk']);
    expect(isLiveAdopted(declared)).toBe(true);
    expect(isLiveAdopted(declared, DETECTOR)).toBe(true);
    expect(isLiveAdopted({ ...declared, entry: makeEntry({ tier: 1 }) })).toBe(false);
    expect(isLiveAdopted({ ...declared, adoption: makeAdoption({ tier: 1 }) })).toBe(false);
    expect(isLiveAdopted({ ...declared, adoption: makeAdoption({ status: 'review-stale', reReviewKind: 'luna-recheck' }) })).toBe(false);
    expect(isLiveAdopted({ ...declared, doctorOk: false })).toBe(false);
    expect(isLiveAdopted({ ...declared, halted: true })).toBe(false);
    expect(isLiveAdopted({ ...declared, policy: makePolicy({ landAdoption: 'shadow' }) })).toBe(false);
    const hostile: Record<string, unknown> = { ...declared };
    let getterCalls = 0;
    Object.defineProperty(hostile, 'adoption', { enumerable: true, get: () => { getterCalls += 1; return makeAdoption(); } });
    expect(isLiveAdopted(hostile as never)).toBe(false);
    expect(getterCalls).toBe(0);
    expect(isLiveAdopted(null as never)).toBe(false);
    expect(isLiveAdopted(7 as never)).toBe(false);
  });
});
