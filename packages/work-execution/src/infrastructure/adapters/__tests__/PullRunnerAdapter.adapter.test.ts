import { mkdirSync, mkdtempSync, promises as fs, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExecutionRunnerPort, StartRunnerSessionRequest } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { PullStartClientPort, PullStartRead } from '../../../application/ports/out/PullStartClientPort.out-port.js';
import { PULL_START_MAX_TIME_LIMIT_SECONDS, PULL_START_WAIT_MS, PullRunnerAdapter, type PullRunnerAdapterOptions } from '../PullRunnerAdapter.adapter.js';
import { PullStartLedgerFileAdapter } from '../PullStartLedgerFileAdapter.adapter.js';

const DESCRIBED = { kind: 'opencode', remotePort: 4166, host: 'box1', hostName: 'box1', agent: null, model: null, variant: null } as const;
const REQUEST: StartRunnerSessionRequest = {
  attemptId: 'attempt-1', dispatchRevision: 3, worktreePath: '/worktrees/a', briefPackagePath: '/worktrees/a/.lane/brief.md', baseCommit: 'a'.repeat(40),
  stepLimit: 1, timeLimitSeconds: 600, model: 'provider/model-1', agent: 'lane',
  requiredCapabilities: { filesystemScope: 'unknown', networkEgressRestricted: false, cpuAndMemoryLimited: false, processTreeTermination: false, authoritativeCompletion: false, artifactPersistence: false },
};
const JOB = {
  jobId: 'attempt-1.p3', leaseId: 'attempt-1.p3.l1', epoch: 1, attemptId: 'attempt-1', repository: 'org/repo', worktree: '/worktrees/a', briefRef: '.lane/brief.md',
  baseCommit: 'a'.repeat(40), timeoutSeconds: 600, seat: { model: 'provider/model-1', agent: 'lane' },
};
const SSH = { outcome: 'started', sessionId: 'ses_ssh' } as const;
const ended = (outcome: Extract<PullStartRead, { state: 'ended' }>['outcome'], reason: string | null = 'why', sessionId: string | null = null): PullStartRead => ({ state: 'ended', outcome, sessionId, reason });

