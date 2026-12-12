import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  RECEIPT_CARRY_MAX_CHAIN_LINKS,
  premergeCarryMatches,
  qualifyBaseMergeCarryChain,
  qualifyBaseMergeCarry,
  readPremergeCarry,
  receiptCarryRefusalIsTransient,
} from '../receipt-carry.js';

const REVIEWED = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const MAIN_PARENT = 'c'.repeat(40);
const TREE = 'd'.repeat(40);
const BASE = 'e'.repeat(40);

function clean(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attemptId: 'attempt-1',
    reviewedHeadSha: REVIEWED,
    newHeadSha: NEW_HEAD,
    newHeadParents: [REVIEWED, MAIN_PARENT],
    secondParentOnBase: true,
    mainRangeBaseSha: BASE,
    automaticMergeTreeSha: TREE,
    newHeadTreeSha: TREE,
    prChangedPaths: ['src/a.ts', 'src/b.ts'],
    laneChangedPaths: ['src/b.ts', 'src/a.ts'],
    ci: 'passed',
    decidedAtIso: '2026-11-27T12:00:00.000Z',
    ...overrides,
  };
}

function refusalOf(overrides: Record<string, unknown>): string {
  const result = qualifyBaseMergeCarry(clean(overrides));
  expect(result.carry).toBe(false);
  return result.carry ? 'carried' : result.reason;
}

describe('qualifyBaseMergeCarry', () => {
  it('carries on a clean base merge', () => {
    const result = qualifyBaseMergeCarry(clean());
    expect(result).toEqual({
      carry: true,
      premergeCarry: {
        attemptId: 'attempt-1',
        fromHeadSha: REVIEWED,
        toHeadSha: NEW_HEAD,
        mainParentSha: MAIN_PARENT,
        mainRangeBaseSha: BASE,
        changedPaths: ['src/a.ts', 'src/b.ts'],
        decidedAtIso: '2026-11-27T12:00:00.000Z',
        reason: 'base-merge-clean',
      },
    });
  });

  it('refuses a conflict-resolved merge', () => {
    expect(refusalOf({ newHeadTreeSha: 'f'.repeat(40) })).toBe('conflict-resolved');
  });

  it('refuses a lane-authored change', () => {
    expect(refusalOf({ prChangedPaths: ['src/a.ts', 'src/b.ts', 'src/extra.ts'] })).toBe('lane-authored-change');
    expect(refusalOf({ prChangedPaths: ['src/a.ts'] })).toBe('lane-authored-change');
    expect(refusalOf({ prChangedPaths: [] })).toBe('lane-authored-change');
  });

  it('refuses a non-merge head move', () => {
    expect(refusalOf({ newHeadParents: [REVIEWED] })).toBe('not-a-merge-commit');
    expect(refusalOf({ newHeadParents: [REVIEWED, MAIN_PARENT, BASE] })).toBe('not-a-merge-commit');
  });

  it("refuses when the first parent isn't the reviewed head", () => {
    expect(refusalOf({ newHeadParents: [MAIN_PARENT, REVIEWED] })).toBe('first-parent-not-reviewed-head');
  });

  it('refuses when the second parent is not reachable from the base branch', () => {
    expect(refusalOf({ secondParentOnBase: false })).toBe('second-parent-not-on-base');
  });

  it('refuses with red CI', () => {
    expect(refusalOf({ ci: 'failed' })).toBe('ci-red');
  });

  it('waits, as a transient refusal, while CI is pending or unknown and while evidence is unknown', () => {
    for (const ci of ['pending', 'unknown']) {
      const reason = refusalOf({ ci });
      expect(reason).toBe('ci-not-ready');
      expect(receiptCarryRefusalIsTransient(reason as 'ci-not-ready')).toBe(true);
    }
    for (const field of ['secondParentOnBase', 'automaticMergeTreeSha', 'mainRangeBaseSha', 'prChangedPaths']) {
      expect(refusalOf({ [field]: null })).toBe('unknown-evidence');
    }
    expect(receiptCarryRefusalIsTransient('conflict-resolved')).toBe(false);
    expect(receiptCarryRefusalIsTransient('ci-red')).toBe(false);
  });

  it('refuses a PR or lane too wide to qualify as a definitive no, not as hostile input', () => {
    const wide = Array.from({ length: 5001 }, (_, index) => `src/f${index}.ts`);
    for (const field of ['prChangedPaths', 'laneChangedPaths']) {
      const result = qualifyBaseMergeCarry(clean({ [field]: wide }));
      expect(result).toEqual({ carry: false, reason: 'too-many-paths' });
      expect(receiptCarryRefusalIsTransient('too-many-paths')).toBe(false);
    }
  });

  it('refuses hostile input with invalid-input and never throws', () => {
    const getter = clean();
    Object.defineProperty(getter, 'ci', { enumerable: true, get: () => { throw new Error('boom'); } });
    const polluted = JSON.parse('{"__proto__": {"x": 1}}') as unknown;
    const hole = clean({ prChangedPaths: new Array(2) });
    const bad: unknown[] = [
      null,
      undefined,
      'x',
      [],
      getter,
      polluted,
      new Proxy(clean(), { ownKeys: () => { throw new Error('trap'); } }),
      hole,
      clean({ prChangedPaths: { length: 1, 0: 'a' } }),
      clean({ prChangedPaths: { length: 1_000_000_000 } }),
      clean({ newHeadParents: new Array(1_000_000).fill(REVIEWED) }),
      clean({ reviewedHeadSha: 'A'.repeat(40) }),
      clean({ newHeadSha: 'b'.repeat(39) }),
      clean({ newHeadParents: [REVIEWED, 'zz'] }),
      clean({ prChangedPaths: [''] }),
      clean({ prChangedPaths: [1] }),
      clean({ ci: 'green' }),
      clean({ decidedAtIso: 'yesterday' }),
      { ...clean(), extra: 1 },
    ];
    for (const input of bad) {
      expect(qualifyBaseMergeCarry(input)).toEqual({ carry: false, reason: 'invalid-input' });
    }
  });
});

