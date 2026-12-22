import { describe, expect, it } from 'vitest';

import {
  BRIEF_SIZE_BUDGET_INVALID,
  readBriefSizeBudget,
  resolveUnitSizeBudget,
  unitSizeWarnings,
} from '../unit-size-budget.js';

const SETTING = { tier2: { maxOwnedFiles: 3 } };

describe('resolveUnitSizeBudget', () => {
  it('takes each field from the closest layer that sets it', () => {
    expect(resolveUnitSizeBudget(2)).toEqual({
      maxOwnedFiles: 6, maxChangedLines: 450, from: { maxOwnedFiles: 'default', maxChangedLines: 'default' },
    });
    expect(resolveUnitSizeBudget(2, SETTING)).toMatchObject({
      maxOwnedFiles: 3, maxChangedLines: 450, from: { maxOwnedFiles: 'installation', maxChangedLines: 'default' },
    });
    expect(resolveUnitSizeBudget(1, SETTING).maxOwnedFiles).toBe(6);
  });

  it('lets the brief go above the installation, with its reason', () => {
    expect(resolveUnitSizeBudget(2, SETTING, { maxOwnedFiles: 9, reason: 'one rename' })).toEqual({
      maxOwnedFiles: 9, maxChangedLines: 450, from: { maxOwnedFiles: 'brief', maxChangedLines: 'default' }, reason: 'one rename',
    });
  });
});

describe('readBriefSizeBudget', () => {
  it('reads both numbers or either one, in the header only', () => {
    expect(readBriefSizeBudget('Size-budget: files=8 lines=600 because one rename\n## Goal\n')).toEqual({
      ok: true, budget: { maxOwnedFiles: 8, maxChangedLines: 600, reason: 'one rename' },
    });
    expect(readBriefSizeBudget('Size-budget: lines=600 because generated\n')).toEqual({
      ok: true, budget: { maxChangedLines: 600, reason: 'generated' },
    });
    expect(readBriefSizeBudget('Tier 2.\n## Goal\nSize-budget: files=8 because x\n')).toEqual({ ok: true, budget: undefined });
  });

  it.each([
    'Size-budget: files=8',
    'Size-budget: because x',
    'Size-budget: files=0 because x',
    'size-budget: files=8 because x',
    '- Size-budget: files=8 because x',
    '**Size budget:** files=8 because x',
    'Size-budget: files=8 because x\nSize-budget: files=9 because y',
  ])('refuses %j instead of ignoring it', (header) => {
    expect(readBriefSizeBudget(header + '\n')).toEqual({ ok: false, reason: BRIEF_SIZE_BUDGET_INVALID });
  });
});

describe('unitSizeWarnings', () => {
  it('names each field that is over, its limit and the layer that set it', () => {
    const budget = resolveUnitSizeBudget(2, SETTING);
    expect(unitSizeWarnings(budget, { ownedFiles: 3, changedLines: 450 })).toEqual([]);
    expect(unitSizeWarnings(budget, { ownedFiles: 4, changedLines: 451 })).toEqual([
      '4 owned files, over the budget of 3 (installation); cut the unit smaller, or keep it and say why',
      '451 changed lines, over the budget of 450 (default); cut the unit smaller, or keep it and say why',
    ]);
  });
});
