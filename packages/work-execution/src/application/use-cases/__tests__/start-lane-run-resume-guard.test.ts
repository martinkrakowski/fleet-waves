/**
 * Salvage-resume request guard tests: the one-read snapshot, hostile input
 * refusals, the canonical digest, the journal-state decision for all five
 * outcomes, and the open-key listing for `abandonStart`.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  computeStartResumeRequestDigest,
  decideStartResumeJournalState,
  findOpenStartResumeKeysForRun,
  hasReservedKey,
  readStartLaneRunResumeRequest,
} from '../start-lane-run-resume-guard.js';
import type { StartResumeJournalStateInput } from '../start-lane-run-resume-guard.js';
import { laneRunStartResumeKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JBCCCCCCCCCCCCCCCCCCCCCC';
const ATTEMPT_ID = 'attempt-01JB0000000000000000000';
const POLICY_REVISION = 'policy:conductor@0123456789ab';
const FROM_BRANCH = 'fleet/' + OTHER_RUN_ID;
const FROM_HEAD = 'a'.repeat(40);
const HANDOVER_MARKDOWN = '# handover\ncontinues from the previous attempt';
const BRIEF_DIGEST = 'b'.repeat(64);

const isProxy = (value: unknown): boolean => types.isProxy(value);

let entryCounter = 0;

/**
 * A brief that carries every field `PrepareBriefPackageRequest` declares
 * required; the guard refuses a brief that misses one of them.
 */
function validBrief(): Record<string, unknown> {
  return {
    workOrderId: 'wo-fleet-v2-example',
    projectId: 'fleet-v2',
    taskId: 'task-example',
    laneId: 'lane-example',
    repository: 'https://github.com/example/fleet-waves.git',
    baseCommit: 'c'.repeat(40),
    policyRevision: POLICY_REVISION,
    modelAssignment: {
      model: 'opencode-go/glm-5.3',
      variant: 'low',
      fallbackModel: 'opencode-go/deepseek-v4.1-flash',
      seatTool: 'opencode',
    },
    independentReviewer: 'openrouter/openai/gpt-6-luna',
    proseMarkdown: '# brief',
    ownedPaths: ['packages/example/'],
    permissions: [],
    acceptanceChecks: ['yarn test'],
    stepLimit: 60,
    timeLimitSeconds: 5400,
    resourceBounds: {},
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
  };
}

/** One accepted context decision, as a brief that names its proposals carries. */
function validContextDecision(): Record<string, unknown> {
  return {
    proposalId: 'proposal-1',
    knowledgeEntryId: 'knowledge-1',
    version: '1',
    proposedBecause: 'the lane needs the context',
    accepted: true,
    decisionBecause: 'the owner accepted it',
  };
}

function validRequest(): Record<string, unknown> {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    tier: 2,
    runPolicyRevision: POLICY_REVISION,
    brief: validBrief(),
    nowIso: '2026-12-28T10:00:00.000Z',
    resume: {
      fromBranch: FROM_BRANCH,
      fromHead: FROM_HEAD,
      handover: { status: 'read', markdown: HANDOVER_MARKDOWN },
    },
  };
}

function entry(
  key: string,
  kind: 'intent' | 'result' | 'conduct',
  fields: Partial<LaneRunJournalEntryRecord> = {},
): LaneRunJournalEntryRecord {
  entryCounter += 1;
  return {
    version: 1,
    entryId: 'entry-' + entryCounter,
    kind,
    key,
    runId: null,
    recordedAtIso: '2026-12-28T10:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    ...fields,
  };
}

function digestFixture(): {
  requestDigest: string;
  branchDigest12: string;
  head12: string;
} {
  return computeStartResumeRequestDigest(
    {
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      tier: 2,
      runPolicyRevision: POLICY_REVISION,
      fromBranch: FROM_BRANCH,
      fromHead: FROM_HEAD,
      composedHandover: HANDOVER_MARKDOWN,
      canonicalBriefDigest: BRIEF_DIGEST,
    },
    simpleDeterministicHexDigest,
  );
}

function journalInput(
  entries: Map<string, readonly LaneRunJournalEntryRecord[]>,
  runEntries: readonly LaneRunJournalEntryRecord[] = [],
  digest = digestFixture(),
): StartResumeJournalStateInput {
  return {
    runId: RUN_ID,
    requestDigest: digest.requestDigest,
    branchDigest12: digest.branchDigest12,
    head12: digest.head12,
    runEntries,
    entriesForKey: (key) => entries.get(key) ?? [],
  };
}

function startResumeKey(ordinal: number, digest = digestFixture()): string {
  const built = laneRunStartResumeKey(digest.branchDigest12, digest.head12, ordinal);
  if (!built.ok) {
    throw new Error('test key build failed');
  }
  return built.key;
}

