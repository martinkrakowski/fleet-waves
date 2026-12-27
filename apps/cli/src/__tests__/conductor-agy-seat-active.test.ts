// The periodic preflight leaves the agy host alone while no implementer or fix chain has an agy seat turned on.
import { describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

import { agyLaneSeatActive } from '../conductor-wiring.js';

const NOW = '2026-12-26T10:00:00.000Z';

function installation(chains: object, seat: object = {}): FleetInstallation {
  return {
    seats: [{ id: 'agy', tool: 'agy', ...seat }, { id: 'oc', tool: 'opencode' }],
    chains,
  } as unknown as FleetInstallation;
}

describe('agyLaneSeatActive', () => {
  it('is true for a turned-on agy step of the implementer or fix chain', () => {
    expect(agyLaneSeatActive(installation({ implementer: [{ seatId: 'agy' }] }), NOW)).toBe(true);
    expect(agyLaneSeatActive(installation({ implementer: [{ seatId: 'oc' }], fix: [{ seatId: 'agy' }] }), NOW)).toBe(true);
  });

  it('is false when the step or the seat is inactive, or only a reviewer is an agy seat', () => {
    const on = [{ seatId: 'oc' }, { seatId: 'agy' }];
    expect(agyLaneSeatActive(installation({ implementer: [{ seatId: 'agy', state: 'inactive' }] }), NOW)).toBe(false);
    expect(agyLaneSeatActive(installation({ implementer: on }, { state: 'inactive' }), NOW)).toBe(false);
    expect(agyLaneSeatActive(installation({ implementer: [{ seatId: 'oc' }], reviewer: [{ seatId: 'agy' }] }), NOW)).toBe(false);
  });

  it('is true when no chain says, or the pause has ended', () => {
    expect(agyLaneSeatActive(undefined, NOW)).toBe(true);
    expect(agyLaneSeatActive(installation({}), NOW)).toBe(true);
    const ended = { seatId: 'agy', state: 'inactive', until: '2026-12-25T00:00:00.000Z' };
    expect(agyLaneSeatActive(installation({ implementer: [ended] }), NOW)).toBe(true);
  });
});
