import { describe, expect, it } from 'vitest';

import {
  evaluateMergeIdentity,
  type MergeIdentityInput,
} from '../merge-rule-identity.js';

const AGREEING: Omit<MergeIdentityInput, 'entryTier'> = {
  entryBase: 'main',
  labels: ['ready', 'tier:2'],
  draft: false,
  fromFork: false,
  baseBranch: 'main',
};

function agreeingFor(tier: 0 | 1 | 2): MergeIdentityInput {
  return { ...AGREEING, entryTier: tier, labels: ['ready', `tier:${tier}`] };
}

describe('evaluateMergeIdentity', () => {
  it('passes when one tier label, the base and the origin agree with the entry', () => {
    for (const tier of [0, 1, 2] as const) {
      expect(evaluateMergeIdentity(agreeingFor(tier))).toEqual({ outcome: 'pass' });
    }
  });

  it('names every reason that holds in a fixed order', () => {
    expect(evaluateMergeIdentity({
      ...agreeingFor(2),
      labels: ['tier:1'],
      draft: true,
      fromFork: true,
      baseBranch: 'main2',
    })).toEqual({
      outcome: 'refuse',
      reasons: ['from-fork', 'draft', 'tier-mismatch', 'base-changed'],
    });
    expect(evaluateMergeIdentity({ ...agreeingFor(2), baseBranch: 'Main' })).toEqual({
      outcome: 'refuse',
      reasons: ['base-changed'],
    });
    expect(evaluateMergeIdentity({ ...agreeingFor(2), draft: true })).toEqual({
      outcome: 'refuse',
      reasons: ['draft'],
    });
    expect(evaluateMergeIdentity({ ...agreeingFor(2), fromFork: true })).toEqual({
      outcome: 'refuse',
      reasons: ['from-fork'],
    });
  });

  it('treats two tier labels as ambiguous, also when one is right or repeated', () => {
    expect(evaluateMergeIdentity({
      ...agreeingFor(2),
      labels: ['tier:2', 'tier:1'],
    })).toEqual({ outcome: 'refuse', reasons: ['tier-ambiguous'] });
    expect(evaluateMergeIdentity({
      ...agreeingFor(2),
      labels: ['tier:2', 'tier:2'],
    })).toEqual({ outcome: 'refuse', reasons: ['tier-ambiguous'] });
    expect(evaluateMergeIdentity({
      ...agreeingFor(2),
      labels: ['tier:2', 'Tier:1'],
    })).toEqual({ outcome: 'refuse', reasons: ['tier-ambiguous'] });
  });

  it('refuses a tier label that is not exactly the tier of the entry', () => {
    for (const label of ['tier:1', 'tier:22', 'tier:', 'tier:k', 'tier: 2', 'Tier:2']) {
      expect(evaluateMergeIdentity({ ...agreeingFor(2), labels: [label] })).toEqual({
        outcome: 'refuse',
        reasons: ['tier-mismatch'],
      });
    }
  });

  it('is undecided while any fact is unknown', () => {
    const unknownCases: readonly MergeIdentityInput[] = [
      { ...agreeingFor(2), labels: null },
      { ...agreeingFor(2), draft: null },
      { ...agreeingFor(2), fromFork: null },
      { ...agreeingFor(2), baseBranch: null },
      { ...agreeingFor(2), entryBase: 'release', labels: null },
      { ...agreeingFor(2), entryBase: 'release', draft: null },
      { ...agreeingFor(2), entryBase: 'release', fromFork: null },
      { ...agreeingFor(2), entryBase: 'release', baseBranch: null },
    ];
    for (const input of unknownCases) {
      expect(evaluateMergeIdentity(input)).toEqual({ outcome: 'undecided' });
    }
  });

  it('refuses a pull request without a tier label', () => {
    for (const labels of [[], ['x-tier:2']]) {
      expect(evaluateMergeIdentity({ ...agreeingFor(2), labels })).toEqual({
        outcome: 'refuse',
        reasons: ['tier-unlabelled'],
      });
    }
  });
});
