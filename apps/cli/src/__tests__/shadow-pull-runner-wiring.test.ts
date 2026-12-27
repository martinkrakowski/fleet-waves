import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  pullStartJobId,
  ShadowLedgerFileAdapter,
  type AttemptRecord,
  type ExecutionRunnerPort,
  type PullStartClientPort,
  type StartRunnerSessionRequest,
} from '@fleet/work-execution';

import { composeCancelPendingStart, composePullRunnerForHost, type PullRunnerWiring } from '../composition/work-execution.js';
import { createFleetCliRuntime } from '../composition.js';

const REQUEST = {
  attemptId: 'attempt-1',
  worktreePath: '/work/tree-1',
  briefPackagePath: '/work/tree-1/.lane/brief.md',
  baseCommit: 'a'.repeat(40),
  stepLimit: 1,
  timeLimitSeconds: 60,
  model: 'provider/model-1',
} as unknown as StartRunnerSessionRequest;

describe('shadow pull runner wiring', () => {
  let dir = '';
  let registryPath = '';
  const started = { outcome: 'started', sessionId: 'session-1' } as const;
  const startSession = vi.fn<ExecutionRunnerPort['startSession']>();
  const inner = { startSession, describeCapabilities: vi.fn(), inspectSession: vi.fn(), stopSession: vi.fn() } as unknown as ExecutionRunnerPort;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-wiring-'));
    registryPath = join(dir, 'registry.json');
    startSession.mockReset().mockResolvedValue(started);
    registerRunner('shadow');
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function registerRunner(dispatchMode: string | undefined): void {
    const runner = { runnerId: 'runner-1', host: 'host-1', leaseScope: 'scope-1', credentialFile: '/runner/credential', dispatchMode };
    writeFileSync(registryPath, JSON.stringify({ schemaVersion: 1, runners: [runner] }), { mode: 0o600 });
  }
  function compose(over: Partial<PullRunnerWiring> = {}): ExecutionRunnerPort {
    return composePullRunnerForHost({
      registryPath,
      stateDir: dir,
      hostName: 'host-1',
      inner,
      listRuns: async () => [
        { runId: 'run-0', workOrderId: 'wo-0', attemptIds: ['attempt-0'] },
        { runId: 'run-1', workOrderId: 'wo-1', attemptIds: ['attempt-0', 'attempt-1'] },
      ],
      findWorkOrder: async (id) => ({ repository: `repository-of-${id}` }),
      pullClient: () => null,
      ...over,
    });
  }
  const entries = async (): Promise<unknown> => {
    const read = await new ShadowLedgerFileAdapter({ stateDir: dir }).readEntries();
    return read.ok ? read.entries : read.reason;
  };

  it('flag unset leaves the composed runner identical (reference equality)', () => {
    expect(compose({ registryPath: undefined })).toBe(inner);
    expect(compose({ registryPath: ' ' })).toBe(inner);
  });

  it('the mode is read at every start, so the way back is the same value', async () => {
    const problems: string[] = [];
    const job = { submitted: 0 };
    const pullClient: PullStartClientPort = {
      admitStart: async () => ({ admitted: true }),
      submitStart: async () => {
        job.submitted += 1;
        return { outcome: 'submitted' };
      },
      readStart: async () => ({ state: 'ended', outcome: 'started', sessionId: 'ses_pull', reason: null }),
      cancelStart: async () => undefined,
    };
    const runner = compose({ pullClient: () => pullClient, onProblem: (code) => problems.push(code) });
    const start = async (dispatchRevision: number): Promise<unknown> => await runner.startSession({ ...REQUEST, dispatchRevision });
    for (const mode of [undefined, 'ssh']) {
      registerRunner(mode);
      await expect(start(1)).resolves.toBe(started);
    }
    expect([await entries(), job.submitted]).toEqual([[], 0]);
    registerRunner('pull');
    await expect(start(2)).resolves.toMatchObject({ outcome: 'started', sessionId: 'ses_pull' });
    expect([startSession.mock.calls.length, job.submitted]).toEqual([2, 1]);
    // The same dispatch is never started a second time, whichever way.
    await expect(start(2)).resolves.toEqual({ outcome: 'unknown', reason: 'pull-start-already-recorded' });
    registerRunner('ssh');
    await expect(start(3)).resolves.toBe(started);
    writeFileSync(registryPath, '{');
    await expect(start(4)).resolves.toBe(started);
    expect([startSession.mock.calls.length, job.submitted, problems]).toEqual([4, 1, ['pull-registry-unreadable']]);
    expect(await entries()).toEqual([]);
  });

  it('everything but the start stays with the ssh runner, in every mode', async () => {
    const calls: string[] = [];
    const names = ['describeCapabilities', 'inspectSession', 'stopSession', 'describeRunner', 'inspectWorktreeRun', 'abortWorktreeRun', 'listSessions'] as const;
    const full = { startSession, ...Object.fromEntries(names.map((name) => [name, () => void calls.push(name)])) } as unknown as ExecutionRunnerPort;
    const runner = compose({ inner: full }) as unknown as Record<(typeof names)[number], () => unknown>;
    for (const mode of ['ssh', 'shadow', 'pull']) {
      registerRunner(mode);
      calls.length = 0;
      for (const name of names) await runner[name]();
      expect(calls, mode).toEqual(names);
    }
  });

  it('a registry that is too long is ssh, also when it grew after the runner was composed', async () => {
    registerRunner('pull');
    const problems: string[] = [];
    const runner = compose({ onProblem: (code) => problems.push(code) });
    writeFileSync(registryPath, readFileSync(registryPath, 'utf8').padEnd(262_145));
    await expect(runner.startSession(REQUEST)).resolves.toBe(started);
    expect(problems).toEqual(['pull-registry-unreadable']);
  });

  it('pull without a configured client starts over ssh and says so', async () => {
    registerRunner('pull');
    const problems: string[] = [];
    await expect(compose({ onProblem: (code) => problems.push(code) }).startSession(REQUEST)).resolves.toBe(started);
    expect(problems).toEqual(['pull-client-unavailable']);
  });

  it('without a state directory, a host name, an entry for the host or a readable registry the runner is identical', () => {
    const file = (name: string, content: string): string => {
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    };
    expect(compose({ stateDir: undefined })).toBe(inner);
    expect(compose({ stateDir: ' ' })).toBe(inner);
    expect(compose({ hostName: undefined })).toBe(inner);
    expect(compose({ hostName: 'host-2' })).toBe(inner);
    const oversized = file('oversized', readFileSync(registryPath, 'utf8').padEnd(262_145));
    for (const path of [join(dir, 'missing'), dir, '/dev/null', file('cut', '{'), file('empty', '{}'), oversized]) {
      expect(compose({ registryPath: path }), path).toBe(inner);
    }
  });

  it('returns the SSH result object unchanged and records the start with its run and repository', async () => {
    await expect(compose().startSession(REQUEST)).resolves.toBe(started);
    expect(startSession).toHaveBeenCalledWith(REQUEST);
    expect(await entries()).toMatchObject([
      {
        kind: 'shadow-pending',
        attemptId: 'attempt-1',
        runId: 'run-1',
        runnerId: 'runner-1',
        repository: 'repository-of-wo-1',
        briefRef: '/work/tree-1/.lane/brief.md',
        sshSessionId: 'session-1',
      },
    ]);
  });

  it('waits long enough for a slow run store, and no longer than its bound', async () => {
    // Only the timers are fake: the bound and the store's delay pass when the test says so, however slow the host is.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const codes: string[] = [];
    const startWithStoreAfter = async (ms: number): Promise<{ ended: () => boolean; result: Promise<unknown> }> => {
      let ended = false;
      let ask = (): void => undefined;
      const asked = new Promise<void>((resolve) => (ask = resolve));
      const listRuns: PullRunnerWiring['listRuns'] = async () => {
        const answer = new Promise((resolve) => setTimeout(resolve, ms));
        ask();
        await answer;
        return [{ runId: 'run-1', workOrderId: 'wo-1', attemptIds: ['attempt-1'] }];
      };
      const result = compose({ listRuns, onProblem: (code) => void codes.push(code) }).startSession({ ...REQUEST });
      const over = result.then(() => {
        ended = true;
        throw new Error('the start ended before it asked the run store');
      });
      // A start that fails or ends without asking the store ends the test here; later the race is settled.
      await Promise.race([asked, over]);
      return { ended: () => ended, result };
    };

    const slow = await startWithStoreAfter(300);
    await vi.advanceTimersByTimeAsync(299);
    expect(slow.ended()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(slow.result).resolves.toBe(started);
    expect(codes).toEqual([]);
    expect(await entries()).toHaveLength(1);

    const tooSlow = await startWithStoreAfter(10_000);
    await vi.advanceTimersByTimeAsync(300);
    expect(tooSlow.ended()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_699);
    expect(tooSlow.ended()).toBe(true);
    await expect(tooSlow.result).resolves.toBe(started);
    expect(codes).toEqual(['start-record-timeout']);
    expect(await entries()).toHaveLength(1);
  });

  it('reads the run store once per start', async () => {
    const listRuns = vi.fn(async () => [{ runId: 'run-1', workOrderId: 'wo-1', attemptIds: ['attempt-1'] }]);
    const runner = compose({ listRuns });
    await runner.startSession({ ...REQUEST });
    await runner.startSession({ ...REQUEST });
    expect(listRuns).toHaveBeenCalledTimes(2);
    expect(await entries()).toHaveLength(2);
  });

  it('a failing or unknowing run store changes nothing for the real start', async () => {
    const failing = async (): Promise<never> => {
      throw new Error('store');
    };
    for (const over of [{ listRuns: failing }, { listRuns: async () => [] }, { findWorkOrder: failing }, { findWorkOrder: async () => null }]) {
      await expect(compose(over).startSession(REQUEST)).resolves.toBe(started);
    }
    expect(await entries()).toEqual([]);
    startSession.mockRejectedValue(new Error('ssh failed'));
    await expect(compose().startSession(REQUEST)).rejects.toThrow('ssh failed');
    expect(await entries()).toEqual([]);
  });

  /** A client that records the jobs it is asked to submit and to cancel, and reaches nothing. */
  function recordingClient(): { client: PullStartClientPort; submitted: string[]; cancelled: string[] } {
    const submitted: string[] = [];
    const cancelled: string[] = [];
    const client: PullStartClientPort = {
      admitStart: async () => ({ admitted: true }),
      submitStart: async (job) => {
        submitted.push(job.jobId);
        return { outcome: 'submitted' };
      },
      readStart: async () => ({ state: 'ended', outcome: 'started', sessionId: 'ses_pull', reason: null }),
      cancelStart: async (jobId) => void cancelled.push(jobId),
    };
    return { client, submitted, cancelled };
  }

  const dispatching = {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/work/tree-1',
    baseCommit: 'a'.repeat(40),
    state: 'dispatching',
    dispatchRevision: 4,
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
  } as const satisfies AttemptRecord;

  it('names the job by attempt id and dispatch revision', async () => {
    registerRunner('pull');
    const { client, submitted, cancelled } = recordingClient();
    await compose({ pullClient: () => client }).startSession({ ...REQUEST, dispatchRevision: 7 });
    await composeCancelPendingStart({}, () => client)({ ...dispatching, dispatchRevision: 7 });
    expect([pullStartJobId('attempt-1', 7), submitted, cancelled]).toEqual(['attempt-1.p7', ['attempt-1.p7'], ['attempt-1.p7']]);
  });

  it('does nothing without a configured pull client', async () => {
    const env = { FLEET_SHADOW_PULL_RUNNERS: registryPath };
    const createClient = vi.fn((): PullStartClientPort | null => null);
    await expect(composeCancelPendingStart(env, createClient)(dispatching)).resolves.toBeUndefined();
    expect(createClient.mock.calls).toEqual([[env]]);
    // The default factory, on an environment that configures no client.
    await expect(composeCancelPendingStart({})(dispatching)).resolves.toBeUndefined();
  });

  it("the composed stop cancels exactly the job of the attempt's dispatch", async () => {
    const { client, cancelled } = recordingClient();
    const env = { FLEET_SHADOW_PULL_RUNNERS: registryPath };
    const createClient = vi.fn(() => client);
    const runtime = createFleetCliRuntime({
      stateDir: dir,
      env,
      createPullStartClient: createClient,
      runSubprocess: async () => {
        throw new Error('no subprocess in this test');
      },
    });
    await runtime.execution.attemptRepository.saveAttempt(dispatching);
    await runtime.execution.stopAttempt.stopAttempt({ attemptId: 'attempt-1' });
    expect(cancelled).toEqual(['attempt-1.p4']);
    expect(createClient.mock.calls).toEqual([[env]]);
  });
});
