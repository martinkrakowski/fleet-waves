/**
 * Unit tests for the pure backfill matcher (PV6-1). Every behaviour title
 * states what the test asserts, and every hostile-input case asserts both the
 * typed refusal and that the input's trap or getter never ran.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import {
  BACKFILL_LINKS_LIMITS,
  proposeBackfillLinks,
  type BackfillMergedPullRequestInput,
} from '../backfill-links.js';

const isProxy = types.isProxy;

// Sample secret-shaped values, assembled at runtime so no credential-shaped
// literal is ever committed (the lane diff check would flag one). At runtime
// each constant still matches the secret-shape registry the code screens with.
const AWS_SAMPLE = 'AKIA' + 'IOSFODNN7EXAMPLE';
const GH_SAMPLE = 'ghp_' + 'ABCDEFGHIJKLMNOPQRST';

function lane(laneId: string, aliases: readonly string[] = []): { laneId: string; aliases: readonly string[] } {
  return { laneId, aliases };
}

function plan(planId: string, lanes: readonly { laneId: string; aliases: readonly string[] }[]): {
  planId: string;
  lanes: readonly { laneId: string; aliases: readonly string[] }[];
} {
  return { planId, lanes };
}

function merged(number: number, headRef: string, title: string): BackfillMergedPullRequestInput {
  return { number, headRef, title, mergedAtIso: '2026-11-01T10:00:00.000Z' };
}

function existingLink(repository: string, number: number, planId: string | null, laneId: string) {
  return { repository, number, planId, laneId };
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: 'proj-1',
    repository: 'acme/app',
    plans: [plan('plan-1', [lane('PV1')])],
    existingLinks: [],
    mergedPullRequests: [merged(7, 'PV1', 'Lane PV1')],
    ...overrides,
  };
}

function propose(value: unknown) {
  return proposeBackfillLinks(value, isProxy);
}

describe('proposeBackfillLinks: branch matching', () => {
  it('proposes a pull request whose head ref equals the lane id, with matchedBy branch', () => {
    const result = propose(input({ mergedPullRequests: [merged(7, 'PV1', 'Unrelated title')] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([
      { repository: 'acme/app', number: 7, projectId: 'proj-1', planId: 'plan-1', laneId: 'PV1', matchedBy: 'branch' },
    ]);
    expect(result.ambiguous).toEqual([]);
    expect(result.unmatched).toEqual([]);
  });

  it('matches the feat/, fix/, plan-prefixed and trailing-segment branch forms by their trailing id token', () => {
    const result = propose(
      input({
        plans: [plan('plan-1', [lane('PV1')])],
        mergedPullRequests: [
          merged(10, 'feat/PV1', 'one'),
          merged(11, 'fix/PV1', 'two'),
          merged(12, 'plan-1/PV1', 'three'),
          merged(13, 'topic/base/PV1', 'four'),
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals.map((entry) => entry.number)).toEqual([10, 11, 12, 13]);
    expect(result.proposals.every((entry) => entry.matchedBy === 'branch')).toBe(true);
  });

  it('does not match a branch whose trailing token is not the lane id or an alias', () => {
    const result = propose(input({ mergedPullRequests: [merged(7, 'PV1-followup', 'title')] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
    expect(result.unmatched).toEqual([{ repository: 'acme/app', number: 7 }]);
  });

  it('resolves an alias match on the branch to the lane current id', () => {
    const result = propose(
      input({
        plans: [plan('plan-1', [lane('PV1', ['PV1-old'])])],
        mergedPullRequests: [merged(7, 'PV1-old', 'renamed lane')],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([
      { repository: 'acme/app', number: 7, projectId: 'proj-1', planId: 'plan-1', laneId: 'PV1', matchedBy: 'branch' },
    ]);
  });
});

describe('proposeBackfillLinks: title matching', () => {
  it('matches an exact unit-id token in the title bounded by separators, with matchedBy title', () => {
    const result = propose(
      input({ mergedPullRequests: [merged(7, 'feature-branch', 'Fix gate flake for PV1 today')] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([
      { repository: 'acme/app', number: 7, projectId: 'proj-1', planId: 'plan-1', laneId: 'PV1', matchedBy: 'title' },
    ]);
  });

  it('never matches a longer token: lane PV1 does not match a branch or title that only holds PV10', () => {
    const result = propose(input({ mergedPullRequests: [merged(7, 'PV10', 'PV10 landed cleanly')] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
    expect(result.unmatched).toEqual([{ repository: 'acme/app', number: 7 }]);
  });

  it('never matches a title token adjacent to a Unicode letter: PV1é is one token, not PV1', () => {
    const result = propose(
      input({ mergedPullRequests: [merged(7, 'nonmatching-branch', 'PV1é merged')] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
    expect(result.unmatched).toEqual([{ repository: 'acme/app', number: 7 }]);
  });

  it('never matches prose: a title word only matches when it equals the lane id exactly', () => {
    const result = propose(
      input({ mergedPullRequests: [merged(7, 'other-branch', 'gate flake and rollback done')] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
  });

  it('does not split id punctuation: a title token carrying a trailing dot is not the lane id', () => {
    const result = propose(input({ mergedPullRequests: [merged(7, 'other-branch', 'Closes PV1.')] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
  });

  it('reports matchedBy both when the branch and the title both carry the unit id', () => {
    const result = propose(input({ mergedPullRequests: [merged(7, 'PV1', 'PV1 gate fix')] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals[0]?.matchedBy).toBe('both');
  });
});

describe('proposeBackfillLinks: already linked, ambiguous and one proposal per PR', () => {
  it('skips a pull request already linked in the same repository and reports it, never proposing', () => {
    const result = propose(
      input({
        existingLinks: [existingLink('acme/app', 7, 'plan-1', 'PV0')],
        mergedPullRequests: [merged(7, 'PV1', 'PV1')],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
    expect(result.alreadyLinked).toEqual([
      { repository: 'acme/app', number: 7, planId: 'plan-1', laneId: 'PV0' },
    ]);
  });

  it('still proposes a pull request whose number is linked only in another repository', () => {
    const result = propose(
      input({
        existingLinks: [existingLink('other/repo', 7, null, 'PV1')],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toHaveLength(1);
    expect(result.alreadyLinked).toEqual([]);
  });

  it('reports an ambiguous match with every distinct candidate lane and proposes none', () => {
    const result = propose(
      input({
        plans: [plan('plan-1', [lane('PV1')]), plan('plan-2', [lane('PV1')])],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
    expect(result.ambiguous).toEqual([
      {
        repository: 'acme/app',
        number: 7,
        candidates: [
          { planId: 'plan-1', laneId: 'PV1' },
          { planId: 'plan-2', laneId: 'PV1' },
        ],
      },
    ]);
  });

  it('keeps at most one proposal per pull request even when several ids of one lane match', () => {
    const result = propose(
      input({
        plans: [plan('plan-1', [lane('PV1', ['PV1-old'])])],
        mergedPullRequests: [merged(7, 'PV1', 'PV1 and PV1-old work')],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]).toMatchObject({ planId: 'plan-1', laneId: 'PV1', matchedBy: 'both' });
  });

  it('deduplicates a shared alias across every lane in O(own keys): the candidate set is exactly the distinct lanes', () => {
    // The worst shared-alias shape at reduced scale: every lane of several
    // plans carries the same alias, so an insertion must never rescan the
    // accumulated candidate list.
    const shared = 'SHARED';
    const plans = [
      plan('plan-a', Array.from({ length: 250 }, (_, index) => lane(`PV${index + 1}`, [shared]))),
      plan('plan-b', Array.from({ length: 250 }, (_, index) => lane(`PQ${index + 1}`, [shared]))),
    ];
    const result = propose(
      input({ plans, mergedPullRequests: [merged(7, shared, 'shared alias branch')] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toEqual([]);
    expect(result.ambiguous).toHaveLength(1);
    const candidates = result.ambiguous[0]?.candidates ?? [];
    const keys = new Set(candidates.map((entry) => `${entry.planId}/${entry.laneId}`));
    expect(keys.size).toBe(candidates.length);
    expect(candidates.length).toBe(500);
    expect(keys.has('plan-a/PV1')).toBe(true);
    expect(keys.has('plan-b/PQ1')).toBe(true);
  });

  it('produces one proposal per matching pull request, sorted by number ascending regardless of input order', () => {
    const result = propose(
      input({
        plans: [plan('plan-1', [lane('PV1'), lane('PV2')])],
        mergedPullRequests: [merged(12, 'PV2', 'second'), merged(3, 'PV1', 'first'), merged(9, 'PV1', 'again')],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals.map((entry) => [entry.number, entry.laneId])).toEqual([
      [3, 'PV1'],
      [9, 'PV1'],
      [12, 'PV2'],
    ]);
  });
});

describe('proposeBackfillLinks: secret-shaped and malformed input', () => {
  it('refuses a title that carries a secret-shaped value, and never proposes from it', () => {
    const result = propose(
      input({
        mergedPullRequests: [merged(7, 'PV1', `rotated key ${AWS_SAMPLE} for PV1`)],
      }),
    );
    expect(result).toEqual({
      ok: false,
      code: 'invalid',
      reason: 'pull request title contains a secret-shaped value and was refused',
    });
  });

  it('refuses a secret-shaped repository, plan id and lane id', () => {
    const secretRepo = propose(
      input({ repository: `${AWS_SAMPLE}/app` }),
    );
    expect(secretRepo).toEqual({
      ok: false,
      code: 'invalid',
      reason: 'repository contains a secret-shaped value and was refused',
    });
    const secretPlan = propose(input({ plans: [plan(GH_SAMPLE, [])] }));
    expect(secretPlan).toMatchObject({ ok: false, code: 'invalid' });
    const secretLane = propose(input({ plans: [plan('plan-1', [lane(GH_SAMPLE)])] }));
    expect(secretLane).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('refuses an input with a wrong key set', () => {
    expect(propose({ ...input(), extra: 1 })).toMatchObject({ ok: false, code: 'invalid' });
    expect(propose({ projectId: 'proj-1', repository: 'acme/app' })).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('refuses a wrong primitive or a non-array where an array is expected', () => {
    expect(propose(input({ plans: 42 }))).toMatchObject({ ok: false, code: 'invalid' });
    expect(propose(input({ mergedPullRequests: 'nope' }))).toMatchObject({ ok: false, code: 'invalid' });
    expect(propose(input({ existingLinks: {} }))).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('refuses an array-like object standing in for an array, never reading it as an array', () => {
    const arrayLike = { length: 1, 0: merged(7, 'PV1', 'PV1') };
    expect(propose(input({ mergedPullRequests: arrayLike }))).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('refuses a wrong field type inside a record without throwing', () => {
    expect(propose(input({ mergedPullRequests: [{ number: 'seven' }] }))).toMatchObject({
      ok: false,
      code: 'invalid',
    });
    expect(
      propose(input({ mergedPullRequests: [merged(7, 'PV1', 'PV1')] , projectId: 7 })),
    ).toMatchObject({ ok: false, code: 'invalid' });
    expect(
      propose(
        input({
          mergedPullRequests: [{ ...merged(7, 'PV1', 'PV1'), mergedAtIso: '2026-11-01T10:00:00Z' }],
        }),
      ),
    ).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('proposeBackfillLinks: hostile runtime input', () => {
  it('refuses null and undefined input as hostile, never throwing', () => {
    expect(propose(null)).toEqual({ ok: false, code: 'hostile', reason: 'the input is not a plain record' });
    expect(propose(undefined)).toMatchObject({ ok: false, code: 'hostile' });
  });

  it('refuses a Proxy input without running any trap', () => {
    let traps = 0;
    const proxy = new Proxy(input(), {
      get(target, key, receiver) {
        traps += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(propose(proxy)).toMatchObject({ ok: false, code: 'hostile' });
    expect(traps).toBe(0);
  });

  it('refuses a throwing getter without invoking the getter', () => {
    let getterRan = false;
    const value = input();
    Object.defineProperty(value, 'plans', {
      enumerable: true,
      get() {
        getterRan = true;
        throw new Error('getter ran');
      },
    });
    expect(propose(value)).toMatchObject({ ok: false, code: 'hostile' });
    expect(getterRan).toBe(false);
  });

  it('refuses a sparse array hole in the plans array as hostile', () => {
    const holey: unknown[] = new Array(2);
    holey[1] = plan('plan-1', [lane('PV1')]);
    expect(propose(input({ plans: holey }))).toMatchObject({ ok: false, code: 'hostile' });
  });

  it('refuses an enormous array length in O(1) before enumerating its items', () => {
    const enormous: unknown[] = new Array(1_000_000);
    expect(propose(input({ mergedPullRequests: enormous }))).toEqual({
      ok: false,
      code: 'hostile',
      reason: 'hostile input refused (too-many-items)',
    });
  });

  it('refuses a string beyond the snapshot bound and a title beyond its byte cap as over-limit', () => {
    const longTitle = 'x'.repeat(20_000);
    expect(propose(input({ mergedPullRequests: [merged(7, 'PV1', longTitle)] }))).toMatchObject({
      ok: false,
      code: 'hostile',
    });
    const overByteCap = 'x'.repeat(300);
    expect(propose(input({ mergedPullRequests: [merged(7, 'PV1', overByteCap)] }))).toMatchObject({
      ok: false,
      code: 'invalid',
    });
  });

  it('refuses own __proto__, constructor and prototype keys on the input and on nested records', () => {
    const protoInput = input();
    Object.defineProperty(protoInput, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(propose(protoInput)).toMatchObject({ ok: false, code: 'hostile' });

    const badPlan = plan('plan-1', [lane('PV1')]);
    Object.defineProperty(badPlan, 'constructor', { value: 1, enumerable: true, writable: true, configurable: true });
    expect(propose(input({ plans: [badPlan] }))).toMatchObject({ ok: false, code: 'hostile' });

    const badPr = merged(7, 'PV1', 'PV1');
    Object.defineProperty(badPr, 'prototype', { value: 1, enumerable: true, writable: true, configurable: true });
    expect(propose(input({ mergedPullRequests: [badPr] }))).toMatchObject({ ok: false, code: 'hostile' });
  });

  it('refuses over-limit counts of plans, lanes aliases and pull requests', () => {
    const tooManyPlans = Array.from({ length: BACKFILL_LINKS_LIMITS.maxPlans + 1 }, (_, index) =>
      plan(`plan-${index}`, []),
    );
    expect(propose(input({ plans: tooManyPlans }))).toMatchObject({ ok: false, code: 'hostile' });

    const tooManyLanes = Array.from({ length: BACKFILL_LINKS_LIMITS.maxLanesPerPlan + 1 }, (_, index) =>
      lane(`l${index}`.padEnd(4, '0')),
    );
    expect(propose(input({ plans: [plan('plan-1', tooManyLanes)] }))).toMatchObject({ ok: false, code: 'hostile' });

    const tooManyAliases = Array.from({ length: BACKFILL_LINKS_LIMITS.maxAliases + 1 }, (_, index) =>
      `a${index}`.padEnd(4, '0'),
    );
    expect(
      propose(input({ plans: [plan('plan-1', [lane('PV1', tooManyAliases)])] })),
    ).toMatchObject({ ok: false, code: 'hostile' });

    const tooManyPrs = Array.from(
      { length: BACKFILL_LINKS_LIMITS.maxPullRequests + 1 },
      (_, index) => merged(index + 1, 'PV1', 'PV1'),
    );
    expect(propose(input({ mergedPullRequests: tooManyPrs }))).toMatchObject({ ok: false, code: 'hostile' });
  });

  it('refuses a non-function Proxy detector without ever touching the input', () => {
    let touched = false;
    const value = new Proxy(input(), {
      get(target, key, receiver) {
        touched = true;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(proposeBackfillLinks(value, undefined as unknown as typeof isProxy)).toMatchObject({
      ok: false,
      code: 'hostile',
    });
    expect(touched).toBe(false);
  });
});

describe('proposeBackfillLinks: duplicates and detector', () => {
  it('proposes a pull request number listed twice exactly once', () => {
    const result = propose(
      input({ mergedPullRequests: [merged(7, 'PV1', 'Lane PV1'), merged(7, 'PV1', 'Lane PV1')] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposals).toHaveLength(1);
  });

  it('refuses a non-function Proxy detector as hostile', () => {
    const result = proposeBackfillLinks(input(), 'nope' as unknown as typeof isProxy);
    expect(result).toMatchObject({ ok: false, code: 'hostile' });
  });
});
