import { describe, expect, it } from 'vitest';

import { laneStartPrompt } from '../index.js';

const BRIEFS = [
  ['.lane/brief.md', '.lane/brief-manifest.json'],
  ['/srv/example/worktree/.lane/fix-2.md', '/srv/example/worktree/.lane/fix-2-manifest.json'],
] as const;

describe.each(BRIEFS)('lane start prompt for %s', (brief, manifest) => {
  const lines = laneStartPrompt(brief).split('\n');

  it('names the brief first, so the session starts from it', () => {
    expect(lines[0]).toBe(`Read and execute ${brief}`);
  });

  it('forbids the git commands that lose files and allows the two that only rework commits', () => {
    expect(lines).toContain(
      '- Never run git clean or git stash, with any option, and never run git reset --hard. To correct or join your own commits, git reset --soft and git commit --amend are allowed.',
    );
  });

  it('forbids touching exactly the brief and the manifest beside it', () => {
    expect(lines).toContain(
      `- Never change, remove or rewrite the brief files ${brief} and ${manifest}: both are verified after you finish, and a copy you write yourself does not pass.`,
    );
  });

  it('says that ignored install and build output stays', () => {
    expect(lines).toContain(
      '- Leave ignored install and build output in place. It is not part of your change; a check that reports only such files is not a reason to clean.',
    );
  });
});
