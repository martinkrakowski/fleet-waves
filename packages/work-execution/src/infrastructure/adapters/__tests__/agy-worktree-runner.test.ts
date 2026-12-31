/**
 * The agy runner of a host that names a `worktreeHost`: fake inner runner and
 * fake edit transfer, so only the order of the steps is under test.
 */
import { describe, expect, it, vi } from 'vitest';

import type { AgyEditTransferPort } from '../../../application/ports/out/AgyEditTransferPort.out-port.js';
import type {
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
} from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { containerPathMatches } from '../../../domain/project-host-scope.js';
import { AgyRunnerAdapter } from '../AgyRunnerAdapter.adapter.js';
import {
  AgyWorktreeRunnerAdapter,
  newAgyCopyState,
  type AgyCopyRunner,
  type AgyCopyState,
  type AgyWorktreeRunnerAdapterOptions,
} from '../AgyWorktreeRunnerAdapter.adapter.js';
import { RunnerForAttemptAdapter } from '../RunnerForAttemptAdapter.adapter.js';

const HOME = '/srv/home/worktrees/run-1';
const ROOT = '/srv/agy/worktrees';
const RECORD: AttemptRunnerRecord = {
  kind: 'agy',
  remotePort: null,
  host: null,
  hostName: 'agy-lanes',
  agent: null,
  model: null,
  variant: null,
};
const CAPABILITIES = {
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
} as const;
const STARTED: StartRunnerSessionResult = { outcome: 'started', sessionId: 'conv-1', runner: RECORD };

const request: StartRunnerSessionRequest = {
  attemptId: 'att-1',
  worktreePath: HOME,
  briefPackagePath: `${HOME}/.lane/brief.md`,
  baseCommit: '0'.repeat(40),
  stepLimit: 10,
  timeLimitSeconds: 60,
  requiredCapabilities: CAPABILITIES,
  model: 'model-a',
};
const ref = { attemptId: 'att-1', worktreePath: HOME, runner: RECORD };
const session = { ...ref, sessionId: 'conv-1' };
const stop = { ...session, gracePeriodSeconds: 1 };
const abort = { ...ref, gracePeriodSeconds: 1 };

function harness(options: { copies?: AgyCopyState; present?: boolean; resolveAttempt?: AgyWorktreeRunnerAdapterOptions['resolveAttempt'] } = {}) {
  let present = options.present ?? false;
  const transfer = {
    seed: vi.fn<AgyEditTransferPort['seed']>(async () => {
      present = true;
      return { status: 'seeded', seedTree: 'a'.repeat(40) };
    }),
    collect: vi.fn<AgyEditTransferPort['collect']>(async () => ({ status: 'applied' })),
    discard: vi.fn<AgyEditTransferPort['discard']>(async () => {
      present = false;
      return { status: 'discarded' };
    }),
    exists: vi.fn<AgyEditTransferPort['exists']>(async () => ({
      status: present ? 'present' : 'absent',
    })),
  };
  const inner = {
    describeCapabilities: vi.fn(() => CAPABILITIES),
    describeRunner: vi.fn(() => RECORD),
    startSession: vi.fn<AgyCopyRunner['startSession']>(async () => STARTED),
    inspectSession: vi.fn<AgyCopyRunner['inspectSession']>(async () => ({
      runnerReachable: 'reachable',
      workspacePreparation: 'prepared',
      workerCommand: 'ended',
      completionReceipt: null,
      artifactsCollected: false,
    })),
    stopSession: vi.fn<AgyCopyRunner['stopSession']>(async () => ({
      outcome: 'terminated',
      receipt: {
        attemptId: 'att-1',
        sessionId: 'conv-1',
        endedAtIso: '2026-01-01T00:00:00.000Z',
        authoritative: true,
        exitStatus: null,
        stoppedByRequest: true,
      },
    })),
    inspectWorktreeRun: vi.fn<AgyCopyRunner['inspectWorktreeRun']>(async () => ({ state: 'idle' })),
    abortWorktreeRun: vi.fn<AgyCopyRunner['abortWorktreeRun']>(async () => ({
      outcome: 'aborted',
      endedAtIso: '2026-01-01T00:00:00.000Z',
    })),
  } satisfies AgyCopyRunner;
  const runner = new AgyWorktreeRunnerAdapter({
    inner,
    transfer,
    agyRoot: ROOT,
    ...(options.copies !== undefined ? { copies: options.copies } : {}),
    ...(options.resolveAttempt !== undefined ? { resolveAttempt: options.resolveAttempt } : {}),
  });
  return { runner, inner, transfer };
}

