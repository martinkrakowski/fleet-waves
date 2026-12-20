import { describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

import { escalationWiringOf, raiseRolesWithoutSeat } from '../conductor-wiring.js';

const raise = async (off: readonly string[]) => {
  const bodies: unknown[] = [];
  await raiseRolesWithoutSeat({
    turnedOffSeats: (role) => ({ chain: ['seat-a'], off: role === 'reviewer' ? [...off] : [] }),
    recordAttentionItem: async (body) => bodies.push(body),
    attentionProjectId: async () => 'project-example',
    nowIso: '2026-12-01T00:00:00Z',
  });
  return bodies;
};

describe('raiseRolesWithoutSeat', () => {
  it('raises one item for a role with no active seat, and none otherwise', async () => {
    expect(await raise([])).toEqual([]);
    expect(await raise(['seat-a'])).toEqual([
      expect.objectContaining({
        projectId: 'project-example',
        kind: 'seat-role-inactive',
        subject: { kind: 'project', ref: 'project-example' },
        workOrderId: null,
      }),
    ]);
  });
});

describe('escalationWiringOf with a turned-off seat', () => {
  const installation = (seat: object, step: object) =>
    ({
      policy: { conductor: { escalationSeat: 'e' } },
      seats: [{ id: 'e', model: 'model-example', ...seat }],
      chains: { fix: [{ seatId: 'e', ...step }] },
    }) as unknown as FleetInstallation;

  it('skips it, whether the seat or its fix step is off', () => {
    expect(escalationWiringOf(installation({}, {}))).toEqual({ escalationSeat: 'e' });
    expect(escalationWiringOf(installation({ state: 'inactive' }, {}))).toEqual({});
    expect(escalationWiringOf(installation({}, { state: 'inactive' }))).toEqual({});
  });
});
