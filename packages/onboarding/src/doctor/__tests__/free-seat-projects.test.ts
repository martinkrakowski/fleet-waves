import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel } from '@fleet/installation';

import { freeSeatProjectLines } from '../free-seat-projects.js';

function model(chains: FleetInstallationModel['chains']): FleetInstallationModel {
  return {
    schemaVersion: 2,
    hosts: [],
    seats: [
      { id: 'free-a', tool: 'opencode', model: 'm/free-a', roles: ['implementer'], costClass: 'free' },
      { id: 'free-b', tool: 'opencode', model: 'm/free-b', roles: ['implementer'], costClass: 'free' },
      { id: 'paid-a', tool: 'opencode', model: 'm/paid-a', roles: ['implementer'], costClass: 'paid' },
      { id: 'v1-seat', tool: 'opencode', model: 'm/v1', roles: ['implementer'] },
    ],
    chains,
  } as unknown as FleetInstallationModel;
}

const step = (seatId: string) => ({ seatId });

describe('freeSeatProjectLines (CB17)', () => {
  it('fails a project that bars free seats when the implementer chain holds only free seats', () => {
    const lines = freeSeatProjectLines(model({ implementer: [step('free-a'), step('free-b')] }), [
      { projectId: 'private-one', status: 'active' },
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ scope: 'seat', subject: 'private-one', check: 'free-seat-eligibility', status: 'FAIL' });
    expect(lines[0]?.detail).toContain('warning');
  });

  it('fails when only the fix chain is all free, and when the fix chain is absent it follows the implementer chain', () => {
    const fixOnly = freeSeatProjectLines(
      model({ implementer: [step('free-a'), step('paid-a')], fix: [step('free-b')] }),
      [{ projectId: 'private-one', status: 'active', allowFreeSeats: false }],
    );
    expect(fixOnly[0]?.status).toBe('FAIL');
    const followed = freeSeatProjectLines(model({ implementer: [step('free-a')] }), [
      { projectId: 'private-one', status: 'active' },
    ]);
    expect(followed[0]?.status).toBe('FAIL');
  });

  it('passes a project that bars free seats when a non-free seat is in every chain; a seat with no cost class is not free', () => {
    const mixed = freeSeatProjectLines(model({ implementer: [step('free-a'), step('paid-a')] }), [
      { projectId: 'private-one', status: 'active' },
    ]);
    expect(mixed[0]?.status).toBe('PASS');
    const v1 = freeSeatProjectLines(model({ implementer: [step('v1-seat')] }), [
      { projectId: 'private-one', status: 'active' },
    ]);
    expect(v1[0]?.status).toBe('PASS');
  });

  it('says nothing about a project that allows free seats or is retired', () => {
    expect(
      freeSeatProjectLines(model({ implementer: [step('free-a')] }), [
        { projectId: 'public-one', status: 'active', allowFreeSeats: true },
        { projectId: 'old-one', status: 'retired' },
      ]),
    ).toEqual([]);
  });

  it('says nothing for an installation with no chains', () => {
    expect(freeSeatProjectLines(model(undefined), [{ projectId: 'private-one', status: 'active' }])[0]?.status).toBe('PASS');
  });
});
