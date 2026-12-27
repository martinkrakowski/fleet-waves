import { describe, expect, it } from 'vitest';

import { laneStartPrompt } from '../index.js';

describe('lane start prompt', () => {
  it('names the brief first, so the session starts from it', () => {
    expect(laneStartPrompt('.lane/brief.md').startsWith('Read and execute .lane/brief.md\n')).toBe(true);
  });

  it('forbids the git commands that remove ignored files or hide work', () => {
    const prompt = laneStartPrompt('.lane/brief.md');
    for (const command of ['git clean', 'git stash', 'git reset']) expect(prompt).toContain(command);
  });

  it('forbids changing, removing or rewriting the brief files, and leaves the notes file free', () => {
    const prompt = laneStartPrompt('.lane/brief.md');
    expect(prompt).toMatch(/Never change, remove or rewrite .*\.lane\/brief\.md and \.lane\/brief-manifest\.json/);
    expect(prompt).not.toContain('notes');
  });

  it('says that ignored install and build output stays', () => {
    expect(laneStartPrompt('.lane/brief.md')).toContain('Leave ignored install and build output in place');
  });
});
