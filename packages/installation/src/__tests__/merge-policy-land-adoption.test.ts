import { describe, expect, it } from 'vitest';

import { deriveInstallationModel } from '../model.js';
import { parseInstallation } from '../parse.js';
import { mergePolicyRevision, resolveMergePolicy } from '../policy.js';
import type { PolicySection, ResolvedMergeDaemonPolicy } from '../types.js';

const validV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [
    { id: 'implementer', tool: 'opencode', model: 'example-provider/example-model', roles: ['implementer'], costClass: 'plan-quota' },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

function parsePolicy(entry: unknown): ReturnType<typeof parseInstallation> {
  return parseInstallation({
    ...validV2,
    policy: { ...validV2.policy, merge: { repos: { 'owner/repo': entry } } },
  });
}

function section(entry: unknown): PolicySection {
  return { merge: { repos: { 'owner/repo': entry } } } as unknown as PolicySection;
}

const daemon: ResolvedMergeDaemonPolicy = {
  intervalSeconds: 60,
  budgetSeconds: 45,
  settleSeconds: 20,
  chainRefresh: 'shadow',
  stallAfterMinutes: 30,
  autoResumeMax: 2,
};

function revisionFor(entry: unknown): string {
  const read = resolveMergePolicy(section(entry));
  if (read.outcome !== 'resolved') {
    throw new Error(`expected resolved, got ${read.reason}`);
  }
  return mergePolicyRevision({ repositories: read.repositories, daemon });
}

describe('policy.merge.repos landAdoption', () => {
  it('an absent key leaves the resolved entry without the property', () => {
    const read = resolveMergePolicy(section({ projectId: 'p' }));
    if (read.outcome !== 'resolved') {
      throw new Error('expected resolved');
    }
    expect(Object.hasOwn(read.repositories[0], 'landAdoption')).toBe(false);
  });

  it('off, shadow and live parse, round-trip through the model and resolve verbatim', () => {
    for (const mode of ['off', 'shadow', 'live']) {
      const parsed = parsePolicy({ projectId: 'p', landAdoption: mode });
      if (!parsed.ok) {
        throw new Error(parsed.errors.join('; '));
      }
      const { model } = deriveInstallationModel(parsed.installation);
      expect(model.policy?.merge?.repos?.['owner/repo']).toEqual({ projectId: 'p', landAdoption: mode });
      const read = resolveMergePolicy(section({ projectId: 'p', landAdoption: mode }));
      if (read.outcome !== 'resolved') {
        throw new Error('expected resolved');
      }
      expect(read.repositories[0].landAdoption).toBe(mode);
    }
  });

  it('the policy revision is identical for absent, off, shadow and live', () => {
    const absent = revisionFor({ projectId: 'p' });
    for (const mode of ['off', 'shadow', 'live']) {
      expect(revisionFor({ projectId: 'p', landAdoption: mode })).toBe(absent);
    }
  });

  it('refuses an invalid value on parse naming the field and never echoing the value', () => {
    const hostile = 'x'.repeat(10_000);
    for (const value of [1, true, null, [], {}, '', 'on', 'LIVE', 'live ', hostile]) {
      const parsed = parsePolicy({ projectId: 'p', landAdoption: value });
      expect(parsed.ok, JSON.stringify(value)?.slice(0, 20)).toBe(false);
      if (!parsed.ok) {
        const joined = parsed.errors.join('\n');
        expect(joined).toContain('landAdoption');
        expect(joined.includes(hostile)).toBe(false);
        if (value === 'on' || value === 'LIVE') {
          expect(joined.includes(`"${value}"`)).toBe(false);
        }
      }
    }
  });

  it('resolve answers policy-merge-invalid for an invalid value, never off', () => {
    for (const value of [1, null, 'on', '', 'OFF', undefined]) {
      expect(resolveMergePolicy(section({ projectId: 'p', landAdoption: value }))).toEqual({
        outcome: 'invalid',
        reason: 'policy-merge-invalid',
      });
    }
  });

  it('never runs a getter and still refuses an unknown sibling key', () => {
    const entry: Record<string, unknown> = { projectId: 'p' };
    Object.defineProperty(entry, 'landAdoption', {
      enumerable: true,
      get: () => {
        throw new Error('getter ran');
      },
    });
    expect(resolveMergePolicy(section(entry)).outcome).toBe('invalid');
    expect(parsePolicy({ projectId: 'p', landAdoption: 'live', surprise: 1 }).ok).toBe(false);
  });
});
