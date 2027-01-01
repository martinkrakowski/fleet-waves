// The nested-commit probe: a nested repository with a commit of its own is
// found, a clean clone answers `none`, the git folder of the worktree itself is
// left out, and every uncertainty about the answer is `unknown`.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { CLONE_GIT_CONFIG_PINS } from '../GitClonePinning.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { decodeNestedCommitsOutput, readNestedCommits } from '../NestedCommits.helper.js';

import type { NestedCommitsAnswer } from '../NestedCommits.helper.js';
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

/** A published repository with one commit on `main`, outside every searched folder. */
async function origin(): Promise<string> {
  const root = await scratch();
  const bare = path.join(root, 'origin.git');
  const source = await repository(root, 'source');
  await git(root, ['init', '-q', '-b', 'main', '--bare', bare]);
  await git(bare, ['config', 'receive.autogc', 'false']);
  await git(source, ['push', '-q', bare, 'main']);
  return bare;
}

/** A new repository `name` inside `worktree`, with one commit unless it stays empty. */
async function repository(worktree: string, name = 'nested', commits = true): Promise<string> {
  const target = path.join(worktree, name);
  await fs.mkdir(target, { recursive: true });
  await git(target, ['init', '-q', '-b', 'main']);
  if (commits) {
    await commit(target);
  }
  return target;
}

/** One more commit on whatever is checked out. */
async function commit(target: string): Promise<void> {
  await git(target, ['commit', '-q', '--allow-empty', '-m', 'work']);
}