describe('premerge carry record', () => {
  const carry = (): Record<string, unknown> => {
    const result = qualifyBaseMergeCarry(clean());
    if (!result.carry) {
      throw new Error('fixture must carry');
    }
    return { ...result.premergeCarry, changedPaths: [...result.premergeCarry.changedPaths] };
  };

  it('carry record round-trips from-head and to-head', () => {
    const read = readPremergeCarry(carry());
    expect(read?.fromHeadSha).toBe(REVIEWED);
    expect(read?.toHeadSha).toBe(NEW_HEAD);
    expect(premergeCarryMatches(read, REVIEWED, NEW_HEAD)).toBe(true);
    expect(premergeCarryMatches(read, REVIEWED, 'f'.repeat(40))).toBe(false);
    expect(premergeCarryMatches(read, REVIEWED, null)).toBe(false);
  });

  it('carry record with a non-40-hex sha or an unknown reason is refused', () => {
    expect(readPremergeCarry({ ...carry(), toHeadSha: 'abc' })).toBeNull();
    expect(readPremergeCarry({ ...carry(), reason: 'whatever' })).toBeNull();
    expect(readPremergeCarry({ ...carry(), extra: 1 })).toBeNull();
    expect(readPremergeCarry(null)).toBeNull();
  });
});

const isProxy = (value: unknown): boolean => types.isProxy(value);
const SHA_C1 = '1'.repeat(40);
const SHA_C2 = '2'.repeat(40);
const SHA_C3 = '3'.repeat(40);

/** A chain of `count` clean links; link i reviews head i and produces head i + 1. */
function chainLinks(count: number): Record<string, unknown>[] {
  const heads = [REVIEWED, SHA_C1, SHA_C2, SHA_C3, NEW_HEAD];
  const links: Record<string, unknown>[] = [];
  for (let index = 0; index < count; index += 1) {
    const reviewed = heads[index] as string;
    const next = heads[index + 1] as string;
    links.push(clean({ reviewedHeadSha: reviewed, newHeadSha: next, newHeadParents: [reviewed, MAIN_PARENT] }));
  }
  return links;
}

function chainOf(links: unknown): ReturnType<typeof qualifyBaseMergeCarryChain> {
  return qualifyBaseMergeCarryChain({ links }, isProxy);
}

const INVALID_CHAIN = { carry: false, reason: 'invalid-input' };

