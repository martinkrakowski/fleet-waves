import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  decideMergedPrerequisite,
  MERGED_PREREQUISITE_MAX_BODY_LENGTH,
  MERGED_PREREQUISITE_MAX_PULL_REQUESTS,
  type MergedPrerequisiteResult,
} from '../merged-prerequisite.js';

const isProxy = types.isProxy;
const ORDER_ID = 'wo-1221a';
const BASE_BRANCH = 'main';
const MALFORMED_OPTIONAL_STRING_FIELDS: readonly (readonly [string, Record<string, unknown>])[] = [
  ['supersedesWorkOrderId', { supersedesWorkOrderId: 7 }],
  ['baseBranch', { baseBranch: 7 }],
  ['pullRequestTitle', { pullRequestTitle: 7 }],
  ['expiredAtIso', { expiredAtIso: 7 }],
];
const MALFORMED_OPTIONAL_PLAN_REFS: readonly (readonly [string, Record<string, unknown>])[] = [
  ['non-record plan reference', { planRef: 7 }],
  [
    'plan reference with a malformed field',
    { planRef: { projectId: 'fleet-v2', planId: 7, laneId: 'lane-strand-2' } },
  ],
];
const MALFORMED_OPTIONAL_MERGE_EVIDENCE: readonly (readonly [string, Record<string, unknown>])[] = [
  ['non-record merge evidence', { mergeEvidence: 7 }],
  [
    'merge evidence with a malformed source',
    {
      mergeEvidence: {
        pullRequestNumber: 7,
        mergeCommitSha: 'a'.repeat(40),
        repository: 'fleet-v2',
        source: 'other',
      },
    },
  ],
];

function workOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ORDER_ID,
    projectId: 'fleet-v2',
    taskId: 'task-strand-2',
    laneId: 'lane-strand-2',
    repository: 'fleet-v2',
    baseCommit: '69f80cbcb',
    ownedPaths: [],
    policyRevision: 'fleet-v2-policy-2026-10-29',
    prerequisiteWorkOrderIds: [],
    state: 'stopped',
    revision: 1,
    createdAtIso: '2026-12-01T00:00:00Z',
    updatedAtIso: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function pullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    merged: true,
    baseBranch: BASE_BRANCH,
    body: `Intro\nWork order: ${ORDER_ID}\nTrailer`,
    ...overrides,
  };
}

function decide(
  order: unknown,
  pullRequests: unknown,
  baseBranch: unknown = BASE_BRANCH,
): MergedPrerequisiteResult {
  return decideMergedPrerequisite(order, pullRequests, baseBranch, isProxy);
}

function expectRefused(
  result: MergedPrerequisiteResult,
  reason: 'invalid-input' | 'over-bound',
): void {
  expect(result).toEqual({ outcome: 'refused', reason });
}