describe('PullRunnerAdapter', () => {
  let dir = '';
  let clock = 0;
  const inner = {
    startSession: vi.fn<ExecutionRunnerPort['startSession']>(), stopSession: vi.fn(), inspectSession: vi.fn(), describeCapabilities: vi.fn(),
    describeRunner: vi.fn(() => DESCRIBED), inspectWorktreeRun: vi.fn(async () => ({ state: 'idle' as const })),
  };
  const client = {
    admitStart: vi.fn<PullStartClientPort['admitStart']>(), submitStart: vi.fn<PullStartClientPort['submitStart']>(),
    readStart: vi.fn<PullStartClientPort['readStart']>(), cancelStart: vi.fn<PullStartClientPort['cancelStart']>(),
  };
  const fallbacks: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pull-runner-'));
    clock = Date.parse('2026-12-22T10:00:00.000Z');
    fallbacks.length = 0;
    vi.clearAllMocks();
    inner.startSession.mockResolvedValue(SSH);
    client.admitStart.mockResolvedValue({ admitted: true });
    client.submitStart.mockResolvedValue({ outcome: 'submitted' });
    client.readStart.mockResolvedValue(ended('started', null, 'ses_pull'));
    client.cancelStart.mockResolvedValue(undefined);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const runner = (over: Partial<PullRunnerAdapterOptions> = {}) =>
    new PullRunnerAdapter({
      inner, client, ledger: new PullStartLedgerFileAdapter({ stateDir: dir }), runnerId: 'runner-1', repository: async () => 'org/repo',
      onFallback: (code) => void fallbacks.push(code), now: () => clock, sleep: async (ms) => void (clock += ms), ...over,
    });
  const records = () => readdirSync(join(dir, 'pull-starts')).sort();

  it('starts through the pull runner, records intent and outcome, and never asks ssh', async () => {
    client.readStart.mockResolvedValueOnce({ state: 'pending' }).mockResolvedValueOnce({ state: 'unreadable', reason: 'timeout' });
    client.submitStart.mockImplementation(async (job) => {
      expect(records()).toEqual(['attempt-1.p3.json']);
      expect(job).toEqual(JOB);
      return { outcome: 'submitted' };
    });
    await expect(runner().startSession(REQUEST)).resolves.toEqual({
      outcome: 'started', sessionId: 'ses_pull', runner: { ...DESCRIBED, model: 'provider/model-1', agent: 'lane', variant: null },
    });
    expect(JSON.parse(readFileSync(join(dir, 'pull-starts', 'attempt-1.p3.outcome.json'), 'utf8'))).toMatchObject({ outcome: 'started', sessionId: 'ses_pull' });
    expect(inner.startSession).not.toHaveBeenCalled();
    expect(client.cancelStart).not.toHaveBeenCalled();
  });

  it('before the intent every obstacle starts the lane over ssh and submits nothing', async () => {
    writeFileSync(join(dir, 'file'), '');
    const withoutRevision = { ...REQUEST, dispatchRevision: undefined };
    const cases: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
      ['pull-no-dispatch-revision', () => runner().startSession(withoutRevision)],
      ['pull-time-limit-too-long', () => runner().startSession({ ...REQUEST, timeLimitSeconds: PULL_START_MAX_TIME_LIMIT_SECONDS + 1 })],
      ['pull-no-model', () => runner().startSession({ ...REQUEST, model: ' ' })],
      ['pull-brief-outside-worktree', () => runner().startSession({ ...REQUEST, briefPackagePath: '/worktrees/ab/brief.md' })],
      ['pull-no-repository', () => runner({ repository: async () => null }).startSession(REQUEST)],
      ['pull-not-ready', () => runner({ repository: async () => Promise.reject(new Error('store')) }).startSession(REQUEST)],
      ['pull-runner-busy', () => (client.admitStart.mockResolvedValueOnce({ admitted: false, reason: 'runner-busy' }), runner().startSession(REQUEST))],
      ['pull-intent-not-recorded', () => runner({ ledger: new PullStartLedgerFileAdapter({ stateDir: join(dir, 'file') }) }).startSession(REQUEST)],
    ];
    for (const [code, start] of cases) {
      await expect(start(), code).resolves.toBe(SSH);
      expect(fallbacks.at(-1)).toBe(code);
    }
    expect(inner.startSession).toHaveBeenCalledTimes(cases.length);
    expect(client.submitStart).not.toHaveBeenCalled();
  });

  it('after the intent nothing ever reaches ssh, and only a certain no-start is not unknown', async () => {
    const reads: ReadonlyArray<readonly [PullStartRead, object]> = [
      [ended('blocked'), { outcome: 'blocked', reason: 'why' }],
      [ended('refused'), { outcome: 'refused', reason: 'why' }],
      [ended('refused', 'shadow-mode-not-launched'), { outcome: 'runner-unavailable', reason: 'shadow-mode-not-launched' }],
      [ended('unknown', null), { outcome: 'unknown', reason: 'pull-start-no-reason' }],
      [ended('refused', 'why', 'ses_1'), { outcome: 'unknown', reason: 'why' }],
      [ended('refused', 'shadow-mode-not-launched', 'ses_1'), { outcome: 'unknown', reason: 'shadow-mode-not-launched' }],
      [ended('started', null, null), { outcome: 'unknown', reason: 'pull-start-no-reason' }],
      [{ state: 'failed', code: 'path-refused' }, { outcome: 'runner-unavailable', reason: 'pull-start-path-refused' }],
      [{ state: 'failed', code: 'cancelled' }, { outcome: 'unknown', reason: 'pull-start-cancelled' }],
      [{ state: 'failed', code: 'lease-lost' }, { outcome: 'unknown', reason: 'pull-start-lease-lost' }],
    ];
    for (const [index, [read, result]] of reads.entries()) {
      client.readStart.mockResolvedValueOnce(read);
      await expect(runner().startSession({ ...REQUEST, dispatchRevision: index }), JSON.stringify(read)).resolves.toEqual(result);
    }
    client.submitStart.mockResolvedValueOnce({ outcome: 'refused', reason: 'submit-refused' });
    await expect(runner().startSession({ ...REQUEST, dispatchRevision: 90 })).resolves.toEqual({ outcome: 'runner-unavailable', reason: 'submit-refused' });
    client.submitStart.mockRejectedValueOnce(new Error('broken'));
    await expect(runner().startSession({ ...REQUEST, dispatchRevision: 91 })).resolves.toEqual({ outcome: 'unknown', reason: 'pull-start-unconfirmed' });
    expect(inner.startSession).not.toHaveBeenCalled();
  });

  it('an unconfirmed submit is read like any other and not repeated', async () => {
    client.submitStart.mockResolvedValue({ outcome: 'unknown', reason: 'submit-unconfirmed' });
    await expect(runner().startSession(REQUEST)).resolves.toMatchObject({ outcome: 'started', sessionId: 'ses_pull' });
    expect(client.submitStart).toHaveBeenCalledTimes(1);
  });

  it('waits a bounded time, cancels once and answers unknown', async () => {
    const before = clock;
    client.readStart.mockResolvedValue({ state: 'pending' });
    client.cancelStart.mockRejectedValue(new Error('unreachable'));
    await expect(runner().startSession(REQUEST)).resolves.toEqual({ outcome: 'unknown', reason: 'pull-start-timeout' });
    expect(clock - before).toBe(PULL_START_WAIT_MS);
    expect(client.cancelStart.mock.calls).toEqual([['attempt-1.p3']]);
    client.readStart.mockResolvedValue({ state: 'unreadable', reason: 'unauthorized' });
    await expect(runner().startSession({ ...REQUEST, dispatchRevision: 4 })).resolves.toEqual({ outcome: 'unknown', reason: 'pull-start-unauthorized' });
  });

  it('one start is submitted at most once, by any process', async () => {
    await Promise.all([runner().startSession(REQUEST), runner().startSession(REQUEST)]);
    await expect(runner().startSession(REQUEST)).resolves.toEqual({ outcome: 'unknown', reason: 'pull-start-already-recorded' });
    expect(client.submitStart).toHaveBeenCalledTimes(1);
    await runner().startSession({ ...REQUEST, dispatchRevision: 4 });
    expect(client.submitStart).toHaveBeenCalledTimes(2);
    expect(inner.startSession).not.toHaveBeenCalled();
  });

  it('the longest time limit a runner job may carry is still started through the runner', async () => {
    await expect(runner().startSession({ ...REQUEST, timeLimitSeconds: PULL_START_MAX_TIME_LIMIT_SECONDS })).resolves.toMatchObject({ sessionId: 'ses_pull' });
  });

  it('a record another process left on disk is found and left as it is', async () => {
    mkdirSync(join(dir, 'pull-starts'));
    writeFileSync(join(dir, 'pull-starts', 'attempt-1.p3.json'), 'theirs');
    await expect(runner().startSession(REQUEST)).resolves.toEqual({ outcome: 'unknown', reason: 'pull-start-already-recorded' });
    expect(readFileSync(join(dir, 'pull-starts', 'attempt-1.p3.json'), 'utf8')).toBe('theirs');
    expect(client.submitStart).not.toHaveBeenCalled();
    expect(inner.startSession).not.toHaveBeenCalled();
  });

  it('an intent whose file or directories cannot be flushed is not recorded, and nothing is submitted', async () => {
    const open = fs.open.bind(fs);
    const targets = [join(dir, 'pull-starts', 'attempt-1.p0.json'), join(dir, 'pull-starts'), dir];
    for (const [dispatchRevision, target] of targets.entries()) {
      const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === target) vi.spyOn(handle, 'sync').mockRejectedValue(new Error('disk'));
        return handle;
      });
      try {
        await expect(runner().startSession({ ...REQUEST, dispatchRevision }), target).resolves.toBe(SSH);
      } finally {
        spy.mockRestore();
      }
      expect(fallbacks.at(-1)).toBe('pull-intent-not-recorded');
    }
    expect(client.submitStart).not.toHaveBeenCalled();
  });

  it('stop, inspect and list stay with the ssh runner', async () => {
    const adapter = runner();
    await adapter.inspectWorktreeRun?.({ attemptId: 'attempt-1', worktreePath: '/worktrees/a' });
    await adapter.stopSession({ attemptId: 'attempt-1', sessionId: 'ses_1', gracePeriodSeconds: 1 });
    await adapter.inspectSession({ attemptId: 'attempt-1', sessionId: 'ses_1' });
    expect([inner.inspectWorktreeRun, inner.stopSession, inner.inspectSession].map((method) => method.mock.calls.length)).toEqual([1, 1, 1]);
    expect(adapter.listSessions).toBeUndefined();
  });
});