/** A clone of `source` inside `worktree`, named `name`. */
async function cloneInto(
  worktree: string,
  source: string,
  name = 'nested',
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

/** The answer for a worktree that holds one repository, made and then changed by the test. */
async function answerFor(
  make: (worktree: string) => Promise<string>,
  change: (repo: string, worktree: string) => Promise<unknown> = async () => undefined,
): Promise<NestedCommitsAnswer> {
  const root = await scratch();
  const repo = await make(root);
  await change(repo, root);
  return readNestedCommits(executor, root);
}

const cloned = async (worktree: string): Promise<string> => cloneInto(worktree, await origin());
const empty = (worktree: string): Promise<string> => repository(worktree, 'nested', false);

// Each test starts many git processes, which a busy host answers slowly.
describe('readNestedCommits', { timeout: 120_000 }, () => {
  it('answers unknown for an empty or relative worktree path and runs nothing', async () => {
    const root = await scratch();
    await repository(root);
    const relative = path.relative(process.cwd(), root);
    expect(path.posix.isAbsolute(relative)).toBe(false);

    let calls = 0;
    const counting: CommandExecutorPort = {
      run: (argv, options) => {
        calls += 1;
        return executor.run(argv, options);
      },
    };
    expect(await readNestedCommits(counting, '')).toBe('unknown');
    expect(await readNestedCommits(counting, relative)).toBe('unknown');
    expect(calls).toBe(0);
  });

  it('answers unknown for a HEAD on a remote-tracking reference, with and without a commit of its own', async () => {
    const onRemote = async (repo: string): Promise<void> => {
      await git(repo, ['symbolic-ref', 'HEAD', 'refs/remotes/origin/main']);
    };
    expect(await answerFor(cloned, onRemote)).toBe('unknown');
    expect(
      await answerFor(cloned, async (repo) => {
        await onRemote(repo);
        await commit(repo);
      }),
    ).toBe('unknown');
  });

  it('answers unknown for a local branch that is a symbolic reference, with and without a commit of its own', async () => {
    // A commit on a symbolic local branch moves the reference it names, so it
    // can look published even though it is new.
    // A clean clone with ordinary branches holds no commit of its own.
    expect(await answerFor(cloned)).toBe('none');
    const viaRemote = async (repo: string): Promise<void> => {
      await git(repo, ['symbolic-ref', 'refs/heads/side', 'refs/remotes/origin/main']);
      await git(repo, ['checkout', '-q', 'side']);
      await commit(repo);
      await git(repo, ['checkout', '-q', 'main']);
    };
    expect(
      await answerFor(cloned, async (repo) => {
        await viaRemote(repo);
        expect(await git(repo, ['log', '--format=%H', 'side', '--not', '--remotes'])).toBe('');
      }),
    ).toBe('unknown');

    const viaChain = async (repo: string): Promise<void> => {
      await git(repo, ['symbolic-ref', 'refs/heads/other', 'refs/remotes/origin/main']);
      await git(repo, ['symbolic-ref', 'refs/heads/side', 'refs/heads/other']);
      await git(repo, ['checkout', '-q', 'side']);
      await commit(repo);
      await git(repo, ['checkout', '-q', 'main']);
    };
    expect(
      await answerFor(cloned, async (repo) => {
        await viaChain(repo);
        expect(await git(repo, ['log', '--format=%H', 'side', '--not', '--remotes'])).toBe('');
      }),
    ).toBe('unknown');

    // A symbolic local branch with no commit of its own.
    expect(
      await answerFor(cloned, async (repo) => {
        await git(repo, ['symbolic-ref', 'refs/heads/side', 'refs/heads/main']);
      }),
    ).toBe('unknown');

    // The checked-out branch itself is symbolic, and HEAD follows the chain.
    expect(
      await answerFor(cloned, async (repo) => {
        await git(repo, ['symbolic-ref', 'refs/heads/main', 'refs/remotes/origin/main']);
        await commit(repo);
      }),
    ).toBe('unknown');
  });

  it('finds nothing in a clean clone with a detached HEAD', async () => {
    expect(
      await answerFor(cloned, async (repo) => {
        await git(repo, ['checkout', '-q', '--detach']);
      }),
    ).toBe('none');
  });

  it('finds a commit that is on no remote branch or tag', async () => {
    // A repository of its own, and a clone with a commit on its branch.
    expect(await answerFor((root) => repository(root))).toBe('present');
    expect(await answerFor(cloned, commit)).toBe('present');

    // On another branch than the one checked out.
    expect(
      await answerFor(cloned, async (repo) => {
        await git(repo, ['checkout', '-q', '-b', 'other']);
        await commit(repo);
        await git(repo, ['checkout', '-q', 'main']);
      }),
    ).toBe('present');

    // In a stash.
    expect(
      await answerFor(cloned, async (repo) => {
        await fs.writeFile(path.join(repo, 'work.txt'), 'work\n');
        await git(repo, ['add', '.']);
        await git(repo, ['stash', '-q']);
      }),
    ).toBe('present');
  });

  it('finds a commit on a detached head, in a reflog only, and one that nothing names', async () => {
    const detach = async (repo: string): Promise<void> => {
      await git(repo, ['checkout', '-q', '--detach']);
      await commit(repo);
    };
    expect(await answerFor(cloned, detach)).toBe('present');

    const leave = async (repo: string): Promise<void> => {
      await detach(repo);
      await git(repo, ['checkout', '-q', 'main']);
    };
    expect(await answerFor(cloned, leave)).toBe('present');

    const forget = async (repo: string): Promise<void> => {
      await leave(repo);
      await fs.rm(path.join(repo, '.git', 'logs'), { recursive: true });
    };
    expect(await answerFor(cloned, forget)).toBe('present');
  });

  it('finds a repository whose path holds a newline', async () => {
    expect(await answerFor((root) => repository(root, 'nested\nname'))).toBe('present');
  });

  it('finds a bare repository, and a repository inside another git folder', async () => {
    const bare = async (root: string): Promise<string> => cloneInto(root, await origin(), 'bare', ['--bare']);
    expect(await answerFor(bare)).toBe('present');

    // The git folder that a removed submodule leaves behind in a clean clone.
    expect(
      await answerFor(cloned, async (repo) => {
        const inner = await repository(await scratch());
        await fs.mkdir(path.join(repo, '.git', 'modules'));
        await fs.rename(path.join(inner, '.git'), path.join(repo, '.git', 'modules', 'inner'));
      }),
    ).toBe('present');
  });

  it('finds nothing in a clone without commits of its own', async () => {
    expect(await answerFor(empty)).toBe('none');
    expect(await answerFor(cloned)).toBe('none');
    expect(
      await answerFor(async (root) => cloneInto(root, `file://${await origin()}`, 'nested', ['--depth', '1'])),
    ).toBe('none');

    // Work that was pushed, with packed references.
    expect(
      await answerFor(cloned, async (repo) => {
        await commit(repo);
        await git(repo, ['push', '-q', 'origin', 'main']);
        await git(repo, ['pack-refs', '--all']);
      }),
    ).toBe('none');
  });

  it('searches a worktree that is named by a symbolic link', async () => {
    const root = await scratch();
    await repository(root);
    const link = path.join(await scratch(), 'link');
    await fs.symlink(root, link);
    expect(await readNestedCommits(executor, link)).toBe('present');
  });

  it('answers unknown for a commit that only a local tag or a fetch explains', async () => {
    expect(
      await answerFor(cloned, async (repo) => {
        await commit(repo);
        await git(repo, ['tag', 'v1']);
      }),
    ).toBe('unknown');
    expect(
      await answerFor(empty, async (repo) => {
        await git(repo, ['fetch', '-q', await origin(), 'main']);
        await git(repo, ['reset', '-q', '--hard', 'FETCH_HEAD']);
      }),
    ).toBe('unknown');
  });

  it('leaves out folders that are no repository', async () => {
    const root = await scratch();
    await fs.mkdir(path.join(root, 'plain', 'objects'), { recursive: true });
    await fs.mkdir(path.join(root, 'empty-git', '.git'), { recursive: true });
    await fs.mkdir(path.join(root, 'file'));
    await fs.writeFile(path.join(root, 'file', 'HEAD'), 'text\n');
    expect(await readNestedCommits(executor, root)).toBe('none');
  });

  it('answers unknown for a git folder that is a file or a symbolic link', async () => {
    // A linked worktree of a clean repository elsewhere.
    const clean = await cloned(await scratch());
    expect(
      await answerFor(async (root) => {
        await git(clean, ['worktree', 'add', '-q', '--detach', path.join(root, 'linked')]);
        return root;
      }),
    ).toBe('unknown');

    // A submodule of the worktree.
    expect(
      await answerFor(async (root) => {
        await git(root, ['init', '-q', '-b', 'main']);
        await git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', await origin(), 'sub']);
        return root;
      }),
    ).toBe('unknown');

    // A link to the git folder of a clean clone.
    const linked = await cloned(await scratch());
    expect(
      await answerFor(async (root) => {
        await fs.mkdir(path.join(root, 'nested'));
        await fs.symlink(path.join(linked, '.git'), path.join(root, 'nested', '.git'));
        return root;
      }),
    ).toBe('unknown');
  });

  it('answers unknown for a folder that only looks like a bare repository', async () => {
    const root = await scratch();
    await fs.mkdir(path.join(root, 'looks', 'objects'), { recursive: true });
    await fs.writeFile(path.join(root, 'looks', 'HEAD'), 'ref: refs/heads/main\n');
    expect(await readNestedCommits(executor, root)).toBe('unknown');
  });

  // Every change is made to a repository that answers `none` without it.
  const inGit = (file: string, text: string) => async (repo: string): Promise<void> => {
    const target = path.join(repo, '.git', file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
  };
  const noObject = '1'.repeat(40);

  it.each([
    ['a malformed branch', inGit('refs/heads/main', 'not-a-sha\n')],
    ['an empty branch file', inGit('refs/heads/main', '')],
    ['a malformed branch that is not checked out', inGit('refs/heads/other', 'not-a-sha\n')],
    ['a branch that names a missing object', inGit('refs/heads/other', `${noObject}\n`)],
    ['a reference that points at nothing', inGit('refs/heads/other', 'ref: refs/heads/gone\n')],
    ['malformed packed references', inGit('packed-refs', 'garbage\n')],
    ['a malformed reflog', inGit('logs/HEAD', 'garbage\n')],
    ['a malformed HEAD', inGit('HEAD', 'garbage\n')],
    ['a HEAD that names no branch', inGit('HEAD', 'ref: refs/heads/\n')],
    ['a HEAD outside the branches', inGit('HEAD', 'ref: refs/other/main\n')],
    ['a detached HEAD on a missing object', inGit('HEAD', `${noObject}\n`)],
    ['a stray object file', inGit('objects/11/garbage', 'x')],
    ['a lock', inGit('index.lock', '')],
    ['staged work', async (repo: string) => {
      await fs.writeFile(path.join(repo, 'work.txt'), 'work\n');
      await git(repo, ['add', '.']);
    }],
  ])('answers unknown for an empty repository with %s', async (_name, change) => {
    expect(await answerFor(empty, change)).toBe('unknown');
  });

  it.each([
    ['a malformed branch', inGit('refs/heads/other', 'not-a-sha\n')],
    ['a HEAD on a branch that does not exist', inGit('HEAD', 'ref: refs/heads/gone\n')],
    ['a reflog that names a missing object', inGit('logs/HEAD', `${noObject} ${noObject} t <t@t> 1 +0000\tx\n`)],
    ['objects borrowed from another repository', async (repo: string) => {
      const lender = path.join(await cloned(await scratch()), '.git', 'objects');
      await inGit('objects/info/alternates', `${lender}\n`)(repo);
    }],
    ['its own commit hidden behind the folder of another clone', async (repo: string) => {
      await commit(repo);
      await fs.rm(path.join(repo, '.git', 'logs'), { recursive: true });
      const other = path.join(await cloned(await scratch()), '.git');
      await inGit('commondir', `${other}\n`)(repo);
    }],
    ['a stray object file', inGit('objects/11/garbage', 'x')],
    ['an unreadable object', inGit(`objects/11/${'1'.repeat(38)}`, 'x')],
    ['a remote branch that follows a local one', async (repo: string) => {
      await commit(repo);
      await git(repo, ['symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
    }],
    ['another worktree', async (repo: string) => {
      // Its folder is gone; only the record inside the clone is left.
      const other = path.join(await scratch(), 'other');
      await git(repo, ['worktree', 'add', '-q', '--detach', other]);
      await fs.rm(other, { recursive: true });
    }],
  ])('answers unknown for a clean clone with %s', async (_name, change) => {
    expect(await answerFor(cloned, change)).toBe('unknown');
  });

  it('answers unknown for a repository git cannot read', async () => {
    // Git passes over an invalid folder and goes on above it, where the
    // worktree is a clean clone; that one must not be read instead.
    const root = await scratch();
    const worktree = await cloneInto(root, await origin());
    const nested = await repository(worktree);
    expect(await readNestedCommits(executor, worktree)).toBe('present');
    await fs.writeFile(path.join(nested, '.git', 'HEAD'), 'garbage\n');
    expect(await readNestedCommits(executor, worktree)).toBe('unknown');

    // The word the probe prints for such a repository is the same answer.
    expect(await readNestedCommits(host({ stdout: 'unread\n' }), root)).toBe('unknown');
  });

  it.skipIf(process.getuid?.() === 0).each(['.git', '.git/refs/heads', '.git/packed-refs', '.'])(
    'answers unknown when %s of a clean clone cannot be read (skipped for root: root reads every folder)',
    async (name) => {
      const root = await scratch();
      const clone = await cloned(root);
      await git(clone, ['pack-refs', '--all']);
      expect(await readNestedCommits(executor, root)).toBe('none');
      const target = path.join(clone, name);
      await fs.chmod(target, 0o000);
      try {
        expect(await readNestedCommits(executor, root)).toBe('unknown');
      } finally {
        await fs.chmod(target, 0o755);
      }
    },
  );

  it('starts none of the programs the settings of a nested repository name', async () => {
    const root = await scratch();
    const clone = await cloned(root);
    const ran = path.join(await scratch(), 'ran');
    const program = path.join(clone, 'program');
    await fs.writeFile(program, `#!/bin/sh\necho x >> '${ran}'\n`, { mode: 0o755 });
    for (const key of [
      'core.fsmonitor', 'core.sshCommand', 'core.pager', 'core.editor', 'core.alternateRefsCommand',
      'pager.rev-list', 'pager.for-each-ref', 'alias.rev-list', 'credential.helper', 'gpg.program',
      'diff.external', 'gc.recentObjectsHook',
    ]) {
      await git(clone, ['config', key, program]);
    }
    await git(clone, ['config', 'core.hooksPath', clone]);
    expect(await readNestedCommits(executor, root)).toBe('none');
    await expect(fs.access(ran)).rejects.toThrow();
  });

  it('passes the pinned settings to every git command of the probe', async () => {
    const root = await scratch();
    const clone = await cloned(root);
    await commit(clone);
    const bin = path.join(await scratch(), 'bin');
    const calls = path.join(await scratch(), 'git-calls');
    await fs.mkdir(bin);
    await fs.writeFile(calls, '');
    await fs.writeFile(
      path.join(bin, 'git'),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FLEET_NESTED_TEST_CALLS"\nPATH="$FLEET_NESTED_TEST_PATH"\nexport PATH\nexec git "$@"\n',
      { mode: 0o755 },
    );

    const originalPath = process.env['PATH'] ?? '';
    let argv: readonly string[] | undefined;
    const recording: CommandExecutorPort = {
      run: (command, options) => {
        argv = command;
        return executor.run(command, {
          ...options,
          env: {
            PATH: `${bin}${path.delimiter}${originalPath}`,
            FLEET_NESTED_TEST_PATH: originalPath,
            FLEET_NESTED_TEST_CALLS: calls,
          },
        });
      },
    };
    expect(await readNestedCommits(recording, root)).toBe('present');
    expect(argv).toBeDefined();
    const gitIndex = argv?.lastIndexOf('git') ?? -1;
    expect(gitIndex).toBeGreaterThan(0);
    // The shared pins come from their one list, whose own test spells them out; the settings of the probe are text here.
    const pinned = [
      '--no-optional-locks',
      ...CLONE_GIT_CONFIG_PINS,
      '-c', 'protocol.allow=never',
      '-c', 'core.commitGraph=false',
      '-c', 'core.multiPackIndex=false',
    ];
    expect(argv?.slice(gitIndex + 1)).toEqual(pinned);

    const prefix = `${pinned.join(' ')} --git-dir=`;
    const lines = (await fs.readFile(calls, 'utf8')).trimEnd().split('\n');
    expect(lines.length).toBe(7);
    expect(lines.map((line) => {
      expect(line.startsWith(prefix)).toBe(true);
      return /^\S+ (\S+)/.exec(line.slice(prefix.length))?.[1];
    })).toEqual([
      'count-objects',
      'for-each-ref',
      'symbolic-ref',
      'rev-parse',
      'cat-file',
      'rev-list',
      'rev-list',
    ]);
  });

  it('reads the repository itself whatever the environment of the caller names', async () => {
    const root = await scratch();
    await repository(root);
    const other = await repository(await scratch(), 'other', false);
    const misled: CommandExecutorPort = {
      run: (argv, options) =>
        executor.run(argv, {
          ...options,
          env: {
            GIT_DIR: path.join(other, '.git'),
            GIT_COMMON_DIR: path.join(other, '.git'),
            GIT_OBJECT_DIRECTORY: path.join(other, '.git', 'objects'),
          },
        }),
    };
    expect(await readNestedCommits(misled, root)).toBe('present');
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
    for (let index = 0; index < 200; index += 1) {
      await fs.mkdir(path.join(root, `r${String(index)}`, '.git'), { recursive: true });
    }
    expect(await readNestedCommits(executor, root)).toBe('none');
    await fs.mkdir(path.join(root, 'r200', '.git'), { recursive: true });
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

  it('refuses valid output over the byte limit before it is split', () => {
    // Valid words over 64 KiB would also exceed the repository cap, so the
    // answer alone cannot show that the byte check came first.
    const split = vi.spyOn(String.prototype, 'split');
    try {
      expect(decodeNestedCommitsOutput('own\n'.repeat(20_000))).toBe('unknown');
      expect(split).not.toHaveBeenCalled();
    } finally {
      split.mockRestore();
    }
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
