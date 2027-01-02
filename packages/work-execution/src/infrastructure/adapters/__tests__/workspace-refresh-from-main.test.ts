/**
 * BASE1b: `WorkspaceAdapter.refreshFromMain`. The refusal and unknown paths run
 * against a scripted executor (so the commands issued are asserted); the git
 * behaviour (replaying the lane's commits onto `origin/main`, the clean abort
 * on a conflict, the replay after a landed refresh) runs against real
 * repositories in a temporary directory with an identity set per command.
 */

import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { RefreshFromMainRequest } from '../../../application/ports/out/WorkspacePort.out-port.js';

const execFileAsync = promisify(execFile);

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const WORKTREE = '/tmp/fleet-example-worktrees/refresh';
const BRANCH_REF = 'refs/heads/fleet/run-example';

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Example Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example Committer',
  GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const ok = (stdout = ''): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const exit = (exitCode: number, stdout = ''): CommandRunResult => ({ exitCode, signal: null, stdout, stderr: '' });

/** The git subcommand of one pinned argv (`env ... git -C <path> -c k=v ... <subcommand> ...`). */
function subcommandOf(argv: readonly string[]): string {
  let index = argv.indexOf('-C') + 2;
  while (argv[index] === '-c') {
    index += 2;
  }
  return argv.slice(index).join(' ');
}

interface Scripted {
  readonly executor: CommandExecutorPort;
  readonly commands: string[];
}

/** An executor answering per git subcommand text (prefix match); anything unlisted is a failure. */
function scripted(answers: Record<string, CommandRunResult | 'throw'>): Scripted {
  const commands: string[] = [];
  const executor: CommandExecutorPort = {
    async run(argv) {
      const command = subcommandOf(argv);
      commands.push(command);
      const key = Object.keys(answers).find((candidate) => command === candidate || command.startsWith(candidate + ' '));
      const answer = key === undefined ? undefined : answers[key];
      if (answer === 'throw') {
        throw new Error('executor fault');
      }
      return answer ?? exit(1);
    },
  };
  return { executor, commands };
}

const CONFIG_READ = 'config -z --local --includes --name-only --list';

const CLEAN: Record<string, CommandRunResult | 'throw'> = {
  [CONFIG_READ]: ok(''),
  'status --porcelain': ok(''),
  'ls-files -z --stage': ok(''),
  'rev-parse --verify -q MERGE_HEAD': exit(1),
  'rev-parse --verify -q REBASE_HEAD': exit(1),
  'rev-parse --verify -q CHERRY_PICK_HEAD': exit(1),
  'symbolic-ref -q HEAD': ok(BRANCH_REF + '\n'),
  'rev-parse --verify HEAD^{commit}': ok(SHA_B + '\n'),
};

function adapterOver(executor: CommandExecutorPort): WorkspaceAdapter {
  return new WorkspaceAdapter({ executor });
}

const validRequest: RefreshFromMainRequest = {
  worktreePath: WORKTREE,
  oldBaseCommit: SHA_A,
  headCommit: SHA_B,
};

