import { expect, it } from 'vitest';

import { signOffPassesOldQualityFindings } from '../old-quality-findings.js';

const HEAD = 'a'.repeat(40);
const OLD_ONLY = {
  headSha: HEAD, failureClass: 'quality-only', qualityOnChangedLines: 'none', qualityCheckRequired: false, mustPassPassed: true,
};

it('passes only with the setting exactly true', () => {
  expect(signOffPassesOldQualityFindings(true, OLD_ONLY, HEAD)).toBe(true);
  for (const setting of [false, undefined, null, 'true', 1]) {
    expect(signOffPassesOldQualityFindings(setting, OLD_ONLY, HEAD), String(setting)).toBe(false);
  }
});

it.each([
  ['headSha', 'b'.repeat(40)],
  ['failureClass', 'pending'],
  ['qualityOnChangedLines', 'unknown'],
  ['qualityCheckRequired', 'unknown'],
  ['mustPassPassed', false],
] as const)('refuses another or a missing %s', (field, other) => {
  expect(signOffPassesOldQualityFindings(true, { ...OLD_ONLY, [field]: other }, HEAD)).toBe(false);
  expect(signOffPassesOldQualityFindings(true, { ...OLD_ONLY, [field]: undefined }, HEAD)).toBe(false);
});