/** Holds the inner start open until `end` is called. */
function holdStart(inner: ReturnType<typeof harness>['inner']) {
  let end: (result: StartRunnerSessionResult) => void = () => undefined;
  let entered: () => void = () => undefined;
  const running = new Promise<void>((resolve) => (entered = resolve));
  inner.startSession.mockImplementation(() => {
    entered();
    return new Promise((resolve) => (end = resolve));
  });
  return { running, end: (result: StartRunnerSessionResult = STARTED) => end(result) };
}

describe('AgyWorktreeRunnerAdapter start', () => {
  it.each([
    ['worktree', undefined],
    ['own', { form: 'own', baseCommit: 'b'.repeat(40), receivedHead: null }],
  ] as const)('names the recorded form of the home folder to both transfers: %s', async (laneFolder, recorded) => {
    const { runner, transfer } = harness({ resolveAttempt: async () => ({ laneFolder: recorded }) as unknown as AttemptRecord });
    await expect(runner.startSession(request)).resolves.toEqual(STARTED);
    expect(transfer.seed).toHaveBeenCalledWith(expect.objectContaining({ laneFolder }));
    expect(transfer.collect).toHaveBeenCalledWith(expect.objectContaining({ laneFolder }));
  });

  it('makes no copy when the recorded attempt cannot be read', async () => {
    const { runner, transfer } = harness({ resolveAttempt: async () => { throw new Error('store'); } });
    await expect(runner.startSession(request)).resolves.toEqual({ outcome: 'refused', reason: 'The recorded attempt could not be read' });
    expect(transfer.seed).not.toHaveBeenCalled();
  });

  it('runs agy on a copy, collects the edits and removes the copy', async () => {
    const { runner, inner, transfer } = harness();

    await expect(runner.startSession(request)).resolves.toEqual(STARTED);

    const copy = inner.startSession.mock.calls[0]![0].worktreePath;
    expect(containerPathMatches(ROOT, copy)).toBe(true);
    expect(transfer.seed).toHaveBeenCalledWith({ homeWorktreePath: HOME, containerPath: copy });
    expect(transfer.collect).toHaveBeenCalledWith({
      homeWorktreePath: HOME,
      containerPath: copy,
      seedTree: 'a'.repeat(40),
    });
    expect(transfer.discard).toHaveBeenCalledWith({ containerPath: copy });
  });

  it('never puts the home path on the agy-run command line', async () => {
    const argvs: (readonly string[])[] = [];
    const executor = {
      run: async (argv: readonly string[]) => {
        argvs.push(argv);
        return { exitCode: 0, signal: null, stdout: '{"response":"done"}', stderr: '' };
      },
    } as CommandExecutorPort;
    const { transfer } = harness();
    const runner = new AgyWorktreeRunnerAdapter({
      inner: new AgyRunnerAdapter({ executor, agyRunBin: 'agy-run', hostName: 'agy-lanes' }),
      transfer,
      agyRoot: ROOT,
    });

    await expect(runner.startSession(request)).resolves.toMatchObject({ outcome: 'started' });

    expect(argvs.length).toBeGreaterThan(0);
    expect(argvs.flat().some((word) => word.includes(HOME))).toBe(false);
  });

  it.each([
    ['a hostile request', new Proxy(request, {})],
    ['a relative worktree path', { ...request, worktreePath: 'relative/path' }],
  ])('refuses %s before touching the agy host', async (_name, bad) => {
    const { runner, inner, transfer } = harness();
    await expect(runner.startSession(bad)).resolves.toMatchObject({ outcome: 'refused' });
    expect(transfer.exists).not.toHaveBeenCalled();
    expect(inner.startSession).not.toHaveBeenCalled();
  });

  it('is blocked while a leftover copy has a running lane', async () => {
    const { runner, inner, transfer } = harness({ present: true });
    inner.inspectWorktreeRun.mockResolvedValue({ state: 'running', sessionId: 's' });
    await expect(runner.startSession(request)).resolves.toMatchObject({ outcome: 'blocked' });
    expect(transfer.discard).not.toHaveBeenCalled();
    expect(transfer.seed).not.toHaveBeenCalled();
  });

  it('is blocked when a leftover copy cannot be judged, and keeps it', async () => {
    const { runner, inner, transfer } = harness({ present: true });
    inner.inspectWorktreeRun.mockResolvedValue({ state: 'unknown', reason: 'x' });
    await expect(runner.startSession(request)).resolves.toMatchObject({ outcome: 'blocked' });
    expect(transfer.discard).not.toHaveBeenCalled();
  });

  it('discards an idle leftover copy before seeding', async () => {
    const { runner, transfer } = harness({ present: true });
    await expect(runner.startSession(request)).resolves.toEqual(STARTED);
    expect(transfer.discard.mock.invocationCallOrder[0]!).toBeLessThan(
      transfer.seed.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    [{ status: 'refused', reason: 'home-dirty' }, 'refused', 'agy seed refused: home-dirty'],
    [{ status: 'unknown', reason: 'timeout' }, 'runner-unavailable', 'agy seed unknown: timeout'],
  ] as const)('discards and does not start when the seed answers %o', async (seed, outcome, reason) => {
    const { runner, inner, transfer } = harness();
    transfer.seed.mockResolvedValue(seed);
    await expect(runner.startSession(request)).resolves.toEqual({ outcome, reason });
    expect(transfer.discard).toHaveBeenCalledTimes(1);
    expect(inner.startSession).not.toHaveBeenCalled();
  });

  it('returns started and discards when the copy had no edits', async () => {
    const { runner, transfer } = harness();
    transfer.collect.mockResolvedValue({ status: 'no-edits' });
    await expect(runner.startSession(request)).resolves.toEqual(STARTED);
    expect(transfer.discard).toHaveBeenCalledTimes(1);
  });

  it('refuses and discards when the edits are refused', async () => {
    const { runner, transfer } = harness();
    transfer.collect.mockResolvedValue({ status: 'refused', reason: 'forbidden-path' });
    await expect(runner.startSession(request)).resolves.toEqual({
      outcome: 'refused',
      reason: 'agy edits refused: forbidden-path',
    });
    expect(transfer.discard).toHaveBeenCalledTimes(1);
  });

  it('is blocked and keeps the copy when the collect is unknown', async () => {
    const { runner, transfer } = harness();
    transfer.collect.mockResolvedValue({ status: 'unknown', reason: 'transport' });
    await expect(runner.startSession(request)).resolves.toMatchObject({
      outcome: 'blocked',
      runner: RECORD,
    });
    expect(transfer.discard).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: 'refused', reason: 'agy guard: pinned hashes differ after the run' },
    { outcome: 'runner-unavailable', reason: 'agy guard: unavailable' },
  ] as const)('discards without collecting when the inner start is $outcome', async (result) => {
    const { runner, inner, transfer } = harness();
    inner.startSession.mockResolvedValue(result);
    await expect(runner.startSession(request)).resolves.toEqual(result);
    expect(transfer.collect).not.toHaveBeenCalled();
    expect(transfer.discard).toHaveBeenCalledTimes(1);
  });

  it("hands over the inner runner's guard checks, also when the edits were refused", async () => {
    const { runner, inner, transfer } = harness();
    const check = { callPoint: 'after-run', outcome: 'clean' };
    const asked: string[] = [];
    Object.assign(inner, {
      takeAgyGuardChecks: (attemptId: string) => {
        asked.push(attemptId);
        return [check];
      },
    });
    transfer.collect.mockResolvedValue({ status: 'refused', reason: 'forbidden-path' });
    await expect(runner.startSession(request)).resolves.toMatchObject({ outcome: 'refused' });
    expect(runner.takeAgyGuardChecks(request.attemptId)).toEqual([check]);
    expect(asked).toEqual([request.attemptId]);
    expect(harness().runner.takeAgyGuardChecks(request.attemptId)).toEqual([]);
  });

  it('keeps the copy when the inner start is blocked', async () => {
    const { runner, inner, transfer } = harness();
    inner.startSession.mockResolvedValue({ outcome: 'blocked', reason: 'busy' });
    await expect(runner.startSession(request)).resolves.toEqual({ outcome: 'blocked', reason: 'busy' });
    expect(transfer.collect).not.toHaveBeenCalled();
    expect(transfer.discard).not.toHaveBeenCalled();
  });

  it('keeps the copy when the inner start throws', async () => {
    const { runner, inner, transfer } = harness();
    inner.startSession.mockRejectedValue(new Error('lost'));
    await expect(runner.startSession(request)).rejects.toThrow('lost');
    expect(transfer.collect).not.toHaveBeenCalled();
    expect(transfer.discard).not.toHaveBeenCalled();
  });
});

