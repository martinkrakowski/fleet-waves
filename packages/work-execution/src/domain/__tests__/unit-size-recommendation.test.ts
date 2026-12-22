import { describe, expect, it } from 'vitest';

import { resolveUnitSizeBudget } from '../unit-size-budget.js';
import { recommendUnitSize } from '../unit-size-recommendation.js';
import type { FinishedUnitRun } from '../unit-size-recommendation.js';

const BUDGET = resolveUnitSizeBudget(2);

/** `count` finished Tier 2 runs of `ownedFiles` files, the first `merged` of them merged. */
function runs(ownedFiles: number, count: number, merged: number, model = 'provider/model-a'): FinishedUnitRun[] {
  return Array.from({ length: count }, (_unused, index) => ({ model, tier: 2, ownedFiles, merged: index < merged }));
}

const recommend = (finished: readonly FinishedUnitRun[], contextTokens?: number) =>
  recommendUnitSize({
    model: 'other-route/model-a', tier: 2, budget: BUDGET, finished, ...(contextTokens === undefined ? {} : { contextTokens }),
  });

describe('recommendUnitSize', () => {
  it('recommends the largest size whose merge rate holds up, with the runs behind it', () => {
    const finished = [...runs(2, 40, 10), ...runs(4, 30, 7), ...runs(6, 40, 4)];
    expect(recommend(finished)).toMatchObject({ maxOwnedFiles: 4, basis: 'measured', runs: 30 });
    expect(recommend(finished).why).toContain('measured on 30 runs: 23% merged');
  });

  it('does not go past a size it has too few runs for, and starts above one', () => {
    expect(recommend([...runs(2, 40, 20), ...runs(4, 19, 19), ...runs(6, 40, 20)]).maxOwnedFiles).toBe(2);
    expect(recommend([...runs(2, 19, 0), ...runs(4, 20, 10)]).maxOwnedFiles).toBe(4);
  });

  it('never recommends a size whose own rate is low, and starts at the smallest good one', () => {
    expect(recommend([...runs(2, 20, 0), ...runs(4, 20, 20)])).toMatchObject({ maxOwnedFiles: 4, runs: 20 });
    expect(recommend([...runs(2, 20, 2), ...runs(4, 30, 27), ...runs(6, 20, 2), ...runs(9, 20, 19)])).toMatchObject({ maxOwnedFiles: 4, runs: 30 });
  });

  it('counts only the same model and tier', () => {
    const other = [...runs(2, 40, 20, 'provider/model-b'), ...runs(2, 40, 20).map((run) => ({ ...run, tier: 1 as const }))];
    expect(recommend(other)).toMatchObject({ basis: 'budget', runs: 0 });
  });

  it('is not measured when nothing merged at any size', () => {
    expect(recommend(runs(2, 40, 0))).toMatchObject({ basis: 'budget', why: expect.stringContaining('no size with enough finished runs merged any (40 runs)') });
    expect(recommend(runs(2, 19, 0)).why).toContain('too few finished runs (19)');
  });

  it('says when the measured size is above the budget', () => {
    expect(recommend(runs(9, 20, 20))).toMatchObject({ maxOwnedFiles: 9, why: expect.stringContaining('(above the budget of 6)') });
    expect(recommend(runs(6, 20, 20)).why).not.toContain('above the budget');
  });

  it('falls back to the declared context size, never above the budget', () => {
    expect(recommend([], 1_000_000)).toMatchObject({ maxOwnedFiles: 6, maxChangedLines: 450, basis: 'context-size' });
    // 50k usable, less 46.5k for prompt, brief, reading and handover: 3500 / 40 lines.
    expect(recommend([], 100_000)).toMatchObject({ maxOwnedFiles: 1, maxChangedLines: 80, basis: 'context-size' });
    expect(recommend([], 100_000).why).toContain('from context size: 100000 tokens');
    expect(recommend([], 8_000)).toMatchObject({ maxChangedLines: 50, why: expect.stringContaining('too little room for 50 changed lines') });
  });

  it('counts the reading and the brief, and at most 200k of context', () => {
    const lines = (contextTokens: number, needs: { briefTokens?: number; readTokens?: number }) =>
      recommendUnitSize({ model: 'm', tier: 2, budget: { ...BUDGET, maxChangedLines: 5_000 }, finished: [], contextTokens, needs }).maxChangedLines;
    // 100k usable, less 14k fixed: 86k for the brief, the reading and the lines.
    expect(lines(200_000, { briefTokens: 2_000, readTokens: 44_000 })).toBe(1_000);
    expect(lines(200_000, { briefTokens: 12_000, readTokens: 44_000 })).toBe(750);
    expect(lines(1_000_000, { briefTokens: 2_000, readTokens: 44_000 })).toBe(1_000);
  });
});
