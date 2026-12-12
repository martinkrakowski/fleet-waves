import { describe, expect, it } from 'vitest';

import type { MergePolicyRepository, MergePolicySource } from '../../../application/ports/out/MergePolicyPort.out-port.js';
import { MergePolicyAdapter } from '../MergePolicyAdapter.adapter.js';

function repository(overrides: Record<string, unknown> = {}): MergePolicyRepository {
  return {
    owner: 'acme',
    repo: 'widgets',
    repositoryKey: 'acme/widgets',
    projectId: 'project-a',
    shadow: true,
    unattended: false,
    requiredContexts: ['gate', 'premerge'],
    updateBranch: false,
    macosProcedure: null,
    maxAttempts: 9,
    checksGraceMinutes: 30,
    veto: { mode: 'off', holdConfidence: 0.8 },
    ...overrides,
  } as MergePolicyRepository;
}

function source(repo: MergePolicyRepository): MergePolicySource {
  return {
    outcome: 'resolved',
    policyRevision: 'abcdef012345',
    repositories: [repo],
    daemon: { intervalSeconds: 60, budgetSeconds: 45, settleSeconds: 20, chainRefresh: 'shadow' },
  } as MergePolicySource;
}

async function read(repo: MergePolicyRepository) {
  return new MergePolicyAdapter({ readInstallation: async () => source(repo) }).readMergePolicy();
}

describe('MergePolicyAdapter landAdoption', () => {
  it('accepts each mode and carries it', async () => {
    for (const mode of ['off', 'shadow', 'live']) {
      const answer = await read(repository({ landAdoption: mode }));
      expect(answer.outcome).toBe('known');
      if (answer.outcome === 'known') {
        expect(answer.repositories[0].landAdoption).toBe(mode);
      }
    }
  });

  it('a source without the key answers with no landAdoption property', async () => {
    const answer = await read(repository());
    expect(answer.outcome).toBe('known');
    if (answer.outcome === 'known') {
      expect(Object.hasOwn(answer.repositories[0], 'landAdoption')).toBe(false);
    }
  });

  it('pins all four key-set combinations, each still refusing an extra unknown key', async () => {
    const combos: Record<string, unknown>[] = [
      {},
      { premergePosterLogin: 'fleet-bot' },
      { landAdoption: 'shadow' },
      { premergePosterLogin: 'fleet-bot', landAdoption: 'live' },
    ];
    for (const extra of combos) {
      const ok = await read(repository(extra));
      expect(ok.outcome, JSON.stringify(extra)).toBe('known');
      const refused = await read(repository({ ...extra, surprise: 1 }));
      expect(refused.outcome, JSON.stringify(extra)).toBe('unknown');
    }
  });

  it('an invalid value or a getter is refused, never read as off', async () => {
    for (const value of ['on', 'LIVE', '', 1, true, null, [], {}]) {
      const answer = await read(repository({ landAdoption: value }));
      expect(answer.outcome, String(value)).toBe('unknown');
    }
    const getter = repository();
    Object.defineProperty(getter, 'landAdoption', {
      enumerable: true,
      get: () => {
        throw new Error('getter ran');
      },
    });
    expect((await read(getter)).outcome).toBe('unknown');
  });

  it('reads the source on every call', async () => {
    let mode = 'shadow';
    const adapter = new MergePolicyAdapter({
      readInstallation: async () => source(repository({ landAdoption: mode })),
    });
    const first = await adapter.readMergePolicy();
    mode = 'live';
    const second = await adapter.readMergePolicy();
    if (first.outcome === 'known' && second.outcome === 'known') {
      expect([first.repositories[0].landAdoption, second.repositories[0].landAdoption]).toEqual(['shadow', 'live']);
    } else {
      throw new Error('expected known');
    }
  });
});
