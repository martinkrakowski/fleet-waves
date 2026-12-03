// Package-root export test for lane L1: the session event port and its
// opencode adapter must be reachable from '@fleet/work-execution' itself.

import { describe, expect, it } from 'vitest';

import {
  OpencodeSessionEventAdapter,
  type LaneSessionEventPort,
} from '@fleet/work-execution';

describe('lane session event exports', () => {
  it('exports the adapter and the port type from the package root', () => {
    const adapter: LaneSessionEventPort = new OpencodeSessionEventAdapter({
      routeForAttempt: () => ({ ok: false, reason: 'not wired in this test' }),
    });
    expect(adapter).toBeInstanceOf(OpencodeSessionEventAdapter);
    expect(typeof adapter.readEvents).toBe('function');
  });
});
