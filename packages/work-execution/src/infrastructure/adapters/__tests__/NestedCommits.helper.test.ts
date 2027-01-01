// The nested-commit probe: a nested repository with a commit of its own is
// found, a clone without one is not, the git folder of the worktree itself is
// left out, and every uncertainty about the answer is `unknown`.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { decodeNestedCommitsOutput, readNestedCommits } from '../NestedCommits.helper.js';

import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';

const execFileAsync = promisify(execFile);
const executor = new LocalExecutor();

/** The repository settings of the test never decide an answer; the global ones never apply. */
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

const folders: string[] = [];
afterAll(async () => {
  await Promise.all(folders.map((folder) => fs.rm(folder, { recursive: true, force: true })));
});

/** A fresh folder for one scenario, removed after the run. */
async function scratch(): Promise<string> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-nested-commits-'));
  folders.push(folder);
  return folder;
}

/** One git command in `cwd`; its output is the trimmed standard output. */
async function git(cwd: string, args: readonly string[]): Promise<string> {
  const run = await execFileAsync(
    'git',
    ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { env: GIT_ENV },
  );
  return run.stdout.trim();
}

/**
 * An origin with one commit on `main` and a tag on a commit that is on no
 * branch: the tag is the only way to that commit.
 */
async function origin(root: string): Promise<string> {
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await git(source, ['init', '-q', '-b', 'main']);
  await git(source, ['commit', '-q', '--allow-empty', '-m', 'base']);
  await git(source, ['checkout', '-q', '-b', 'tagged']);
  await git(source, ['commit', '-q', '--allow-empty', '-m', 'tagged']);
  await git(source, ['tag', 'v1']);
  await git(source, ['checkout', '-q', 'main']);
  await git(source, ['branch', '-q', '-D', 'tagged']);
  const bare = path.join(root, 'origin.git');
  await git(root, ['init', '-q', '-b', 'main', '--bare', bare]);
  await git(source, ['remote', 'add', 'origin', bare]);
  await git(source, ['push', '-q', 'origin', 'main', '--tags']);
  return bare;
}

/** A clone of `source` inside `worktree`, named `name`. */
async function cloneInto(
  worktree: string,
  source: string,
  name: string,
  options: readonly string[] = [],
): Promise<string> {
  const target = path.join(worktree, name);
  await execFileAsync('git', ['clone', '-q', ...options, source, target], { env: GIT_ENV });
  return target;
}

/** A host that answers with the given result instead of searching. */
function host(result: Partial<CommandRunResult>): CommandExecutorPort {
  return {
    run: async () => ({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      ...result,
    }),
  };
}

/** A host that throws instead of answering. */
const failingHost: CommandExecutorPort = {
  run: async () => {
    throw new Error('the host did not answer');
  },
};

