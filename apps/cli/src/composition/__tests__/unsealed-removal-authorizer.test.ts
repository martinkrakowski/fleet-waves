// The unsealed worktree removal authorizer scopes its owner-question scan by
// the coordination requests bound to the removal's exact scope: an
// installation that accumulated thousands of answered one-way questions for
// other scopes still authorizes its own removal, while the bounds above the
// scan stay in force for the scope at hand.
//
// The hostile input of both boundaries (the removal request and the
// coordination-request listing) is read once through the plain-data
// snapshot, so a getter or a Proxy trap never runs and every refusal is a
// typed result, never a throw.
import { describe, expect, it } from 'vitest';

import {
  CoordinationRequestRepositoryAdapter,
  type CoordinationRequestRecord,
} from '@fleet/operator-coordination';
import {
  sha256HexDigest,
  unsealedWorktreeRemovalActionId,
  unsealedWorktreeRemovalScope,
} from '@fleet/work-execution';

import {
  unsealedWorktreeRemovalAuthorizer,
  type UnsealedRemovalAuthorizerDeps,
} from '../conductor.js';

const PROJECT_ID = 'project-example-1';
const RUN_ID = 'run-01JB000000000000000000000A';
const ATTEMPT_ID = 'attempt-example-1';
const WORKTREE_PATH = '/srv/fleet/worktrees/wt1';
const COMMIT = 'a'.repeat(40);
const NOW = '2026-10-31T00:00:00.000Z';

const ACTION_ID = unsealedWorktreeRemovalActionId(RUN_ID, ATTEMPT_ID);
const ACTION_SCOPE = unsealedWorktreeRemovalScope(ATTEMPT_ID, sha256HexDigest(WORKTREE_PATH));
/** The scope of another removal: its requests are never candidates here. */
const OTHER_SCOPE = unsealedWorktreeRemovalScope(
  'attempt-other',
  sha256HexDigest('/srv/fleet/worktrees/wt2'),
);

const MATCHING_REQUEST_ID = 'req-match';
const GRANT_ID = 'grant-1';

const VALID_REQUEST = {
  projectId: PROJECT_ID,
  runId: RUN_ID,
  attemptId: ATTEMPT_ID,
  worktreePath: WORKTREE_PATH,
  expectedHeadSha: COMMIT,
  nowIso: NOW,
};

/** The coordination request the candidate lookup finds for the matching question. */
const MATCHING_REQUEST = {
  id: MATCHING_REQUEST_ID,
  projectId: PROJECT_ID,
  actionScope: ACTION_SCOPE,
  expectedHeadSha: COMMIT,
  grantId: GRANT_ID,
  consumptions: [],
};

const CONSUMPTION = {
  consumptionId: 'consumption-1',
  grantId: GRANT_ID,
  requestId: MATCHING_REQUEST_ID,
  actionId: ACTION_ID,
  attemptId: ATTEMPT_ID,
  expectedHeadSha: COMMIT,
  consumedAtIso: NOW,
};

const APPROVED = { outcome: 'approved', approvalReference: `oq-match:${MATCHING_REQUEST_ID}:${GRANT_ID}` };
const TOO_LARGE = { outcome: 'unknown', reason: 'owner-question-list-too-large' };
const SYNC_FAILED = { outcome: 'unknown', reason: 'owner-question-sync-failed' };
const INVALID_REQUEST = { outcome: 'blocked', reason: 'invalid-request' };
const NO_APPROVAL = { outcome: 'blocked', reason: 'no-scoped-owner-approval' };

/** One answered one-way owner question with a signed-decision acceptance. */
function answeredQuestion(linkedRequestId: string, questionId: string): Record<string, unknown> {
  return {
    doorKind: 'one-way',
    state: 'answered',
    questionId,
    linkedRequestId,
    answer: { shape: 'accept', answeredVia: 'signed-decision' },
  };
}

/** One coordination request record of the listing, in the shape the listing carries. */
function scopedRequest(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    projectId: PROJECT_ID,
    actionScope: ACTION_SCOPE,
    expectedHeadSha: COMMIT,
    ...overrides,
  };
}