describe('readStartLaneRunResumeRequest', () => {
  it('snapshots a valid resume request once and rejects extra or missing keys', () => {
    const read = readStartLaneRunResumeRequest(validRequest(), isProxy);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.request.runId).toBe(RUN_ID);
    expect(read.request.attemptId).toBe(ATTEMPT_ID);
    expect(read.request.tier).toBe(2);
    expect(read.resume.fromBranch).toBe(FROM_BRANCH);
    expect(read.resume.fromHead).toBe(FROM_HEAD);
    expect(read.resume.handover).toEqual({ status: 'read', markdown: HANDOVER_MARKDOWN });
    expect(read.handoverMarkdown).toBe(HANDOVER_MARKDOWN);
    // The returned request is the frozen snapshot, not the raw caller object:
    // mutating the raw object after the read cannot change what was read.
    const raw: Record<string, unknown> = validRequest();
    const readOnce = readStartLaneRunResumeRequest(raw, isProxy);
    (raw.resume as Record<string, unknown>).fromBranch = 'fleet/run-01JBFFFFFFFFFFFFFFFFFFFFFF';
    (raw.brief as Record<string, unknown>).proseMarkdown = '# tampered';
    if (readOnce.ok) {
      expect(Object.isFrozen(readOnce.request)).toBe(true);
      expect(readOnce.request.resume).toEqual({
        fromBranch: FROM_BRANCH,
        fromHead: FROM_HEAD,
        handover: { status: 'read', markdown: HANDOVER_MARKDOWN },
      });
      expect(((readOnce.request.brief as unknown) as Record<string, unknown>).proseMarkdown).toBe('# brief');
    }

    // The request, its resume and its handover each have an exact shape: one
    // key more or one key less at any of these levels is refused.
    const readHandover = { status: 'read', markdown: HANDOVER_MARKDOWN };
    const wrongShapes: readonly (readonly [string, (request: Record<string, unknown>) => void])[] = [
      ['extra request key', (request) => { request.extra = 'no'; }],
      ['caller-set worktreePath', (request) => { request.worktreePath = '/tmp/example'; }],
      ['missing request key', (request) => { delete request.nowIso; }],
      ['extra resume key', (request) => { (request.resume as Record<string, unknown>).extra = 'no'; }],
      ['missing resume key', (request) => { delete (request.resume as Record<string, unknown>).fromHead; }],
      ['extra handover key', (request) => {
        (request.resume as Record<string, unknown>).handover = { ...readHandover, why: 'no' };
      }],
      ['missing handover key', (request) => {
        (request.resume as Record<string, unknown>).handover = { status: 'read' };
      }],
    ];
    for (const [name, change] of wrongShapes) {
      const request = validRequest();
      change(request);
      expect(readStartLaneRunResumeRequest(request, isProxy), name).toEqual({
        ok: false,
        reason: 'invalid-request',
      });
    }
  });

  it('refuses a 64-character hex fromHead as invalid-request', () => {
    const request = validRequest();
    (request.resume as Record<string, unknown>).fromHead = '0123456789abcdef'.repeat(4);
    expect(readStartLaneRunResumeRequest(request, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
  });

  it('refuses non-hex, 39-character, 41-character, and uppercase fromHead strings', () => {
    const refused = { ok: false, reason: 'invalid-request' };
    const malformed: readonly (readonly [string, string])[] = [
      ['39 hex characters', 'a'.repeat(39)],
      ['41 hex characters', 'a'.repeat(41)],
      ['40 non-hex characters', 'g'.repeat(40)],
      ['40 uppercase hex characters', 'A'.repeat(40)],
    ];
    for (const [name, fromHead] of malformed) {
      const request = validRequest();
      (request.resume as Record<string, unknown>).fromHead = fromHead;
      expect(readStartLaneRunResumeRequest(request, isProxy), name).toEqual(refused);
    }

    // The exact 40 lowercase hex characters are accepted.
    const exact = validRequest();
    (exact.resume as Record<string, unknown>).fromHead = 'a'.repeat(40);
    const read = readStartLaneRunResumeRequest(exact, isProxy);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.resume.fromHead).toBe('a'.repeat(40));
    }
  });

  it('refuses requests with missing or wrong-typed required fields', () => {
    const refused = { ok: false, reason: 'invalid-request' };
    const missingFields = [
      'runId',
      'attemptId',
      'tier',
      'runPolicyRevision',
      'brief',
      'nowIso',
      'resume',
    ];
    for (const field of missingFields) {
      const missing = validRequest();
      delete missing[field];
      expect(readStartLaneRunResumeRequest(missing, isProxy), field).toEqual(refused);
    }

    const wrongTyped: readonly (readonly [string, unknown])[] = [
      ['runId', 42],
      ['runId', 'not-a-run'],
      ['attemptId', 42],
      ['attemptId', 'not-an-attempt'],
      ['tier', '2'],
      ['tier', 3],
      ['runPolicyRevision', 42],
      ['runPolicyRevision', '   '],
      ['nowIso', 42],
      ['nowIso', 'not-a-date'],
      ['nowIso', '2026-02-31T10:00:00.000Z'],
    ];
    for (const [field, value] of wrongTyped) {
      const bad = validRequest();
      bad[field] = value;
      expect(readStartLaneRunResumeRequest(bad, isProxy), field + '=' + String(value)).toEqual(
        refused,
      );
    }
  });

  it('refuses a brief that misses a required field or carries a wrong-typed one', () => {
    const refused = { ok: false, reason: 'invalid-request' };
    const requiredBriefFields = [
      'workOrderId',
      'projectId',
      'taskId',
      'laneId',
      'repository',
      'baseCommit',
      'policyRevision',
      'modelAssignment',
      'independentReviewer',
      'ownedPaths',
      'permissions',
      'acceptanceChecks',
      'stepLimit',
      'timeLimitSeconds',
      'resourceBounds',
      'expectedArtifacts',
      'ownerDecisionReferences',
      'contextDecisions',
    ];
    for (const field of requiredBriefFields) {
      const missing = validRequest();
      delete (missing.brief as Record<string, unknown>)[field];
      expect(readStartLaneRunResumeRequest(missing, isProxy), 'missing ' + field).toEqual(refused);
    }

    const wrongTyped: readonly (readonly [string, unknown])[] = [
      ['workOrderId', 42],
      ['workOrderId', '   '],
      ['projectId', null],
      ['ownedPaths', []],
      ['permissions', [1]],
      ['expectedArtifacts', [{}]],
      ['ownerDecisionReferences', 'owner:ok'],
      ['stepLimit', '60'],
      ['stepLimit', 0],
      ['timeLimitSeconds', -1],
      ['resourceBounds', { cpu: 2 }],
      ['resourceBounds', 'cpu=2'],
      ['modelAssignment', { model: '', variant: 'low', fallbackModel: 'fallback', seatTool: 'opencode' }],
      ['modelAssignment', { model: 'model', variant: 'low', fallbackModel: 'fallback', seatTool: 'other' }],
      ['modelAssignment', { model: 'model', variant: 'low', fallbackModel: 'fallback' }],
      ['contextDecisions', [{ proposalId: 'proposal-1' }]],
      ['contextDecisions', [{ ...validContextDecision(), accepted: 'yes' }]],
    ];
    for (const [field, value] of wrongTyped) {
      const bad = validRequest();
      (bad.brief as Record<string, unknown>)[field] = value;
      expect(readStartLaneRunResumeRequest(bad, isProxy), field + '=' + String(value)).toEqual(refused);
    }

    // A complete brief with a context decision and a model agent is accepted.
    const complete = validRequest();
    const brief = complete.brief as Record<string, unknown>;
    brief.contextDecisions = [validContextDecision()];
    brief.modelAssignment = {
      model: 'opencode-go/glm-5.3',
      variant: 'low',
      fallbackModel: 'opencode-go/deepseek-v4.1-flash',
      seatTool: 'opencode',
      agent: 'lane-glm',
    };
    brief.resourceBounds = { cpu: '2' };
    expect(readStartLaneRunResumeRequest(complete, isProxy).ok).toBe(true);
  });

  it('refuses hostile, null, sparse-array, prototype-polluting, Proxy, and throwing-getter requests', () => {
    const refused = { ok: false, reason: 'invalid-request' };

    expect(readStartLaneRunResumeRequest(null, isProxy)).toEqual(refused);
    expect(readStartLaneRunResumeRequest(undefined, isProxy)).toEqual(refused);
    expect(readStartLaneRunResumeRequest('request', isProxy)).toEqual(refused);
    // A non-function proxy detector.
    expect(
      readStartLaneRunResumeRequest(validRequest(), 'nope' as unknown as typeof isProxy),
    ).toEqual(refused);

    // Sparse array inside an array field.
    const sparse = validRequest();
    const sparsePaths: unknown[] = ['packages/a/'];
    sparsePaths[2] = 'packages/b/';
    (sparse.brief as Record<string, unknown>).ownedPaths = sparsePaths;
    expect(readStartLaneRunResumeRequest(sparse, isProxy)).toEqual(refused);

    // Non-iterable where an array is declared.
    const nonIterable = validRequest();
    (nonIterable.brief as Record<string, unknown>).ownedPaths = 'packages/a/';
    expect(readStartLaneRunResumeRequest(nonIterable, isProxy)).toEqual(refused);

    // The same for the brief's other required array field.
    const nonIterableChecks = validRequest();
    (nonIterableChecks.brief as Record<string, unknown>).acceptanceChecks = 'yarn test';
    expect(readStartLaneRunResumeRequest(nonIterableChecks, isProxy)).toEqual(refused);

    // Wrong primitive types: a number where a string is declared.
    const numberForString = validRequest();
    (numberForString.resume as Record<string, unknown>).fromHead = 123;
    expect(readStartLaneRunResumeRequest(numberForString, isProxy)).toEqual(refused);

    // A string where a number is declared.
    const stringForNumber = validRequest();
    stringForNumber.tier = '2';
    expect(readStartLaneRunResumeRequest(stringForNumber, isProxy)).toEqual(refused);

    // Wrong handover status.
    const wrongStatus = validRequest();
    (wrongStatus.resume as Record<string, unknown>).handover = { status: 'partial' };
    expect(readStartLaneRunResumeRequest(wrongStatus, isProxy)).toEqual(refused);

    // A brief whose proseMarkdown is not a string.
    const badBrief = validRequest();
    (badBrief.brief as Record<string, unknown>).proseMarkdown = 42;
    expect(readStartLaneRunResumeRequest(badBrief, isProxy)).toEqual(refused);

    // A prototype-polluting own key at any depth. The brief is where no exact
    // key check would catch it.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluting = validRequest();
      Object.defineProperty((polluting.brief as Record<string, unknown>).resourceBounds, key, {
        value: 'x',
        enumerable: true,
      });
      expect(readStartLaneRunResumeRequest(polluting, isProxy), key).toEqual(refused);
    }
    expect(hasReservedKey({ constructor: 1 })).toBe(true);
    expect(hasReservedKey({ nested: { deep: [{ prototype: 'x' }] } })).toBe(true);
    expect(hasReservedKey({ safe: { keys: ['fine'] } })).toBe(false);

    // A Proxy wrapping a valid-looking record: refused before any trap runs.
    let trapRan = false;
    const proxied = new Proxy(validRequest(), {
      get(target, prop) {
        trapRan = true;
        return (target as Record<string, unknown>)[prop as string];
      },
    });
    expect(readStartLaneRunResumeRequest(proxied, isProxy)).toEqual(refused);
    expect(trapRan).toBe(false);

    // A throwing getter on request.resume: refused without invoking it.
    let getterRan = false;
    const hostile: Record<string, unknown> = { ...validRequest() };
    Object.defineProperty(hostile, 'resume', {
      enumerable: true,
      get() {
        getterRan = true;
        throw new Error('boom');
      },
    });
    expect(readStartLaneRunResumeRequest(hostile, isProxy)).toEqual(refused);
    expect(getterRan).toBe(false);

    // A throwing getter on request.resume.handover.
    let nestedGetterRan = false;
    const nestedHostile: Record<string, unknown> = {
      ...validRequest(),
      resume: { ...(validRequest().resume as Record<string, unknown>) },
    };
    Object.defineProperty(nestedHostile.resume as object, 'handover', {
      enumerable: true,
      get() {
        nestedGetterRan = true;
        throw new Error('boom');
      },
    });
    expect(readStartLaneRunResumeRequest(nestedHostile, isProxy)).toEqual(refused);
    expect(nestedGetterRan).toBe(false);

    // A throwing getter on request.brief.
    let briefGetterRan = false;
    const briefHostile: Record<string, unknown> = { ...validRequest() };
    Object.defineProperty(briefHostile, 'brief', {
      enumerable: true,
      get() {
        briefGetterRan = true;
        throw new Error('boom');
      },
    });
    expect(readStartLaneRunResumeRequest(briefHostile, isProxy)).toEqual(refused);
    expect(briefGetterRan).toBe(false);

    // Array-like objects with a lying, enormous length as the request, the
    // brief, the resume and an array field: refused by shape, never by
    // walking the length.
    const arrayLike = { length: 1_000_000_000 };
    expect(readStartLaneRunResumeRequest(arrayLike, isProxy)).toEqual(refused);
    const briefArrayLike = validRequest();
    briefArrayLike.brief = arrayLike;
    expect(readStartLaneRunResumeRequest(briefArrayLike, isProxy)).toEqual(refused);
    const resumeArrayLike = validRequest();
    resumeArrayLike.resume = arrayLike;
    expect(readStartLaneRunResumeRequest(resumeArrayLike, isProxy)).toEqual(refused);
    const pathsArrayLike = validRequest();
    (pathsArrayLike.brief as Record<string, unknown>).ownedPaths = arrayLike;
    expect(readStartLaneRunResumeRequest(pathsArrayLike, isProxy)).toEqual(refused);
  });

  it('refuses unreadable or over-long handover markdown as handover-unreadable', () => {
    const cases: readonly (readonly [string, Record<string, unknown>, string])[] = [
      ['unreadable', { status: 'unreadable' }, 'handover-unreadable'],
      ['unreadable with markdown', { status: 'unreadable', markdown: 'x' }, 'invalid-request'],
      ['too many characters', { status: 'read', markdown: 'x'.repeat(64 * 1024 + 1) }, 'handover-unreadable'],
      // Within the character bound, but over 64 KiB as UTF-8 bytes.
      ['too many bytes', { status: 'read', markdown: 'é'.repeat(32769) }, 'handover-unreadable'],
    ];
    for (const [name, handover, reason] of cases) {
      const request = validRequest();
      (request.resume as Record<string, unknown>).handover = handover;
      expect(readStartLaneRunResumeRequest(request, isProxy), name).toEqual({ ok: false, reason });
    }
    const longest = validRequest();
    (longest.resume as Record<string, unknown>).handover = { status: 'read', markdown: 'é'.repeat(32768) };
    expect(readStartLaneRunResumeRequest(longest, isProxy).ok).toBe(true);
  });

  it('refuses non-conductor branch and self-resuming branch', () => {
    const nonConductor = validRequest();
    (nonConductor.resume as Record<string, unknown>).fromBranch = 'main';
    expect(readStartLaneRunResumeRequest(nonConductor, isProxy)).toEqual({
      ok: false,
      reason: 'branch-not-conductor',
    });

    const selfResuming = validRequest();
    (selfResuming.resume as Record<string, unknown>).fromBranch = 'fleet/' + RUN_ID;
    expect(readStartLaneRunResumeRequest(selfResuming, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
  });
});

