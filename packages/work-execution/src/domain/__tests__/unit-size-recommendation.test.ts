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
    const finished = [...runs(2, 40, 10), ...runs(4, 40, 9), ...runs(6, 40, 4)];
    expect(recommend(finished)).toMatchObject({ maxOwnedFiles: 4, basis: 'measured', runs: 120 });
    expect(recommend(finished).why).toContain('measured on 120 runs: 23% merged');
  });

  it('does not go past a size it has too few runs for, and starts above one', () => {
    expect(recommend([...runs(2, 40, 20), ...runs(4, 19, 19), ...runs(6, 40, 20)]).maxOwnedFiles).toBe(2);
    expect(recommend([...runs(2, 19, 0), ...runs(4, 20, 10)]).maxOwnedFiles).toBe(4);
  });

  it('counts only the same model and tier', () => {
    const other = [...runs(2, 40, 20, 'provider/model-b'), ...runs(2, 40, 20).map((run) => ({ ...run, tier: 1 as const }))];
    expect(recommend(other)).toMatchObject({ basis: 'budget', runs: 0 });
  });

  it('is not measured when nothing merged at any size', () => {
    expect(recommend(runs(2, 40, 0)).basis).toBe('budget');
  });

  it('falls back to the declared context size, never above the budget', () => {
    expect(recommend([], 1_000_000)).toMatchObject({ maxOwnedFiles: 6, maxChangedLines: 450, basis: 'context-size' });
    // 50k usable, less 46.5k for prompt, brief, reading and handover: 3500 / 40 lines.
    expect(recommend([], 100_000)).toMatchObject({ maxOwnedFiles: 1, maxChangedLines: 80, basis: 'context-size' });
    expect(recommend([], 100_000).why).toContain('from context size: 100000 tokens');
    expect(recommend([], 8_000).maxChangedLines).toBe(50);
  });
});