describe('AgyWorktreeRunnerAdapter while a start is in flight', () => {
  it('reports running to every instance and neither collects nor discards', async () => {
    const copies = newAgyCopyState();
    const first = harness({ copies });
    const second = harness({ copies, present: true });
    const held = holdStart(first.inner);
    const start = first.runner.startSession(request);
    await held.running;

    await expect(second.runner.inspectWorktreeRun(ref)).resolves.toEqual({
      state: 'running',
      sessionId: 'agy-att-1',
    });
    await expect(second.runner.inspectSession(session)).resolves.toMatchObject({
      workerCommand: 'active',
    });
    await expect(second.runner.startSession(request)).resolves.toMatchObject({ outcome: 'blocked' });
    expect(second.transfer.discard).not.toHaveBeenCalled();
    expect(second.transfer.collect).not.toHaveBeenCalled();

    held.end();
    await expect(start).resolves.toEqual(STARTED);
  });

  it.each(['stopSession', 'abortWorktreeRun'] as const)(
    'does not collect after a confirmed %s',
    async (method) => {
      const { runner, inner, transfer } = harness();
      const held = holdStart(inner);
      const start = runner.startSession(request);
      await held.running;

      if (method === 'stopSession') await runner.stopSession(stop);
      else await runner.abortWorktreeRun(abort);
      expect(transfer.discard).not.toHaveBeenCalled();
      held.end();

      await expect(start).resolves.toMatchObject({ outcome: 'refused' });
      expect(transfer.collect).not.toHaveBeenCalled();
      expect(transfer.discard).toHaveBeenCalledTimes(1);
    },
  );

  it('does not start agy after a stop that arrived while seeding', async () => {
    const { runner, inner, transfer } = harness();
    transfer.seed.mockImplementation(async () => {
      await runner.abortWorktreeRun(abort);
      return { status: 'seeded', seedTree: 'a'.repeat(40) };
    });
    await expect(runner.startSession(request)).resolves.toMatchObject({ outcome: 'refused' });
    expect(inner.startSession).not.toHaveBeenCalled();
  });
});

