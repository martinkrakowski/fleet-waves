import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readFindingLineEvidence } from '../finding-line-evidence.js';

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  createdDirs.push(directory);
  return directory;
}

/**
 * An isolated git environment: no operator global or system config and no
 * inherited GIT_* variables.
 */
function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) {
      env[key] = value;
    }
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_SYSTEM = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function gitIn(repoDir: string, ...args: string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    env: isolatedGitEnv(),
    cwd: repoDir,
  }).trim();
}

interface RepoFixture {
  readonly repoDir: string;
  readonly gitDir: string;
  readonly templateDir: string;
}

function createRepo(): RepoFixture {
  const root = makeTempDir('fleet-finding-line-evidence-');
  const templateDir = path.join(root, 'empty-git-template');
  mkdirSync(templateDir);
  const repoDir = path.join(root, 'repo');
  execFileSync(
    'git',
    ['init', '--initial-branch=main', '--template', templateDir, '-q', repoDir],
    { encoding: 'utf8', env: isolatedGitEnv() },
  );
  return { repoDir, gitDir: path.join(repoDir, '.git'), templateDir };
}

function commitAll(fixture: RepoFixture, message: string): string {
  gitIn(fixture.repoDir, 'add', '-A');
  gitIn(
    fixture.repoDir,
    '-c',
    'user.name=Fleet Finding Evidence',
    '-c',
    'user.email=fleet@example.invalid',
    '-c',
    `core.hooksPath=${fixture.templateDir}`,
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-q',
    '-m',
    message,
  );
  return gitIn(fixture.repoDir, 'rev-parse', 'HEAD');
}

function numberedLines(count: number): string {
  const lines: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    lines.push(`line ${index}`);
  }
  return `${lines.join('\n')}\n`;
}

