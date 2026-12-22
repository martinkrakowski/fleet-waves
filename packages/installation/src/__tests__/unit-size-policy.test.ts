import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';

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
