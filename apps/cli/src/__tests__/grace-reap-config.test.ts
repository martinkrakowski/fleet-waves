import { describe, expect, it } from 'vitest';

import { resolveGraceReapConfig } from '../composition/conductor.js';

describe('resolveGraceReapConfig', () => {
  it('takes the default only when the variable is truly unset', () => {
    expect(resolveGraceReapConfig({})).toEqual({});
    expect(resolveGraceReapConfig({ FLEET_GC_GRACE_HOURS: '48' })).toEqual({ graceMs: 48 * 3_600_000 });
  });

  it('disables the rule for a set but empty, blank, non-numeric or out-of-range grace', () => {
    for (const value of ['', '   ', 'abc', '0', '-1', '99999']) {
      expect(resolveGraceReapConfig({ FLEET_GC_GRACE_HOURS: value }), JSON.stringify(value)).toBeUndefined();
    }
  });

  it('disables the rule for a set but empty or relative bundle directory', () => {
    for (const value of ['', ' ', 'relative/dir']) {
      expect(resolveGraceReapConfig({ FLEET_GC_BUNDLE_DIR: value }), JSON.stringify(value)).toBeUndefined();
    }
    expect(resolveGraceReapConfig({ FLEET_GC_BUNDLE_DIR: '/pool/bundles' })).toEqual({ bundleDir: '/pool/bundles' });
  });
});
