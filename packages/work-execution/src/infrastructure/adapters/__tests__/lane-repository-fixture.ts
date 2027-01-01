/** Real git repositories in temporary folders for the tests of lane repositories. No network. */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, expect } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LaneRepositoryAdapter } from '../LaneRepositoryAdapter.adapter.js';
import type { LaneReceiveLimits } from '../LaneRepositoryGit.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
export function hashObject(cwd: string, type: string, content: string): string {
  return execFileSync('git', ['-C', cwd, 'hash-object', '-t', type, '-w', '--literally', '--stdin'], { encoding: 'utf8', input: content }).trim();
}
export function commitFile(cwd: string, name: string, content: string | Buffer): string {
  writeFileSync(path.join(cwd, name), content);
  git(cwd, 'add', '-f', '--', name);
  git(cwd, 'commit', '-q', '-m', name);
  return git(cwd, 'rev-parse', 'HEAD');
}
export const looseObject = (repository: string, id: string) => path.join(repository, '.git', 'objects', id.slice(0, 2), id.slice(2));

export const BRANCH = 'fleet/run-1';
export interface Env {
  readonly root: string;
  readonly clone: string;
  readonly lane: string;
  readonly base: string;
  readonly target: ReturnType<typeof targetOf>;
}
export function targetOf(root: string, clone: string, lane: string, base: string) {
  return {
    clonePath: clone, worktreeRoot: path.join(root, 'lanes'), worktreePath: lane, branchName: BRANCH, baseCommit: base,
    repositoryAddress: path.join(root, 'origin'), recordedHost: null as never,
  };
}

let template: string | undefined;
/** The origin with its three commits, made once for a test file; every test copies it, which starts no process. */
function originTemplate(): string {
  if (template === undefined) {
    const made = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lane-origin-')));
    roots.push(made);
    git(made, 'init', '-q', '-b', 'main');
    for (const name of ['one', 'two', 'three']) commitFile(made, name, name);
    template = made;
  }
  return template;
}

/** A shallow clone (its oldest commit has a parent it does not hold) with a free path for a lane next to it. */
export function setup(): Env {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lane-repository-')));
  roots.push(root);
  const origin = path.join(root, 'origin');
  cpSync(originTemplate(), origin, { recursive: true });
  mkdirSync(path.join(root, 'lanes'));
  const clone = path.join(root, 'clone');
  git(root, 'clone', '-q', '--depth', '2', `file://${origin}`, clone);
  const base = git(clone, 'rev-parse', 'HEAD');
  const lane = path.join(root, 'lanes', 'lane-1');
  return { root, clone, lane, base, target: targetOf(root, clone, lane, base) };
}
export function adapter(executor: CommandExecutorPort = new LocalExecutor(), receiveLimits?: LaneReceiveLimits) {
  return new LaneRepositoryAdapter({
    executorForRecordedHost: () => ({ ok: true, executor }), ...(receiveLimits === undefined ? {} : { receiveLimits }),
  });
}
export async function withLane(): Promise<Env> {
  const env = setup();
  expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'created' });
  return env;
}
export const receive = (env: Env, commit: string, limits?: LaneReceiveLimits) =>
  adapter(new LocalExecutor(), limits).receiveLaneCommit({ ...env.target, commit });

export function files(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort((a, b) => a.localeCompare(b));
}
export function cloneState(clone: string) {
  return {
    refs: git(clone, 'for-each-ref').split('\n'),
    config: readFileSync(path.join(clone, '.git', 'config'), 'utf8'),
    files: files(path.join(clone, '.git')).filter((name) => !name.startsWith(path.join('refs', 'fleet'))),
    index: readFileSync(path.join(clone, '.git', 'index')),
  };
}
/** The branch in the clone, or null while nothing was received. */
export function received(env: Env): string | null {
  const line = git(env.clone, 'for-each-ref', '--format=%(objectname)', `refs/heads/${BRANCH}`);
  return line === '' ? null : line;
}

/** Runs real commands until the call with the given number: that one runs and its answer is lost, and none runs after it. */
export class StoppingExecutor implements CommandExecutorPort {
  calls = 0;
  private readonly real = new LocalExecutor();
  constructor(private readonly stopAt: number) {}

  async run(...args: Parameters<CommandExecutorPort['run']>) {
    this.calls += 1;
    if (this.calls > this.stopAt) throw new Error('stopped');
    const result = await this.real.run(...args);
    if (this.calls === this.stopAt) throw new Error('stopped');
    return result;
  }
}

/** Puts the content of one object into the file of another name, as a lane could. */
export function forge(env: Env, name: string, content: string): void {
  const from = looseObject(env.lane, hashObject(env.lane, 'commit', content));
  mkdirSync(path.dirname(looseObject(env.lane, name)), { recursive: true });
  cpSync(from, looseObject(env.lane, name));
}
