/**
 * Lane HSD11: helpers for the end-to-end check of the host agent over the
 * forced-command alias `fleet-e2e-hostd` that `tests/e2e/ssh-fixture.sh` binds
 * to the built agent. Every path is a pure function of the fixture (`dir`,
 * `bin`); nothing here reads the host's real `~/.ssh` or any credential.
 */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, mkdirSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

import type { HostdExecutor } from '@fleet/work-execution';

import { findProcessesWithArgument } from './fixture.js';
import type { E2eFixture } from './fixture.js';

export const HOSTD_ALIAS = 'fleet-e2e-hostd';

type HostdSpawner = NonNullable<ConstructorParameters<typeof HostdExecutor>[0]['spawner']>;

const WORKTREE_NAME = /^[A-Za-z0-9._-]+$/;
const GIT_IDENTITY = [
  '-c',
  'user.name=e2e',
  '-c',
  'user.email=e2e@example.invalid',
  '-c',
  'commit.gpgSign=false',
] as const;

export interface HostdPaths {
  readonly alias: string;
  readonly configPath: string;
  readonly stateDir: string;
  readonly worktreeRoot: string;
  readonly xdgStateHome: string;
  readonly ptraceFile: string;
}

export function hostdPaths(fixture: E2eFixture): HostdPaths {
  return {
    alias: HOSTD_ALIAS,
    configPath: path.join(fixture.dir, 'hostd', 'config.json'),
    stateDir: path.join(fixture.dir, 'hostd', 'state'),
    worktreeRoot: path.join(fixture.dir, 'worktrees'),
    xdgStateHome: path.join(fixture.dir, 'xdg'),
    ptraceFile: path.join(fixture.dir, 'hostd', 'ptrace_scope'),
  };
}

/** True only when `config.json` is a readable regular file; any read error is false. */
export function hostdAvailable(fixture: E2eFixture): boolean {
  const { configPath } = hostdPaths(fixture);
  try {
    accessSync(configPath, fsConstants.R_OK);
    return statSync(configPath).isFile();
  } catch {
    return false;
  }
}

/** The job wrapper requires a ptrace scope of 1, 2 or 3; the test does not depend on the host's kernel value. */
export function writePtraceFile(fixture: E2eFixture): void {
  writeFileSync(hostdPaths(fixture).ptraceFile, '1\n');
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * A git worktree under the fixture's worktree root with one commit (`tracked.txt`
 * and `present.txt`), one modified tracked file, one untracked file and the
 * `.lane/notes.md` residue. Returns its path and the head sha.
 */
export function makeDirtyWorktree(
  fixture: E2eFixture,
  name: string,
): { readonly path: string; readonly head: string } {
  if (!WORKTREE_NAME.test(name) || name === '.' || name === '..') {
    throw new Error(`makeDirtyWorktree refused the worktree name: ${name}`);
  }
  const dir = path.join(hostdPaths(fixture).worktreeRoot, name);
  mkdirSync(path.join(dir, '.lane'), { recursive: true });
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, 'tracked.txt'), 'base\n');
  writeFileSync(path.join(dir, 'present.txt'), 'present\n');
  git(dir, ['add', '--', 'tracked.txt', 'present.txt']);
  git(dir, [...GIT_IDENTITY, 'commit', '-q', '-m', 'base']);
  const head = git(dir, ['rev-parse', 'HEAD']).trim();
  writeFileSync(path.join(dir, 'tracked.txt'), 'changed\n');
  writeFileSync(path.join(dir, 'untracked.txt'), 'untracked\n');
  writeFileSync(path.join(dir, '.lane', 'notes.md'), 'residue\n');
  return { path: dir, head };
}

export function findHostdAgentPids(fixture: E2eFixture): Promise<number[]> {
  return findProcessesWithArgument(hostdPaths(fixture).configPath);
}

/** SIGKILLs every agent process of this fixture; a pid already gone is ignored. Returns the count signalled. */
export async function killHostdAgent(fixture: E2eFixture): Promise<number> {
  let killed = 0;
  for (const pid of await findHostdAgentPids(fixture)) {
    try {
      process.kill(pid, 'SIGKILL');
      killed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  return killed;
}

/**
 * A spawner that starts the real ssh for its first `failAfter` calls, then
 * starts a child that exits at once, so the session fails closed. `calls`
 * reports how many times it was asked to spawn.
 */
export function countingSpawner(failAfter: number): HostdSpawner & { readonly calls: number } {
  let calls = 0;
  const spawner: HostdSpawner = (file, args, options): ChildProcess => {
    calls += 1;
    return calls <= failAfter
      ? spawn(file, [...args], options)
      : spawn('sh', ['-c', 'exit 1'], options);
  };
  Object.defineProperty(spawner, 'calls', { get: () => calls });
  return spawner as HostdSpawner & { readonly calls: number };
}