/** A record with one own prototype-polluting key, as a hostile listing carries it. */
function withReservedKey(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  Object.defineProperty(record, key, {
    value: 'hostile',
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return record;
}

/** A record whose own key is an accessor that throws when it is read. */
function withThrowingGetter(
  record: Record<string, unknown>,
  key: string,
  reads: { count: number },
): Record<string, unknown> {
  Object.defineProperty(record, key, {
    enumerable: true,
    get() {
      reads.count += 1;
      throw new Error('getter exploded');
    },
  });
  return record;
}

/** A proxy whose traps count their invocations. */
function countingProxy(target: object, traps: { count: number }): unknown {
  return new Proxy(target, {
    get(inside, property, receiver) {
      // The promise-resolution protocol reads `then` on a returned value; that
      // read belongs to the engine, not to the scan, and is not counted.
      if (property !== 'then') {
        traps.count += 1;
      }
      return Reflect.get(inside as object, property, receiver);
    },
    getPrototypeOf(inside) {
      traps.count += 1;
      return Reflect.getPrototypeOf(inside);
    },
    ownKeys(inside) {
      traps.count += 1;
      return Reflect.ownKeys(inside);
    },
  });
}

/** A listing whose snapshot walks past `MAX_SCOPED_REQUEST_SNAPSHOT_NODES` nodes. */
function nodeHeavyListing(): unknown[] {
  const listing: unknown[] = [];
  for (let index = 0; index < 10; index += 1) {
    listing.push({ bulk: new Array(100_000).fill(1) });
  }
  return listing;
}

/** An owner grant record the real coordination repository accepts. */
function ownerGrantRecord(
  id: string,
  actionScope: string,
  expectedHeadSha: string | null = COMMIT,
  grantId = `grant-${id}`,
): CoordinationRequestRecord {
  return {
    id,
    projectId: PROJECT_ID,
    kind: 'action-decision',
    actionScope,
    expectedHeadSha,
    proposalDigest: `digest-${id}`,
    policyRevision: 'policy-example-1',
    decisionRevision: 'decision-1',
    grantId,
    state: 'approved',
    deliveryStatus: 'pending',
    deliveryGapReason: null,
    revision: 1,
    consumptions: [],
    acknowledgements: [],
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

/** A policy grant record: it owns a `policyGrant` key and is never an owner grant. */
function policyGrantRecord(): CoordinationRequestRecord {
  return {
    id: 'req-policy',
    projectId: PROJECT_ID,
    kind: 'action-decision',
    actionScope: 'forge:push-and-open-pr',
    expectedHeadSha: COMMIT,
    proposalDigest: 'digest-policy',
    policyRevision: 'policy-example-1',
    decisionRevision: 'policy:conductor@0123456789ab',
    grantId: 'grant-policy',
    state: 'approved',
    deliveryStatus: 'pending',
    deliveryGapReason: null,
    revision: 1,
    consumptions: [],
    acknowledgements: [],
    createdAtIso: NOW,
    updatedAtIso: NOW,
    policyGrant: {
      workOrderId: 'wo-example-1',
      attemptId: ATTEMPT_ID,
      acceptanceReceiptId: 'receipt-example-1',
    },
  };
}

interface Calls {
  sync: number;
  list: number;
  listRequests: number;
  find: number;
  resolve: number;
  consume: number;
}

interface HarnessOptions {
  /** The answered-question listing the coordination port returns. */
  readonly questions?: () => unknown;
  /** The coordination-request listing; absent means the repository has no `listRequests`. */
  readonly listRequests?: (projectId: string) => Promise<unknown>;
  /** The record the candidate lookup finds; null when nothing is found. */
  readonly find?: (linkedRequestId: string) => Promise<unknown>;
}

type Authorizer = ReturnType<typeof unsealedWorktreeRemovalAuthorizer>;

function harness(options: HarnessOptions = {}): { authorize: Authorizer; calls: Calls } {
  const calls: Calls = { sync: 0, list: 0, listRequests: 0, find: 0, resolve: 0, consume: 0 };
  const repository: Record<string, unknown> = {
    findRequestById: async (linkedRequestId: string) => {
      calls.find += 1;
      if (options.find !== undefined) {
        return options.find(linkedRequestId);
      }
      return null;
    },
  };
  if (options.listRequests !== undefined) {
    repository['listRequests'] = async (projectId: string) => {
      calls.listRequests += 1;
      return options.listRequests!(projectId);
    };
  }
  const deps = {
    coordination: {
      syncOneWayOwnerQuestions: {
        syncOneWayOwnerQuestions: async () => {
          calls.sync += 1;
        },
      },
      listOwnerQuestions: {
        listOwnerQuestions: async () => {
          calls.list += 1;
          return options.questions !== undefined ? options.questions() : { questions: [] };
        },
      },
      resolveActionAuthorization: {
        resolveActionAuthorization: async () => {
          calls.resolve += 1;
          return { outcome: 'authorized', requestId: MATCHING_REQUEST_ID, grantId: GRANT_ID };
        },
      },
      recordAuthorizationConsumption: {
        recordAuthorizationConsumption: async () => {
          calls.consume += 1;
          return { outcome: 'consumed', consumption: CONSUMPTION };
        },
      },
    },
    coordinationRequestRepository: repository,
  };
  return {
    authorize: unsealedWorktreeRemovalAuthorizer(
      deps as unknown as UnsealedRemovalAuthorizerDeps,
    ),
    calls,
  };
}

describe('unsealed removal authorizer: the owner-question scan is scoped', () => {
  it('authorizes a scoped removal when over 4096 historical answered questions belong to other scopes', async () => {
    const otherIds = Array.from({ length: 4097 }, (_, index) => `req-other-${index}`);
    const requests = [
      ...otherIds.map((id) => scopedRequest(id, { actionScope: OTHER_SCOPE })),
      scopedRequest(MATCHING_REQUEST_ID),
    ];
    const questions = [
      ...otherIds.map((id, index) => answeredQuestion(id, `oq-other-${index}`)),
      answeredQuestion(MATCHING_REQUEST_ID, 'oq-match'),
    ];
    const { authorize, calls } = harness({
      questions: () => ({ questions }),
      listRequests: async () => requests,
      find: async () => MATCHING_REQUEST,
    });

    await expect(authorize(VALID_REQUEST)).resolves.toEqual(APPROVED);
    // Only the question of this scope is looked up; the other 4097 are skipped.
    expect(calls.find).toBe(1);
    expect(calls.listRequests).toBe(1);
  });

  it('authorizes a scoped removal from the real coordination request repository when over 4096 historical answered questions belong to other scopes', async () => {
    const adapter = new CoordinationRequestRepositoryAdapter();
    const otherIds = Array.from({ length: 4097 }, (_, index) => `req-other-${index}`);
    for (const id of otherIds) {
      await adapter.saveRequest(ownerGrantRecord(id, OTHER_SCOPE));
    }
    await adapter.saveRequest(
      ownerGrantRecord(MATCHING_REQUEST_ID, ACTION_SCOPE, COMMIT, GRANT_ID),
    );
    // A head-free request and a policy grant sit beside the matching one.
    await adapter.saveRequest(ownerGrantRecord('req-head-free', OTHER_SCOPE, null));
    await adapter.saveRequest(policyGrantRecord());

    const questions = [
      ...otherIds.map((id, index) => answeredQuestion(id, `oq-other-${index}`)),
      answeredQuestion(MATCHING_REQUEST_ID, 'oq-match'),
    ];
    const { authorize, calls } = harness({
      questions: () => ({ questions }),
      listRequests: async (projectId) => adapter.listRequests(projectId),
      find: async (linkedRequestId) => adapter.findRequestById(linkedRequestId),
    });

    await expect(authorize(VALID_REQUEST)).resolves.toEqual(APPROVED);
    expect(calls.find).toBe(1);
    expect(calls.listRequests).toBe(1);
  });

  it('refuses with owner-question-list-too-large when matching candidates, list lengths, or request snapshot nodes exceed caps', async () => {
    // Over 4096 candidates of this scope: refused before any candidate lookup.
    const overCandidates = harness({
      questions: () => ({
        questions: new Array(4097).fill(answeredQuestion(MATCHING_REQUEST_ID, 'oq-x')),
      }),
      listRequests: async () => [scopedRequest(MATCHING_REQUEST_ID)],
      find: async () => MATCHING_REQUEST,
    });
    await expect(overCandidates.authorize(VALID_REQUEST)).resolves.toEqual(TOO_LARGE);
    expect(overCandidates.calls.find).toBe(0);
    expect(overCandidates.calls.resolve).toBe(0);

    // Over 100000 answered questions: refused before any element is read.
    const overQuestions = harness({
      questions: () => ({ questions: new Array(100_001) }),
      listRequests: async () => [scopedRequest(MATCHING_REQUEST_ID)],
      find: async () => MATCHING_REQUEST,
    });
    await expect(overQuestions.authorize(VALID_REQUEST)).resolves.toEqual(TOO_LARGE);
    expect(overQuestions.calls.find).toBe(0);

    // Over 100000 coordination requests: refused before the questions are listed.
    const overRequests = harness({
      questions: () => ({ questions: [] }),
      listRequests: async () => new Array(100_001).fill(scopedRequest('req-x')),
    });
    await expect(overRequests.authorize(VALID_REQUEST)).resolves.toEqual(TOO_LARGE);
    expect(overRequests.calls.list).toBe(0);
    expect(overRequests.calls.find).toBe(0);

    // Over 1000000 snapshot nodes: refused before the questions are listed.
    const overNodes = harness({
      questions: () => ({ questions: [] }),
      listRequests: async () => nodeHeavyListing(),
    });
    await expect(overNodes.authorize(VALID_REQUEST)).resolves.toEqual(TOO_LARGE);
    expect(overNodes.calls.list).toBe(0);
    expect(overNodes.calls.find).toBe(0);
  });

  it('returns owner-question-sync-failed on malformed, sparse, accessor, proxy or reserved-key request lists', async () => {
    // A listing that is not an array at all.
    for (const listed of [null, undefined, 'requests', 42, {}, { length: 3 }, { length: 100_000_000 }]) {
      const { authorize, calls } = harness({ listRequests: async () => listed });
      await expect(authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
      expect(calls.listRequests).toBe(1);
      expect(calls.list).toBe(0);
      expect(calls.find).toBe(0);
    }

    // A sparse listing: the hole is refused, never read as an absent request.
    const sparse: unknown[] = new Array(3);
    sparse[1] = scopedRequest('req-1');
    const sparseCase = harness({ listRequests: async () => sparse });
    await expect(sparseCase.authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
    expect(sparseCase.calls.list).toBe(0);

    // A listing element that is not a plain object.
    for (const element of ['junk', 42, null, [], { id: 'req-1' }]) {
      const { authorize, calls } = harness({ listRequests: async () => [element] });
      await expect(authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
      expect(calls.list).toBe(0);
    }

    // A record with a throwing getter: refused without running the getter.
    const getterReads = { count: 0 };
    const accessorCase = harness({
      listRequests: async () => [withThrowingGetter(scopedRequest('req-1'), 'id', getterReads)],
    });
    await expect(accessorCase.authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
    expect(getterReads.count).toBe(0);
    expect(accessorCase.calls.list).toBe(0);

    // A Proxy record and a Proxy listing: refused without running a trap.
    const recordTraps = { count: 0 };
    const proxiedRecord = harness({
      listRequests: async () => [countingProxy(scopedRequest('req-1'), recordTraps)],
    });
    await expect(proxiedRecord.authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
    expect(recordTraps.count).toBe(0);

    const listingTraps = { count: 0 };
    const proxiedListing = harness({
      listRequests: async () => countingProxy([scopedRequest('req-1')], listingTraps),
    });
    await expect(proxiedListing.authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
    expect(listingTraps.count).toBe(0);

    // A record with a prototype-polluting own key.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const { authorize, calls } = harness({
        listRequests: async () => [withReservedKey(scopedRequest('req-1'), key)],
      });
      await expect(authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
      expect(calls.list).toBe(0);
    }

    // A record with a wrong primitive type on a scoped field.
    for (const overrides of [
      { id: 42 },
      { projectId: 42 },
      { actionScope: 42 },
      { expectedHeadSha: 42 },
      { expectedHeadSha: undefined },
    ]) {
      const { authorize, calls } = harness({
        listRequests: async () => [scopedRequest('req-1', overrides)],
      });
      await expect(authorize(VALID_REQUEST)).resolves.toEqual(SYNC_FAILED);
      expect(calls.list).toBe(0);
    }
  });

  it('returns invalid-request on hostile, proxy, accessor or reserved-key removal requests', async () => {
    const getterReads = { count: 0 };
    const trapCalls = { count: 0 };
    const hostileRequests: unknown[] = [
      null,
      undefined,
      42,
      'request',
      [],
      { ...VALID_REQUEST, projectId: undefined },
      { ...VALID_REQUEST, runId: 7 },
      { ...VALID_REQUEST, attemptId: null },
      { ...VALID_REQUEST, expectedHeadSha: 'not-a-sha' },
      { ...VALID_REQUEST, nowIso: 'not-a-date' },
      withThrowingGetter({ ...VALID_REQUEST }, 'projectId', getterReads),
      countingProxy({ ...VALID_REQUEST }, trapCalls),
      withReservedKey({ ...VALID_REQUEST }, '__proto__'),
      withReservedKey({ ...VALID_REQUEST }, 'constructor'),
      withReservedKey({ ...VALID_REQUEST }, 'prototype'),
    ];

    const { authorize, calls } = harness({
      questions: () => ({ questions: [answeredQuestion(MATCHING_REQUEST_ID, 'oq-match')] }),
      listRequests: async () => [scopedRequest(MATCHING_REQUEST_ID)],
      find: async () => MATCHING_REQUEST,
    });
    for (const request of hostileRequests) {
      await expect(authorize(request as never)).resolves.toEqual(INVALID_REQUEST);
    }
    // The hostile request never reaches a store, a getter or a Proxy trap.
    expect(getterReads.count).toBe(0);
    expect(trapCalls.count).toBe(0);
    expect(calls).toEqual({ sync: 0, list: 0, listRequests: 0, find: 0, resolve: 0, consume: 0 });
  });

  it('keeps the unfiltered scan bound when the repository cannot list requests', async () => {
    // No `listRequests` on the repository: the scan stays unfiltered, so the
    // 4096 candidate bound still covers every answered question.
    const { authorize, calls } = harness({
      questions: () => ({
        questions: new Array(4097).fill(answeredQuestion(MATCHING_REQUEST_ID, 'oq-x')),
      }),
      find: async () => MATCHING_REQUEST,
    });
    await expect(authorize(VALID_REQUEST)).resolves.toEqual(TOO_LARGE);
    expect(calls.listRequests).toBe(0);
    expect(calls.find).toBe(0);

    // The ordinary path of the same repository still authorizes.
    const ordinary = harness({
      questions: () => ({ questions: [answeredQuestion(MATCHING_REQUEST_ID, 'oq-match')] }),
      find: async () => MATCHING_REQUEST,
    });
    await expect(ordinary.authorize(VALID_REQUEST)).resolves.toEqual(APPROVED);
    expect(ordinary.calls.find).toBe(1);
  });

  it('refuses a removal whose coordination request is not listed for the scope', async () => {
    const { authorize, calls } = harness({
      questions: () => ({ questions: [answeredQuestion(MATCHING_REQUEST_ID, 'oq-match')] }),
      listRequests: async () => [scopedRequest('req-other', { actionScope: OTHER_SCOPE })],
      find: async () => MATCHING_REQUEST,
    });
    await expect(authorize(VALID_REQUEST)).resolves.toEqual(NO_APPROVAL);
    expect(calls.find).toBe(0);
    expect(calls.resolve).toBe(0);
  });
});
