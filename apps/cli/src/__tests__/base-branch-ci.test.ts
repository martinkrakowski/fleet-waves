import { describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import type { ReadBaseBranchCiStateRequest, ReadBaseBranchCiStateResult } from '@fleet/work-execution';

import { BASE_BRANCH_CI_TIMEOUT_MS, baseBranchCiQuestion } from '../base-branch-ci.js';

type Installation = Pick<FleetInstallation, 'forge' | 'policy'>;
const HEAD = 'a'.repeat(40);

function installation(overrides: { readonly hold?: boolean; readonly contexts?: readonly string[]; readonly repo?: string } = {}): Installation {
  const repo = overrides.repo ?? 'widgets';
  return {
    forge: { mode: 'github', owner: 'acme', repo },
    policy: {
      dispatch: { holdOnRedBase: overrides.hold ?? true },
      merge: { repos: { [`acme/${repo}`]: { requiredContexts: overrides.contexts ?? ['gate'] } } },
    },
  } as unknown as Installation;
}

function forge(answer: ReadBaseBranchCiStateResult) {
  const calls: ReadBaseBranchCiStateRequest[] = [];
  return {
    calls,
    readBaseBranchCiState: async (request: ReadBaseBranchCiStateRequest) => {
      calls.push(request);
      return answer;
    },
  };
}

const red: ReadBaseBranchCiStateResult = { outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'red' };

describe('baseBranchCiQuestion', () => {
  it('asks the forge for the written required contexts of the base branch', async () => {
    const read = forge(red);
    const ask = baseBranchCiQuestion(installation(), read)!;
    expect(await ask({ repository: 'https://github.com/Acme/widgets.git', baseBranch: 'main' })).toBe('red');
    expect(read.calls).toEqual([
      { baseBranch: 'main', requiredChecks: ['gate'], repository: { owner: 'acme', repo: 'widgets' }, timeoutMs: BASE_BRANCH_CI_TIMEOUT_MS },
    ]);
  });

  it.each([
    ['the policy is off', installation({ hold: false })],
    ['the policy is absent', { ...installation(), policy: { merge: installation().policy!.merge } } as Installation],
    ['no required contexts are written', { ...installation(), policy: { dispatch: { holdOnRedBase: true } } } as Installation],
    ['there is no GitHub forge', { ...installation(), forge: { mode: 'none' } } as unknown as Installation],
    ['there is no installation', undefined],
  ])('is not built when %s', (_label, value) => {
    expect(baseBranchCiQuestion(value, forge(red))).toBeUndefined();
  });

  it.each(['acme/other', 'https://example.com/acme/widgets.git'])('answers unknown for the repository %s without a read', async (repository) => {
    const read = forge(red);
    expect(await baseBranchCiQuestion(installation(), read)!({ repository, baseBranch: 'main' })).toBe('unknown');
    expect(read.calls).toEqual([]);
  });

  it('answers unknown when the forge cannot say', async () => {
    const ask = baseBranchCiQuestion(installation(), forge({ outcome: 'unavailable', reason: 'ci-failed' }))!;
    expect(await ask({ repository: 'acme/widgets', baseBranch: 'main' })).toBe('unknown');
  });

  it.each([
    ['another case', { 'Acme/Widgets': { requiredContexts: ['gate'] } }, 'red'],
    ['two other spellings', { 'Acme/Widgets': { requiredContexts: ['gate'] }, 'ACME/widgets': { requiredContexts: ['other'] } }, undefined],
    ['another repository only', { 'acme/other': { requiredContexts: ['gate'] } }, undefined],
  ])('reads the required contexts written under %s', async (_label, repos, expected) => {
    const value = { ...installation(), policy: { dispatch: { holdOnRedBase: true }, merge: { repos } } } as unknown as Installation;
    expect(await baseBranchCiQuestion(value, forge(red))?.({ repository: 'acme/widgets', baseBranch: 'main' })).toBe(expected);
  });

  it.each([
    ['fleet-waves', 'https://github.com/martinkrakowski/fleet-v2'],
    ['fleet-v2', 'ssh://git@github.com/martinkrakowski/fleet-waves/'],
  ])('knows the platform repository by both its names (contexts written for %s, asked for %s)', async (written, repository) => {
    const platform = {
      forge: { mode: 'github', owner: 'martinkrakowski', repo: 'fleet-waves' },
      policy: { dispatch: { holdOnRedBase: true }, merge: { repos: { [`martinkrakowski/${written}`]: { requiredContexts: ['gate'] } } } },
    } as unknown as Installation;
    expect(await baseBranchCiQuestion(platform, forge(red))!({ repository, baseBranch: 'main' })).toBe('red');
  });
});