describe('WorkspaceAdapter refreshFromMain, scripted executor', () => {
  it('refuses malformed refreshFromMain request without running git', async () => {
    const { executor, commands } = scripted({});
    const adapter = adapterOver(executor);
    const throwing = {
      get worktreePath(): string {
        throw new Error('hostile getter');
      },
      oldBaseCommit: SHA_A,
    };
    const malformed: unknown[] = [
      null,
      undefined,
      'not a request',
      throwing,
      { ...validRequest, worktreePath: 'relative/path' },
      { ...validRequest, worktreePath: '/' },
      { ...validRequest, oldBaseCommit: 'A'.repeat(40) },
      { ...validRequest, oldBaseCommit: 'a'.repeat(39) },
      { ...validRequest, headCommit: 'z'.repeat(40) },
      { ...validRequest, recordedHost: 'host' },
    ];
    for (const request of malformed) {
      expect(await adapter.refreshFromMain(request as RefreshFromMainRequest)).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(commands).toEqual([]);
  });

  it('refuses refreshFromMain on dirty, merge-state, detached, or moved head', async () => {
    const cases: readonly [Record<string, CommandRunResult>, string][] = [
      [{ 'status --porcelain': ok(' M src/file.ts\n') }, 'dirty-worktree'],
      [{ 'status --porcelain': ok('?? scratch.txt\n') }, 'dirty-worktree'],
      [{ 'rev-parse --verify -q MERGE_HEAD': ok(SHA_C + '\n') }, 'merge-state-present'],
      [{ 'rev-parse --verify -q REBASE_HEAD': ok(SHA_C + '\n') }, 'merge-state-present'],
      [{ 'rev-parse --verify -q CHERRY_PICK_HEAD': ok(SHA_C + '\n') }, 'merge-state-present'],
      [{ 'symbolic-ref -q HEAD': exit(1) }, 'detached-head'],
    ];
    for (const [override, reason] of cases) {
      const { executor, commands } = scripted({ ...CLEAN, ...override });
      expect(await adapterOver(executor).refreshFromMain(validRequest)).toEqual({ outcome: 'refused', reason });
      // Nothing that writes ran before the refusal.
      expect(commands.some((command) => /^(fetch|checkout|cherry-pick|update-ref)/.test(command))).toBe(false);
    }
    // The recorded head differs from HEAD: refused as moved, after the fetch and the ancestry read, before any write.
    const moved = scripted({
      ...CLEAN,
      'fetch': ok(),
      'rev-parse --verify refs/remotes/origin/main^{commit}': ok(SHA_C + '\n'),
      ['merge-base --is-ancestor ' + SHA_C + ' ' + SHA_B]: exit(1),
    });
    expect(await adapterOver(moved.executor).refreshFromMain({ ...validRequest, headCommit: SHA_A })).toEqual({
      outcome: 'refused',
      reason: 'head-moved',
    });
    expect(moved.commands.some((command) => /^(checkout|cherry-pick|update-ref)/.test(command))).toBe(false);
  });

  it('returns unknown on executor timeout or missing exit code', async () => {
    const timeout: CommandRunResult = { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', error: 'timed out', errorCode: 'timeout' };
    const noExit: CommandRunResult = { exitCode: null, signal: null, stdout: '', stderr: '' };
    for (const answer of [timeout, noExit] as const) {
      for (const failing of ['status --porcelain', 'fetch', 'rev-parse --verify refs/remotes/origin/main^{commit}']) {
        const script = {
          ...CLEAN,
          'fetch': ok(),
          'rev-parse --verify refs/remotes/origin/main^{commit}': ok(SHA_C + '\n'),
          [failing]: answer,
        };
        const { executor, commands } = scripted(script);
        expect(await adapterOver(executor).refreshFromMain(validRequest)).toMatchObject({ outcome: 'unknown' });
        // The unanswered command is the one that was reached.
        expect(commands.at(-1)?.startsWith(failing)).toBe(true);
      }
    }
    // A thrown executor fault and an unresolvable host are unknown too, never an escape.
    const faulty = scripted({ ...CLEAN, 'status --porcelain': 'throw' });
    expect(await adapterOver(faulty.executor).refreshFromMain(validRequest)).toMatchObject({ outcome: 'unknown' });
    const hostless = new WorkspaceAdapter({
      executor: scripted({}).executor,
      executorForRecordedHost: () => ({ ok: false, reason: 'no such host' }),
    } as never);
    const host = { kind: 'opencode', remotePort: 1, host: null, hostName: 'nowhere', agent: null, model: null, variant: null };
    expect(await hostless.refreshFromMain({ ...validRequest, recordedHost: host as never })).toMatchObject({ outcome: 'unknown' });
  });

  it('an unreadable configuration is unknown and changes nothing', async () => {
    const timedOut: CommandRunResult = { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', error: 'timed out' };
    for (const answer of [exit(128), timedOut, 'throw'] as const) {
      const { executor, commands } = scripted({ ...CLEAN, [CONFIG_READ]: answer });
      expect(await adapterOver(executor).refreshFromMain(validRequest)).toEqual({
        outcome: 'unknown',
        reason: 'worktree configuration could not be read',
      });
      expect(commands).toEqual([CONFIG_READ]);
    }
  });
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** The real executor: one argv through `execFile`, never a shell, with the identity set. */
const realExecutor: CommandExecutorPort = {
  async run(argv) {
    try {
      const { stdout, stderr } = await execFileAsync(argv[0]!, argv.slice(1), {
        env: { ...process.env, ...GIT_IDENTITY },
      });
      return { exitCode: 0, signal: null, stdout, stderr };
    } catch (error) {
      const failure = error as { code?: unknown; stdout?: string; stderr?: string };
      return {
        exitCode: typeof failure.code === 'number' ? failure.code : null,
        signal: null,
        stdout: failure.stdout ?? '',
        stderr: failure.stderr ?? '',
      };
    }
  },
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, ...GIT_IDENTITY }, encoding: 'utf8' }).trim();
}

interface Repos {
  readonly origin: string;
  readonly worktree: string;
  readonly baseCommit: string;
}

/** An origin with one commit on main, and a clone on a lane branch cut from that commit. */
function makeRepos(): Repos {
  const root = mkdtempSync(join(tmpdir(), 'fleet-refresh-'));
  roots.push(root);
  const origin = join(root, 'origin');
  const worktree = join(root, 'worktree');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', origin], { env: { ...process.env, ...GIT_IDENTITY } });
  writeFileSync(join(origin, 'shared.txt'), 'base\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '--quiet', '-m', 'base');
  execFileSync('git', ['clone', '--quiet', origin, worktree], { env: { ...process.env, ...GIT_IDENTITY } });
  git(worktree, 'checkout', '--quiet', '-b', 'fleet/run-example');
  return { origin, worktree, baseCommit: git(worktree, 'rev-parse', 'HEAD') };
}

function commitFile(dir: string, file: string, content: string, message: string): string {
  writeFileSync(join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** The real executor, keeping the git subcommand of every argv it runs. */
function recording(): Scripted {
  const commands: string[] = [];
  const executor: CommandExecutorPort = {
    async run(argv, options) {
      commands.push(subcommandOf(argv));
      return realExecutor.run(argv, options);
    },
  };
  return { executor, commands };
}

describe('WorkspaceAdapter refreshFromMain, real git', () => {
  it('refuses a worktree with an untrusted setting before the first git command', async () => {
    for (const key of ['filter.example.smudge', 'merge.example.driver']) {
      const { origin, worktree, baseCommit } = makeRepos();
      const laneHead = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
      commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');
      git(worktree, 'config', key, 'cat');
      const { executor, commands } = recording();

      const result = await adapterOver(executor).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
      });

      expect(result).toEqual({ outcome: 'refused', reason: 'git-refused' });
      expect(commands).toEqual([CONFIG_READ]);
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
      expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
    }
  }, 30_000);

  it('cherry-picks lane commits onto origin/main', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const lane1 = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    const lane2 = commitFile(worktree, 'lane-two.txt', 'two\n', 'lane two');
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');

    const result = await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
      worktreePath: worktree,
      oldBaseCommit: baseCommit,
      headCommit: lane2,
    });

    expect(result).toMatchObject({ outcome: 'refreshed', newBaseCommit: newMain });
    if (result.outcome !== 'refreshed') {
      throw new Error('expected a refreshed result');
    }
    // The branch holds exactly the two lane commits on top of the new main, in order, and is checked out.
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(result.newHeadCommit);
    expect(git(worktree, 'rev-parse', 'fleet/run-example')).toBe(result.newHeadCommit);
    expect(git(worktree, 'rev-list', '--reverse', `${newMain}..HEAD`).split('\n')).toHaveLength(2);
    expect(git(worktree, 'log', '--reverse', '--format=%s', `${newMain}..HEAD`)).toBe('lane one\nlane two');
    expect(git(worktree, 'merge-base', '--is-ancestor', newMain, 'HEAD') ?? '').toBe('');
    expect(git(worktree, 'show', 'HEAD:main-only.txt')).toBe('moved');
    expect(git(worktree, 'show', 'HEAD:lane-two.txt')).toBe('two');
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    // The lane's own commits were replayed, never merged: no merge commit, and the old commits are not ancestors.
    expect(git(worktree, 'rev-list', '--merges', `${newMain}..HEAD`)).toBe('');
    expect(() => git(worktree, 'merge-base', '--is-ancestor', lane1, 'HEAD')).toThrow();
  }, 30_000);

  it('replays the non-merge commits of a lane that holds a merge commit, without the merge itself', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    git(worktree, 'checkout', '--quiet', '-b', 'side', baseCommit);
    commitFile(worktree, 'side.txt', 'side\n', 'side work');
    git(worktree, 'checkout', '--quiet', 'fleet/run-example');
    git(worktree, 'merge', '--quiet', '--no-ff', '-m', 'merge side', 'side');
    const laneHead = git(worktree, 'rev-parse', 'HEAD');
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');

    const result = await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
      worktreePath: worktree,
      oldBaseCommit: baseCommit,
      headCommit: laneHead,
    });

    expect(result).toMatchObject({ outcome: 'refreshed', newBaseCommit: newMain });
    expect(git(worktree, 'log', '--reverse', '--format=%s', `${newMain}..HEAD`).split('\n').sort()).toEqual(['lane one', 'side work']);
    expect(git(worktree, 'rev-list', '--merges', `${newMain}..HEAD`)).toBe('');
    expect(git(worktree, 'show', 'HEAD:side.txt')).toBe('side');
    expect(git(worktree, 'show', 'HEAD:lane-one.txt')).toBe('one');
  }, 30_000);

  it('refreshes a lane with no commits of its own to the new main', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');

    const { executor, commands } = recording();

    expect(
      await adapterOver(executor).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: baseCommit,
      }),
    ).toEqual({ outcome: 'refreshed', newBaseCommit: newMain, newHeadCommit: newMain });
    expect(commands[0]).toBe(CONFIG_READ);
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
  }, 30_000);

  it('aborts cherry-pick cleanly and returns conflict', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const laneHead = commitFile(worktree, 'shared.txt', 'lane edit\n', 'lane edits shared');
    commitFile(origin, 'shared.txt', 'main edit\n', 'main edits shared');

    const result = await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
      worktreePath: worktree,
      oldBaseCommit: baseCommit,
      headCommit: laneHead,
    });

    expect(result).toEqual({ outcome: 'conflict' });
    // Restored: the branch is checked out at its old head, clean, with no pick in progress.
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
    expect(git(worktree, 'rev-parse', 'fleet/run-example')).toBe(laneHead);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(() => git(worktree, 'rev-parse', '--verify', '-q', 'CHERRY_PICK_HEAD')).toThrow();
  }, 30_000);

  describe('barrel-only replay conflicts (CRI C9)', () => {
    const BARREL = 'packages/work-execution/src/domain/index.ts';
    const REGEN = [
      'sh',
      '-c',
      "d=packages/work-execution/src/domain; { echo '// @generated by @hexagen/sync'; echo; for f in $(ls $d | grep -v '^index.ts$' | sort); do echo \"export * from './$f';\"; done; } > $d/index.ts",
    ];

    function barrelRepos(): Repos {
      const root = mkdtempSync(join(tmpdir(), 'fleet-refresh-barrel-'));
      roots.push(root);
      const origin = join(root, 'origin');
      const worktree = join(root, 'worktree');
      execFileSync('git', ['init', '--quiet', '--initial-branch=main', origin], { env: { ...process.env, ...GIT_IDENTITY } });
      execFileSync('mkdir', ['-p', join(origin, 'packages/work-execution/src/domain')]);
      writeFileSync(join(origin, 'packages/work-execution/src/domain/a.ts'), 'export {};\n');
      writeFileSync(join(origin, BARREL), "// @generated by @hexagen/sync\n\nexport * from './a.ts';\n");
      git(origin, 'add', '-A');
      git(origin, 'commit', '--quiet', '-m', 'base');
      execFileSync('git', ['clone', '--quiet', origin, worktree], { env: { ...process.env, ...GIT_IDENTITY } });
      git(worktree, 'checkout', '--quiet', '-b', 'fleet/run-example');
      return { origin, worktree, baseCommit: git(worktree, 'rev-parse', 'HEAD') };
    }

    function addExport(dir: string, name: string): string {
      writeFileSync(join(dir, 'packages/work-execution/src/domain', name), 'export {};\n');
      writeFileSync(
        join(dir, BARREL),
        "// @generated by @hexagen/sync\n\nexport * from './a.ts';\n" + `export * from './${name}';\n`,
      );
      git(dir, 'add', '-A');
      git(dir, 'commit', '--quiet', '-m', 'add ' + name);
      return git(dir, 'rev-parse', 'HEAD');
    }

    const listText = (...names: string[]): string =>
      ['// @generated by @hexagen/sync', '', ...names.map((name) => `export * from "./${name}.js";`), ''].join('\n');

    function listRepos(names: readonly string[]): Repos {
      const root = mkdtempSync(join(tmpdir(), 'fleet-refresh-list-'));
      roots.push(root);
      const origin = join(root, 'origin');
      const worktree = join(root, 'worktree');
      execFileSync('git', ['init', '--quiet', '--initial-branch=main', origin], { env: { ...process.env, ...GIT_IDENTITY } });
      execFileSync('mkdir', ['-p', join(origin, 'packages/work-execution/src/domain')]);
      for (const name of names) {
        writeFileSync(join(origin, 'packages/work-execution/src/domain', `${name}.ts`), 'export {};\n');
      }
      writeFileSync(join(origin, BARREL), listText(...names));
      git(origin, 'add', '-A');
      git(origin, 'commit', '--quiet', '-m', 'base');
      execFileSync('git', ['clone', '--quiet', origin, worktree], { env: { ...process.env, ...GIT_IDENTITY } });
      git(worktree, 'checkout', '--quiet', '-b', 'fleet/run-example');
      return { origin, worktree, baseCommit: git(worktree, 'rev-parse', 'HEAD') };
    }

    const inputExecutor: CommandExecutorPort = {
      async run(argv, options) {
        if (options?.input !== undefined) {
          try {
            const stdout = execFileSync(argv[0]!, argv.slice(1), {
              env: { ...process.env, ...GIT_IDENTITY },
              input: options.input,
              encoding: 'utf8',
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            return { exitCode: 0, signal: null, stdout, stderr: '' };
          } catch (error) {
            const failure = error as { code?: unknown; stdout?: string; stderr?: string };
            return {
              exitCode: typeof failure.code === 'number' ? failure.code : null,
              signal: null,
              stdout: failure.stdout ?? '',
              stderr: failure.stderr ?? '',
            };
          }
        }
        return realExecutor.run(argv, options);
      },
    };

    it('regenerates the barrels so two concurrent export additions merge', async () => {
      const { origin, worktree, baseCommit } = barrelRepos();
      const laneHead = addExport(worktree, 'lane.ts');
      const newMain = addExport(origin, 'main.ts');

      const result = await new WorkspaceAdapter({ executor: realExecutor, barrelRegenerationArgv: REGEN }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
      });

      expect(result).toMatchObject({ outcome: 'refreshed', newBaseCommit: newMain });
      expect(git(worktree, 'show', 'HEAD:' + BARREL)).toBe(
        "// @generated by @hexagen/sync\n\nexport * from './a.ts';\nexport * from './lane.ts';\nexport * from './main.ts';",
      );
      expect(git(worktree, 'show', 'HEAD:packages/work-execution/src/domain/lane.ts')).toBe('export {};');
      expect(git(worktree, 'status', '--porcelain')).toBe('');
      expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
      expect(git(worktree, 'rev-list', '--merges', `${newMain}..HEAD`)).toBe('');
    }, 60_000);

    it('keeps a conflict and restores the branch when regeneration fails', async () => {
      const { origin, worktree, baseCommit } = barrelRepos();
      const laneHead = addExport(worktree, 'lane.ts');
      addExport(origin, 'main.ts');

      const result = await new WorkspaceAdapter({ executor: realExecutor, barrelRegenerationArgv: ['false'] }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
      });

      expect(result).toEqual({ outcome: 'conflict' });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
      expect(git(worktree, 'status', '--porcelain')).toBe('');
    }, 60_000);

    it('keeps the conflict when a nested repository is checked out during regeneration', async () => {
      const { origin, worktree } = barrelRepos();
      git(origin, 'update-index', '--add', '--cacheinfo', `160000,${git(origin, 'rev-parse', 'HEAD')},nested`);
      git(origin, 'commit', '--quiet', '-m', 'nested');
      git(worktree, 'pull', '--quiet', '--ff-only', 'origin', 'main');
      const baseCommit = git(worktree, 'rev-parse', 'HEAD');
      const laneHead = addExport(worktree, 'lane.ts');
      // `add -A` in the origin would drop the absent nested entry: keep its folder.
      execFileSync('mkdir', ['-p', join(origin, 'nested')]);
      addExport(origin, 'main.ts');

      const { executor, commands } = recording();
      const result = await new WorkspaceAdapter({
        executor,
        barrelRegenerationArgv: ['sh', '-c', `${REGEN[2]}; git init --quiet nested`],
      }).refreshFromMain({ worktreePath: worktree, oldBaseCommit: baseCommit, headCommit: laneHead });

      expect(git(worktree, 'ls-files', '--stage', 'nested')).toContain('160000');
      // The start of the refresh, before and after the regeneration.
      const statuses = commands.filter((command) => command.includes('status --porcelain'));
      expect(statuses).toHaveLength(3);
      for (const status of statuses) expect(status).toContain('--ignore-submodules=dirty');
      expect(result).toEqual({ outcome: 'conflict' });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
    }, 60_000);

    it('does not regenerate when a non-barrel file conflicts too', async () => {
      const { origin, worktree, baseCommit } = barrelRepos();
      writeFileSync(join(worktree, 'packages/work-execution/src/domain/a.ts'), 'lane\n');
      const laneHead = addExport(worktree, 'lane.ts');
      writeFileSync(join(origin, 'packages/work-execution/src/domain/a.ts'), 'main\n');
      addExport(origin, 'main.ts');

      const result = await new WorkspaceAdapter({ executor: realExecutor, barrelRegenerationArgv: REGEN }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
      });

      expect(result).toEqual({ outcome: 'conflict' });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
    }, 60_000);

    const STRAY = [
      'sh',
      '-c',
      "d=packages/work-execution/src/domain; { echo '// @generated by @hexagen/sync'; echo; for f in $(ls $d | grep -v '^index.ts$' | sort); do echo \"export * from './$f';\"; done; } > $d/index.ts; echo x > stray.txt; echo changed > packages/work-execution/src/domain/a.ts",
    ];

    it('aborts and parks when sync changes a file other than the conflicted barrels, leaving a clean worktree', async () => {
      const { origin, worktree, baseCommit } = barrelRepos();
      const laneHead = addExport(worktree, 'lane.ts');
      addExport(origin, 'main.ts');

      const result = await new WorkspaceAdapter({ executor: realExecutor, barrelRegenerationArgv: STRAY }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
      });

      expect(result).toEqual({ outcome: 'conflict' });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
      expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    }, 60_000);

    it('leaves a clean worktree when sync writes partially and then fails', async () => {
      const { origin, worktree, baseCommit } = barrelRepos();
      const laneHead = addExport(worktree, 'lane.ts');
      addExport(origin, 'main.ts');

      const result = await new WorkspaceAdapter({
        executor: realExecutor,
        barrelRegenerationArgv: ['sh', '-c', 'echo x > stray.txt; echo broken > packages/work-execution/src/domain/index.ts; exit 3'],
      }).refreshFromMain({ worktreePath: worktree, oldBaseCommit: baseCommit, headCommit: laneHead });

      expect(result).toEqual({ outcome: 'conflict' });
      expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('');
      expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
    }, 60_000);

    it('regenerates a package-root barrel whose generated header carries hexagen\'s descriptive suffix', async () => {
      const root = 'packages/merge-coordination/src/index.ts';
      const header = '// @generated by @hexagen/sync \u2014 re-export context layers for composition roots.';
      const { origin, worktree, baseCommit } = barrelRepos();
      for (const dir of [origin, worktree]) {
        execFileSync('mkdir', ['-p', join(dir, 'packages/merge-coordination/src')]);
      }
      writeFileSync(join(origin, root), header + '\n\nexport * from "./domain/index.js";\n');
      git(origin, 'add', '-A');
      git(origin, 'commit', '--quiet', '-m', 'root barrel');
      git(worktree, 'fetch', '--quiet', 'origin');
      git(worktree, 'reset', '--quiet', '--hard', 'origin/main');
      const base = git(worktree, 'rev-parse', 'HEAD');
      writeFileSync(join(worktree, root), header + '\n\nexport * from "./domain/index.js";\nexport * from "./lane/index.js";\n');
      git(worktree, 'commit', '--quiet', '-am', 'lane root');
      const laneHead = git(worktree, 'rev-parse', 'HEAD');
      writeFileSync(join(origin, root), header + '\n\nexport * from "./domain/index.js";\nexport * from "./main/index.js";\n');
      git(origin, 'commit', '--quiet', '-am', 'main root');
      void baseCommit;
      const final = header + '\n\nexport * from "./domain/index.js";\nexport * from "./lane/index.js";\nexport * from "./main/index.js";';

      const result = await new WorkspaceAdapter({
        executor: realExecutor,
        barrelRegenerationArgv: ['sh', '-c', "printf '%s\\n' '" + final.split('\n').join("' '") + "' > " + root],
      }).refreshFromMain({ worktreePath: worktree, oldBaseCommit: base, headCommit: laneHead });

      expect(result.outcome).toBe('refreshed');
      expect(git(worktree, 'show', 'HEAD:' + root).split('\n')[0]).toBe(header);
      expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    }, 60_000);

    it('refuses regeneration when a conflicted barrel header has an empty or whitespace-only description', async () => {
      const marker = '// @generated by @hexagen/sync';
      const valid = marker;
      const cases: readonly (readonly [string, string])[] = [
        [marker + ' \u2014 ', marker + ' \u2014 '],
        [marker + ' \u2014   ', marker + ' \u2014   '],
        [marker + ' \u2014 ', valid],
        [valid, marker + ' \u2014   '],
      ];
      for (const [laneHeader, mainHeader] of cases) {
        const { origin, worktree, baseCommit } = barrelRepos();
        const write = (dir: string, header: string, name: string): string => {
          writeFileSync(join(dir, 'packages/work-execution/src/domain', name), 'export {};\n');
          writeFileSync(join(dir, BARREL), header + "\n\nexport * from './a.ts';\n" + `export * from './${name}';\n`);
          git(dir, 'add', '-A');
          git(dir, 'commit', '--quiet', '-m', 'add ' + name);
          return git(dir, 'rev-parse', 'HEAD');
        };
        const laneHead = write(worktree, laneHeader, 'lane.ts');
        write(origin, mainHeader, 'main.ts');

        const result = await new WorkspaceAdapter({ executor: realExecutor, barrelRegenerationArgv: REGEN }).refreshFromMain({
          worktreePath: worktree,
          oldBaseCommit: baseCommit,
          headCommit: laneHead,
        });

        expect(result).toEqual({ outcome: 'conflict' });
        expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
        expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
        expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('');
        expect(() => git(worktree, 'rev-parse', '--verify', '-q', 'CHERRY_PICK_HEAD')).toThrow();
      }
    }, 120_000);

    it('never resolves a hand-written index.ts conflict by regeneration or by dropping the lane edit', async () => {
      const { origin, worktree, baseCommit } = barrelRepos();
      const hand = 'packages/shared/src/index.ts';
      for (const dir of [origin, worktree]) {
        execFileSync('mkdir', ['-p', join(dir, 'packages/shared/src')]);
        writeFileSync(join(dir, hand), "export const a = 1;\n");
      }
      git(origin, 'add', '-A');
      git(origin, 'commit', '--quiet', '-m', 'hand base');
      git(worktree, 'fetch', '--quiet', 'origin');
      git(worktree, 'reset', '--quiet', '--hard', 'origin/main');
      const base = git(worktree, 'rev-parse', 'HEAD');
      writeFileSync(join(worktree, hand), 'export const a = 2; // lane\n');
      git(worktree, 'commit', '--quiet', '-am', 'lane edit');
      const laneHead = git(worktree, 'rev-parse', 'HEAD');
      writeFileSync(join(origin, hand), 'export const a = 3; // main\n');
      git(origin, 'commit', '--quiet', '-am', 'main edit');
      void baseCommit;

      const result = await new WorkspaceAdapter({ executor: realExecutor, barrelRegenerationArgv: REGEN }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: base,
        headCommit: laneHead,
      });

      expect(result).toEqual({ outcome: 'conflict' });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
      expect(git(worktree, 'show', 'HEAD:' + hand)).toBe('export const a = 2; // lane');
    }, 60_000);

    it.each(['merge-rule-checks', 'merge-rule-description'])(
      'joins the lines that main and the lane added at the same place: %s',
      async (laneName) => {
        const baseNames = ['merge-queue-settle', 'merge-train-candidate'];
        const { origin, worktree, baseCommit } = listRepos(baseNames);
        // lane adds laneName
        writeFileSync(join(worktree, `packages/work-execution/src/domain/${laneName}.ts`), 'export {};\n');
        writeFileSync(join(worktree, BARREL), listText('merge-queue-settle', laneName, 'merge-train-candidate'));
        git(worktree, 'add', '-A');
        git(worktree, 'commit', '--quiet', '-m', 'lane adds');
        const laneHead = git(worktree, 'rev-parse', 'HEAD');
        // main adds merge-rule-size
        writeFileSync(join(origin, 'packages/work-execution/src/domain/merge-rule-size.ts'), 'export {};\n');
        writeFileSync(join(origin, BARREL), listText('merge-queue-settle', 'merge-rule-size', 'merge-train-candidate'));
        git(origin, 'add', '-A');
        git(origin, 'commit', '--quiet', '-m', 'main adds');
        const newMain = git(origin, 'rev-parse', 'HEAD');

        const result = await new WorkspaceAdapter({ executor: inputExecutor, barrelRegenerationArgv: ['false'] }).refreshFromMain({
          worktreePath: worktree,
          oldBaseCommit: baseCommit,
          headCommit: laneHead,
        });

        expect(result).toMatchObject({ outcome: 'refreshed', newBaseCommit: newMain });
        const expectedNames = [laneName, 'merge-rule-size'].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
        const all = ['merge-queue-settle', ...expectedNames, 'merge-train-candidate'].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
        expect(git(worktree, 'show', 'HEAD:' + BARREL)).toBe(listText(...all).trimEnd());
        expect(git(worktree, 'show', `HEAD:packages/work-execution/src/domain/${laneName}.ts`)).toBe('export {};');
        expect(git(worktree, 'show', 'HEAD:packages/work-execution/src/domain/merge-rule-size.ts')).toBe('export {};');
        expect(git(worktree, 'status', '--porcelain')).toBe('');
        expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
        expect(git(worktree, 'rev-list', '--merges', `${newMain}..HEAD`)).toBe('');
      },
      60_000,
    );

    it('keeps the conflict when a side removed a line of the list', async () => {
      const baseNames = ['merge-queue-settle', 'merge-train-candidate'];
      const { origin, worktree, baseCommit } = listRepos(baseNames);
      // lane adds one
      writeFileSync(join(worktree, 'packages/work-execution/src/domain/merge-rule-checks.ts'), 'export {};\n');
      writeFileSync(join(worktree, BARREL), listText('merge-queue-settle', 'merge-rule-checks', 'merge-train-candidate'));
      git(worktree, 'add', '-A');
      git(worktree, 'commit', '--quiet', '-m', 'lane adds');
      const laneHead = git(worktree, 'rev-parse', 'HEAD');
      // main removes the first line and adds one
      writeFileSync(join(origin, 'packages/work-execution/src/domain/merge-rule-size.ts'), 'export {};\n');
      writeFileSync(join(origin, BARREL), listText('merge-rule-size', 'merge-train-candidate'));
      git(origin, 'add', '-A');
      git(origin, 'commit', '--quiet', '-m', 'main removes and adds');

      const result = await new WorkspaceAdapter({ executor: inputExecutor, barrelRegenerationArgv: ['false'] }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
      });

      expect(result).toEqual({ outcome: 'conflict' });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
    }, 60_000);

    it.each(['update-index', 'checkout-index'])(
      'restores the branch when the joined list cannot be written: %s',
      async (failingCommand) => {
        const baseNames = ['merge-queue-settle', 'merge-train-candidate'];
        const { origin, worktree, baseCommit } = listRepos(baseNames);
        // lane adds merge-rule-checks
        writeFileSync(join(worktree, 'packages/work-execution/src/domain/merge-rule-checks.ts'), 'export {};\n');
        writeFileSync(join(worktree, BARREL), listText('merge-queue-settle', 'merge-rule-checks', 'merge-train-candidate'));
        git(worktree, 'add', '-A');
        git(worktree, 'commit', '--quiet', '-m', 'lane adds');
        const laneHead = git(worktree, 'rev-parse', 'HEAD');
        // main adds merge-rule-size
        writeFileSync(join(origin, 'packages/work-execution/src/domain/merge-rule-size.ts'), 'export {};\n');
        writeFileSync(join(origin, BARREL), listText('merge-queue-settle', 'merge-rule-size', 'merge-train-candidate'));
        git(origin, 'add', '-A');
        git(origin, 'commit', '--quiet', '-m', 'main adds');

        let met = 0;
        const executor: CommandExecutorPort = {
          async run(argv, options) {
            const cmd = argv.includes('update-index')
              ? 'update-index'
              : argv.includes('checkout-index')
                ? 'checkout-index'
                : null;
            if (cmd === failingCommand) {
              // only fail the specific conflict-resolution command on the barrel path
              const isBarrelOp =
                (failingCommand === 'update-index' && argv.includes('--cacheinfo')) ||
                (failingCommand === 'checkout-index' && argv.includes('-f'));
              if (isBarrelOp && argv.some((a) => a.includes('domain/index.ts'))) {
                met += 1;
                return { exitCode: 1, signal: null, stdout: '', stderr: 'boom' };
              }
            }
            return inputExecutor.run(argv, options);
          },
        };

        const result = await new WorkspaceAdapter({ executor, barrelRegenerationArgv: ['false'] }).refreshFromMain({
          worktreePath: worktree,
          oldBaseCommit: baseCommit,
          headCommit: laneHead,
        });

        expect(result).toEqual({ outcome: 'conflict' });
        expect(met).toBe(1);
        expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
        expect(git(worktree, 'status', '--porcelain')).toBe('');
        expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
      },
      60_000,
    );

    it.each(['show', 'hash-object', 'update-index', 'checkout-index', 'add', '--continue'])(
      'aborts the pick and restores the branch when a command of the join is rejected: %s',
      async (rejected) => {
        const { origin, worktree, baseCommit } = listRepos(['merge-queue-settle', 'merge-train-candidate']);
        writeFileSync(join(worktree, BARREL), listText('merge-queue-settle', 'merge-rule-checks', 'merge-train-candidate'));
        git(worktree, 'commit', '--quiet', '-am', 'lane adds');
        const laneHead = git(worktree, 'rev-parse', 'HEAD');
        writeFileSync(join(origin, BARREL), listText('merge-queue-settle', 'merge-rule-size', 'merge-train-candidate'));
        git(origin, 'commit', '--quiet', '-am', 'main adds');

        let met = 0;
        const executor: CommandExecutorPort = {
          async run(argv, options) {
            if (met === 0 && argv.includes(rejected)) {
              met += 1;
              throw new Error('the command could not run');
            }
            return inputExecutor.run(argv, options);
          },
        };

        const result = await new WorkspaceAdapter({ executor, barrelRegenerationArgv: ['false'] }).refreshFromMain({
          worktreePath: worktree,
          oldBaseCommit: baseCommit,
          headCommit: laneHead,
        });

        expect(met).toBe(1);
        expect(['conflict', 'refused']).toContain(result.outcome);
        expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
        expect(git(worktree, 'status', '--porcelain')).toBe('');
        expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
        expect(() => git(worktree, 'rev-parse', '--verify', '-q', 'CHERRY_PICK_HEAD')).toThrow();
      },
      60_000,
    );

    it.each(['lane', 'main', 'both'] as const)(
      'keeps the conflict when a side changed the mode of the list: %s',
      async (changed) => {
        // The same edits with plain 100644 modes are joined, so a constant refusal cannot satisfy this test.
        const prepare = async (mode: 0o644 | 0o755) => {
          const { origin, worktree, baseCommit } = listRepos(['merge-queue-settle', 'merge-train-candidate']);
          // lane adds one line at the same place and may set the list to mode 755
          writeFileSync(join(worktree, 'packages/work-execution/src/domain/merge-rule-checks.ts'), 'export {};\n');
          writeFileSync(join(worktree, BARREL), listText('merge-queue-settle', 'merge-rule-checks', 'merge-train-candidate'));
          if (mode === 0o755 && (changed === 'lane' || changed === 'both')) {
            chmodSync(join(worktree, BARREL), 0o755);
          }
          git(worktree, 'add', '-A');
          git(worktree, 'commit', '--quiet', '-m', 'lane adds');
          const laneHead = git(worktree, 'rev-parse', 'HEAD');
          // main adds one line at the same place and may set the list to mode 755
          writeFileSync(join(origin, 'packages/work-execution/src/domain/merge-rule-size.ts'), 'export {};\n');
          writeFileSync(join(origin, BARREL), listText('merge-queue-settle', 'merge-rule-size', 'merge-train-candidate'));
          if (mode === 0o755 && (changed === 'main' || changed === 'both')) {
            chmodSync(join(origin, BARREL), 0o755);
          }
          git(origin, 'add', '-A');
          git(origin, 'commit', '--quiet', '-m', 'main adds');
          const newMain = git(origin, 'rev-parse', 'HEAD');

          let stagesChecked = 0;
          let stagesRead = 0;
          const executor: CommandExecutorPort = {
            async run(argv, options) {
              const command = subcommandOf(argv);
              if (command.startsWith('ls-files --stage -z -- ' + BARREL)) {
                stagesChecked += 1;
              }
              if (command.startsWith('show :1:' + BARREL)) {
                stagesRead += 1;
              }
              return inputExecutor.run(argv, options);
            },
          };
          const result = await new WorkspaceAdapter({ executor, barrelRegenerationArgv: ['false'] }).refreshFromMain({
            worktreePath: worktree,
            oldBaseCommit: baseCommit,
            headCommit: laneHead,
          });
          return { worktree, laneHead, newMain, result, stagesChecked, stagesRead };
        };

        const plain = await prepare(0o644);
        expect(plain.result).toMatchObject({ outcome: 'refreshed', newBaseCommit: plain.newMain });
        expect(plain.stagesChecked).toBe(1);
        expect(plain.stagesRead).toBe(1);
        const allNames = ['merge-queue-settle', 'merge-rule-checks', 'merge-rule-size', 'merge-train-candidate'].sort((a, b) =>
          a.toLowerCase().localeCompare(b.toLowerCase()),
        );
        expect(git(plain.worktree, 'show', 'HEAD:' + BARREL)).toBe(listText(...allNames).trimEnd());

        const modeChanged = await prepare(0o755);
        expect(modeChanged.result).toEqual({ outcome: 'conflict' });
        expect(modeChanged.stagesChecked).toBe(1);
        expect(modeChanged.stagesRead).toBe(0);
        expect(git(modeChanged.worktree, 'rev-parse', 'HEAD')).toBe(modeChanged.laneHead);
        expect(git(modeChanged.worktree, 'status', '--porcelain')).toBe('');
        expect(git(modeChanged.worktree, 'symbolic-ref', 'HEAD')).toBe(BRANCH_REF);
      },
      120_000,
    );

    it.each(['hash-object', 'update-index', 'checkout-index'])(
      'restores the branch when the second of two joined lists cannot be written: %s',
      async (failingCommand) => {
        const baseNames = ['merge-queue-settle', 'merge-train-candidate'];
        const secondBarrel = 'packages/work-execution/src/application/use-cases/index.ts';
        const { origin, worktree } = listRepos(baseNames);
        // Put the same list at a second generated barrel and bring that commit to both repositories before they part.
        execFileSync('mkdir', ['-p', join(worktree, 'packages/work-execution/src/application/use-cases')], {
          env: { ...process.env, ...GIT_IDENTITY },
        });
        writeFileSync(join(worktree, secondBarrel), listText(...baseNames));
        git(worktree, 'add', '-A');
        git(worktree, 'commit', '--quiet', '-m', 'lane adds second list');
        git(origin, 'pull', '--quiet', worktree, 'fleet/run-example');
        const oldBaseCommit = git(worktree, 'rev-parse', 'HEAD');
        expect(git(origin, 'rev-parse', 'HEAD')).toBe(oldBaseCommit);
        // lane adds one line to both lists
        writeFileSync(join(worktree, 'packages/work-execution/src/domain/merge-rule-checks.ts'), 'export {};\n');
        writeFileSync(join(worktree, BARREL), listText('merge-queue-settle', 'merge-rule-checks', 'merge-train-candidate'));
        writeFileSync(join(worktree, secondBarrel), listText('merge-queue-settle', 'merge-rule-checks', 'merge-train-candidate'));
        git(worktree, 'add', '-A');
        git(worktree, 'commit', '--quiet', '-m', 'lane adds');
        const laneHead = git(worktree, 'rev-parse', 'HEAD');
        // main adds one line to both lists
        writeFileSync(join(origin, 'packages/work-execution/src/domain/merge-rule-size.ts'), 'export {};\n');
        writeFileSync(join(origin, BARREL), listText('merge-queue-settle', 'merge-rule-size', 'merge-train-candidate'));
        writeFileSync(join(origin, secondBarrel), listText('merge-queue-settle', 'merge-rule-size', 'merge-train-candidate'));
        git(origin, 'add', '-A');
        git(origin, 'commit', '--quiet', '-m', 'main adds');

        let met = 0;
        const executor: CommandExecutorPort = {
          async run(argv, options) {
            if (argv.includes(failingCommand)) {
              met += 1;
              if (met === 2) {
                return { exitCode: 1, signal: null, stdout: '', stderr: 'boom' };
              }
            }
            return inputExecutor.run(argv, options);
          },
        };

        const result = await new WorkspaceAdapter({ executor, barrelRegenerationArgv: ['false'] }).refreshFromMain({
          worktreePath: worktree,
          oldBaseCommit,
          headCommit: laneHead,
        });

        expect(result).toEqual({ outcome: 'conflict' });
        expect(met).toBe(2);
        expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
        expect(git(worktree, 'status', '--porcelain')).toBe('');
        expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
      },
      60_000,
    );
  });

  it('returns the recorded result when a completed refresh is re-run after a crash', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const laneHead = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');
    const adapter = new WorkspaceAdapter({ executor: realExecutor });
    const first = await adapter.refreshFromMain({ worktreePath: worktree, oldBaseCommit: baseCommit, headCommit: laneHead });
    if (first.outcome !== 'refreshed') {
      throw new Error('expected the first refresh to land');
    }

    // The replay (the journalled result names the new head) lands on the same answer and moves nothing.
    expect(
      await adapter.refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
        refreshedHeadCommit: first.newHeadCommit,
      }),
    ).toEqual({ outcome: 'refreshed', newBaseCommit: newMain, newHeadCommit: first.newHeadCommit });
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(first.newHeadCommit);
  }, 30_000);

  it('refuses a branch that moved onto origin/main after the park, keeping the lane commits reachable', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const recorded = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');
    git(worktree, 'fetch', '--quiet', 'origin');
    git(worktree, 'reset', '--quiet', '--hard', newMain);

    expect(
      await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: recorded,
      }),
    ).toEqual({ outcome: 'refused', reason: 'head-moved' });
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(newMain);
    expect(git(worktree, 'cat-file', '-t', recorded)).toBe('commit');
  }, 30_000);

  it('refuses a tip on a descendant of origin/main that lacks the recorded head, keeping it reachable', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const recorded = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');
    git(worktree, 'fetch', '--quiet', 'origin');
    git(worktree, 'reset', '--quiet', '--hard', newMain);
    const other = commitFile(worktree, 'other.txt', 'x\n', 'unrelated');

    expect(
      await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: recorded,
      }),
    ).toEqual({ outcome: 'refused', reason: 'head-moved' });
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(other);
    expect(git(worktree, 'cat-file', '-t', recorded)).toBe('commit');
  }, 30_000);

  it('refuses a head that moved since it was recorded, without touching the branch', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const recorded = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    const moved = commitFile(worktree, 'lane-two.txt', 'two\n', 'lane two');
    commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');

    expect(
      await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: recorded,
      }),
    ).toEqual({ outcome: 'refused', reason: 'head-moved' });
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(moved);
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
  }, 30_000);
});

