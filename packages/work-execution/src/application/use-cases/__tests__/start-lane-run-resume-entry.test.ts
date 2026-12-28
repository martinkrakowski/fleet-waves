// Salvage-resume entry boundary of `StartLaneRunUseCase`: the off-by-default
// switch, the top-level entry guard, the normal-start snapshot and
// `abandonStart`'s snapshot read and open `start-resume` close. Every store is
// a recording stub; no runner, no subprocess, no network.

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { StartLaneRunUseCase, validateResumeEntry } from '../StartLaneRunUseCase.use-case.js';
import type { StartLaneRunDependencies } from '../StartLaneRunUseCase.use-case.js';
import type {
  AbandonStartRequest,
  StartLaneRunRequest,
} from '../../ports/in/StartLaneRunPort.in-port.js';
import type { PrepareBriefPackageRequest } from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunStartResumeKey } from '../../../domain/lane-run-keys.js';
import { MAX_HANDOVER_BRIEF_BYTES } from '../../../domain/lane-run-handover.js';
import { PROSE_MARKDOWN_MAX_BYTES } from '../PrepareBriefPackageUseCase.use-case.js';
import { findOpenStartResumeKeysForRun } from '../start-lane-run-resume-guard.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-resume-entry-1';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD_40 = 'a'.repeat(40);
const HEAD_64 = 'b'.repeat(64);
const BRANCH = 'fleet/co-resume-branch-1';
const BRANCH_DIGEST_12 = 'aaaaaaaaaaaa';
const HEAD_DIGEST_12 = 'bbbbbbbbbbbb';
const ENTRY_ID = '01JB0000000000000000000099';
/** The prefix of the ids the stub mints: never the fixture's own entry id. */
const NEW_ENTRY_ID_PREFIX = '01JB' + '0'.repeat(20);

const SECRET_TOKEN_PARTS = ['github', 'pat', 'A1b2C3d4E5f6G7h8I9j0'];
const SECRET_HANDOVER = [
  '# Handover',
  '',
  `Fix ${SECRET_TOKEN_PARTS.join('_')} first.`,
  '',
].join('\n');
const PLAIN_HANDOVER = '# Handover\n\nContinue from the failing gate.\n';

const STRAY_BRIEF_KEYS: readonly string[] = [
  'runnerTool',
  'seatRole',
  'worktreePath',
  'attemptId',
  'handWrittenBriefPath',
  'recordedHost',
  'ciGateParity',
];

const ZERO_CALLS = {
  journalAppend: 0,
  journalListForRun: 0,
  journalListForKey: 0,
  journalListForRuns: 0,
  runCreate: 0,
  reserve: 0,
  worktree: 0,
  brief: 0,
} as const;

function resumeBrief(overrides: Record<string, unknown> = {}): PrepareBriefPackageRequest {
  return {
    workOrderId: 'wo-co-resume-entry-1',
    projectId: 'proj-co-resume-entry',
    taskId: 'task-co-resume-entry',
    laneId: 'lane-co-resume-entry',
    repository: 'https://example.invalid/co-resume.git',
    baseCommit: HEAD_40,
    policyRevision: 'fleet-v2-policy-2026-10-29',
    modelAssignment: {
      model: 'model-co-resume-entry',
      variant: 'low',
      fallbackModel: 'model-co-resume-fallback',
      seatTool: 'opencode',
    },
    proseMarkdown: '# Task\n\nResume the lane from its handover.\n',
    independentReviewer: 'reviewer-co-resume',
    ownedPaths: ['packages/work-execution/src/application/use-cases'],
    permissions: [],
    acceptanceChecks: [],
    stepLimit: 10,
    timeLimitSeconds: 1800,
    resourceBounds: {},
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
    ...overrides,
  };
}

function resumeRequest(overrides: Record<string, unknown> = {}): StartLaneRunRequest {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    tier: 2,
    runPolicyRevision: 'fleet-v2-policy-2026-10-29',
    brief: resumeBrief(),
    nowIso: NOW,
    resume: {
      fromBranch: BRANCH,
      fromHead: HEAD_40,
      handover: { status: 'read', markdown: PLAIN_HANDOVER },
    },
    ...overrides,
  };
}

/** A normal start request: an ordinary object with no own `resume` key. */
function normalRequest(overrides: Record<string, unknown> = {}): StartLaneRunRequest {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    tier: 2,
    runPolicyRevision: 'fleet-v2-policy-2026-10-29',
    brief: resumeBrief(),
    nowIso: NOW,
    ...overrides,
  };
}