describe('computeStartResumeRequestDigest', () => {
  it('computes a deterministic start-resume digest sensitive to every field', () => {
    const base = digestFixture();
    expect(base.requestDigest).toBe(digestFixture().requestDigest);
    expect(base.branchDigest12).toMatch(/^[0-9a-f]{12}$/);
    expect(base.head12).toBe(FROM_HEAD.slice(0, 12));

    const variants: readonly (Record<string, unknown>)[] = [
      { runId: OTHER_RUN_ID },
      { attemptId: 'attempt-other' },
      { tier: 1 },
      { runPolicyRevision: 'policy:conductor@ffffffffffff' },
      { fromBranch: 'fleet/run-01JBDDDDDDDDDDDDDDDDDDDDDD' },
      { fromHead: 'b'.repeat(40) },
      { composedHandover: 'other handover' },
      { canonicalBriefDigest: 'c'.repeat(64) },
    ];
    for (const variant of variants) {
      const changed = computeStartResumeRequestDigest(
        {
          runId: RUN_ID,
          attemptId: ATTEMPT_ID,
          tier: 2,
          runPolicyRevision: POLICY_REVISION,
          fromBranch: FROM_BRANCH,
          fromHead: FROM_HEAD,
          composedHandover: HANDOVER_MARKDOWN,
          canonicalBriefDigest: BRIEF_DIGEST,
          ...variant,
        },
        simpleDeterministicHexDigest,
      );
      expect(changed.requestDigest, JSON.stringify(variant)).not.toBe(base.requestDigest);
      if (variant.fromBranch !== undefined) {
        expect(changed.branchDigest12).not.toBe(base.branchDigest12);
      }
      if (variant.fromHead !== undefined) {
        expect(changed.head12).not.toBe(base.head12);
      }
    }
  });
});

