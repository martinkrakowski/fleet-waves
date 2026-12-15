import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';
import { readExtraRoots, resolveConductorPolicy } from '../policy.js';
import { writeInstallationV2 } from '../write.js';

const ROOT = { path: '/home/op/Projects/.worktrees/app', repository: '/home/op/Projects/app' };

function resolveWith(extraRoots: unknown) {
  return resolveConductorPolicy({
    conductor: { enabled: true, reaper: { enabled: true, worktrees: { extraRoots } } },
  } as never);
}

describe('policy.conductor.reaper.worktrees.extraRoots', () => {
  it('has no default: absent means no extra roots', () => {
    expect(resolveConductorPolicy(undefined).reaper.worktrees.extraRoots).toBeUndefined();
    expect(resolveWith(undefined).reaper.worktrees.extraRoots).toBeUndefined();
    expect(resolveWith([]).reaper.worktrees.extraRoots).toBeUndefined();
  });

  it('resolves a well-formed list, with an optional forge repository', () => {
    const forge = { owner: 'acme', repo: 'app' };
    const roots = resolveWith([{ ...ROOT, forge }]).reaper.worktrees.extraRoots;
    expect(roots).toEqual([{ ...ROOT, forge }]);
    expect(Object.isFrozen(roots)).toBe(true);
  });

  it.each([
    ['root of the filesystem', { ...ROOT, path: '/' }],
    ['relative path', { ...ROOT, path: 'work/trees' }],
    ['parent segment', { ...ROOT, path: '/home/op/../x' }],
    ['dot segment', { ...ROOT, path: '/home/./x' }],
    ['trailing slash', { ...ROOT, path: '/home/op/x/' }],
    ['NUL', { ...ROOT, path: '/home/op/x\0' }],
    ['relative repository', { ...ROOT, repository: 'app' }],
    ['repository equal to path', { ...ROOT, repository: ROOT.path }],
    ['unknown key', { ...ROOT, force: true }],
    ['bad forge', { ...ROOT, forge: { owner: 'a b', repo: 'x' } }],
    ['missing path', { repository: ROOT.repository }],
  ])('refuses %s and falls back to the default', (_name, entry) => {
    expect('problems' in readExtraRoots([entry])).toBe(true);
    expect(resolveWith([entry])).toEqual(resolveConductorPolicy(undefined));
  });

  it('refuses a repeated path, a non-array and too many roots', () => {
    expect('problems' in readExtraRoots([ROOT, ROOT])).toBe(true);
    expect('problems' in readExtraRoots('x')).toBe(true);
    const many = Array.from({ length: 17 }, (_, i) => ({ path: `/w/${i}`, repository: '/r' }));
    expect('problems' in readExtraRoots(many)).toBe(true);
  });

  it('parse reports the problem under its key and the key survives a write round trip', () => {
    const base = (extraRoots: unknown) => ({
      schemaVersion: 2,
      hosts: {},
      tools: [],
      seats: [],
      policy: { conductor: { enabled: true, reaper: { enabled: true, worktrees: { extraRoots } } } },
    });
    const bad = parseInstallation(base([{ ...ROOT, path: '/' }]));
    expect(JSON.stringify(bad)).toContain('policy.conductor.reaper.worktrees.extraRoots[0].path');
    const written = writeInstallationV2(base([ROOT]) as never);
    expect(JSON.parse(written).policy.conductor.reaper.worktrees.extraRoots).toEqual([ROOT]);
  });
});
