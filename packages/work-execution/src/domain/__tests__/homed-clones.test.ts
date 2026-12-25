// An agy host that names a `worktreeHost` lists a project's clone so the host
// serves the project; the clone itself is read once, on the named host.
import { describe, expect, it } from 'vitest';

import { listClonesOnce, worktreeHostNameOf } from '../homed-clones.js';

const HOSTS = {
  lane: { runner: { kind: 'opencode' } },
  agy: { runner: { kind: 'agy', worktreeHost: 'lane' } },
  'agy-own': { runner: { kind: 'agy' } },
};
const homeOf = (name: string): string | undefined => worktreeHostNameOf(HOSTS, name);
const CLONE = { path: '/c', worktreeRoot: '/w' };

describe('worktreeHostNameOf', () => {
  it('names the worktree host of a homed agy host only', () => {
    expect(homeOf('agy')).toBe('lane');
    expect(homeOf('agy-own')).toBeUndefined();
    expect(homeOf('lane')).toBeUndefined();
    expect(homeOf('gone')).toBeUndefined();
    expect(homeOf('toString')).toBeUndefined();
    expect(worktreeHostNameOf(undefined, 'agy')).toBeUndefined();
  });
});

describe('listClonesOnce', () => {
  it('lists the same path and root once, under the worktree host', () => {
    expect(listClonesOnce({ agy: { ...CLONE }, lane: CLONE }, homeOf)).toEqual({ listed: [['lane', CLONE]], unmatched: [] });
  });

  it.each([
    ['path', { path: '/other', worktreeRoot: '/w' }],
    ['worktree root', { path: '/c', worktreeRoot: '/other' }],
  ])('leaves out and reports a homed entry with a different %s', (_what, entry) => {
    expect(listClonesOnce({ lane: CLONE, agy: entry }, homeOf)).toEqual({ listed: [['lane', CLONE]], unmatched: ['agy'] });
  });

  it('leaves out and reports a homed entry with no worktree-host entry', () => {
    expect(listClonesOnce({ agy: CLONE }, homeOf)).toEqual({ listed: [], unmatched: ['agy'] });
  });

  it('lists every entry when no host is homed', () => {
    const clones = { lane: CLONE, 'agy-own': CLONE };
    expect(listClonesOnce(clones, homeOf)).toEqual({ listed: Object.entries(clones), unmatched: [] });
  });
});
