/**
 * The parked-branch remote adapter addresses only the project's own repository:
 * real git with local bare remotes, plus a recording executor.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { ParkedWorktreeRemoteAdapter } from '../ParkedWorktreeRemoteAdapter.adapter.js';

const HOST = { hostName: 'h' } as unknown as AttemptRunnerRecord;
const BRANCH = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();

function setup() {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'parked-origin-')));
  roots.push(base);
  const remote = path.join(base, 'remote.git');
  const other = path.join(base, 'other.git');
  const clone = path.join(base, 'clone');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', other]);
  mkdirSync(clone);
  execFileSync('git', ['init', '-q', '-b', 'main', clone]);
  git(clone, 'remote', 'add', 'origin', remote);
  writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'init');
  return { clone, remote, other, head: git(clone, 'rev-parse', 'HEAD') };
}
type Env = ReturnType<typeof setup>;

class Recording implements CommandExecutorPort {
  readonly calls: string[][] = [];
  constructor(private readonly override?: (argv: readonly string[]) => CommandRunResult | null) {}
  private readonly inner = new LocalExecutor();
  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push([...argv]);
    return this.override?.(argv) ?? this.inner.run(argv, options);
  }
}

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const adapterFor = (env: Env, executor: CommandExecutorPort, profile: Record<string, unknown>) =>
  new ParkedWorktreeRemoteAdapter({
    executorForRecordedHost: () => ({ ok: true, executor }),
    profileRead: { readProjectProfile: async () => ({ ...profile, clones: { h: { path: env.clone } } }) as never },
  });
const push = (adapter: ParkedWorktreeRemoteAdapter, env: Env) =>
  adapter.pushBranch({
    repositoryRoot: env.clone, worktreePath: env.clone + '-wt', headSha: env.head, branchName: BRANCH, projectId: 'p1', recordedHost: HOST,
  });
const read = (adapter: ParkedWorktreeRemoteAdapter, env: Env) =>
  adapter.readRemoteBranchHead({ repositoryRoot: env.clone, branchName: BRANCH, projectId: 'p1', recordedHost: HOST });
const branchesOf = (bare: string): string => git(bare, 'for-each-ref', '--format=%(refname)');

describe("the project's own repository", () => {
  it('another origin is refused and nothing is sent', async () => {
    const changes: ReadonlyArray<readonly [string, (env: Env) => void]> = [
      ['a different address', (env) => git(env.clone, 'remote', 'set-url', 'origin', env.other)],
      ['a second address', (env) => git(env.clone, 'config', '--add', 'remote.origin.url', env.other)],
    ];
    for (const [label, change] of changes) {
      const env = setup();
      change(env);
      const rec = new Recording();
      const adapter = adapterFor(env, rec, { repository: env.remote });
      expect(await push(adapter, env), label).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted' });
      expect(await read(adapter, env), label).toEqual({ outcome: 'unknown', reason: 'clone-config-not-trusted' });
      expect(rec.calls.some((argv) => argv.includes('push') || argv.includes('ls-remote')), label).toBe(false);
      expect(branchesOf(env.remote), label).toBe('');
      expect(branchesOf(env.other), label).toBe('');
    }
  });

  it('a profile without a repository is not bound', async () => {
    const env = setup();
    for (const profile of [{}, { repository: '' }, { repository: '   ' }, { repository: 7 }, { repository: null }, { repository: [env.remote] }]) {
      const label = JSON.stringify(profile);
      const rec = new Recording();
      const adapter = adapterFor(env, rec, profile);
      expect(await push(adapter, env), label).toEqual({ outcome: 'refused', reason: 'not-the-recorded-clone' });
      expect(await read(adapter, env), label).toEqual({ outcome: 'unknown', reason: 'not-the-recorded-clone' });
      expect(rec.calls, label).toHaveLength(0);
    }
  });

  it("the project's own origin is still pushed, in https and ssh form", async () => {
    for (const origin of ['https://host.example/o/r.git', 'git@host.example:o/r']) {
      const env = setup();
      const rec = new Recording((argv) => {
        if (argv.includes('--get-all') && argv.includes('remote.origin.url')) return ok(origin + '\0');
        if (argv.includes('--get-url')) return ok(origin + '\n');
        return argv.includes('push') ? ok('') : null;
      });
      const adapter = adapterFor(env, rec, { repository: 'https://host.example/o/r' });
      expect(await push(adapter, env), origin).toEqual({ outcome: 'pushed' });
      const sent = rec.calls.filter((argv) => argv.includes('push'));
      expect(sent.map((argv) => argv.slice(-2)), origin).toEqual([['origin', env.head + ':refs/heads/' + BRANCH]]);
    }
  });
});
