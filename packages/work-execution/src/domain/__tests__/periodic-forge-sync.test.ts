import { describe, expect, it } from 'vitest';

import {
  DEFAULT_FORGE_SYNC_MINUTES,
  MAX_FORGE_SYNC_MINUTES,
  decidePeriodicForgeSync,
} from '../periodic-forge-sync.js';
import type {
  PeriodicForgeSyncHaltState,
  PeriodicForgeSyncInput,
} from '../periodic-forge-sync.js';

const NOW = '2026-12-30T10:00:00.000Z';
const FIVE_MINUTES_AGO = '2026-12-30T09:55:00.000Z';
const EXACTLY_ONE_INTERVAL_AGO = '2026-12-30T09:50:00.000Z';
const ONE_HOUR_AHEAD = '2026-12-30T11:00:00.000Z';

function input(overrides: Partial<PeriodicForgeSyncInput> = {}): PeriodicForgeSyncInput {
  return {
    haltState: 'clear',
    nowIso: NOW,
    lastRunAtIso: null,
    intervalMinutes: DEFAULT_FORGE_SYNC_MINUTES,
    ...overrides,
  };
}

describe('decidePeriodicForgeSync', () => {
  it('runs when clear and due, and skips when halted, halt-unknown, not-due, or invalid', () => {
    expect(decidePeriodicForgeSync(input())).toEqual({ action: 'run' });
    expect(decidePeriodicForgeSync(input({ haltState: 'halted' }))).toEqual({
      action: 'skip',
      reason: 'halted',
    });
    expect(decidePeriodicForgeSync(input({ haltState: 'unknown' }))).toEqual({
      action: 'skip',
      reason: 'halt-unknown',
    });
    expect(decidePeriodicForgeSync(input({ lastRunAtIso: FIVE_MINUTES_AGO }))).toEqual({
      action: 'skip',
      reason: 'not-due',
    });
    expect(decidePeriodicForgeSync(input({ nowIso: '2026-12-30 10:00:00' }))).toEqual({
      action: 'skip',
      reason: 'invalid-schedule',
    });
  });

  it('skips a halt state it cannot read', () => {
    const unreadable = 'paused' as unknown as PeriodicForgeSyncHaltState;
    expect(decidePeriodicForgeSync(input({ haltState: unreadable }))).toEqual({
      action: 'skip',
      reason: 'halt-unknown',
    });
  });

  it('runs once the interval has passed since the last run', () => {
    expect(decidePeriodicForgeSync(input({ lastRunAtIso: EXACTLY_ONE_INTERVAL_AGO }))).toEqual({
      action: 'run',
    });
  });

  it('runs when the last run is in the future', () => {
    expect(decidePeriodicForgeSync(input({ lastRunAtIso: ONE_HOUR_AHEAD }))).toEqual({
      action: 'run',
    });
  });

  it('skips an interval outside the accepted range', () => {
    expect(decidePeriodicForgeSync(input({ intervalMinutes: 0 }))).toEqual({
      action: 'skip',
      reason: 'invalid-schedule',
    });
    expect(decidePeriodicForgeSync(input({ intervalMinutes: MAX_FORGE_SYNC_MINUTES + 1 }))).toEqual({
      action: 'skip',
      reason: 'invalid-schedule',
    });
    expect(decidePeriodicForgeSync(input({ intervalMinutes: 1.5 }))).toEqual({
      action: 'skip',
      reason: 'invalid-schedule',
    });
    expect(decidePeriodicForgeSync(input({ intervalMinutes: MAX_FORGE_SYNC_MINUTES }))).toEqual({
      action: 'run',
    });
  });

  it('skips a last run time it cannot read', () => {
    expect(decidePeriodicForgeSync(input({ lastRunAtIso: 'yesterday' }))).toEqual({
      action: 'skip',
      reason: 'invalid-schedule',
    });
  });

  it('never throws on an input it cannot read', () => {
    expect(decidePeriodicForgeSync({} as PeriodicForgeSyncInput)).toEqual({
      action: 'skip',
      reason: 'halt-unknown',
    });
  });
});