describe('AgyWorktreeRunnerAdapter inspect and stop', () => {
  it('discards an idle copy on inspect and never collects', async () => {
    for (const inspect of ['inspectWorktreeRun', 'inspectSession'] as const) {
      const { runner, transfer } = harness({ present: true });
      const answer =
        inspect === 'inspectSession'
          ? await runner.inspectSession(session)
          : await runner.inspectWorktreeRun(ref);
      expect(answer).toMatchObject(
        inspect === 'inspectSession' ? { workerCommand: 'ended' } : { state: 'idle' },
      );
      expect(transfer.discard).toHaveBeenCalledTimes(1);
      expect(transfer.collect).not.toHaveBeenCalled();
    }
  });

  it('answers idle and ended for a path with no copy without asking agy-run', async () => {
    const { runner, inner } = harness();
    await expect(runner.inspectWorktreeRun(ref)).resolves.toEqual({ state: 'idle' });
    await expect(runner.inspectSession(session)).resolves.toMatchObject({ workerCommand: 'ended' });
    await expect(runner.stopSession(stop)).resolves.toMatchObject({ outcome: 'terminated' });
    await expect(runner.abortWorktreeRun(abort)).resolves.toMatchObject({ outcome: 'aborted' });
    expect(inner.inspectWorktreeRun).not.toHaveBeenCalled();
    expect(inner.stopSession).not.toHaveBeenCalled();
    expect(inner.abortWorktreeRun).not.toHaveBeenCalled();
  });

  it('reports a running copy as running and keeps it', async () => {
    const { runner, inner, transfer } = harness({ present: true });
    inner.inspectWorktreeRun.mockResolvedValue({ state: 'running', sessionId: 's' });
    await expect(runner.inspectWorktreeRun(ref)).resolves.toMatchObject({ state: 'running' });
    expect(transfer.discard).not.toHaveBeenCalled();
  });

  it('discards after a confirmed abort on the copy, and keeps it otherwise', async () => {
    const confirmed = harness({ present: true });
    await confirmed.runner.abortWorktreeRun(abort);
    const copy = confirmed.inner.abortWorktreeRun.mock.calls[0]![0].worktreePath;
    expect(containerPathMatches(ROOT, copy)).toBe(true);
    expect(confirmed.transfer.discard).toHaveBeenCalledWith({ containerPath: copy });
    expect(confirmed.transfer.collect).not.toHaveBeenCalled();

    const live = harness({ present: true });
    live.inner.stopSession.mockResolvedValue({ outcome: 'still-running', reason: 'no' });
    await expect(live.runner.stopSession(stop)).resolves.toMatchObject({ outcome: 'still-running' });
    expect(live.transfer.discard).not.toHaveBeenCalled();
  });

  it('answers unknown when the copy cannot be looked at', async () => {
    const { runner, transfer } = harness();
    transfer.exists.mockResolvedValue({ status: 'unknown', reason: 'transport' });
    await expect(runner.inspectWorktreeRun(ref)).resolves.toMatchObject({ state: 'unknown' });
    await expect(runner.stopSession(stop)).resolves.toMatchObject({ outcome: 'unknown' });
    await expect(runner.abortWorktreeRun(abort)).resolves.toMatchObject({ outcome: 'unknown' });
    await expect(runner.startSession(request)).resolves.toMatchObject({
      outcome: 'runner-unavailable',
    });
  });

  it('takes the home path from the recorded attempt and ignores a record of another kind', async () => {
    const { inner, transfer } = harness();
    const attempt = { id: 'att-1', worktreePath: HOME, runner: RECORD } as unknown as AttemptRecord;
    const runner = new AgyWorktreeRunnerAdapter({
      inner,
      transfer,
      agyRoot: ROOT,
      resolveAttempt: () => attempt,
    });
    await runner.inspectWorktreeRun({ attemptId: 'att-1' } as never);
    expect(transfer.exists).toHaveBeenCalledTimes(1);

    await expect(
      runner.inspectWorktreeRun({ ...ref, runner: { ...RECORD, kind: 'opencode' } }),
    ).resolves.toMatchObject({ state: 'unknown' });
    expect(transfer.exists).toHaveBeenCalledTimes(1);
  });
});