/** A brief with `extraKeys` own keys beside its own: the snapshot's key bound. */
function wideBrief(extraKeys: number): Record<string, unknown> {
  const brief: Record<string, unknown> = { ...resumeBrief() };
  for (let index = 0; index < extraKeys; index += 1) {
    brief[`extra${index}`] = 'value';
  }
  return brief;
}

/** A brief with a chain of `levels` nested objects: the snapshot's depth bound. */
function deepBrief(levels: number): Record<string, unknown> {
  let nested: unknown = 'leaf';
  for (let level = 0; level < levels; level += 1) {
    nested = { nested };
  }
  return { ...resumeBrief(), deep: nested };
}

/**
 * A brief with `count` context decisions. Every decision costs seven snapshot
 * nodes (the object and its six fields), so the count moves the request over
 * the snapshot's node bound without touching its array, key or depth bounds.
 */
function manyDecisionsBrief(count: number): Record<string, unknown> {
  const contextDecisions: Record<string, unknown>[] = [];
  for (let index = 0; index < count; index += 1) {
    contextDecisions.push({
      proposalId: `p-${index}`,
      knowledgeEntryId: `k-${index}`,
      version: 'v-1',
      proposedBecause: 'because',
      decisionBecause: 'decided',
      accepted: true,
    });
  }
  return { ...resumeBrief(), contextDecisions };
}

interface RecordedCalls {
  journalAppend: number;
  journalListForRun: number;
  journalListForKey: number;
  journalListForRuns: number;
  runCreate: number;
  reserve: number;
  worktree: number;
  brief: number;
}

interface Harness {
  readonly useCase: StartLaneRunUseCase;
  readonly deps: StartLaneRunDependencies;
  readonly calls: RecordedCalls;
  readonly appended: LaneRunJournalEntryRecord[];
  /** The run journal the stub keeps: the seeded entries plus every appended one. */
  readonly entries: readonly LaneRunJournalEntryRecord[];
}

