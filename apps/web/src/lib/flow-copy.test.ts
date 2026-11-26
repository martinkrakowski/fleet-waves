import { describe, expect, it } from 'vitest';
import { loadForbiddenNames } from '../../eslint-rules/no-working-name.js';
import { ONBOARDING_FLOW_STEPS } from './flow-copy.js';

// Assembled from parts so this file under src never contains the fake name
// literally; the scan test in eslint-rules reads every src file verbatim.
const FAKE = ['zz', 'forbidden', 'zz'].join('');

describe('ONBOARDING_FLOW_STEPS', () => {
  it('exports exactly the five neutral onboarding step labels in flow order', () => {
    expect(Object.values(ONBOARDING_FLOW_STEPS)).toEqual([
      'connect source',
      'pick repositories',
      'review procedures',
      'confirm',
      'dry run',
    ]);
  });

  it('is frozen so no caller can rewrite the labels at runtime', () => {
    expect(Object.isFrozen(ONBOARDING_FLOW_STEPS)).toBe(true);
  });

  it('no onboarding flow label contains a forbidden word', () => {
    const configured = loadForbiddenNames();
    for (const label of Object.values(ONBOARDING_FLOW_STEPS)) {
      const haystack = label.toLowerCase();
      for (const name of [...configured, FAKE]) {
        if (name !== '') expect(haystack.includes(name)).toBe(false);
      }
    }
  });
});
