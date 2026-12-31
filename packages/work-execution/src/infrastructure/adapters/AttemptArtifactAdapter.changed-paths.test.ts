/**
 * Changed-path diff behaviour: `--ignore-submodules=none` keeps submodule gitlink
 * changes visible even when submodule ignore settings are configured, and every
 * failed or invalid read fails closed with null.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { AttemptArtifactAdapter } from './AttemptArtifactAdapter.adapter.js';
import { LocalExecutor } from './LocalExecutor.adapter.js';
import { RECORDED_OBJECTS_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import type {
  CommandRunOptions,
  CommandRunResult,
  CommandExecutorPort,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';

const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const HARDENING = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

/** The identity every git call carries, so no commit depends on the host's git config. */
const GIT_IDENTITY = [
  '-c', 'user.name=Tester',
  '-c', 'user.email=tester@example.com',
  '-c', 'commit.gpgsign=false',
  '-c', 'user.useConfigOnly=true',
];

/** The git environment of the fixture repositories: no host config, no inherited git variables. */
const GIT_ENV: Readonly<Record<string, string>> = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: process.env['HOME'] ?? os.tmpdir(),
  TMPDIR: process.env['TMPDIR'] ?? os.tmpdir(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

async function git(executor: LocalExecutor, cwd: string, ...args: string[]): Promise<string> {
  const result = await executor.run(['git', ...GIT_IDENTITY, ...args], { cwd, env: GIT_ENV });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

describe('AttemptArtifactAdapter.readChangedPaths', () => {
  it('includes a changed dirty submodule path when submodule ignore settings are enabled', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'fleet-changed-paths-submodule-'));
    const executor = new LocalExecutor();
    const subDir = join(root, 'sub');
    const superDir = join(root, 'super');
    try {
      await fs.mkdir(subDir);
      await fs.mkdir(superDir);
      await git(executor, subDir, 'init', '-q');
      await fs.writeFile(join(subDir, 'a.txt'), 'one\n');
      await git(executor, subDir, 'add', 'a.txt');
      await git(executor, subDir, 'commit', '-qm', 'initial');

      await git(executor, superDir, 'init', '-q');
      await fs.writeFile(join(superDir, 'top.txt'), 'top\n');
      await git(executor, superDir, 'add', 'top.txt');
      await git(executor, superDir, 'commit', '-qm', 'base');
      await git(executor, superDir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '../sub', 'sub');
      await git(executor, superDir, 'commit', '-qm', 'add submodule');
      const baseCommit = await git(executor, superDir, 'rev-parse', 'HEAD');
      const submoduleDir = join(superDir, 'sub');

      await fs.appendFile(join(submoduleDir, 'a.txt'), 'two\n');
      await git(executor, submoduleDir, 'commit', '-qam', 'bump submodule');
      await git(executor, superDir, 'add', 'sub');
      await git(executor, superDir, 'commit', '-qm', 'bump pointer');
      const headCommit = await git(executor, superDir, 'rev-parse', 'HEAD');

      // Dirty uncommitted edit inside the submodule working tree, plus both ignore settings.
      await fs.appendFile(join(submoduleDir, 'a.txt'), 'dirty\n');
      await git(executor, superDir, 'config', 'diff.ignoreSubmodules', 'all');
      await git(executor, superDir, 'config', 'submodule.sub.ignore', 'all');

      const adapter = new AttemptArtifactAdapter({ executor });
      expect(await adapter.readChangedPaths!(superDir, baseCommit, headCommit)).toEqual(['sub']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('passes --ignore-submodules=none and returns null on invalid commits or git failure', async () => {
    const calls: string[][] = [];
    const executor: CommandExecutorPort = {
      run: async (argv: readonly string[], _options?: CommandRunOptions): Promise<CommandRunResult> => {
        calls.push([...argv]);
        return { exitCode: 0, signal: null, stdout: 'sub\0', stderr: '' };
      },
    };
    const adapter = new AttemptArtifactAdapter({ executor });
    expect(await adapter.readChangedPaths!(WORKTREE, BASE, HEAD)).toEqual(['sub']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      'env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', WORKTREE, ...HARDENING,
      'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', BASE, HEAD, '--',
    ]);

    expect(await adapter.readChangedPaths!(WORKTREE, 'HEAD~1', HEAD)).toBeNull();
    expect(await adapter.readChangedPaths!(WORKTREE, BASE, 'B'.repeat(40))).toBeNull();
    expect(calls).toHaveLength(1);

    const failing: CommandExecutorPort = {
      run: async (): Promise<CommandRunResult> => ({ exitCode: 128, signal: null, stdout: '', stderr: 'bad object' }),
    };
    expect(await new AttemptArtifactAdapter({ executor: failing }).readChangedPaths!(WORKTREE, BASE, HEAD)).toBeNull();
    const throwing: CommandExecutorPort = {
      run: async (): Promise<CommandRunResult> => {
        throw new Error('transport gone');
      },
    };
    expect(await new AttemptArtifactAdapter({ executor: throwing }).readChangedPaths!(WORKTREE, BASE, HEAD)).toBeNull();
  });
});
