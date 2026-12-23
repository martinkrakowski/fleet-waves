import { describe, expect, it } from 'vitest';

import { deriveInstallationModel } from '../model.js';
import { parseInstallation } from '../parse.js';
import type { FleetInstallationV2 } from '../types.js';

const withUnitSize = (unitSize: unknown): unknown => ({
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
  policy: { unitSize },
});

describe('policy.unitSize', () => {
  it('keeps exactly the written fields', () => {
    const written = { tier1: { maxChangedLines: 450 }, tier2: { maxOwnedFiles: 3, maxChangedLines: 300 } };
    const parsed = parseInstallation(withUnitSize(written));
    expect(parsed.ok ? parsed.installation.policy : parsed.errors).toEqual({ unitSize: written });
  });

  it.each([
    [1, 'policy.unitSize: must be an object'],
    [{ tier1: 4 }, 'policy.unitSize.tier1: must be an object'],
    [{ tier2: { maxOwnedFiles: 0 } }, 'policy.unitSize.tier2.maxOwnedFiles: must be an integer 1..15'],
    [{ tier2: { maxOwnedFiles: 16 } }, 'policy.unitSize.tier2.maxOwnedFiles: must be an integer 1..15'],
    [{ tier2: { maxChangedLines: 49 } }, 'policy.unitSize.tier2.maxChangedLines: must be an integer 50..5000'],
    [{ tier2: { maxChangedLines: 5001 } }, 'policy.unitSize.tier2.maxChangedLines: must be an integer 50..5000'],
  ])('refuses %j', (unitSize, message) => {
    const parsed = parseInstallation(withUnitSize(unitSize));
    expect(parsed.ok ? [] : parsed.errors).toEqual([message]);
  });

  it('refuses an unknown tier or field', () => {
    expect(parseInstallation(withUnitSize({ tier3: {} })).ok).toBe(false);
    expect(parseInstallation(withUnitSize({ tier1: { files: 3 } })).ok).toBe(false);
  });
});

describe('seat contextTokens', () => {
  const withSeat = (contextTokens: unknown): unknown => ({
    ...(withUnitSize({}) as object),
    seats: [{ id: 'lane', tool: 'opencode', model: 'example/model', roles: ['implementer'], costClass: 'paid', contextTokens }],
  });

  it('reaches the derived seat', () => {
    const parsed = parseInstallation(withSeat(200_000));
    expect(parsed.ok ? [] : parsed.errors).toEqual([]);
    const derived = parsed.ok ? deriveInstallationModel(parsed.installation as FleetInstallationV2) : undefined;
    expect(JSON.stringify(derived)).toContain('"contextTokens":200000');
  });

  it.each([0, 999, 1.5, '200000'])('refuses %j', (value) => {
    const parsed = parseInstallation(withSeat(value));
    expect(parsed.ok ? [] : parsed.errors).toEqual(['seats[0].contextTokens: must be an integer 1000..10000000']);
  });
});
