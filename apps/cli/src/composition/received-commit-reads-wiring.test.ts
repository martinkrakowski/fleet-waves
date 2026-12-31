/**
 * Where the composed review locator and artifact adapter read a lane that works in a repository of its own: in the clone
 * the project's profile names for the recorded host. The clone is a real repository in a temporary folder.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, AttemptReviewLocator } from '@fleet/work-execution';

import { composeExecutionHosts, type ComposeExecutionHostsInput } from './work-execution-hosts.js';

const HOST = 'this-machine';
const LANE = '/srv/worktrees/no-such-lane';
const folders: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function cloneWithWork() {
  const clone = mkdtempSync(path.join(tmpdir(), 'received-reads-'));
  folders.push(clone);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  const commit = (name: string) => {
    writeFileSync(path.join(clone, name), `${name}\n`);
    git('add', '.');
    git('commit', '-q', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  return { clone, base: commit('a.txt'), head: commit('b.txt') };
}

function compose(attempt: AttemptRecord, profileRead: ComposeExecutionHostsInput['profileRead']) {
  const hosts = { [HOST]: { transport: 'local', roles: ['lane-runner'], runner: { kind: 'opencode', port: 46000, authFile: '/srv/auth.json' } } };
  const reviewLocatorRef: { locator?: AttemptReviewLocator } = {};
  const composed = composeExecutionHosts({
    options: { env: {}, installation: { hosts } } as unknown as ComposeExecutionHostsInput['options'],
    roleExecutors: { worktree: {} as never, orchestrator: {} as never, verifier: {} as never },
    reviewLocatorRef,
    runnerProfile: undefined as never,
    executorForHostName: () => ({ ok: false, reason: 'none' }),
    runGhSubprocess: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    ghBinaryCandidates: [],
    forgeRead: {} as never,
    forgeActionOverrides: () => ({}),
    readGitHeadOverSsh: async () => '',
    readGitHeadLocally: async () => '',
    readGitHead: async () => '',
    headRouteForExecutor: () => ({ route: 'local' }),
    runGitCommand: async () => '',
    ...(profileRead === undefined ? {} : { profileRead }),
  });
  vi.spyOn(composed.attemptRepository, 'findAttemptById').mockResolvedValue(attempt);
  vi.spyOn(composed.attemptRepository, 'listAttemptsByWorktreePath').mockImplementation(async (folder) => (folder === attempt.worktreePath ? [attempt] : []));
  vi.spyOn(composed.workOrderRepository, 'findWorkOrderById').mockResolvedValue({ projectId: 'p-1' } as never);
  return { artifacts: composed.attemptArtifact, workspace: composed.workspace, locator: reviewLocatorRef.locator! };
}

function ownAttempt(baseCommit: string, receivedHead: string): AttemptRecord {
  return {
    id: 'att-1', workOrderId: 'wo-1', worktreePath: LANE, baseCommit, artifacts: null,
    runner: { kind: 'opencode', remotePort: 46000, host: null, hostName: HOST, agent: null, model: null, variant: null },
    laneFolder: { form: 'own', baseCommit, receivedHead },
  } as unknown as AttemptRecord;
}

describe('the composed reads of a lane that works in a repository of its own', () => {
  it('go to the clone that the project profile names for the recorded host', async () => {
    const { clone, base, head } = cloneWithWork();
    const attempt = ownAttempt(base, head);
    const readProjectProfile = vi.fn(async () => ({ clones: { [HOST]: { path: clone, worktreeRoot: '/srv/worktrees' } } }) as never);
    const { artifacts, locator } = compose(attempt, { readProjectProfile });
    expect(await artifacts.readChangedPaths(LANE, base, head, attempt.runner)).toEqual(['b.txt']);
    expect(await (await locator.locate('att-1')).readDiff(base, head)).toContain('+b.txt');
    expect(readProjectProfile).toHaveBeenCalledWith('p-1');
    await expect(artifacts.readTrackedPaths(LANE, base, attempt.runner)).rejects.toMatchObject({ name: 'LaneCommitNotReceivedError' });
  });

  it('save no edits of such a lane when its git folder is not in its place', async () => {
    const { clone: lane, base, head } = cloneWithWork();
    writeFileSync(path.join(lane, 'a.txt'), 'changed\n');
    const aside = `${lane}-aside`;
    const patchPath = `${lane}-patch`;
    folders.push(aside, patchPath);
    renameSync(path.join(lane, '.git'), aside);
    writeFileSync(path.join(lane, '.git'), `gitdir: ${aside}\n`);
    const attempt = { ...ownAttempt(base, head), worktreePath: lane } as AttemptRecord;
    const { workspace } = compose(attempt, undefined);
    const request = { worktreePath: lane, patchPath, recordedHost: attempt.runner };
    expect(await workspace.preserveWorktreeEdits(request)).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(existsSync(patchPath)).toBe(false);
    const worktreeAttempt: AttemptRecord = { ...attempt, laneFolder: undefined };
    expect(await compose(worktreeAttempt, undefined).workspace.preserveWorktreeEdits(request)).toMatchObject({ outcome: 'preserved' });
  });

  it('answer nothing without the project profiles', async () => {
    const { base, head } = cloneWithWork();
    const attempt = ownAttempt(base, head);
    const { artifacts, locator } = compose(attempt, undefined);
    expect(await artifacts.readChangedPaths(LANE, base, head, attempt.runner)).toBeNull();
    await expect((await locator.locate('att-1')).readDiff(base, head)).rejects.toMatchObject({ code: 'review-input-unreadable' });
  });
});