/** The open `start-resume` intent of one ordinal of the run. */
function openResumeIntentEntry(ordinal = 0): LaneRunJournalEntryRecord {
  const key = laneRunStartResumeKey(BRANCH_DIGEST_12, HEAD_DIGEST_12, ordinal);
  if (!key.ok) {
    throw new Error('test fixture: start-resume key refused');
  }
  return {
    version: 1,
    entryId: ordinal === 0 ? ENTRY_ID : NEW_ENTRY_ID_PREFIX + '10',
    kind: 'intent',
    key: key.key,
    runId: RUN_ID,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: 'req:abcdef0123456789',
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

function harness(options: {
  salvageResume?: { readonly enabled: boolean };
  isProxy?: unknown;
  withoutDetector?: boolean;
  runEntries?: readonly LaneRunJournalEntryRecord[];
  /** An open intent a concurrent writer appends after the abandon's first read. */
  concurrentIntent?: LaneRunJournalEntryRecord;
  attempt?: unknown;
  journalListFails?: boolean;
  journalAppendFails?: boolean;
  /** The first append fails, the later ones land: one refused close among many. */
  appendFailsOnce?: boolean;
} = {}): Harness {
  const calls: RecordedCalls = {
    journalAppend: 0,
    journalListForRun: 0,
    journalListForKey: 0,
    journalListForRuns: 0,
    runCreate: 0,
    reserve: 0,
    worktree: 0,
    brief: 0,
  };
  const appended: LaneRunJournalEntryRecord[] = [];
  // The stub keeps one journal: the seeded entries and every appended one, so
  // a read after an append sees what the append wrote.
  const entries: LaneRunJournalEntryRecord[] = [...(options.runEntries ?? [])];
  let concurrent = options.concurrentIntent ?? null;
  let minted = 0;
  const deps = {
    isProxy: options.withoutDetector ? undefined : (options.isProxy ?? types.isProxy),
    workOrderRepo: { findWorkOrderById: async () => null },
    profileRead: { readProjectProfile: async () => null },
    halt: { read: async () => ({ halted: false }) },
    capacity: {
      reserveFirst: async () => {
        calls.reserve += 1;
        return { outcome: 'refused', reason: 'reserve-refused' };
      },
      hostServesProject: () => ({ serves: true }),
    },
    executionJournal: {
      listActiveReservations: async () => [],
      refreshCapacityReservationIfHeld: async () => null,
      releaseCapacityReservation: async () => true,
      appendStartIncomplete: async () => null,
    },
    workspace: {
      prepareLaneWorktree: async () => {
        calls.worktree += 1;
        return { outcome: 'prepared' };
      },
      resolveBaseTip: async () => ({ outcome: 'resolved', tip: HEAD_40 }),
    },
    prepareBrief: {
      prepareBriefPackage: async () => {
        calls.brief += 1;
        return { outcome: 'rejected', reason: 'not reached in these tests' };
      },
      previewBriefPackage: async () => {
        throw new Error('not reached in these tests');
      },
    },
    attemptRepo: { findAttemptById: async () => options.attempt ?? null },
    runRepo: {
      get: async () => null,
      create: async () => {
        calls.runCreate += 1;
        throw new Error('not reached in these tests');
      },
      list: async () => [],
    },
    runJournal: {
      listForRun: async () => {
        calls.journalListForRun += 1;
        if (options.journalListFails === true) {
          throw new Error('journal read failed');
        }
        const read = [...entries];
        if (concurrent !== null) {
          // A concurrent writer appends its open intent after this read: the
          // read does not see it, the next one does.
          entries.push(concurrent);
          concurrent = null;
        }
        return read;
      },
      listForRuns: async () => {
        calls.journalListForRuns += 1;
        return new Map();
      },
      listForKey: async () => {
        calls.journalListForKey += 1;
        return [];
      },
      append: async (entry: LaneRunJournalEntryRecord) => {
        calls.journalAppend += 1;
        if (
          options.journalAppendFails === true
          || (options.appendFailsOnce === true && calls.journalAppend === 1)
        ) {
          throw new Error('journal append failed');
        }
        entries.push(entry);
        appended.push(entry);
        return { outcome: 'appended', entry };
      },
    },
    newEntryId: () => {
      minted += 1;
      return NEW_ENTRY_ID_PREFIX + String(minted).padStart(2, '0');
    },
    cancelPreparedAttempt: {
      cancelPreparedAttempt: async () => ({ outcome: 'cancelled', capacity: 'released', attemptCancelled: true }),
    },
    computeDigest: () => 'c'.repeat(64),
    ...(options.salvageResume === undefined ? {} : { salvageResume: options.salvageResume }),
  } as unknown as StartLaneRunDependencies;
  return { useCase: new StartLaneRunUseCase(deps), deps, calls, appended, entries };
}

function throwingGetter(counter: { calls: number }): PropertyDescriptor {
  return {
    enumerable: true,
    get() {
      counter.calls += 1;
      throw new Error('getter must not run');
    },
  };
}

function trappingProxy<T extends object>(target: T, counter: { traps: number }): T {
  const handler: ProxyHandler<T> = {
    get() { counter.traps += 1; throw new Error('get trap'); },
    set() { counter.traps += 1; throw new Error('set trap'); },
    has() { counter.traps += 1; throw new Error('has trap'); },
    ownKeys() { counter.traps += 1; throw new Error('ownKeys trap'); },
    getOwnPropertyDescriptor() { counter.traps += 1; throw new Error('descriptor trap'); },
    getPrototypeOf() { counter.traps += 1; throw new Error('prototype trap'); },
    defineProperty() { counter.traps += 1; throw new Error('defineProperty trap'); },
    deleteProperty() { counter.traps += 1; throw new Error('deleteProperty trap'); },
  };
  return new Proxy(target, handler);
}

describe('StartLaneRunUseCase salvage-resume entry', () => {
  it('refuses salvage resume before any journal read when salvageResume switch is absent or off', async () => {
    // Positive control: the same enabled valid resume passes the entry guard,
    // so an always-refusing guard could not satisfy this test.
    const enabled = harness({ salvageResume: { enabled: true } });
    const accepted = validateResumeEntry(resumeRequest(), enabled.deps);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.value.handoverBrief).toContain('Continue from the failing gate.');
      expect(accepted.value.handoverBrief).toContain('Resume the lane from its handover.');
      expect(accepted.value.resume.fromHead).toBe(HEAD_40);
    }
    // The switch test: a secret-shaped handover must never be reached, and
    // every switch shape refuses `invalid-request` with zero side calls.
    for (const salvageResume of [
      undefined,
      {},
      { enabled: false },
      { enabled: 'true' },
      { enabled: 1 },
    ] as const) {
      const h = harness({ salvageResume: salvageResume as { enabled: boolean } | undefined });
      const result = await h.useCase.startLaneRun(
        resumeRequest({ resume: { fromBranch: BRANCH, fromHead: HEAD_40, handover: { status: 'read', markdown: SECRET_HANDOVER } } }),
      );
      expect(result, `switch ${JSON.stringify(salvageResume)}`).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
      expect(h.calls, `switch ${JSON.stringify(salvageResume)}`).toEqual(ZERO_CALLS);
    }
  });

  it('refuses stray placement keys on brief and 64-hex fromHead before any write', async () => {
    // Positive control: a valid brief and 40-hex head pass the same guard.
    const h = harness({ salvageResume: { enabled: true } });
    const accepted = validateResumeEntry(resumeRequest(), h.deps);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.value.request.brief.workOrderId).toBe('wo-co-resume-entry-1');
    }
    for (const key of STRAY_BRIEF_KEYS) {
      const result = await h.useCase.startLaneRun(
        resumeRequest({ brief: resumeBrief({ [key]: key === 'runnerTool' ? 'opencode' : 'injected' }) }),
      );
      expect(result, key).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    const longHead = await h.useCase.startLaneRun(
      resumeRequest({ resume: { fromBranch: BRANCH, fromHead: HEAD_64, handover: { status: 'read', markdown: PLAIN_HANDOVER } } }),
    );
    expect(longHead).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(h.calls).toEqual(ZERO_CALLS);
  });

  it('refuses a secret-shaped handover', async () => {
    // Positive control: the same request with plain handover passes the guard.
    const h = harness({ salvageResume: { enabled: true } });
    expect(validateResumeEntry(resumeRequest(), h.deps).ok).toBe(true);
    const result = await h.useCase.startLaneRun(
      resumeRequest({ resume: { fromBranch: BRANCH, fromHead: HEAD_40, handover: { status: 'read', markdown: SECRET_HANDOVER } } }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'handover-secret-shaped' });
    expect(h.calls.journalAppend).toBe(0);
    expect(h.calls.reserve).toBe(0);
  });

  it('refuses a hostile resume shape on the frozen snapshot without touching the raw input twice', async () => {
    const h = harness({ salvageResume: { enabled: true } });

    // A throwing getter on request, brief, resume, resume.handover and a
    // field is refused without ever running the getter.
    const getters = { calls: 0 };
    const getterCases: Array<[string, unknown]> = [];
    const requestField = resumeRequest();
    Object.defineProperty(requestField, 'runId', throwingGetter(getters));
    getterCases.push(['request.runId', requestField]);
    const requestBrief = resumeRequest();
    Object.defineProperty(requestBrief, 'brief', throwingGetter(getters));
    getterCases.push(['request.brief', requestBrief]);
    const requestResume = resumeRequest();
    Object.defineProperty(requestResume, 'resume', throwingGetter(getters));
    getterCases.push(['request.resume', requestResume]);
    const handoverHolder = { fromBranch: BRANCH, fromHead: HEAD_40, handover: { status: 'read', markdown: PLAIN_HANDOVER } };
    Object.defineProperty(handoverHolder, 'handover', throwingGetter(getters));
    getterCases.push(['request.resume.handover', resumeRequest({ resume: handoverHolder })]);
    for (const [name, input] of getterCases) {
      expect(await h.useCase.startLaneRun(input as StartLaneRunRequest), name).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(getters.calls).toBe(0);

    // A Proxy on the request or on a nested field is refused before any trap runs.
    const proxyTraps = { traps: 0 };
    const proxyRequest = trappingProxy(resumeRequest(), proxyTraps);
    expect(await h.useCase.startLaneRun(proxyRequest)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    const nestedProxyTraps = { traps: 0 };
    const nestedProxy = resumeRequest({
      brief: trappingProxy(resumeBrief(), nestedProxyTraps),
    });
    expect(await h.useCase.startLaneRun(nestedProxy)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(proxyTraps.traps).toBe(0);
    expect(nestedProxyTraps.traps).toBe(0);

    // Lying array-like lengths and dense arrays over the snapshot bound.
    const lyingLength = resumeRequest({
      brief: resumeBrief({
        ownedPaths: { length: 4_294_967_295, 0: 'packages/work-execution' } as unknown as readonly string[],
      }),
    });
    expect(await h.useCase.startLaneRun(lyingLength)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    const hugeArray = resumeRequest({
      brief: resumeBrief({ acceptanceChecks: new Array(1025).fill('ci-gate yarn build') }),
    });
    expect(await h.useCase.startLaneRun(hugeArray)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });

    // Prototype-polluting keys are refused recursively across the snapshot.
    const nestedReservedObject = resumeBrief();
    Object.defineProperty(nestedReservedObject.modelAssignment, 'constructor', {
      value: { hostile: true },
      enumerable: true,
    });
    const nestedReserved = resumeRequest({ brief: nestedReservedObject });
    expect(await h.useCase.startLaneRun(nestedReserved)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    const nestedReservedArray = resumeRequest({
      brief: resumeBrief({
        contextDecisions: [
          {
            proposalId: 'p-1',
            knowledgeEntryId: 'k-1',
            version: 'v-1',
            proposedBecause: 'because',
            decisionBecause: 'decided',
            accepted: true,
            prototype: 'hostile',
          },
        ],
      }),
    });
    expect(await h.useCase.startLaneRun(nestedReservedArray)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });

    // Size limits: an over-long handover and over-long prose are refused.
    const longHandover = resumeRequest({
      resume: {
        fromBranch: BRANCH,
        fromHead: HEAD_40,
        handover: { status: 'read', markdown: 'x'.repeat(MAX_HANDOVER_BRIEF_BYTES + 1) },
      },
    });
    expect(await h.useCase.startLaneRun(longHandover)).toEqual({
      outcome: 'refused',
      reason: 'handover-unreadable',
    });
    const longProse = resumeRequest({
      brief: resumeBrief({ proseMarkdown: 'x'.repeat(PROSE_MARKDOWN_MAX_BYTES + 1) }),
    });
    expect(await h.useCase.startLaneRun(longProse)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });

    // Shape refusals: bad handover status, a non-iterable ownedPaths and a sparse array.
    const badHandoverStatus = resumeRequest({
      resume: { fromBranch: BRANCH, fromHead: HEAD_40, handover: { status: 'other' } },
    });
    expect(await h.useCase.startLaneRun(badHandoverStatus)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    const nonIterable = resumeRequest({
      brief: resumeBrief({ ownedPaths: { length: 1, 0: 'packages/work-execution' } as unknown as readonly string[] }),
    });
    expect(await h.useCase.startLaneRun(nonIterable)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    const sparseChecks: unknown[] = ['ci-gate yarn build'];
    sparseChecks[3] = 'ci-gate yarn lint';
    const sparseRequest = resumeRequest({ brief: resumeBrief({ acceptanceChecks: sparseChecks }) });
    expect(await h.useCase.startLaneRun(sparseRequest)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });

    // The hostile shapes above never reached a store or a workspace port.
    expect(h.calls).toEqual(ZERO_CALLS);
  });

  it('refuses a non-iterable acceptanceChecks and briefs over the snapshot node, depth and key bounds', async () => {
    const h = harness({ salvageResume: { enabled: true } });

    // Positive controls: the same shapes inside the snapshot bounds pass the
    // entry guard, so a guard that refused everything could not pass this
    // test.
    expect(validateResumeEntry(resumeRequest(), h.deps).ok).toBe(true);
    expect(
      validateResumeEntry(
        resumeRequest({ brief: resumeBrief({ acceptanceChecks: ['ci-gate yarn build'] }) }),
        h.deps,
      ).ok,
    ).toBe(true);
    expect(validateResumeEntry(resumeRequest({ brief: manyDecisionsBrief(400) }), h.deps).ok).toBe(true);
    expect(validateResumeEntry(resumeRequest({ brief: deepBrief(8) }), h.deps).ok).toBe(true);
    expect(validateResumeEntry(resumeRequest({ brief: wideBrief(100) }), h.deps).ok).toBe(true);

    const cases: Array<[string, StartLaneRunRequest]> = [
      [
        'non-iterable acceptanceChecks',
        resumeRequest({
          brief: resumeBrief({ acceptanceChecks: { length: 1, 0: 'ci-gate yarn build' } }),
        }),
      ],
      ['over the node bound', resumeRequest({ brief: manyDecisionsBrief(600) })],
      ['over the depth bound', resumeRequest({ brief: deepBrief(24) })],
      ['over the key bound', resumeRequest({ brief: wideBrief(200) })],
    ];
    for (const [name, input] of cases) {
      // The entry guard refuses the input itself, not the placeholder refusal
      // a valid resume still ends with in this unit.
      const entry = validateResumeEntry(input, h.deps);
      expect(entry.ok, name).toBe(false);
      if (!entry.ok) {
        expect(entry.result, name).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      }
      expect(await h.useCase.startLaneRun(input), name).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }

    // None of the over-bound shapes reached a store or a workspace port.
    expect(h.calls).toEqual(ZERO_CALLS);
  });

  it('refuses abandonStart when isProxy is missing or request is hostile and closes open start-resume intents on valid abandon', async () => {
    const withoutDetector = harness({ withoutDetector: true });
    expect(
      await withoutDetector.useCase.abandonStart({
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        nowIso: NOW,
      }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });

    const hostile = harness({ runEntries: [] });
    const getters = { calls: 0 };
    const getterRequest = { runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW };
    Object.defineProperty(getterRequest, 'runId', throwingGetter(getters));
    const proxyTraps = { traps: 0 };
    for (const request of [
      null,
      undefined,
      [],
      'attempt-1',
      trappingProxy({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW }, proxyTraps),
      getterRequest,
      (() => {
        const reserved: Record<string, unknown> = {
          runId: RUN_ID,
          attemptId: ATTEMPT_ID,
          nowIso: NOW,
        };
        Object.defineProperty(reserved, 'constructor', { value: { hostile: true }, enumerable: true });
        return reserved;
      })(),
      { runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW, extra: 'unknown' },
    ]) {
      expect(await hostile.useCase.abandonStart(request as AbandonStartRequest)).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(getters.calls).toBe(0);
    expect(proxyTraps.traps).toBe(0);
    expect(hostile.calls.journalAppend).toBe(0);
    expect(hostile.calls.journalListForRun).toBe(0);

    const valid = harness({ runEntries: [openResumeIntentEntry()] });
    expect(await valid.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW })).toEqual({
      outcome: 'abandoned',
      capacity: 'released',
      attemptCancelled: false,
    });
    // The journal is read once to find the open keys and once more to confirm
    // that none is left open.
    expect(valid.calls.journalListForRun).toBe(2);
    expect(valid.calls.journalAppend).toBe(1);
    expect(valid.appended).toHaveLength(1);
    const expectedKey = laneRunStartResumeKey(BRANCH_DIGEST_12, HEAD_DIGEST_12, 0);
    expect(expectedKey.ok).toBe(true);
    expect(valid.appended[0]).toMatchObject({
      version: 1,
      kind: 'result',
      key: expectedKey.ok ? expectedKey.key : null,
      runId: RUN_ID,
      outcome: 'cancelled-unstarted',
      reasonCode: 'abandoned',
    });
    // No open start-resume key is left: a stale one would block a later
    // resume of the run as a conflict.
    expect(findOpenStartResumeKeysForRun(valid.entries)).toEqual([]);

    // A failed journal read or append never changes the abandon's answer.
    for (const failure of [{ journalListFails: true }, { journalAppendFails: true }]) {
      const bestEffort = harness({ runEntries: [openResumeIntentEntry()], ...failure });
      expect(
        await bestEffort.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW }),
      ).toEqual({ outcome: 'abandoned', capacity: 'released', attemptCancelled: false });
    }
  });

  it('closes open start-resume intents on the saved-attempt abandon paths', async () => {
    for (const [state, attemptCancelled] of [
      ['intent-recorded', true],
      ['cancelled', false],
    ] as const) {
      const h = harness({
        runEntries: [openResumeIntentEntry()],
        attempt: { state } as unknown as AttemptRecord,
      });
      expect(await h.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW })).toEqual({
        outcome: 'abandoned',
        capacity: 'released',
        attemptCancelled,
      });
      expect(h.calls.journalListForRun, state).toBe(2);
      expect(h.calls.journalAppend, state).toBe(1);
      expect(h.appended[0], state).toMatchObject({
        kind: 'result',
        runId: RUN_ID,
        outcome: 'cancelled-unstarted',
        reasonCode: 'abandoned',
      });
      expect(findOpenStartResumeKeysForRun(h.entries), state).toEqual([]);
    }
  });

  it('closes a start-resume intent a concurrent writer appended after the read', async () => {
    const first = openResumeIntentEntry(0);
    const concurrent = openResumeIntentEntry(1);
    // The concurrent writer appends its open intent after the abandon's first
    // read of the run journal.
    const h = harness({ runEntries: [first], concurrentIntent: concurrent });
    expect(await h.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW })).toEqual({
      outcome: 'abandoned',
      capacity: 'released',
      attemptCancelled: false,
    });
    // The intent the concurrent writer appended is closed as well: no open
    // start-resume key is left to block a later resume of the run as a
    // conflict.
    expect(findOpenStartResumeKeysForRun(h.entries)).toEqual([]);
    const firstKey = laneRunStartResumeKey(BRANCH_DIGEST_12, HEAD_DIGEST_12, 0);
    const concurrentKey = laneRunStartResumeKey(BRANCH_DIGEST_12, HEAD_DIGEST_12, 1);
    expect(firstKey.ok).toBe(true);
    expect(concurrentKey.ok).toBe(true);
    expect(h.appended.map((entry) => entry.key)).toEqual([
      firstKey.ok ? firstKey.key : null,
      concurrentKey.ok ? concurrentKey.key : null,
    ]);
    expect(h.appended.map((entry) => entry.outcome)).toEqual([
      'cancelled-unstarted',
      'cancelled-unstarted',
    ]);
    expect(h.appended.map((entry) => entry.runId)).toEqual([RUN_ID, RUN_ID]);
  });

  it('closes the other open start-resume keys when one close append fails', async () => {
    const h = harness({
      runEntries: [openResumeIntentEntry(0), openResumeIntentEntry(1)],
      appendFailsOnce: true,
    });
    expect(await h.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: NOW })).toEqual({
      outcome: 'abandoned',
      capacity: 'released',
      attemptCancelled: false,
    });
    // The failed close never stops the other key of the round, and the failed
    // one is closed on the next round: no open start-resume key is left.
    expect(findOpenStartResumeKeysForRun(h.entries)).toEqual([]);
    const firstKey = laneRunStartResumeKey(BRANCH_DIGEST_12, HEAD_DIGEST_12, 0);
    const concurrentKey = laneRunStartResumeKey(BRANCH_DIGEST_12, HEAD_DIGEST_12, 1);
    expect(firstKey.ok).toBe(true);
    expect(concurrentKey.ok).toBe(true);
    expect(h.appended.map((entry) => entry.key)).toEqual([
      concurrentKey.ok ? concurrentKey.key : null,
      firstKey.ok ? firstKey.key : null,
    ]);
  });

  it('refuses null and Proxy input on normal starts without throwing', async () => {
    const h = harness();
    // Positive controls: a valid normal start reaches the work-order lookup
    // and an explicit undefined optional field behaves as absent.
    expect(await h.useCase.startLaneRun(normalRequest())).toEqual({
      outcome: 'refused',
      reason: 'work-order-missing',
    });
    expect(
      await h.useCase.startLaneRun(
        normalRequest({ brief: resumeBrief({ seatPlan: undefined }) }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'work-order-missing' });

    expect(await h.useCase.startLaneRun(null as unknown as StartLaneRunRequest)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await h.useCase.startLaneRun(undefined as unknown as StartLaneRunRequest)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await h.useCase.startLaneRun([] as unknown as StartLaneRunRequest)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    const proxyTraps = { traps: 0 };
    const proxy = trappingProxy(normalRequest(), proxyTraps);
    expect(await h.useCase.startLaneRun(proxy)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(proxyTraps.traps).toBe(0);
    const reserved = normalRequest() as unknown as Record<string, unknown>;
    Object.defineProperty(reserved, '__proto__', { value: { injected: true }, enumerable: true });
    expect(
      await h.useCase.startLaneRun(reserved as unknown as StartLaneRunRequest),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });

    // An own throwing getter is refused without running.
    const getters = { calls: 0 };
    const withGetter = normalRequest();
    Object.defineProperty(withGetter, 'runId', throwingGetter(getters));
    expect(await h.useCase.startLaneRun(withGetter)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(getters.calls).toBe(0);

    // A Proxy is refused even when the detector dependency is missing.
    const missingDetectorTraps = { traps: 0 };
    const missingDetector = harness({ withoutDetector: true });
    expect(
      await missingDetector.useCase.startLaneRun(
        trappingProxy(normalRequest(), missingDetectorTraps),
      ),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(missingDetectorTraps.traps).toBe(0);

    // None of the refusals wrote anything or asked any port.
    expect(h.calls).toEqual(ZERO_CALLS);
    expect(missingDetector.calls).toEqual(ZERO_CALLS);
  });
});
