import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { laneStartPrompt } from '@fleet/hostd-protocol';
import type { LaneDispatchLaunchRequest } from './lane-dispatch.js';
import { createLaneLauncher, type LaneLauncherPorts, type LaneRunnerExit } from './lane-launcher.js';

let dir = '';
let worktree = '';

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'lane-launcher-'));
  worktree = path.join(dir, 'a');
  await mkdir(path.join(worktree, '.lane'), { recursive: true });
  await writeFile(path.join(worktree, '.lane', 'brief.md'), 'brief');
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const request = (over: Partial<LaneDispatchLaunchRequest> = {}): LaneDispatchLaunchRequest => ({
  repository: 'org/repo', worktree, requestedWorktree: worktree, briefRef: '.lane/brief.md', attemptId: 'attempt-1', jobId: 'attempt-1.p3', leaseId: 'attempt-1.p3.l1', epoch: 1,
  seat: { model: 'provider/model-1', agent: 'lane', variant: 'high' }, timeoutSeconds: 600, baseCommit: 'a'.repeat(40), ...over,
});
const STARTED: LaneRunnerExit = { exitCode: 0, stdout: 'note\nsession started: ses_abc123 (detached)\n' };

function setup(over: Partial<LaneLauncherPorts> = {}) {
  const claimed = new Set<string>();
  const ports = {
    scriptVerified: vi.fn(async () => true),
    claimJob: vi.fn(async (jobId: string) => !claimed.has(jobId) && claimed.add(jobId).has(jobId)),
    startRunner: vi.fn(async (_args: readonly string[], _cwd: string): Promise<LaneRunnerExit> => STARTED),
    ...over,
  };
  return { ports, launcher: createLaneLauncher({ allowedModels: new Set(['provider/model-1', '-m']), ports }) };
}
const refused = (reason: string) => ({ outcome: 'refused', sessionId: null, reason });