describe('AgyWorktreeRunnerAdapter around a collect and a discard', () => {
  it.each(['stopSession', 'abortWorktreeRun'] as const)(
    'does not confirm %s while the edits are being collected',
    async (method) => {
      const { runner, transfer } = harness();
      let answer: unknown;
      transfer.collect.mockImplementation(async () => {
        answer = method === 'stopSession' ? await runner.stopSession(stop) : await runner.abortWorktreeRun(abort);
        return { status: 'applied' };
      });
      await expect(runner.startSession(request)).resolves.toEqual(STARTED);
      expect(answer).toMatchObject({ outcome: 'still-running' });
    },
  );

  it('does not confirm an abort that the lane outlived into the collect', async () => {
    const { runner, inner, transfer } = harness();
    const held = holdStart(inner);
    let release: () => void = () => undefined;
    let collecting: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => (collecting = resolve));
    transfer.collect.mockImplementation(() => {
      collecting();
      return new Promise((resolve) => (release = () => resolve({ status: 'applied' })));
    });
    inner.abortWorktreeRun.mockImplementation(async () => {
      held.end();
      await entered;
      return { outcome: 'aborted', endedAtIso: '2026-01-01T00:00:00.000Z' };
    });
    const start = runner.startSession(request);
    await held.running;
    await expect(runner.abortWorktreeRun(abort)).resolves.toMatchObject({ outcome: 'still-running' });
    release();
    await expect(start).resolves.toEqual(STARTED);
  });

  it('does not seed after a stop that arrived while clearing a leftover copy', async () => {
    const { runner, inner, transfer } = harness({ present: true });
    inner.inspectWorktreeRun.mockImplementation(async () => {
      await runner.abortWorktreeRun(abort);
      return { state: 'idle' };
    });
    await expect(runner.startSession(request)).resolves.toMatchObject({ outcome: 'refused' });
    expect(transfer.seed).not.toHaveBeenCalled();
  });

  it.each(['blocked', 'unknown'] as const)(
    'discards the copy of a stopped start that answers %s once nothing runs in it',
    async (outcome) => {
      const { runner, inner, transfer } = harness();
      const held = holdStart(inner);
      const start = runner.startSession(request);
      await held.running;
      await runner.stopSession(stop);
      held.end({ outcome, reason: 'x' });
      await expect(start).resolves.toMatchObject({ outcome: 'refused' });
      expect(transfer.discard).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the copy of a stopped start that is blocked with a lane still running', async () => {
    const { runner, inner, transfer } = harness();
    const held = holdStart(inner);
    const start = runner.startSession(request);
    await held.running;
    await runner.stopSession(stop);
    inner.inspectWorktreeRun.mockResolvedValue({ state: 'running', sessionId: 's' });
    held.end({ outcome: 'blocked', reason: 'x' });
    await expect(start).resolves.toMatchObject({ outcome: 'blocked' });
    expect(inner.inspectWorktreeRun).toHaveBeenCalledTimes(1);
    expect(transfer.discard).not.toHaveBeenCalled();
  });

  it('leaves a copy it did not make when the seed finds one', async () => {
    const { runner, transfer } = harness();
    transfer.seed.mockResolvedValue({ status: 'refused', reason: 'destination-exists' });
    await expect(runner.startSession(request)).resolves.toMatchObject({ outcome: 'refused' });
    expect(transfer.discard).not.toHaveBeenCalled();
  });

  it('says the worktree may hold the edits when that is not known', async () => {
    const { runner, transfer } = harness();
    transfer.collect.mockResolvedValue({ status: 'unknown', reason: 'timeout', homeMayBeWritten: true });
    await expect(runner.startSession(request)).resolves.toMatchObject({
      reason: 'agy edits could not be collected: timeout; the worktree may hold the edits',
    });
  });

  it.each(['inspectWorktreeRun', 'inspectSession', 'stopSession'] as const)(
    'makes a new start wait for the discard %s issued',
    async (method) => {
      const { runner, transfer } = harness({ present: true });
      let finish: () => void = () => undefined;
      let issued: () => void = () => undefined;
      const discarding = new Promise<void>((resolve) => (issued = resolve));
      transfer.discard.mockImplementationOnce(() => {
        issued();
        return new Promise((resolve) => (finish = () => resolve({ status: 'discarded' })));
      });
      const first =
        method === 'inspectWorktreeRun'
          ? runner.inspectWorktreeRun(ref)
          : method === 'inspectSession'
            ? runner.inspectSession(session)
            : runner.stopSession(stop);
      await discarding;
      transfer.exists.mockResolvedValue({ status: 'absent' });
      const second = runner.startSession(request);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(transfer.seed).not.toHaveBeenCalled();
      finish();
      await first;
      await expect(second).resolves.toEqual(STARTED);
    },
  );

  it.each(['inspectWorktreeRun', 'inspectSession'] as const)(
    'keeps the copy of a start that began and ended while %s asked for its status',
    async (method) => {
      const { runner, inner, transfer } = harness({ present: true });
      const during = async () => {
        inner.inspectWorktreeRun.mockResolvedValueOnce({ state: 'idle' });
        inner.startSession.mockResolvedValueOnce({ outcome: 'blocked', reason: 'x' });
        await runner.startSession(request);
        transfer.discard.mockClear();
      };
      if (method === 'inspectWorktreeRun') {
        inner.inspectWorktreeRun.mockImplementationOnce(async () => {
          await during();
          return { state: 'idle' };
        });
        await expect(runner.inspectWorktreeRun(ref)).resolves.toMatchObject({ state: 'unknown' });
      } else {
        const ended = await inner.inspectSession(session);
        inner.inspectSession.mockImplementationOnce(async () => {
          await during();
          return ended;
        });
        await expect(runner.inspectSession(session)).resolves.toMatchObject({ runnerReachable: 'unknown' });
      }
      expect(transfer.discard).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['att-1', { workerCommand: 'active' }, 'att-1'],
    ['att-2', { workerCommand: 'ended' }, 'att-2'],
  ])('answers for the start of %s that began during an inspect', async (attemptId, status, running) => {
    for (const method of ['inspectSession', 'inspectWorktreeRun'] as const) {
      const { runner, inner, transfer } = harness({ present: true });
      const ended = await inner.inspectSession(session);
      const held = holdStart(inner);
      let start: Promise<unknown> = Promise.resolve();
      const begin = async () => {
        transfer.exists.mockResolvedValueOnce({ status: 'absent' });
        start = runner.startSession({ ...request, attemptId });
        await held.running;
      };
      if (method === 'inspectSession') {
        inner.inspectSession.mockImplementationOnce(async () => (await begin(), ended));
        await expect(runner.inspectSession(session)).resolves.toMatchObject(status);
      } else {
        inner.inspectWorktreeRun.mockImplementationOnce(async () => (await begin(), { state: 'idle' }));
        await expect(runner.inspectWorktreeRun(ref)).resolves.toEqual({
          state: 'running',
          sessionId: `agy-${running}`,
        });
      }
      held.end();
      await start;
    }
  });

  it('forgets a path once its discards have settled', async () => {
    const copies = newAgyCopyState();
    const { runner } = harness({ copies, present: true });
    await runner.inspectWorktreeRun(ref);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(copies.discards.size).toBe(0);
  });

  it("leaves another attempt's start alone", async () => {
    const { runner, inner } = harness();
    const held = holdStart(inner);
    const start = runner.startSession(request);
    await held.running;
    const older = { attemptId: 'att-0', sessionId: 'conv-0', worktreePath: HOME, runner: RECORD };

    await expect(runner.inspectWorktreeRun({ ...older })).resolves.toEqual({
      state: 'running',
      sessionId: 'agy-att-1',
    });
    await expect(runner.inspectSession(older)).resolves.toMatchObject({ workerCommand: 'ended' });
    await expect(runner.stopSession({ ...older, gracePeriodSeconds: 1 })).resolves.toMatchObject({
      outcome: 'terminated',
    });
    expect(inner.stopSession).not.toHaveBeenCalled();
    held.end();
    await expect(start).resolves.toEqual(STARTED);
  });
});