describe('readFindingLineEvidence', () => {
  let fixture: RepoFixture;
  let headSha: string;
  let nextHeadSha: string;

  beforeAll(() => {
    fixture = createRepo();
    writeFileSync(path.join(fixture.repoDir, 'file.txt'), numberedLines(20));
    headSha = commitAll(fixture, 'head');
    writeFileSync(
      path.join(fixture.repoDir, 'file.txt'),
      numberedLines(20).replace('line 10\n', 'line 10 changed\n'),
    );
    nextHeadSha = commitAll(fixture, 'next head');
  });

  it('reports changed when a hunk covers the cited line on the old side', async () => {
    const sideFixture = createRepo();
    writeFileSync(path.join(sideFixture.repoDir, 'side.txt'), numberedLines(20));
    const sideHead = commitAll(sideFixture, 'head');
    const prefix = Array.from({ length: 5 }, (_, index) => `prefix ${index + 1}`).join('\n');
    const changed = numberedLines(20).replace('line 10\n', 'line 10 changed\n');
    writeFileSync(path.join(sideFixture.repoDir, 'side.txt'), `${prefix}\n${changed}`);
    const sideNext = commitAll(sideFixture, 'next head');

    const evidence = await readFindingLineEvidence({
      gitDir: sideFixture.gitDir,
      headSha: sideHead,
      nextHeadSha: sideNext,
      filePath: 'side.txt',
      line: 10,
    });
    expect(evidence).toBe('changed');
  });

  it('reports changed within three lines of a hunk and unchanged beyond them', async () => {
    const request = {
      gitDir: fixture.gitDir,
      headSha,
      nextHeadSha,
      filePath: 'file.txt',
    };
    await expect(readFindingLineEvidence({ ...request, line: 7 })).resolves.toBe('changed');
    await expect(readFindingLineEvidence({ ...request, line: 13 })).resolves.toBe('changed');
    await expect(readFindingLineEvidence({ ...request, line: 14 })).resolves.toBe('unchanged');
  });

  it('reports unreadable when a commit is missing', async () => {
    const evidence = await readFindingLineEvidence({
      gitDir: fixture.gitDir,
      headSha,
      nextHeadSha: 'f'.repeat(40),
      filePath: 'file.txt',
      line: 10,
    });
    expect(evidence).toBe('unreadable');
  });

  it('never starts git for an unsafe path, head or line', async () => {
    const binDir = makeTempDir('fleet-finding-line-evidence-bin-');
    const marker = path.join(binDir, 'git-called');
    const script = path.join(binDir, 'git');
    writeFileSync(script, `#!/bin/sh\n: > '${marker}'\nexit 0\n`);
    chmodSync(script, 0o755);

    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}:${previousPath ?? ''}`;
    const base = {
      gitDir: fixture.gitDir,
      headSha,
      nextHeadSha,
      filePath: 'file.txt',
      line: 10,
    };
    const unsafeRequests = [
      { ...base, headSha: 'A'.repeat(40) },
      { ...base, headSha: 'abc' },
      { ...base, nextHeadSha: 'not-a-sha' },
      { ...base, filePath: '' },
      { ...base, filePath: '/absolute/file.txt' },
      { ...base, filePath: '../file.txt' },
      { ...base, filePath: 'dir/../file.txt' },
      { ...base, filePath: 'bad\0path' },
      { ...base, line: 0 },
      { ...base, line: -1 },
      { ...base, line: 1.5 },
      { ...base, line: Number.MAX_SAFE_INTEGER + 1 },
      { ...base, line: Number.NaN },
    ];
    try {
      for (const request of unsafeRequests) {
        await expect(readFindingLineEvidence(request)).resolves.toBe('unreadable');
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it('treats a path with pattern characters as a literal path', async () => {
    const patternFixture = createRepo();
    writeFileSync(path.join(patternFixture.repoDir, 'a[1].txt'), 'literal one\n');
    writeFileSync(path.join(patternFixture.repoDir, 'a1.txt'), 'glob one\n');
    const patternHead = commitAll(patternFixture, 'head');
    writeFileSync(path.join(patternFixture.repoDir, 'a1.txt'), 'glob one changed\n');
    const patternNext = commitAll(patternFixture, 'next head');

    const evidence = await readFindingLineEvidence({
      gitDir: patternFixture.gitDir,
      headSha: patternHead,
      nextHeadSha: patternNext,
      filePath: 'a[1].txt',
      line: 1,
    });
    expect(evidence).toBe('unchanged');
  });

  it('reports no-later-head without starting git', async () => {
    const binDir = makeTempDir('fleet-finding-line-evidence-bin-');
    const marker = path.join(binDir, 'git-called');
    const script = path.join(binDir, 'git');
    writeFileSync(script, `#!/bin/sh\n: > '${marker}'\nexit 0\n`);
    chmodSync(script, 0o755);

    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}:${previousPath ?? ''}`;
    try {
      const evidence = await readFindingLineEvidence({
        gitDir: fixture.gitDir,
        headSha,
        nextHeadSha: null,
        filePath: 'file.txt',
        line: 10,
      });
      expect(evidence).toBe('no-later-head');
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it('reports changed for a deleted file', async () => {
    const deleteFixture = createRepo();
    writeFileSync(path.join(deleteFixture.repoDir, 'gone.txt'), numberedLines(4));
    const deleteHead = commitAll(deleteFixture, 'head');
    rmSync(path.join(deleteFixture.repoDir, 'gone.txt'));
    const deleteNext = commitAll(deleteFixture, 'next head');

    const evidence = await readFindingLineEvidence({
      gitDir: deleteFixture.gitDir,
      headSha: deleteHead,
      nextHeadSha: deleteNext,
      filePath: 'gone.txt',
      line: 2,
    });
    expect(evidence).toBe('changed');
  });

  it('treats a pure insertion as the gap after the old line', async () => {
    const insertFixture = createRepo();
    writeFileSync(path.join(insertFixture.repoDir, 'insert.txt'), numberedLines(10));
    const insertHead = commitAll(insertFixture, 'head');
    writeFileSync(
      path.join(insertFixture.repoDir, 'insert.txt'),
      numberedLines(10).replace('line 5\n', 'line 5\ninserted\n'),
    );
    const insertNext = commitAll(insertFixture, 'next head');

    const request = {
      gitDir: insertFixture.gitDir,
      headSha: insertHead,
      nextHeadSha: insertNext,
      filePath: 'insert.txt',
    };
    await expect(readFindingLineEvidence({ ...request, line: 5 })).resolves.toBe('changed');
    await expect(readFindingLineEvidence({ ...request, line: 8 })).resolves.toBe('changed');
    await expect(readFindingLineEvidence({ ...request, line: 9 })).resolves.toBe('unchanged');
  });
});