describe('lane launcher', () => {
  it('starts the session with an argument array in the confined worktree', async () => {
    const { launcher, ports } = setup();
    await expect(launcher.launch(request())).resolves.toEqual({ outcome: 'started', sessionId: 'ses_abc123', reason: null });
    expect(vi.mocked(ports.startRunner).mock.calls).toEqual([[
      ['--detach', '--dir', worktree, '--agent', 'lane', '-m', 'provider/model-1', '--variant', 'high', '--format', 'json', laneStartPrompt('.lane/brief.md')],
      worktree,
    ]]);
    await launcher.launch(request({ jobId: 'attempt-1.p4', seat: { model: 'provider/model-1' } }));
    expect(vi.mocked(ports.startRunner).mock.calls[1]?.[0]).toEqual(['--detach', '--dir', worktree, '-m', 'provider/model-1', '--format', 'json', laneStartPrompt('.lane/brief.md')]);
  });

  it('only a start job of the same attempt is launched; any other gets the shadow answer', async () => {
    const { launcher, ports } = setup();
    for (const jobId of ['attempt-1.s1', 'attempt-2.p1', 'attempt-1.p', 'attempt-1.p01', 'attempt-1.p1x', 'attempt-1', 'job-1']) {
      await expect(launcher.launch(request({ jobId })), jobId).resolves.toEqual(refused('shadow-mode-not-launched'));
    }
    expect(ports.claimJob).not.toHaveBeenCalled();
    expect(ports.startRunner).not.toHaveBeenCalled();
  });

  it('refuses a seat it may not start, without echoing it and before recording the job', async () => {
    const { launcher, ports } = setup();
    await expect(launcher.launch(request({ seat: { model: 'provider/other' } }))).resolves.toEqual(refused('lane-model-not-allowed'));
    for (const seat of [{ model: '-m' }, { model: 'provider/model-1', agent: '--status' }, { model: 'provider/model-1', variant: '--abort' }, { model: 'provider/model-1', agent: 'a b' }]) {
      await expect(launcher.launch(request({ seat })), JSON.stringify(seat)).resolves.toEqual(refused('lane-seat-invalid'));
    }
    expect(ports.claimJob).not.toHaveBeenCalled();
  });

  it('refuses a worktree that was requested under another spelling, before recording the job', async () => {
    const { launcher, ports } = setup();
    await expect(launcher.launch(request({ requestedWorktree: path.join(dir, 'link') }))).resolves.toEqual(refused('lane-worktree-not-canonical'));
    expect(ports.claimJob).not.toHaveBeenCalled();
    await expect(launcher.launch(request({ jobId: 'attempt-1.s1', requestedWorktree: path.join(dir, 'link') }))).resolves.toEqual(refused('shadow-mode-not-launched'));
  });

  it('accepts every session id the runner script accepts', async () => {
    const { launcher } = setup({ startRunner: async () => ({ exitCode: 0, stdout: 'session started: ses_a-B_9 (detached)\n' }) });
    await expect(launcher.launch(request())).resolves.toEqual({ outcome: 'started', sessionId: 'ses_a-B_9', reason: null });
  });

  it('refuses a runner script that is not verified or cannot be read', async () => {
    for (const scriptVerified of [async () => false, async () => Promise.reject(new Error('gone'))]) {
      const { launcher, ports } = setup({ scriptVerified });
      await expect(launcher.launch(request())).resolves.toEqual(refused('lane-runner-script-unverified'));
      expect(ports.claimJob).not.toHaveBeenCalled();
    }
  });

  it('starts nothing that it could not record first', async () => {
    const { launcher, ports } = setup({ claimJob: async () => Promise.reject(new Error('disk full')) });
    await expect(launcher.launch(request())).resolves.toEqual(refused('lane-start-not-recorded'));
    expect(ports.startRunner).not.toHaveBeenCalled();
  });

  it('never starts one job twice, and answers unknown because the first may have started it', async () => {
    const { launcher, ports } = setup();
    const both = await Promise.all([launcher.launch(request()), launcher.launch(request({ epoch: 2 }))]);
    expect(both.map(({ outcome, reason }) => [outcome, reason])).toEqual([['started', null], ['unknown', 'lane-start-already-recorded']]);
    expect(ports.startRunner).toHaveBeenCalledTimes(1);
  });

  it('maps how the script ended: only a confirmed no-start is refused, blocked or unavailable', async () => {
    const cases: ReadonlyArray<readonly [LaneRunnerExit | null, string, string]> = [
      [{ exitCode: 75, stdout: '' }, 'blocked', 'lane-worktree-busy'],
      [{ exitCode: 2, stdout: '' }, 'refused', 'lane-runner-usage'],
      [{ exitCode: 1, stdout: STARTED.stdout }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: 76, stdout: 'start-refused: provider-billing\n' }, 'runner-unavailable', 'provider-billing'],
      [{ exitCode: 76, stdout: 'start-refused: provider-auth\n' }, 'runner-unavailable', 'provider-auth'],
      [{ exitCode: 76, stdout: 'start-refused: rate-limit\n' }, 'runner-unavailable', 'rate-limit'],
      [{ exitCode: 76, stdout: 'start-refused: model-missing\n' }, 'refused', 'model-missing'],
      [{ exitCode: 1, stdout: 'start-refused: model-missing\n' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: null, stdout: 'start-refused: model-missing\n' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: 76, stdout: 'note\nstart-refused: model-missing\n' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: 76, stdout: 'start-refused: model-missing: x' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: 76, stdout: 'start-refused: code' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: 76, stdout: 'note\nstart-refused: rate-limit\n' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: 1, stdout: 'start-refused: rate-limit\n' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: null, stdout: '' }, 'unknown', 'lane-start-unconfirmed'],
      [{ exitCode: 0, stdout: 'session started: other (detached)' }, 'unknown', 'lane-start-unconfirmed'],
      [null, 'unknown', 'lane-start-unconfirmed'],
    ];
    for (const [exit, outcome, reason] of cases) {
      const { launcher } = setup({ startRunner: async () => exit ?? Promise.reject(new Error('spawn failed')) });
      await expect(launcher.launch(request()), JSON.stringify(exit)).resolves.toEqual({ outcome, sessionId: null, reason });
    }
  });
});