describe('decideStartResumeJournalState', () => {
  it('decides new, same-open, and same-completed while skipping unrelated journal keys and closed refusals', () => {
    const digest = digestFixture();
    const key0 = startResumeKey(0, digest);
    const key1 = startResumeKey(1, digest);
    const unrelatedKey = RUN_ID + '/r0/prepare';
    const mintedId = 'req:' + digest.requestDigest;
    const openIntent = entry(key0, 'intent', { runId: RUN_ID, mintedId });

    // new: no start-resume entries anywhere; the unrelated open intent is skipped.
    const emptyEntries = new Map<string, readonly LaneRunJournalEntryRecord[]>();
    expect(decideStartResumeJournalState(journalInput(
      emptyEntries,
      [entry(unrelatedKey, 'intent', { runId: RUN_ID, mintedId: ATTEMPT_ID })],
      digest,
    ))).toEqual({ decision: 'new', key: key0, ordinal: 0 });

    // same-open: this exact request's intent is open on ordinal 0, both in the
    // per-key entries and the run entries.
    const openEntries = new Map<string, readonly LaneRunJournalEntryRecord[]>([[key0, [openIntent]]]);
    expect(decideStartResumeJournalState(journalInput(openEntries, [openIntent], digest))).toEqual({
      decision: 'same-open',
      key: key0,
      ordinal: 0,
    });

    // same-completed: the intent is closed by a completed result.
    const completedEntries = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [openIntent, entry(key0, 'result', { outcome: 'completed' })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(completedEntries, [], digest))).toEqual({
      decision: 'same-completed',
      key: key0,
      ordinal: 0,
    });

    // An ambiguous (non-final) result followed by a completed result reads as
    // same-completed: the final result resolves the key.
    const resolvedEntries = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [
        openIntent,
        entry(key0, 'result', { outcome: 'ambiguous' }),
        entry(key0, 'result', { outcome: 'completed' }),
      ]],
    ]);
    expect(decideStartResumeJournalState(journalInput(resolvedEntries, [], digest))).toEqual({
      decision: 'same-completed',
      key: key0,
      ordinal: 0,
    });

    // An ambiguous result without a final result leaves the key open.
    const stillOpenEntries = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [openIntent, entry(key0, 'result', { outcome: 'ambiguous' })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(stillOpenEntries, [], digest))).toEqual({
      decision: 'same-open',
      key: key0,
      ordinal: 0,
    });

    // Closed refusals are passed over: the first free ordinal follows them.
    for (const outcome of ['refused', 'not-started', 'cancelled-unstarted'] as const) {
      const closedEntries = new Map<string, readonly LaneRunJournalEntryRecord[]>([
        [key0, [openIntent, entry(key0, 'result', { outcome })]],
      ]);
      expect(decideStartResumeJournalState(journalInput(closedEntries, [], digest)), outcome).toEqual({
        decision: 'new',
        key: key1,
        ordinal: 1,
      });
    }
  });

  it('treats an uncertain start-resume result as non-final alone and resolved when followed by completed', () => {
    const digest = digestFixture();
    const key0 = startResumeKey(0, digest);
    const mintedId = 'req:' + digest.requestDigest;
    const openIntent = entry(key0, 'intent', { runId: RUN_ID, mintedId });

    // An uncertain result alone is not final: the key stays open.
    const uncertainOnly = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [openIntent, entry(key0, 'result', { outcome: 'uncertain' })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(uncertainOnly, [], digest))).toEqual({
      decision: 'same-open',
      key: key0,
      ordinal: 0,
    });

    // A completed result after it resolves the key.
    const uncertainThenCompleted = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [
        openIntent,
        entry(key0, 'result', { outcome: 'uncertain' }),
        entry(key0, 'result', { outcome: 'completed' }),
      ]],
    ]);
    expect(decideStartResumeJournalState(journalInput(uncertainThenCompleted, [], digest))).toEqual({
      decision: 'same-completed',
      key: key0,
      ordinal: 0,
    });
  });

  it('decides conflict when a final start-resume result is followed by another result', () => {
    const digest = digestFixture();
    const key0 = startResumeKey(0, digest);
    const mintedId = 'req:' + digest.requestDigest;
    const openIntent = entry(key0, 'intent', { runId: RUN_ID, mintedId });
    const conflict = { decision: 'conflict' } as const;

    // One final result resolves the key.
    const completedOnly = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [openIntent, entry(key0, 'result', { outcome: 'completed' })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(completedOnly, [], digest))).toEqual({
      decision: 'same-completed',
      key: key0,
      ordinal: 0,
    });

    // A second final result, and a non-final result after a final one, are
    // both damaged: the key's outcome is no longer a single readable fact.
    for (const second of ['completed', 'refused', 'uncertain'] as const) {
      const entries = new Map<string, readonly LaneRunJournalEntryRecord[]>([
        [key0, [
          openIntent,
          entry(key0, 'result', { outcome: 'completed' }),
          entry(key0, 'result', { outcome: second }),
        ]],
      ]);
      expect(decideStartResumeJournalState(journalInput(entries, [], digest)), second).toEqual(conflict);
    }
  });

  it('decides conflict for changed runId, changed digest, or damaged start-resume entries', () => {
    const digest = digestFixture();
    const key0 = startResumeKey(0, digest);
    const mintedId = 'req:' + digest.requestDigest;
    const conflict = { decision: 'conflict' } as const;

    // Open intent with a changed runId.
    const changedRunId = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'intent', { runId: OTHER_RUN_ID, mintedId })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(changedRunId))).toEqual(conflict);

    // Open intent with a changed digest.
    const changedDigest = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'intent', { runId: RUN_ID, mintedId: 'req:' + 'f'.repeat(16) })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(changedDigest))).toEqual(conflict);

    // Completed intent with a changed runId.
    const completedOther = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [
        entry(key0, 'intent', { runId: OTHER_RUN_ID, mintedId }),
        entry(key0, 'result', { outcome: 'completed' }),
      ]],
    ]);
    expect(decideStartResumeJournalState(journalInput(completedOther))).toEqual(conflict);

    // Completed intent with a changed digest.
    const completedOtherDigest = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [
        entry(key0, 'intent', { runId: RUN_ID, mintedId: 'req:' + 'e'.repeat(16) }),
        entry(key0, 'result', { outcome: 'completed' }),
      ]],
    ]);
    expect(decideStartResumeJournalState(journalInput(completedOtherDigest))).toEqual(conflict);

    // A result without an intent on a start-resume key.
    const orphanResult = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'result', { outcome: 'completed' })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(orphanResult))).toEqual(conflict);

    // Two intents on one start-resume key.
    const twoIntents = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [
        entry(key0, 'intent', { runId: RUN_ID, mintedId }),
        entry(key0, 'intent', { runId: RUN_ID, mintedId }),
      ]],
    ]);
    expect(decideStartResumeJournalState(journalInput(twoIntents))).toEqual(conflict);

    // Unknown entry kind on a start-resume key.
    const unknownKind = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'conduct', { state: 'running' })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(unknownKind))).toEqual(conflict);

    // An intent whose mintedId does not start with 'req:'.
    const badMinted = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'intent', { runId: RUN_ID, mintedId: ATTEMPT_ID })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(badMinted))).toEqual(conflict);

    // An open start-resume intent of this run on another branch: found in the
    // run entries even though the ordinal scan starts empty.
    const otherBranchDigest = simpleDeterministicHexDigest('fleet/run-01JBEEEEEEEEEEEEEEEEEEEEEE').slice(0, 12);
    const otherBranchKey = laneRunStartResumeKey(otherBranchDigest, digest.head12, 0);
    if (!otherBranchKey.ok) {
      throw new Error('test key build failed');
    }
    expect(decideStartResumeJournalState(journalInput(
      new Map<string, readonly LaneRunJournalEntryRecord[]>(),
      [entry(otherBranchKey.key, 'intent', { runId: RUN_ID, mintedId })],
    ))).toEqual(conflict);

    // An open intent in the run entries for this branch and head, but with
    // another digest or another run, while the ordinal scan starts empty.
    for (const changed of [{ mintedId: 'req:' + 'f'.repeat(16) }, { runId: OTHER_RUN_ID }]) {
      expect(decideStartResumeJournalState(journalInput(
        new Map<string, readonly LaneRunJournalEntryRecord[]>(),
        [entry(key0, 'intent', { runId: RUN_ID, mintedId, ...changed })],
      )), JSON.stringify(changed)).toEqual(conflict);
    }

    // An unknown result outcome on a closed start-resume key.
    const oddOutcome = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [
        entry(key0, 'intent', { runId: RUN_ID, mintedId }),
        entry(key0, 'result', { outcome: 'overtaken' }),
      ]],
    ]);
    expect(decideStartResumeJournalState(journalInput(oddOutcome))).toEqual(conflict);

    // A damaged result outcome on another start-resume key in the run entries
    // is refused even though that key is already closed.
    const otherClosedKey = startResumeKey(4, digest);
    expect(decideStartResumeJournalState(journalInput(
      new Map<string, readonly LaneRunJournalEntryRecord[]>(),
      [
        entry(otherClosedKey, 'intent', { runId: RUN_ID, mintedId }),
        entry(otherClosedKey, 'result', { outcome: 'overtaken' }),
      ],
      digest,
    ))).toEqual(conflict);

    // Closed pass-over outcomes whose intent mintedId lacks the 'req:' prefix
    // are damaged, not passed over.
    const passOverOutcomes = ['refused', 'not-started', 'cancelled-unstarted'] as const;
    for (const outcome of passOverOutcomes) {
      const badMintedClosed = new Map<string, readonly LaneRunJournalEntryRecord[]>([
        [key0, [
          entry(key0, 'intent', { runId: RUN_ID, mintedId: ATTEMPT_ID }),
          entry(key0, 'result', { outcome }),
        ]],
      ]);
      expect(decideStartResumeJournalState(journalInput(badMintedClosed)), outcome)
        .toEqual(conflict);
    }
  });

  it('decides conflict when a higher ordinal holds a conflicting entry', () => {
    const digest = digestFixture();
    const key0 = startResumeKey(0, digest);
    const key7 = startResumeKey(7, digest);
    const mintedId = 'req:' + digest.requestDigest;
    const conflict = { decision: 'conflict' } as const;

    // An open instance of this exact request on ordinal 0 would be accepted,
    // but ordinal 7 holds another run's open intent for the same branch and
    // head: every ordinal is read before the decision is accepted.
    const openThenConflict = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'intent', { runId: RUN_ID, mintedId })]],
      [key7, [entry(key7, 'intent', { runId: OTHER_RUN_ID, mintedId })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(openThenConflict))).toEqual(conflict);

    // The same for a completed instance of this exact request.
    const completedThenConflict = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [
        entry(key0, 'intent', { runId: RUN_ID, mintedId }),
        entry(key0, 'result', { outcome: 'completed' }),
      ]],
      [key7, [entry(key7, 'intent', { runId: OTHER_RUN_ID, mintedId })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(completedThenConflict))).toEqual(conflict);

    // A damaged record on a higher ordinal is a conflict as well.
    const openThenDamaged = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'intent', { runId: RUN_ID, mintedId })]],
      [key7, [entry(key7, 'result', { outcome: 'completed' })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(openThenDamaged))).toEqual(conflict);

    // Without the higher-ordinal conflict the same journal reads as the open
    // instance of this exact request, so the decision is not always a conflict.
    const openOnly = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [key0, [entry(key0, 'intent', { runId: RUN_ID, mintedId })]],
    ]);
    expect(decideStartResumeJournalState(journalInput(openOnly))).toEqual({
      decision: 'same-open',
      key: key0,
      ordinal: 0,
    });
  });

  it('decides exhausted when all 16 start-resume ordinals are used', () => {
    const digest = digestFixture();
    const mintedId = 'req:' + digest.requestDigest;
    const entries = new Map<string, readonly LaneRunJournalEntryRecord[]>();
    for (let ordinal = 0; ordinal <= 15; ordinal += 1) {
      const key = startResumeKey(ordinal, digest);
      entries.set(key, [
        entry(key, 'intent', { runId: RUN_ID, mintedId }),
        entry(key, 'result', { outcome: ordinal === 0 ? 'refused' : 'not-started' }),
      ]);
    }
    expect(decideStartResumeJournalState(journalInput(entries))).toEqual({ decision: 'exhausted' });

    // The scan keeps going past a free ordinal: an open higher-ordinal intent
    // is a conflict, never missed by stopping at the first free slot.
    const key15 = startResumeKey(15, digest);
    entries.set(key15, [entry(key15, 'intent', { runId: OTHER_RUN_ID, mintedId })]);
    const key5 = startResumeKey(5, digest);
    entries.set(key5, []);
    expect(decideStartResumeJournalState(journalInput(entries))).toEqual({ decision: 'conflict' });
    expect(parseLaneRunKey(key15)?.kind).toBe('start-resume');
  });
});

