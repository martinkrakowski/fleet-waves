// Git commands run by the CLI are time-bounded, never prompt, and are never
// handed a worktree path that git could read as an option.
import { describe, it, expect } from 'vitest';

import { runGitCommand } from '../composition.js';
import { fetchCommitArgs } from '../composition/lane-push-source.js';
import { assertUsableWorktreePath } from '../composition/work-execution-hosts.js';

const HEAD = 'a'.repeat(40);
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
  it('assertUsableWorktreePath rejects empty, NUL and leading-dash paths', () => {
    for (const path of UNUSABLE_PATHS) {
      expect(() => assertUsableWorktreePath(path)).toThrow(REFUSAL);
    }
    expect(() => assertUsableWorktreePath('/srv/work-tree')).not.toThrow();
  });

  it('fetchCommitArgs puts every option before -- and refuses a head that is not a full commit id', () => {
    const args = fetchCommitArgs('lane-host:/srv/clone', HEAD, 'b');
    expect(args.slice(args.indexOf('--'))).toEqual(['--', 'lane-host:/srv/clone', `${HEAD}:refs/heads/b`]);
    for (const head of ['HEAD', '', HEAD.slice(1), `-${HEAD.slice(1)}`]) {
      expect(() => fetchCommitArgs('lane-host:/srv/clone', head, 'b')).toThrow('not a full commit id');
    }
  });
});