describe('decideMergedPrerequisite', () => {
  it('is satisfied by a merged pull request with the exact line', () => {
    expect(decide(workOrder(), [pullRequest()])).toEqual({
      outcome: 'satisfied',
      pullRequestNumber: 7,
    });
  });

  it('ignores an unmerged pull request', () => {
    expect(decide(workOrder(), [pullRequest({ merged: false })])).toEqual({
      outcome: 'not-satisfied',
    });
  });

  it('ignores another base branch', () => {
    expect(decide(workOrder(), [pullRequest({ baseBranch: 'staging' })])).toEqual({
      outcome: 'not-satisfied',
    });
  });

  it('ignores a longer id and a quoted line', () => {
    expect(decide(workOrder(), [pullRequest({ body: `Work order: ${ORDER_ID}-extra` })])).toEqual({
      outcome: 'not-satisfied',
    });
    expect(decide(workOrder(), [pullRequest({ body: `> Work order: ${ORDER_ID}` })])).toEqual({
      outcome: 'not-satisfied',
    });
  });

  it('refuses an over-bound list', () => {
    const list = new Array(MERGED_PREREQUISITE_MAX_PULL_REQUESTS + 1).fill(pullRequest());
    expectRefused(decide(workOrder(), list), 'over-bound');
  });

  it('is satisfied when the exact line ends with a carriage return', () => {
    expect(decide(workOrder(), [pullRequest({ body: `Work order: ${ORDER_ID}\r\nNext` })])).toEqual({
      outcome: 'satisfied',
      pullRequestNumber: 7,
    });
  });

  it('is not satisfied when the order is not stopped', () => {
    expect(decide(workOrder({ state: 'merged' }), [pullRequest()])).toEqual({
      outcome: 'not-satisfied',
    });
  });

  it('ignores a line with leading or trailing whitespace', () => {
    expect(decide(workOrder(), [pullRequest({ body: ` Work order: ${ORDER_ID}` })])).toEqual({
      outcome: 'not-satisfied',
    });
    expect(decide(workOrder(), [pullRequest({ body: `Work order: ${ORDER_ID} ` })])).toEqual({
      outcome: 'not-satisfied',
    });
  });

  it('reports the first matching pull request number', () => {
    expect(decide(workOrder(), [pullRequest({ number: 7 }), pullRequest({ number: 9 })])).toEqual({
      outcome: 'satisfied',
      pullRequestNumber: 7,
    });
  });

  it('refuses a null order', () => {
    expectRefused(decide(null, [pullRequest()]), 'invalid-input');
  });

  it('refuses an undefined pull request list', () => {
    expectRefused(decide(workOrder(), undefined), 'invalid-input');
  });

  it('refuses a number where the base branch expects a string', () => {
    expectRefused(decide(workOrder(), [pullRequest()], 7), 'invalid-input');
  });

  it('refuses an undefined base branch', () => {
    expectRefused(
      decideMergedPrerequisite(workOrder(), [pullRequest()], undefined, isProxy),
      'invalid-input',
    );
  });

  it('refuses a null base branch', () => {
    expectRefused(decide(workOrder(), [pullRequest()], null), 'invalid-input');
  });

  it('refuses a string where a list is expected', () => {
    expectRefused(decide(workOrder(), 'not a list'), 'invalid-input');
  });

  it('refuses a non-record work order', () => {
    expectRefused(decide(7, [pullRequest()]), 'invalid-input');
  });

  it('refuses an invalid work order state', () => {
    expectRefused(decide(workOrder({ state: 'bogus' }), [pullRequest()]), 'invalid-input');
  });

  it('refuses a work order missing a required field', () => {
    expectRefused(decide({ id: ORDER_ID, state: 'stopped' }, [pullRequest()]), 'invalid-input');
  });

  it('refuses a work order whose required field has the wrong type', () => {
    expectRefused(decide(workOrder({ prerequisiteWorkOrderIds: 'wo-1' }), [pullRequest()]), 'invalid-input');
  });

  it('refuses a malformed optional risk even when a merged pull request matches', () => {
    expectRefused(decide(workOrder({ risk: 7 }), [pullRequest()]), 'invalid-input');
  });

  it.each(MALFORMED_OPTIONAL_STRING_FIELDS)(
    'refuses a malformed optional %s field even when a merged pull request matches',
    (_field, overrides) => {
      expectRefused(decide(workOrder(overrides), [pullRequest()]), 'invalid-input');
    },
  );

  it.each(MALFORMED_OPTIONAL_PLAN_REFS)(
    'refuses a malformed optional %s even when a merged pull request matches',
    (_field, overrides) => {
      expectRefused(decide(workOrder(overrides), [pullRequest()]), 'invalid-input');
    },
  );

  it.each(MALFORMED_OPTIONAL_MERGE_EVIDENCE)(
    'refuses a malformed optional %s even when a merged pull request matches',
    (_field, overrides) => {
      expectRefused(decide(workOrder(overrides), [pullRequest()]), 'invalid-input');
    },
  );

  it('accepts valid optional work order fields', () => {
    const order = workOrder({
      risk: 'standard',
      planRef: { projectId: 'fleet-v2', planId: 'plan-1', laneId: 'lane-strand-2' },
      supersedesWorkOrderId: 'wo-previous',
      baseBranch: BASE_BRANCH,
      pullRequestTitle: 'Implement the prerequisite',
      expiredAtIso: '2026-12-02T00:00:00Z',
      mergeEvidence: {
        pullRequestNumber: 7,
        mergeCommitSha: 'a'.repeat(40),
        repository: 'fleet-v2',
        source: 'operator-pr-reference',
      },
    });
    expect(decide(order, [pullRequest()])).toEqual({
      outcome: 'satisfied',
      pullRequestNumber: 7,
    });
  });

  it('refuses an array hole in the pull request list', () => {
    const list: unknown[] = new Array(1);
    expectRefused(decide(workOrder(), list), 'invalid-input');
  });

  it('refuses an array-like value', () => {
    expectRefused(decide(workOrder(), { 0: pullRequest(), length: 1 }), 'invalid-input');
  });

  it('refuses a getter on a work order', () => {
    const order = workOrder();
    Object.defineProperty(order, 'id', {
      enumerable: true,
      get: () => ORDER_ID,
    });
    expectRefused(decide(order, [pullRequest()]), 'invalid-input');
  });

  it('refuses a getter on a pull request fact', () => {
    const fact = pullRequest();
    Object.defineProperty(fact, 'body', {
      enumerable: true,
      get: () => `Work order: ${ORDER_ID}`,
    });
    expectRefused(decide(workOrder(), [fact]), 'invalid-input');
  });

  it('refuses a proxy work order', () => {
    const order = new Proxy(workOrder(), {});
    expectRefused(decide(order, [pullRequest()]), 'invalid-input');
  });

  it('refuses a proxy pull request fact', () => {
    const fact = new Proxy(pullRequest(), {});
    expectRefused(decide(workOrder(), [fact]), 'invalid-input');
  });

  it('refuses a proxy pull request list', () => {
    const list = new Proxy([pullRequest()], {});
    expectRefused(decide(workOrder(), list), 'invalid-input');
  });

  it('refuses a prototype-polluting key on a work order', () => {
    const order = workOrder();
    Object.defineProperty(order, '__proto__', {
      enumerable: true,
      value: 'polluted',
      writable: true,
      configurable: true,
    });
    expectRefused(decide(order, [pullRequest()]), 'invalid-input');
  });

  it('refuses a prototype-polluting key on a pull request fact', () => {
    const fact = pullRequest();
    Object.defineProperty(fact, '__proto__', {
      enumerable: true,
      value: 'polluted',
      writable: true,
      configurable: true,
    });
    expectRefused(decide(workOrder(), [fact]), 'invalid-input');
  });

  it('refuses a body over the length bound', () => {
    const body = 'x'.repeat(MERGED_PREREQUISITE_MAX_BODY_LENGTH + 1);
    expectRefused(decide(workOrder(), [pullRequest({ body })]), 'over-bound');
  });

  it('refuses a missing proxy detector', () => {
    expectRefused(
      decideMergedPrerequisite(workOrder(), [pullRequest()], BASE_BRANCH),
      'invalid-input',
    );
  });
});
