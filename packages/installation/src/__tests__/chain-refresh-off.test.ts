import { describe, expect, it } from 'vitest';

import { resolveMergePolicy } from '../policy.js';
import type { PolicySection } from '../types.js';

function resolveWith(daemon: Record<string, unknown>) {
  const read = resolveMergePolicy({ daemon } as PolicySection);
  if (read.outcome !== 'resolved') {
    throw new Error(`expected resolved, got ${read.reason}`);
  }
  return read;
}

describe('policy.daemon.chainRefresh off', () => {
  it('resolves a written off to off', () => {
    expect(resolveWith({ chainRefresh: 'off' }).daemon.chainRefresh).toBe('off');
  });

  it('resolves live, OFF and unknown values to invalid', () => {
    for (const value of ['live', 'OFF', 'Off', ' off', 'sometimes', '', 1, null]) {
      expect([value, resolveWith({ chainRefresh: value }).daemon.chainRefresh]).toEqual([value, 'invalid']);
    }
    expect(resolveWith({}).daemon.chainRefresh).toBe('shadow');
  });

  it('does not change the policy revision', () => {
    const off = resolveWith({ chainRefresh: 'off' });
    expect(off.daemon.chainRefresh).toBe('off');
    expect(off.policyRevision).toBe(resolveWith({}).policyRevision);
  });
});