describe('qualifyBaseMergeCarryChain', () => {
  it('carries a single clean merge and returns only carry and reason', () => {
    const result = chainOf(chainLinks(1));
    expect(result).toEqual({ carry: true, reason: 'base-merge-clean' });
    expect(Object.keys(result)).toEqual(['carry', 'reason']);
  });

  it('carries a 3-link chain whose reviewed heads follow the previous new heads', () => {
    expect(RECEIPT_CARRY_MAX_CHAIN_LINKS).toBe(3);
    expect(chainOf(chainLinks(3))).toEqual({ carry: true, reason: 'base-merge-clean' });
  });

  it('refuses a 4-link chain with chain-too-long', () => {
    expect(chainOf(chainLinks(4))).toEqual({ carry: false, reason: 'chain-too-long' });
  });

  it('refuses a chain link whose reviewed head does not match the previous new head', () => {
    const links = chainLinks(3);
    links[1] = { ...links[1], reviewedHeadSha: SHA_C3, newHeadParents: [SHA_C3, MAIN_PARENT] };
    expect(chainOf(links)).toEqual({ carry: false, reason: 'first-parent-not-reviewed-head' });
  });

  it('refuses when a later link has its second parent off the base branch', () => {
    const links = chainLinks(3);
    links[2] = { ...links[2], secondParentOnBase: false };
    expect(chainOf(links)).toEqual({ carry: false, reason: 'second-parent-not-on-base' });
  });

  it('refuses a non-merge link with not-a-merge-commit', () => {
    const links = chainLinks(2);
    links[1] = { ...links[1], newHeadParents: [SHA_C1] };
    expect(chainOf(links)).toEqual({ carry: false, reason: 'not-a-merge-commit' });
  });

  it('refuses a hand-resolved merge link with conflict-resolved', () => {
    const links = chainLinks(2);
    links[0] = { ...links[0], newHeadTreeSha: 'f'.repeat(40) };
    expect(chainOf(links)).toEqual({ carry: false, reason: 'conflict-resolved' });
  });

  it('refuses a link with unknown evidence with unknown-evidence', () => {
    for (const field of ['secondParentOnBase', 'mainRangeBaseSha', 'automaticMergeTreeSha', 'prChangedPaths']) {
      const links = chainLinks(2);
      links[1] = { ...links[1], [field]: null };
      expect(chainOf(links)).toEqual({ carry: false, reason: 'unknown-evidence' });
    }
  });

  it('refuses a link whose PR paths differ from the reviewed paths and one with red or pending CI', () => {
    const wide = chainLinks(1);
    wide[0] = { ...wide[0], prChangedPaths: ['src/a.ts'] };
    expect(chainOf(wide)).toEqual({ carry: false, reason: 'lane-authored-change' });
    const red = chainLinks(1);
    red[0] = { ...red[0], ci: 'failed' };
    expect(chainOf(red)).toEqual({ carry: false, reason: 'ci-red' });
    const pending = chainLinks(1);
    pending[0] = { ...pending[0], ci: 'pending' };
    expect(chainOf(pending)).toEqual({ carry: false, reason: 'ci-not-ready' });
  });

  it('accepts a path list over the default snapshot bound and refuses a list over the cap as too-many-paths', () => {
    const many = Array.from({ length: 2000 }, (_, index) => `src/f${index}.ts`);
    const wide = chainLinks(1);
    wide[0] = { ...wide[0], prChangedPaths: many, laneChangedPaths: [...many].reverse() };
    expect(chainOf(wide)).toEqual({ carry: true, reason: 'base-merge-clean' });
    const huge = Array.from({ length: 5001 }, (_, index) => `src/f${index}.ts`);
    const over = chainLinks(1);
    over[0] = { ...over[0], prChangedPaths: huge, laneChangedPaths: huge };
    expect(chainOf(over)).toEqual({ carry: false, reason: 'too-many-paths' });
  });

  it('refuses hostile input with invalid-input and never throws', () => {
    let getterRan = false;
    const throwing = { ...clean() };
    Object.defineProperty(throwing, 'ci', {
      enumerable: true,
      get() {
        getterRan = true;
        throw new Error('boom');
      },
    });
    const sparse = chainLinks(2);
    delete (sparse as unknown as Record<number, unknown>)[1];
    const proxied = new Proxy({ links: chainLinks(1) }, {});
    const proxiedLink = [new Proxy(chainLinks(1)[0] as object, {})];
    const arrayLike = { length: 2 ** 31, 0: chainLinks(1)[0] };
    const polluted = JSON.parse(`{"links":[],"__proto__":{"x":1}}`) as unknown;
    const hostile: unknown[] = [
      qualifyBaseMergeCarryChain(null, isProxy),
      qualifyBaseMergeCarryChain(undefined, isProxy),
      qualifyBaseMergeCarryChain('links', isProxy),
      qualifyBaseMergeCarryChain({ links: { length: 1, 0: chainLinks(1)[0] } }, isProxy),
      qualifyBaseMergeCarryChain({ links: arrayLike }, isProxy),
      chainOf(sparse),
      chainOf([]),
      chainOf('x'),
      chainOf([1]),
      chainOf([null]),
      chainOf([{ ...clean(), attemptId: 7 }]),
      chainOf([{ ...clean(), newHeadSha: 7 }]),
      chainOf([throwing]),
      chainOf(proxiedLink),
      qualifyBaseMergeCarryChain(proxied, isProxy),
      qualifyBaseMergeCarryChain(polluted, isProxy),
      qualifyBaseMergeCarryChain({ links: chainLinks(1), extra: true }, isProxy),
      qualifyBaseMergeCarryChain({ links: chainLinks(1), constructor: 1 }, isProxy),
      qualifyBaseMergeCarryChain({ links: chainLinks(1), prototype: 1 }, isProxy),
      qualifyBaseMergeCarryChain({ links: [{ ...clean(), extra: 1 }] }, isProxy),
      qualifyBaseMergeCarryChain({ links: chainLinks(1) }, () => {
        throw new Error('detector');
      }),
    ];
    expect(getterRan).toBe(false);
    for (const result of hostile) {
      expect(result).toEqual(INVALID_CHAIN);
    }
  });
});