describe('WorkspaceAdapter refreshFromMain, real git, hostile and failing cases', () => {
  it('uses the real main when the lane shadows origin/main with its own branch or tag', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const laneHead = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');
    git(worktree, 'branch', 'origin/main', laneHead);
    git(worktree, 'tag', 'origin/main', laneHead);

    const result = await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
      worktreePath: worktree,
      oldBaseCommit: baseCommit,
      headCommit: laneHead,
    });

    expect(result).toMatchObject({ outcome: 'refreshed', newBaseCommit: newMain });
    if (result.outcome !== 'refreshed') {
      throw new Error('expected a refreshed result');
    }
    expect(result.newHeadCommit).not.toBe(laneHead);
    expect(git(worktree, 'merge-base', '--is-ancestor', newMain, 'HEAD')).toBe('');
    expect(git(worktree, 'show', 'HEAD:main-only.txt')).toBe('moved');
  }, 30_000);

  it('skips an empty pick (the change is already in main) and keeps the other commits', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    commitFile(worktree, 'twin.txt', 'same\n', 'lane twin');
    const laneHead = commitFile(worktree, 'lane-two.txt', 'two\n', 'lane two');
    const newMain = commitFile(origin, 'twin.txt', 'same\n', 'main twin');

    const result = await new WorkspaceAdapter({ executor: realExecutor }).refreshFromMain({
      worktreePath: worktree,
      oldBaseCommit: baseCommit,
      headCommit: laneHead,
    });

    expect(result).toMatchObject({ outcome: 'refreshed', newBaseCommit: newMain });
    expect(git(worktree, 'log', '--format=%s', `${newMain}..HEAD`)).toBe('lane two');
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  }, 30_000);

  it('reports a failed pick that is not a conflict (no committer identity) as refused, and restores the branch', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const laneHead = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');
    const noIdentity: CommandExecutorPort = {
      async run(argv) {
        try {
          const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.useConfigOnly', GIT_CONFIG_VALUE_0: 'true' };
          for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) {
            delete (env as Record<string, string | undefined>)[key];
          }
          const { stdout, stderr } = await execFileAsync(argv[0]!, argv.slice(1), { env });
          return { exitCode: 0, signal: null, stdout, stderr };
        } catch (error) {
          const failure = error as { code?: unknown; stdout?: string; stderr?: string };
          return { exitCode: typeof failure.code === 'number' ? failure.code : null, signal: null, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
        }
      },
    };

    expect(
      await new WorkspaceAdapter({ executor: noIdentity }).refreshFromMain({
        worktreePath: worktree,
        oldBaseCommit: baseCommit,
        headCommit: laneHead,
      }),
    ).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(laneHead);
  }, 30_000);

  /** The real executor, except that the first `failures` branch checkouts after the replay answer exit 1. */
  function failingCheckout(failures: number): CommandExecutorPort {
    let remaining = failures;
    return {
      async run(argv, options) {
        const command = subcommandOf(argv);
        if (command.startsWith('checkout --quiet fleet/run-example') && remaining > 0) {
          remaining -= 1;
          return exit(1);
        }
        return realExecutor.run(argv, options);
      },
    };
  }

  it('retries a failed final checkout so HEAD is never left detached', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const laneHead = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    const newMain = commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');

    const result = await new WorkspaceAdapter({ executor: failingCheckout(1) }).refreshFromMain({
      worktreePath: worktree,
      oldBaseCommit: baseCommit,
      headCommit: laneHead,
    });

    expect(result).toMatchObject({ outcome: 'refreshed', newBaseCommit: newMain });
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
  }, 30_000);

  it('rolls the branch back and answers unknown when the final checkout keeps failing', async () => {
    const { origin, worktree, baseCommit } = makeRepos();
    const laneHead = commitFile(worktree, 'lane-one.txt', 'one\n', 'lane one');
    commitFile(origin, 'main-only.txt', 'moved\n', 'main moves');

    const result = await new WorkspaceAdapter({ executor: failingCheckout(2) }).refreshFromMain({
      worktreePath: worktree,
      oldBaseCommit: baseCommit,
      headCommit: laneHead,
    });

    expect(result).toEqual({ outcome: 'unknown', reason: 'branch checkout did not complete' });
    // The branch is back at the head the run recorded, and HEAD is attached to it again.
    expect(git(worktree, 'rev-parse', 'fleet/run-example')).toBe(laneHead);
    expect(git(worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-example');
  }, 30_000);
});
