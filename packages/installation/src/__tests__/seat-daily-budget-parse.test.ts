import { describe, expect, it } from 'vitest';

import { deriveInstallationModel } from '../model.js';
import { parseInstallation } from '../parse.js';
import type { FleetInstallationV2 } from '../types.js';

const installationWith = (seat: object, step: object = {}): unknown => ({
  schemaVersion: 2,
  forge: { mode: 'none' },
  tools: ['opencode'],
  hosts: {
    lane: {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: { kind: 'opencode', port: 46000 },
    },
  },
  seats: [{ id: 'lane', tool: 'opencode', model: 'example/model', roles: ['implementer'], costClass: 'paid', ...seat }],
  chains: { implementer: [{ seatId: 'lane', ...step }] },
});

const errorsOf = (input: unknown): readonly string[] => {
  const parsed = parseInstallation(input);
  return parsed.ok ? [] : parsed.errors;
};

const derivedSeat = (input: unknown): unknown => {
  const parsed = parseInstallation(input);
  expect(parsed.ok ? [] : parsed.errors).toEqual([]);
  return parsed.ok ? deriveInstallationModel(parsed.installation as FleetInstallationV2).model.seats?.[0] : undefined;
};

const RULE = 'seats[0].dailyRequestBudget: must be an integer 1..1000000';

describe('seat dailyRequestBudget', () => {
  it("carries a seat's daily request budget into the derived model", () => {
    for (const budget of [1, 1_000_000]) {
      expect(derivedSeat(installationWith({ dailyRequestBudget: budget }))).toMatchObject({ dailyRequestBudget: budget });
    }
    expect(errorsOf(installationWith({ dailyRequestBudget: 1_000_001 }))).toEqual([RULE]);
  });

  it('leaves a seat without a budget as it was', () => {
    expect(derivedSeat(installationWith({}))).toStrictEqual({
      id: 'lane',
      tool: 'opencode',
      model: 'example/model',
      roles: ['implementer'],
      costClass: 'paid',
    });
    expect(errorsOf(installationWith({ dailyRequestBudgets: 5 }))).toEqual(['seats[0]: unknown key']);
  });

  it('refuses a daily request budget that is not a whole number in range', () => {
    for (const value of [null, '500', true, 1.5, 0, -1, 1_000_001, Number.NaN, [500], { 0: 500, length: 1 }]) {
      expect(errorsOf(installationWith({ dailyRequestBudget: value }))).toEqual([RULE]);
    }
    expect(errorsOf(installationWith({ dailyRequestBudget: 500 }))).toEqual([]);
  });

  it('refuses the budget on a chain step', () => {
    expect(errorsOf(installationWith({}, { dailyRequestBudget: 500 }))).toEqual([
      'chains.implementer[0]: unknown key',
    ]);
    expect(errorsOf(installationWith({ dailyRequestBudget: 500 }))).toEqual([]);
  });
});