describe('RunnerForAttemptAdapter with a wrapped agy host', () => {
  const hosts = {
    'agy-lanes': { roles: ['lane-runner'], runner: { kind: 'agy' as const } },
    'lane-host': { roles: ['lane-runner'], runner: { port: 4096 } },
  };
  const build = (wrap: ((name: string) => ReturnType<typeof harness>['runner'] | null) | undefined) => {
    const wrapAgyRunner = wrap === undefined ? undefined : vi.fn(wrap);
    const adapter = new RunnerForAttemptAdapter({
      hosts,
      legacyRunner: harness().runner,
      agyExecutorForHost: () => ({ run: vi.fn() }) as unknown as CommandExecutorPort,
      ...(wrapAgyRunner !== undefined ? { wrapAgyRunner } : {}),
    });
    return { adapter, wrapAgyRunner };
  };

  it('returns the wrapper for an agy record, and never wraps an opencode record', () => {
    const wrapper = harness().runner;
    const { adapter, wrapAgyRunner } = build(() => wrapper);

    const opencode = adapter.runnerForAttempt({
      runner: { ...RECORD, kind: 'opencode', hostName: 'lane-host', remotePort: 4096 },
    });
    expect(opencode.ok).toBe(true);
    expect(wrapAgyRunner).not.toHaveBeenCalled();

    expect(adapter.runnerForAttempt({ runner: RECORD })).toEqual({ ok: true, runner: wrapper });
  });

  it('refuses the host when the wrap answers null', () => {
    expect(build(() => null).adapter.runnerForAttempt({ runner: RECORD }).ok).toBe(false);
  });
});
