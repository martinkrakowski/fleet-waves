// Real-git tests for the two fixed settings a folder-shaped read needs: a
// folder that only looks like a repository is not read as one, and history
// reads start no signature program. The set-up is proved first: plain git,
// without the fixed settings, does start the program in every form.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { pinnedGitFolderArgv, pinnedLocalGitArgv } from '../GitClonePinning.helper.js';

const LOG_HEAD = ['log', '-1', '--format=%H'] as const;
const READ_OPTIONS: CommandRunOptions = { timeoutMs: 20_000, maxBufferBytes: 1_048_576 };

let root: string;
let env: Record<string, string>;
let marker: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'pinned-git-forms-'));
  mkdirSync(path.join(root, 'home'));
  mkdirSync(path.join(root, 'tmp'));
  marker = path.join(root, 'gpg-marker');
  env = {
    PATH: process.env['PATH'] ?? '',
    LANG: 'C',
    TMPDIR: path.join(root, 'tmp'),
    HOME: path.join(root, 'home'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

interface Fixture {
  readonly signedHead: string;
  readonly clone: string;
  readonly worktree: string;
  readonly ownRepository: string;
  readonly bareRepository: string;
  readonly lookalike: string;
}

/**
 * A linked worktree, a repository of its own, a named bare repository and a
 * folder that only looks like one. Every HEAD records a `gpgsig` header, and
 * each repository's own configuration asks for signature output through a
 * program that leaves a mark — so a read that starts no program is observable.
 */
function buildFixture(): Fixture {
  const seed = path.join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(seed, 'file.txt'), 'content\n');
  git(seed, 'add', 'file.txt');
  git(seed, 'commit', '-q', '-m', 'init');

  // The HEAD commit rewritten with a `gpgsig` header and no key: the
  // continuation lines each start with one space.
  const raw = git(seed, 'cat-file', 'commit', 'HEAD');
  const separator = raw.indexOf('\n\n');
  const signature =
    'gpgsig -----BEGIN PGP SIGNATURE-----\n \n Q0YH\n -----END PGP SIGNATURE-----\n';
  const signedHead = execFileSync('git', ['-C', seed, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
    env,
    input: raw.slice(0, separator + 1) + signature + raw.slice(separator + 1),
    encoding: 'utf8',
  }).trim();
  git(seed, 'update-ref', 'refs/heads/main', signedHead);

  const program = path.join(root, 'gpg-program');
  writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
  chmodSync(program, 0o755);

  const bareRepository = path.join(root, 'bare.git');
  git(root, 'clone', '-q', '--bare', seed, bareRepository);
  // A bare clone keeps its refs packed; the folder copy below needs them loose.
  rmSync(path.join(bareRepository, 'packed-refs'), { force: true });
  git(bareRepository, 'update-ref', 'refs/heads/main', signedHead);

  const clone = path.join(root, 'clone');
  git(root, 'clone', '-q', seed, clone);
  const worktree = path.join(root, 'worktree');
  git(clone, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  const ownRepository = path.join(root, 'own');
  git(root, 'clone', '-q', seed, ownRepository);

  // The look-alike starts as a linked worktree; its `.git` file is replaced by
  // the repository files of a bare clone, and the folder says it is not bare.
  const lookalike = path.join(root, 'lookalike');
  mkdirSync(lookalike);
  for (const item of ['HEAD', 'objects', 'refs', 'config']) {
    cpSync(path.join(bareRepository, item), path.join(lookalike, item), { recursive: true });
  }
  git(lookalike, 'config', 'core.bare', 'false');
  git(lookalike, 'config', 'core.worktree', lookalike);

  for (const dir of [worktree, ownRepository, bareRepository, lookalike]) {
    git(dir, 'config', 'log.showSignature', 'true');
    git(dir, 'config', 'gpg.program', program);
  }
  return { signedHead, clone, worktree, ownRepository, bareRepository, lookalike };
}

const localExecutor = new LocalExecutor();

/** An executor that gives every child the isolated environment of this test. */
function isolatedExecutor(): CommandExecutorPort {
  return {
    async run(argv, options) {
      return await localExecutor.run(argv, { ...(options ?? {}), env });
    },
  };
}

/** One read through the pinned builders, with the mark file cleared first. */
async function pinnedRead(argv: readonly string[]): Promise<{ readonly exitCode: number | null; readonly stdout: string }> {
  rmSync(marker, { force: true });
  const run = await localExecutor.run([...argv], { ...READ_OPTIONS, env });
  return { exitCode: run.exitCode, stdout: run.stdout };
}

const programStarted = (): boolean => existsSync(marker);

const HOST: AttemptRunnerRecord = {
  kind: 'opencode', remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: null, model: null, variant: null,
};

function adapter(): WorkspaceAdapter {
  return new WorkspaceAdapter({
    executor: isolatedExecutor(),
    executorForRecordedHost: (recorded) =>
      recorded !== null && recorded !== undefined && recorded.hostName === 'lane-host'
        ? { ok: true, executor: isolatedExecutor() }
        : { ok: false, reason: 'no executor for the recorded host' },
  });
}

const inspectForRemoval = (fixture: Fixture, worktreePath: string) =>
  adapter().inspectWorktreeForRemoval({
    repositoryRoot: fixture.clone,
    worktreePath,
    defaultRef: 'origin/main',
    recordedHost: HOST,
  });

describe('pinned git forms with a real git', () => {
  it('reads a linked worktree and starts no program', async () => {
    const fixture = buildFixture();
    const read = await pinnedRead(pinnedLocalGitArgv(fixture.worktree, LOG_HEAD));
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toBe(`${fixture.signedHead}\n`);
    expect(programStarted()).toBe(false);
  });

  it('reads a repository of its own and starts no program', async () => {
    const fixture = buildFixture();
    const read = await pinnedRead(pinnedLocalGitArgv(fixture.ownRepository, LOG_HEAD));
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toBe(`${fixture.signedHead}\n`);
    expect(programStarted()).toBe(false);
  });

  it('reads a bare repository that is named and starts no program', async () => {
    const fixture = buildFixture();
    const read = await pinnedRead(pinnedGitFolderArgv(fixture.bareRepository, LOG_HEAD));
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toBe(`${fixture.signedHead}\n`);
    expect(programStarted()).toBe(false);
  });

  it('refuses a folder that only looks like a repository and starts no program', async () => {
    const fixture = buildFixture();
    const read = await pinnedRead(pinnedLocalGitArgv(fixture.lookalike, LOG_HEAD));
    expect(read.exitCode).not.toBe(0);
    expect(read.stdout).toBe('');
    expect(programStarted()).toBe(false);
  });

  it('git without the fixed settings starts the program in each of the four forms', () => {
    const fixture = buildFixture();
    const forms = [
      { path: fixture.worktree, argv: LOG_HEAD },
      { path: fixture.ownRepository, argv: LOG_HEAD },
      { path: fixture.bareRepository, argv: ['--git-dir=.', ...LOG_HEAD] },
      { path: fixture.lookalike, argv: LOG_HEAD },
    ];
    for (const form of forms) {
      rmSync(marker, { force: true });
      const run = spawnSync('git', ['-C', form.path, ...form.argv], {
        env,
        encoding: 'utf8',
        timeout: 20_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(run.status).toBe(0);
      expect(run.stdout, form.path).toContain(fixture.signedHead);
      expect(programStarted(), form.path).toBe(true);
    }
  });

  it('keeps a folder that only looks like a repository when a removal is asked for', async () => {
    const fixture = buildFixture();
    const result = await inspectForRemoval(fixture, fixture.lookalike);
    expect(result).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    expect(programStarted()).toBe(false);
  });

  it('inspects a linked worktree for a removal and starts no program', async () => {
    const fixture = buildFixture();
    const result = await inspectForRemoval(fixture, fixture.worktree);
    expect(result).toEqual({
      outcome: 'inspected',
      facts: expect.objectContaining({
        path: fixture.worktree,
        head: fixture.signedHead,
        branch: 'feature',
        detached: false,
        headOnDefault: true,
        locked: false,
      }),
    });
    expect(programStarted()).toBe(false);
  });
});
