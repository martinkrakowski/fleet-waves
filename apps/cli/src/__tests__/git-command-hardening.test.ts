// Git commands run by the CLI are time-bounded, never prompt, and are never
// handed a worktree path that git could read as an option.
import { describe, it, expect, vi } from 'vitest';

import { runGitCommand } from '../composition.js';
import {
  assertUsableWorktreePath,
  fetchAndPushBranchFromSshHost,
} from '../composition/work-execution-hosts.js';

const REFUSAL = 'Refusing to fetch from unusable worktree path';
const UNUSABLE_PATHS = ['', '/srv/work\0tree', '-/srv/worktree', '--upload-pack=x'];
const PRINT_ENV = ['-c', 'alias.env=!printenv GIT_TERMINAL_PROMPT GIT_SSH_COMMAND', 'env'];

describe('runGitCommand', () => {
  it('runGitCommand rejects when a command exceeds timeoutMs', async () => {
    await expect(
      runGitCommand(['-c', 'alias.nap=!sleep 3', 'nap'], { timeoutMs: 50 }),
    ).rejects.toMatchObject({ killed: true });
  });

  it('runGitCommand sets GIT_TERMINAL_PROMPT=0 and BatchMode GIT_SSH_COMMAND without disabling ControlMaster', async () => {
    const output = await runGitCommand(PRINT_ENV, { env: { PATH: process.env.PATH } });
    expect(output.split('\n')).toEqual(['0', 'ssh -o BatchMode=yes -o ConnectTimeout=15']);

    const preset = await runGitCommand(PRINT_ENV, {
      env: { PATH: process.env.PATH, GIT_SSH_COMMAND: 'my-ssh -v' },
      sshCommand: 'ignored-ssh',
    });
    expect(preset.split('\n')).toEqual(['0', 'my-ssh -v']);
  });
});

describe('worktree path validation', () => {
  it('fetchAndPushBranchFromSshHost rejects empty, NUL, and leading-dash worktree paths before calling runGitCommand', async () => {
    const run = vi.fn(async () => '');
    for (const path of UNUSABLE_PATHS) {
      await expect(
        fetchAndPushBranchFromSshHost('lane-host', () => path, 'a:refs/heads/b', ['push'], run),
      ).rejects.toThrow(REFUSAL);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('assertUsableWorktreePath rejects empty, NUL and leading-dash paths', () => {
    for (const path of UNUSABLE_PATHS) {
      expect(() => assertUsableWorktreePath(path)).toThrow(REFUSAL);
    }
    expect(() => assertUsableWorktreePath('/srv/work-tree')).not.toThrow();
  });

  it('fetchAndPushBranchFromSshHost passes --force before -- and the remote ref', async () => {
    const calls: string[][] = [];
    await fetchAndPushBranchFromSshHost(
      'lane-host',
      () => '/srv/worktree',
      'a:refs/heads/b',
      ['push', 'origin', 'a:refs/heads/b'],
      async (args) => {
        calls.push([...args]);
        return '';
      },
    );
    expect(calls).toEqual([
      ['fetch', '--force', '--', 'lane-host:/srv/worktree', 'a:refs/heads/b'],
      ['push', 'origin', 'a:refs/heads/b'],
    ]);
  });
});