describe('readNestedCommits', () => {
  it('finds a commit that is on no remote branch or tag', async () => {
    // A repository of its own with a commit nobody published.
    const own = await scratch();
    expect(await readNestedCommits(executor, own)).toBe('none');
    await fs.mkdir(path.join(own, 'nested'));
    await git(path.join(own, 'nested'), ['init', '-q', '-b', 'main']);
    await git(path.join(own, 'nested'), ['commit', '-q', '--allow-empty', '-m', 'base']);
    expect(await readNestedCommits(executor, own)).toBe('present');

    // A clone with a commit on its own branch.
    const onBranch = await scratch();
    const branchOrigin = await origin(onBranch);
    const branchClone = await cloneInto(onBranch, branchOrigin, 'nested');
    await git(branchClone, ['commit', '-q', '--allow-empty', '-m', 'work']);
    expect(await readNestedCommits(executor, onBranch)).toBe('present');

    // A clone with a commit on another branch.
    const onOther = await scratch();
    const otherOrigin = await origin(onOther);
    const otherClone = await cloneInto(onOther, otherOrigin, 'nested');
    await git(otherClone, ['checkout', '-q', '-b', 'other']);
    await git(otherClone, ['commit', '-q', '--allow-empty', '-m', 'other']);
    expect(await readNestedCommits(executor, onOther)).toBe('present');

    // A clone with a commit on a detached head.
    const detached = await scratch();
    const detachedOrigin = await origin(detached);
    const detachedClone = await cloneInto(detached, detachedOrigin, 'nested');
    await git(detachedClone, ['checkout', '-q', '--detach', 'HEAD']);
    await git(detachedClone, ['commit', '-q', '--allow-empty', '-m', 'detached']);
    expect(await readNestedCommits(executor, detached)).toBe('present');

    // A clone with a commit in its stash.
    const stashed = await scratch();
    const stashOrigin = await origin(stashed);
    const stashClone = await cloneInto(stashed, stashOrigin, 'nested');
    await fs.writeFile(path.join(stashClone, 'work.txt'), 'work\n');
    await git(stashClone, ['add', '.']);
    await git(stashClone, ['stash', '-q']);
    expect(await readNestedCommits(executor, stashed)).toBe('present');
  });

  it('finds a repository whose path holds a newline', async () => {
    const root = await scratch();
    const nested = path.join(root, 'nested\nname');
    await fs.mkdir(nested);
    await git(nested, ['init', '-q', '-b', 'main']);
    await git(nested, ['commit', '-q', '--allow-empty', '-m', 'base']);
    expect(await readNestedCommits(executor, root)).toBe('present');
  });

  it('finds nothing in a clone without commits of its own', async () => {
    // A repository with no commit at all.
    const empty = await scratch();
    await fs.mkdir(path.join(empty, 'nested'));
    await git(path.join(empty, 'nested'), ['init', '-q', '-b', 'main']);
    expect(await readNestedCommits(executor, empty)).toBe('none');

    // A clone that is up to date with its origin.
    const upToDate = await scratch();
    const upToDateOrigin = await origin(upToDate);
    const upToDateClone = await cloneInto(upToDate, upToDateOrigin, 'nested');
    expect(await readNestedCommits(executor, upToDate)).toBe('none');

    // The same clone with a commit of its own answers the other way.
    await git(upToDateClone, ['commit', '-q', '--allow-empty', '-m', 'work']);
    expect(await readNestedCommits(executor, upToDate)).toBe('present');

    // A shallow clone.
    const shallow = await scratch();
    const shallowOrigin = await origin(shallow);
    await cloneInto(shallow, `file://${shallowOrigin}`, 'nested', ['--depth', '1']);
    expect(await readNestedCommits(executor, shallow)).toBe('none');

    // A clone of a tag: the commit of the tag is on no branch.
    const tagged = await scratch();
    const taggedOrigin = await origin(tagged);
    await cloneInto(tagged, taggedOrigin, 'nested', ['--branch', 'v1']);
    expect(await readNestedCommits(executor, tagged)).toBe('none');

    // A repository with one fetched commit: the commit came from a remote, so
    // a branch pointing at it is not a commit of its own.
    const fetched = await scratch();
    const fetchedOrigin = await origin(fetched);
    const fetchedRepository = path.join(fetched, 'nested');
    await fs.mkdir(fetchedRepository);
    await git(fetchedRepository, ['init', '-q', '-b', 'main']);
    await git(fetchedRepository, ['fetch', '-q', fetchedOrigin, 'main']);
    await git(fetchedRepository, ['checkout', '-q', '-b', 'fetched', 'FETCH_HEAD']);
    expect(await readNestedCommits(executor, fetched)).toBe('none');

    // A clone whose branch is pushed: the commit is on a remote branch.
    const pushed = await scratch();
    const pushedOrigin = await origin(pushed);
    const pushedClone = await cloneInto(pushed, pushedOrigin, 'nested');
    await git(pushedClone, ['commit', '-q', '--allow-empty', '-m', 'work']);
    await git(pushedClone, ['push', '-q', 'origin', 'main']);
    expect(await readNestedCommits(executor, pushed)).toBe('none');
  });

  it('leaves out linked worktrees, submodules and folders that are no repository', async () => {
    const root = await scratch();
    const remote = await origin(root);
    const clone = await cloneInto(root, remote, 'nested');

    // A linked worktree of the clone: its `.git` is a file, not a folder.
    await git(clone, ['worktree', 'add', '-q', '-b', 'linked', path.join(root, 'linked')]);

    // A submodule of the clone: its `.git` is a file as well.
    await git(clone, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      remote,
      path.join(clone, 'submodule'),
    ]);

    // A folder that is no repository at all.
    await fs.mkdir(path.join(root, 'plain', 'deeper'), { recursive: true });

    // A folder named `.git` that holds no repository.
    await fs.mkdir(path.join(root, 'empty-git', '.git'), { recursive: true });

    expect(await readNestedCommits(executor, root)).toBe('none');

    // The clone of the worktree is read: it holds a commit of its own.
    await git(clone, ['commit', '-q', '--allow-empty', '-m', 'work']);
    expect(await readNestedCommits(executor, root)).toBe('present');
  });

  it('answers unknown for a repository git cannot read', async () => {
    // A nested repository git can read answers the other way.
    const readable = await scratch();
    await git(readable, ['init', '-q', '-b', 'main']);
    await git(readable, ['commit', '-q', '--allow-empty', '-m', 'base']);
    await fs.mkdir(path.join(readable, 'nested'));
    await git(path.join(readable, 'nested'), ['init', '-q', '-b', 'main']);
    await git(path.join(readable, 'nested'), ['commit', '-q', '--allow-empty', '-m', 'base']);
    expect(await readNestedCommits(executor, readable)).toBe('present');

    const root = await scratch();
    // The worktree is a repository of its own, with a commit of its own.
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['commit', '-q', '--allow-empty', '-m', 'base']);

    // A nested repository whose HEAD is no reference git can read.
    const nested = path.join(root, 'nested');
    await fs.mkdir(nested);
    await git(nested, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(nested, '.git', 'HEAD'), 'garbage\n');

    expect(await readNestedCommits(executor, root)).toBe('unknown');

    // A nested repository whose HEAD is malformed but names no readable ref.
    const malformedRoot = await scratch();
    const malformed = path.join(malformedRoot, 'nested');
    await fs.mkdir(malformed);
    await git(malformed, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(malformed, '.git', 'HEAD'), 'ref: refs/heads/\n');
    expect(await readNestedCommits(executor, malformedRoot)).toBe('unknown');

    // A nested repository folder the search cannot read.
    const unreadableRoot = await scratch();
    const unreadable = path.join(unreadableRoot, 'nested', '.git');
    await fs.mkdir(path.join(unreadable, 'objects'), { recursive: true });
    await fs.writeFile(path.join(unreadable, 'HEAD'), 'ref: refs/heads/main\n');
    await fs.chmod(unreadable, 0o000);
    try {
      expect(await readNestedCommits(executor, unreadableRoot)).toBe('unknown');
    } finally {
      await fs.chmod(unreadable, 0o755);
    }

    // The word the probe prints for such a repository is the same answer.
    expect(await readNestedCommits(host({ stdout: 'unread\n' }), root)).toBe('unknown');
  });

  it('answers unknown for a malformed branch-shaped HEAD', async () => {
    // The branch named by HEAD exists in the object store but has no readable
    // ref. The missing target must not be hidden by the revision walk.
    const missingRoot = await scratch();
    const missing = path.join(missingRoot, 'nested');
    await fs.mkdir(missing);
    await git(missing, ['init', '-q', '-b', 'main']);
    await git(missing, ['commit', '-q', '--allow-empty', '-m', 'base']);
    await git(missing, ['update-ref', '-d', 'refs/heads/main']);
    expect(await readNestedCommits(executor, missingRoot)).toBe('unknown');

    // The branch-shaped HEAD names a ref whose recorded object is malformed.
    const malformedRoot = await scratch();
    const malformed = path.join(malformedRoot, 'nested');
    await fs.mkdir(malformed);
    await git(malformed, ['init', '-q', '-b', 'main']);
    await git(malformed, ['commit', '-q', '--allow-empty', '-m', 'base']);
    await fs.writeFile(path.join(malformed, '.git', 'refs', 'heads', 'main'), 'not-a-sha\n');
    expect(await readNestedCommits(executor, malformedRoot)).toBe('unknown');

    // The same malformed ref is unread even when the object store is empty.
    const emptyMalformedRoot = await scratch();
    const emptyMalformed = path.join(emptyMalformedRoot, 'nested');
    await fs.mkdir(emptyMalformed);
    await git(emptyMalformed, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(emptyMalformed, '.git', 'refs', 'heads', 'main'), 'not-a-sha\n');
    expect(await readNestedCommits(executor, emptyMalformedRoot)).toBe('unknown');
  });

  it('answers unknown when the search does not answer', async () => {
    const root = await scratch();
    const answered = 'own\n';

    // A run that reported no exit code: a timeout, an overrun or a spawn failure.
    expect(await readNestedCommits(host({ exitCode: null, stdout: answered }), root)).toBe('unknown');

    // A run that failed: the search could not read a folder, or the cap refused it.
    expect(await readNestedCommits(host({ exitCode: 1, stdout: answered }), root)).toBe('unknown');

    // A run that reported an error of its own.
    expect(
      await readNestedCommits(host({ exitCode: 0, stdout: answered, error: 'the host failed' }), root),
    ).toBe('unknown');

    // A host that throws instead of answering.
    expect(await readNestedCommits(failingHost, root)).toBe('unknown');

    // A host that answers is read: the answer is the one it printed.
    expect(await readNestedCommits(host({ stdout: answered }), root)).toBe('present');
  });

  it('answers unknown over the repository cap', async () => {
    const root = await scratch();

    // More nested repository folders than the cap allows.
    for (let index = 0; index < 201; index += 1) {
      await fs.mkdir(path.join(root, `r${String(index)}`, '.git'), { recursive: true });
    }
    expect(await readNestedCommits(executor, root)).toBe('unknown');

    // The same host answering with more repositories than the cap allows.
    expect(await readNestedCommits(host({ stdout: 'own\n'.repeat(201) }), root)).toBe('unknown');

    // At the cap the answer stands.
    expect(await readNestedCommits(host({ stdout: 'own\n'.repeat(200) }), root)).toBe('present');
  });

  it('checks the repository cap before reading any repository', async () => {
    const root = await scratch();
    const bin = path.join(root, 'bin');
    const calls = path.join(root, 'git-calls');
    await fs.mkdir(bin);
    await fs.writeFile(calls, '');
    await fs.writeFile(
      path.join(bin, 'git'),
      '#!/bin/sh\nprintf x >> "$FLEET_NESTED_TEST_CALLS"\nexit 0\n',
      { mode: 0o755 },
    );

    // Every folder is shaped like a repository, so a reader that ran before
    // the cap was checked would call git for it.
    for (let index = 0; index < 201; index += 1) {
      const gitFolder = path.join(root, `r${String(index)}`, '.git');
      await fs.mkdir(path.join(gitFolder, 'objects'), { recursive: true });
      await fs.writeFile(path.join(gitFolder, 'HEAD'), 'ref: refs/heads/main\n');
    }

    const countingExecutor: CommandExecutorPort = {
      run: (argv, options) =>
        executor.run(argv, {
          ...options,
          env: {
            PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`,
            FLEET_NESTED_TEST_CALLS: calls,
          },
        }),
    };

    expect(await readNestedCommits(countingExecutor, root)).toBe('unknown');
    expect(await fs.readFile(calls, 'utf8')).toBe('');
  });

  it('answers unknown for output outside the two words or over the limit', async () => {
    const root = await scratch();

    // Every refusal is the typed answer; the decoder never throws.
    const refused = [
      'maybe\n', // a word outside the closed list
      'own unread\n', // a line that holds more than the one word
      'own\n\n', // a missing word: an empty line
      'null\n', // a wrong shape
      '1\n', // a wrong shape
      '__proto__\n', // a reserved key
      'constructor\n', // a reserved key
      'prototype\n', // a reserved key
      'o'.repeat(70 * 1024), // output over the byte limit
    ];
    for (const output of refused) {
      expect(decodeNestedCommitsOutput(output)).toBe('unknown');
      expect(await readNestedCommits(host({ stdout: output }), root)).toBe('unknown');
    }

    // The one word of the closed list is read as it is.
    expect(decodeNestedCommitsOutput('own\n')).toBe('present');
    expect(await readNestedCommits(host({ stdout: 'own\n' }), root)).toBe('present');
  });

  it('leaves out the git folder of the worktree itself', async () => {
    const root = await scratch();
    // The worktree is a repository of its own, with a commit of its own.
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['commit', '-q', '--allow-empty', '-m', 'base']);

    expect(await readNestedCommits(executor, root)).toBe('none');

    // A nested repository of that worktree is still found.
    const nested = path.join(root, 'nested');
    await fs.mkdir(nested);
    await git(nested, ['init', '-q', '-b', 'main']);
    await git(nested, ['commit', '-q', '--allow-empty', '-m', 'base']);

    expect(await readNestedCommits(executor, root)).toBe('present');
  });
});