describe('findOpenStartResumeKeysForRun', () => {
  it('finds only open start-resume keys for a run', () => {
    const digest = digestFixture();
    const openKey = startResumeKey(0, digest);
    const closedKey = startResumeKey(1, digest);
    const unrelatedKey = RUN_ID + '/r0/prepare';
    const runEntries: readonly LaneRunJournalEntryRecord[] = [
      entry(unrelatedKey, 'intent', { runId: RUN_ID, mintedId: ATTEMPT_ID }),
      entry(openKey, 'intent', { runId: RUN_ID, mintedId: 'req:' + digest.requestDigest }),
      entry(closedKey, 'intent', { runId: RUN_ID, mintedId: 'req:' + digest.requestDigest }),
      entry(closedKey, 'result', { outcome: 'completed' }),
    ];
    expect(findOpenStartResumeKeysForRun(runEntries)).toEqual([openKey]);

    // A key with only an ambiguous (non-final) result is still open; once a
    // final result lands it is closed.
    const ambiguousKey = startResumeKey(2, digest);
    const ambiguousEntries: readonly LaneRunJournalEntryRecord[] = [
      entry(ambiguousKey, 'intent', { runId: RUN_ID, mintedId: 'req:' + digest.requestDigest }),
      entry(ambiguousKey, 'result', { outcome: 'ambiguous' }),
    ];
    expect(findOpenStartResumeKeysForRun(ambiguousEntries)).toEqual([ambiguousKey]);
    expect(findOpenStartResumeKeysForRun([
      ...ambiguousEntries,
      entry(ambiguousKey, 'result', { outcome: 'completed' }),
    ])).toEqual([]);

    // The same for an uncertain (non-final) result.
    const uncertainKey = startResumeKey(3, digest);
    const uncertainEntries: readonly LaneRunJournalEntryRecord[] = [
      entry(uncertainKey, 'intent', { runId: RUN_ID, mintedId: 'req:' + digest.requestDigest }),
      entry(uncertainKey, 'result', { outcome: 'uncertain' }),
    ];
    expect(findOpenStartResumeKeysForRun(uncertainEntries)).toEqual([uncertainKey]);
    expect(findOpenStartResumeKeysForRun([
      ...uncertainEntries,
      entry(uncertainKey, 'result', { outcome: 'completed' }),
    ])).toEqual([]);

    expect(findOpenStartResumeKeysForRun([])).toEqual([]);
    expect(findOpenStartResumeKeysForRun([
      entry(unrelatedKey, 'intent', { runId: RUN_ID, mintedId: ATTEMPT_ID }),
    ])).toEqual([]);
  });
});
