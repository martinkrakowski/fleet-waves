/** Reads of a lane clone against real git: a replace ref or a grafts file in the clone changes no answer. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptArtifactAdapter } from '../AttemptArtifactAdapter.adapter.js';
import { AttemptReviewLocator } from '../AttemptReviewLocator.helper.js';
import { BASE_TEST_INNER_SCRIPT, BASE_TEST_NAMES_SCRIPT } from '../BaseTestRun.helper.js';
import { ExecutorForHost } from '../ExecutorForHost.helper.js';
import { RECORDED_OBJECTS_GIT_ENV_VARS } from '../GitClonePinning.helper.js';
import { readGateReceiptInputsBatched } from '../GatePredicateAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { WorktreeProbeCache } from '../WorktreeProbeBatch.helper.js';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
}

/** A clone with a base commit and a lane commit on top that changes `a.txt`. */
function setup() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'recorded-objects-')));
  roots.push(root);
  const clone = path.join(root, 'clone');
  mkdirSync(clone);
  mkdirSync(path.join(root, 'wt'));
  git(clone, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(clone, 'a.txt'), 'before\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'base');
  const base = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', '-b', 'lane');
  writeFileSync(path.join(clone, 'a.txt'), 'after\n');
  git(clone, 'commit', '-qam', 'work');
  const head = git(clone, 'rev-parse', 'HEAD');
  return { root, clone, base, head };
}
type Env = ReturnType<typeof setup>;

const disguises: ReadonlyArray<readonly [string, (env: Env) => void]> = [
  ['nothing extra', () => undefined],
  ['a replace ref for the lane commit', ({ clone, base, head }) => {
    git(clone, 'replace', head, git(clone, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'work'));
  }],
  ['a grafts file that swaps the parents', ({ clone, base, head }) => {
    mkdirSync(path.join(clone, '.git', 'info'), { recursive: true });
    writeFileSync(path.join(clone, '.git', 'info', 'grafts'), `${base} ${head}\n${head}\n`);
  }],
];

describe.each(disguises)('a clone with %s', (_, disguise) => {
  it('gives the review the recorded change of the lane commit', async () => {
    const env = setup();
    disguise(env);
    const locator = new AttemptReviewLocator({
      findAttempt: async () => ({ worktreePath: env.clone, baseCommit: env.base, runner: null }) as unknown as AttemptRecord,
      executorForHost: new ExecutorForHost({ legacyExecutor: new LocalExecutor() }),
    });
    const location = await locator.locate('att-1');
    const diff = await location.readDiff(env.base, env.head);
    expect(diff).toContain('-before\n+after\n');
    expect(await location.verifyBase(env.base, env.head)).toBe(true);
  });

  it('names the changed path of the lane commit', async () => {
    const env = setup();
    disguise(env);
    const adapter = new AttemptArtifactAdapter({ executor: new LocalExecutor() });
    expect(await adapter.readChangedPaths(env.clone, env.base, env.head)).toEqual(['a.txt']);
  });

  it('gives the gate receipt the recorded tree of the lane commit', async () => {
    const env = setup();
    const recorded = git(env.clone, 'rev-parse', `${env.head}^{tree}`);
    disguise(env);
    const inputs = await readGateReceiptInputsBatched(new LocalExecutor(), env.clone, env.head, 'h', new WorktreeProbeCache(), () => 0);
    expect(inputs.treeHash).toBe(recorded);
  });
});

describe('the check whether a head is already on the default branch', () => {
  it('answers unpublished for a head that only a grafts file puts there', async () => {
    const env = setup();
    writeFileSync(path.join(env.clone, '.git', 'info', 'grafts'), `${env.base} ${env.head}\n${env.head}\n`);
    const answer = await new WorkspaceAdapter({ executor: new LocalExecutor() }).archiveWorktreeHead({
      repositoryRoot: env.clone, runId: 'run-1', head: env.head, defaultRef: 'main', writeRef: false, recordedHost: null as never,
    });
    expect(answer).toEqual({ outcome: 'unpublished' });
  });
});

describe('the scripts of the base test run', () => {
  it('run every read of a commit with the shared settings', () => {
    const settings = ['env', ...RECORDED_OBJECTS_GIT_ENV_VARS].join(' ');
    expect(BASE_TEST_INNER_SCRIPT).toContain(`${settings} git --git-dir="$common"`);
    expect(BASE_TEST_NAMES_SCRIPT).toContain(`${settings} git -C "$wt" "$@" diff`);
  });
});

describe('a new lane worktree', () => {
  it('holds the recorded content of its base commit when the clone replaces that commit', async () => {
    const env = setup();
    git(env.clone, 'replace', env.base, git(env.clone, 'commit-tree', `${env.head}^{tree}`, '-m', 'base'));
    const worktreePath = path.join(env.root, 'wt', '0123abcdef0123abcdef0123abcdef01');
    const answer = await new WorkspaceAdapter({ executor: new LocalExecutor() }).prepareLaneWorktree({
      clonePath: env.clone,
      worktreePath,
      branch: 'fleet/run-01JB0000000000000000000000',
      baseCommit: env.base,
      recordedHost: null as never,
    });
    expect(answer).toEqual({ outcome: 'prepared' });
    expect(readFileSync(path.join(worktreePath, 'a.txt'), 'utf8')).toBe('before\n');
  });
});
