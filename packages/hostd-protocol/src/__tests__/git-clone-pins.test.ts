import { describe, expect, it } from 'vitest';
import { findUntrustedCloneConfigKeys, gitlinkPaths } from '../git-clone-pins.js';

const ID = 'a'.repeat(40);

describe('gitlinkPaths', () => {
  it('lists each nested repository once, whatever its path holds', () => {
    const listing = [
      `100644 ${ID} 0\tfile.txt`,
      `160000 ${ID} 0\tnested`,
      `160000 ${ID} 1\tin conflict`,
      `160000 ${ID} 2\tin conflict`,
      `160000 ${'b'.repeat(64)} 0\ttab\tand\nbreak`,
    ];
    expect(gitlinkPaths(listing.map((entry) => `${entry}\0`).join(''))).toEqual(['nested', 'in conflict', 'tab\tand\nbreak']);
  });

  it('answers no paths for an empty index', () => {
    expect(gitlinkPaths('')).toEqual([]);
  });

  it('answers null for a listing it cannot read exactly', () => {
    expect(gitlinkPaths(`160000 ${ID} 0\tcut`)).toBeNull();
    expect(gitlinkPaths('not an entry\0')).toBeNull();
    expect(gitlinkPaths(`160000 ${ID} 0\tnot-utf8-\uFFFD\0`)).toBeNull();
  });

  it('accepts a regular file whose path is not UTF-8', () => {
    expect(gitlinkPaths(`100644 ${ID} 0\tnot-utf8-\uFFFD\0`)).toEqual([]);
  });
});

describe('findUntrustedCloneConfigKeys', () => {
  it('reports a configured work tree in any letter case, and no longer name', () => {
    expect(findUntrustedCloneConfigKeys('core.bare\0core.worktree\0')).toEqual(['core.worktree']);
    expect(findUntrustedCloneConfigKeys('Core.WorkTree\0')).toEqual(['core.worktree']);
    expect(findUntrustedCloneConfigKeys('core.worktrees\0branch.core.worktree.merge\0')).toEqual([]);
  });
});
