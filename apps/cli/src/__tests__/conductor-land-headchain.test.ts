// `headChain` over real throwaway git repositories.
/**
 * The head walk of the evidence-derived landing rows: its answer lists the
 * heads from the reviewed head to the final head, both included. Repositories
 * are built in a temp directory; nothing points at a real mirror.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { headChain } from '../conductor-land-rows.js';

function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '', HOME: dir, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1',
    },
  }).trim();
}

function commit(dir: string, file: string, text: string): string {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', file]);
  return git(dir, ['rev-parse', 'HEAD']);
}

let dir: string;
let reviewed: string;
const merges: string[] = [];
let divergent: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'land-headchain-'));
  git(dir, ['init', '-q', '-b', 'main']);
  commit(dir, 'base.txt', 'base\n');
  git(dir, ['checkout', '-q', '-b', 'lane']);
  reviewed = commit(dir, 'lane.txt', 'lane\n');
  for (let index = 0; index < 4; index += 1) {
    git(dir, ['checkout', '-q', 'main']);
    commit(dir, `main-${index}.txt`, `m${index}\n`);
    git(dir, ['checkout', '-q', 'lane']);
    git(dir, ['merge', '-q', '--no-ff', '--no-edit', 'main']);
    merges.push(git(dir, ['rev-parse', 'HEAD']));
  }
  git(dir, ['checkout', '-q', '-b', 'other', 'main']);
  divergent = commit(dir, 'other.txt', 'other\n');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const gitDir = (): string => join(dir, '.git');

describe('headChain', () => {
  it('lists reviewed then every head up to and including the final head: one link', async () => {
    expect(await headChain(gitDir(), reviewed, merges[0] as string)).toEqual({ kind: 'chain', heads: [reviewed, merges[0]] });
  });

  it('three links list four heads in order, the final head once', async () => {
    expect(await headChain(gitDir(), reviewed, merges[2] as string)).toEqual({
      kind: 'chain', heads: [reviewed, merges[0], merges[1], merges[2]],
    });
  });

  it('four links are chain-too-long, not a chain', async () => {
    expect(await headChain(gitDir(), reviewed, merges[3] as string)).toEqual({ kind: 'park', reason: 'chain-too-long' });
  });

  it('an unmoved head has no moves', async () => {
    expect(await headChain(gitDir(), reviewed, reviewed)).toEqual({ kind: 'no-moves' });
  });

  it('a final head that does not contain the reviewed head is head-not-carryable', async () => {
    expect(await headChain(gitDir(), reviewed, divergent)).toEqual({ kind: 'park', reason: 'head-not-carryable' });
  });

  it('a missing object is unknown, never a park', async () => {
    expect(await headChain(gitDir(), reviewed, 'f'.repeat(40))).toEqual({ kind: 'unknown' });
  });
});
