import { describe, expect, it } from 'vitest';

import { MergePolicyAdapter } from '@fleet/work-execution';
import type { MergePolicySource } from '@fleet/work-execution';
import { toDaemonRepositoryRefs } from '../composition/daemon.js';

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    owner: 'fleet',
    repo: 'v2',
    repositoryKey: 'fleet/v2',
    projectId: 'proj-1',
    shadow: true,
    unattended: true,
    requiredContexts: ['gate', 'premerge'],
    updateBranch: false,
    macosProcedure: null,
    maxAttempts: 2,
    checksGraceMinutes: 10,
    veto: { mode: 'off', holdConfidence: 0.5 },
    ...overrides,
  };
}

async function refPolicy(overrides: Record<string, unknown>): Promise<Record<string, unknown>> {
  const source = {
    outcome: 'resolved',
    policyRevision: '0123456789ab',
    repositories: [record(overrides)],
    daemon: { intervalSeconds: 60, budgetSeconds: 30, settleSeconds: 5, chainRefresh: 'shadow' },
  } as unknown as MergePolicySource;
  const answer = await new MergePolicyAdapter({ readInstallation: async () => source }).readMergePolicy();
  if (answer.outcome !== 'known') {
    throw new Error('expected known');
  }
  return toDaemonRepositoryRefs(answer)[0].policy as unknown as Record<string, unknown>;
}

describe('toDaemonRepositoryRefs landAdoption', () => {
  it('absent and off leave the policy object without the property and equal to each other', async () => {
    const absent = await refPolicy({});
    const off = await refPolicy({ landAdoption: 'off' });
    expect('landAdoption' in absent).toBe(false);
    expect('landAdoption' in off).toBe(false);
    expect(off).toEqual(absent);
  });

  it('shadow and live are forwarded', async () => {
    expect((await refPolicy({ landAdoption: 'shadow' })).landAdoption).toBe('shadow');
    expect((await refPolicy({ landAdoption: 'live' })).landAdoption).toBe('live');
  });
});
