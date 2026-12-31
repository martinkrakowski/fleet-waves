import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ExecutionRunnerPort,
  RunnerIsolationCapabilities,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
} from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type {
  ShadowLedgerAppendResult,
  ShadowLedgerPort,
} from '../../../application/ports/out/ShadowLedgerPort.out-port.js';
import { ShadowLedgerFileAdapter } from '../ShadowLedgerFileAdapter.adapter.js';
import { ShadowPullRunnerAdapter } from '../ShadowPullRunnerAdapter.adapter.js';

const CAPABILITIES: RunnerIsolationCapabilities = {
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
};

const REQUEST: StartRunnerSessionRequest = {
  attemptId: 'attempt-1',
  worktreePath: '/wt/attempt-1',
  briefPackagePath: '/brief/attempt-1',
  baseCommit: 'base-sha',
  stepLimit: 10,
  timeLimitSeconds: 600,
  requiredCapabilities: CAPABILITIES,
  agent: 'build',
  model: 'model-a',
  variant: 'v1',
  runId: 'run-request-1',
};

const STARTED: StartRunnerSessionResult = { outcome: 'started', sessionId: 'ssh-1' };
const NOW = '2026-12-14T10:00:00.000Z';

function fakeInner(start: () => Promise<StartRunnerSessionResult>, extra: Partial<ExecutionRunnerPort> = {}): ExecutionRunnerPort {
  return {
    describeCapabilities: vi.fn(() => CAPABILITIES),
    startSession: vi.fn(start),
    inspectSession: vi.fn(async () => ({
      runnerReachable: 'reachable' as const,
      workspacePreparation: 'prepared' as const,
      workerCommand: 'active' as const,
      completionReceipt: null,
      artifactsCollected: false,
    })),
    stopSession: vi.fn(async () => ({ outcome: 'refused' as const, reason: 'not-used' })),
    ...extra,
  } as ExecutionRunnerPort;
}

function fakeLedger(appendPending: (input: unknown) => Promise<ShadowLedgerAppendResult<never>>): ShadowLedgerPort & {
  appendPending: ReturnType<typeof vi.fn>;
} {
  return {
    appendPending: vi.fn(appendPending),
    appendSkipped: vi.fn(),
    appendSubmitted: vi.fn(),
    appendResult: vi.fn(),
    readEntries: vi.fn(),
  } as unknown as ShadowLedgerPort & { appendPending: ReturnType<typeof vi.fn> };
}

describe('ShadowPullRunnerAdapter', () => {
  let stateDir: string;
  let ledgerPath: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shadow-pull-'));
    ledgerPath = path.join(stateDir, 'shadow-pull', 'ledger.jsonl');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  // The adapter and the file ledger both give up on a slow write (the shadow path is fail-open: a ledger that
  // does not answer in time just loses its entry). The defaults (250 ms) measure how busy the host is, not the
  // behaviour under test, so every test that expects an entry uses the largest limit the adapters accept.
  // The tests that pin a timeout pass their own 1 ms.
  const PATIENT_LOCK_TIMEOUT_MS = 2_000;

  function decorate(
    inner: ExecutionRunnerPort,
    ledger: ShadowLedgerPort,
    extra: { lockTimeoutMs?: number; onNotRecorded?: (code: string) => void } = {},
  ): ShadowPullRunnerAdapter {
    return new ShadowPullRunnerAdapter({
      mode: 'shadow',
      inner,
      ledger,
      runnerId: 'runner-1',
      runId: 'run-1',
      repository: 'acme/app',
      nowIso: () => NOW,
      lockTimeoutMs: PATIENT_LOCK_TIMEOUT_MS,
      ...extra,
    });
  }

  function realLedger(extra: { lockTimeoutMs?: number } = {}): ShadowLedgerFileAdapter {
    return new ShadowLedgerFileAdapter({ stateDir, lockTimeoutMs: PATIENT_LOCK_TIMEOUT_MS, ...extra });
  }

  it('refuses mode other than shadow', () => {
    const inner = fakeInner(async () => STARTED);
    expect(
      () =>
        new ShadowPullRunnerAdapter({
          mode: 'live' as unknown as 'shadow',
          inner,
          ledger: realLedger(),
          runnerId: 'runner-1',
          runId: 'run-1',
          repository: 'acme/app',
        }),
    ).toThrow(new TypeError('ShadowPullRunnerAdapter requires mode "shadow"'));
  });

  it('ssh result is returned unchanged when the ledger throws, times out or is locked', async () => {
    const ssh = { outcome: 'started', sessionId: 'ssh-1' } as const;

    const throwing = fakeLedger(async () => {
      throw new Error('disk gone');
    });
    expect(await decorate(fakeInner(async () => ssh), throwing).startSession(REQUEST)).toBe(ssh);

    const hanging = fakeLedger(() => new Promise(() => undefined));
    expect(await decorate(fakeInner(async () => ssh), hanging, { lockTimeoutMs: 1 }).startSession(REQUEST)).toBe(ssh);

    const refusing = fakeLedger(async () => ({ ok: false, reason: 'write-failed' }));
    expect(await decorate(fakeInner(async () => ssh), refusing).startSession(REQUEST)).toBe(ssh);

    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
    await fs.writeFile(`${ledgerPath}.lock`, 'not-a-lock-record');
    expect(await decorate(fakeInner(async () => ssh), realLedger({ lockTimeoutMs: 1 })).startSession(REQUEST)).toBe(ssh);
  });

  it('reports a fixed code for a started session that was not recorded, and none otherwise', async () => {
    const codes: string[] = [];
    const onNotRecorded = (code: string): void => {
      codes.push(code);
      throw new Error('listener broke');
    };
    const start = (ledger: ShadowLedgerPort, lockTimeoutMs = PATIENT_LOCK_TIMEOUT_MS, result: StartRunnerSessionResult = STARTED) =>
      decorate(fakeInner(async () => result), ledger, { lockTimeoutMs, onNotRecorded }).startSession(REQUEST);

    await expect(start(fakeLedger(() => new Promise(() => undefined)), 1)).resolves.toBe(STARTED);
    await expect(start(fakeLedger(async () => ({ ok: false, reason: 'write-failed' })))).resolves.toBe(STARTED);
    await expect(start(fakeLedger(async () => Promise.reject(new Error('disk gone'))))).resolves.toBe(STARTED);
    expect(codes).toEqual(['start-record-timeout', 'start-record-failed', 'start-record-failed']);

    // A stand-in that records at once: a real file write can outlast the longest limit on a busy host.
    const recording = fakeLedger(async () => ({ ok: true, entry: {} as never }));
    await start(recording);
    await start(recording, PATIENT_LOCK_TIMEOUT_MS, { outcome: 'refused', reason: 'busy' });
    expect(codes).toHaveLength(3);
    expect(recording.appendPending).toHaveBeenCalledTimes(1);
  });

  it('ssh not started writes no ledger entry', async () => {
    const notStarted: StartRunnerSessionResult[] = [
      { outcome: 'refused', reason: 'busy' },
      { outcome: 'unknown', reason: 'lost' },
      { outcome: 'runner-unavailable', reason: 'ssh down' },
      { outcome: 'blocked', reason: 'worktree busy' },
    ];
    for (const result of notStarted) {
      const ledger = fakeLedger(async () => ({ ok: true, entry: {} as never }));
      expect(await decorate(fakeInner(async () => result), ledger).startSession(REQUEST)).toBe(result);
      expect(ledger.appendPending).not.toHaveBeenCalled();
    }

    const failure = new Error('ssh exploded');
    const ledger = fakeLedger(async () => ({ ok: true, entry: {} as never }));
    await expect(decorate(fakeInner(() => Promise.reject(failure)), ledger).startSession(REQUEST)).rejects.toBe(failure);
    expect(ledger.appendPending).not.toHaveBeenCalled();

    await expect(fs.stat(ledgerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a started session records one pending entry with its job identity and makes no network call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ledger = realLedger();
    const result = await decorate(fakeInner(async () => STARTED), ledger).startSession(REQUEST);
    expect(result).toBe(STARTED);

    const read = await ledger.readEntries();
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.entries).toEqual([
      {
        kind: 'shadow-pending',
        attemptId: 'attempt-1',
        runId: 'run-request-1',
        jobId: 'attempt-1.s1',
        leaseId: 'attempt-1.s1.l1',
        epoch: 1,
        runnerId: 'runner-1',
        baseCommit: 'base-sha',
        sshSessionId: 'ssh-1',
        at: NOW,
        repository: 'acme/app',
        worktree: '/wt/attempt-1',
        briefRef: '/brief/attempt-1',
        seat: { agent: 'build', model: 'model-a', variant: 'v1' },
        timeoutSeconds: 600,
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('records the run id from the request, falling back to the constructor runId', async () => {
    const ledger = realLedger();
    const runner = decorate(fakeInner(async () => STARTED), ledger);
    const withoutRequestRunId = { ...REQUEST, runId: undefined } as StartRunnerSessionRequest;
    await runner.startSession(withoutRequestRunId);
    await runner.startSession(REQUEST);

    const read = await ledger.readEntries();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const pending = read.entries.filter((entry) => entry.kind === 'shadow-pending');
    expect(pending.map((entry) => (entry.kind === 'shadow-pending' ? entry.runId : null))).toEqual([
      'run-1',
      'run-request-1',
    ]);
  });

  it('resolves the run id and repository per request when the composition root passes resolvers', async () => {
    const ledger = realLedger();
    const runner = new ShadowPullRunnerAdapter({
      mode: 'shadow',
      inner: fakeInner(async () => STARTED),
      ledger,
      runnerId: 'runner-1',
      runId: (request) => (request.attemptId === 'attempt-1' ? 'run-resolved-1' : null),
      repository: () => 'acme/resolved',
      nowIso: () => NOW,
      lockTimeoutMs: PATIENT_LOCK_TIMEOUT_MS,
    });
    const withoutRequestRunId = { ...REQUEST, runId: undefined } as StartRunnerSessionRequest;
    await runner.startSession(withoutRequestRunId);
    // A resolver answering blank records no pending entry; the result stands.
    const other = { ...REQUEST, attemptId: 'attempt-2', runId: undefined } as StartRunnerSessionRequest;
    const otherResult = await runner.startSession(other);
    expect(otherResult).toEqual(STARTED);

    const read = await ledger.readEntries();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const pending = read.entries.filter((entry) => entry.kind === 'shadow-pending');
    expect(pending).toHaveLength(1);
    if (pending[0]?.kind !== 'shadow-pending') return;
    expect(pending[0].runId).toBe('run-resolved-1');
    expect(pending[0].repository).toBe('acme/resolved');
  });

  it('refuses a blank resolver-provided constructor value', () => {
    const inner = fakeInner(async () => STARTED);
    expect(
      () =>
        new ShadowPullRunnerAdapter({
          mode: 'shadow',
          inner,
          ledger: realLedger(),
          runnerId: 'runner-1',
          runId: '   ',
          repository: 'acme/app',
        }),
    ).toThrow(TypeError);
  });

  it('refuses a runnerId the ledger identifier validation would refuse', () => {
    const inner = fakeInner(async () => STARTED);
    for (const bad of ['runner id', 'runner/id', ' runner-1', 'runner-1 ', '', '  ', 'x'.repeat(129)]) {
      expect(
        () =>
          new ShadowPullRunnerAdapter({
            mode: 'shadow',
            inner,
            ledger: realLedger(),
            runnerId: bad,
            runId: 'run-1',
            repository: 'acme/app',
          }),
      ).toThrow(TypeError);
    }
    // Ids the ledger accepts stay constructible: identifier characters up to 128.
    expect(
      () =>
        new ShadowPullRunnerAdapter({
          mode: 'shadow',
          inner,
          ledger: realLedger(),
          runnerId: 'r'.repeat(128),
          runId: 'run-1',
          repository: 'acme/app',
        }),
    ).not.toThrow();
  });

  it('two concurrent starts for one attempt get distinct job ids', async () => {
    const ledger = realLedger();
    const runner = decorate(fakeInner(async () => STARTED), ledger);
    await Promise.all([runner.startSession(REQUEST), runner.startSession(REQUEST)]);

    const read = await ledger.readEntries();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const pending = read.entries.filter((entry) => entry.kind === 'shadow-pending');
    expect(pending.map((entry) => entry.jobId).sort()).toEqual(['attempt-1.s1', 'attempt-1.s2']);
    expect(new Set(pending.map((entry) => entry.epoch)).size).toBe(2);
  });

  it('non-startSession methods delegate', async () => {
    const describeRunner = vi.fn(() => undefined);
    const inspectWorktreeRun = vi.fn(async () => ({ state: 'idle' as const }));
    const abortWorktreeRun = vi.fn(async () => ({ outcome: 'aborted' as const, endedAtIso: NOW }));
    const listSessions = vi.fn(async () => ({ ok: true as const, sessions: ['s1'] }));
    const full = fakeInner(async () => STARTED, { describeRunner, inspectWorktreeRun, abortWorktreeRun, listSessions });
    const runner = decorate(full, realLedger());

    expect(runner.describeCapabilities()).toEqual(CAPABILITIES);
    expect(full.describeCapabilities).toHaveBeenCalled();
    await runner.inspectSession({ attemptId: 'attempt-1', sessionId: 'ssh-1' });
    expect(full.inspectSession).toHaveBeenCalledWith({ attemptId: 'attempt-1', sessionId: 'ssh-1' });
    await runner.stopSession({ attemptId: 'attempt-1', sessionId: 'ssh-1', gracePeriodSeconds: 5 });
    expect(full.stopSession).toHaveBeenCalled();
    expect(runner.describeRunner?.()).toBeUndefined();
    expect(describeRunner).toHaveBeenCalled();
    expect(await runner.inspectWorktreeRun?.({ attemptId: 'attempt-1', worktreePath: '/wt/attempt-1' })).toEqual({ state: 'idle' });
    expect(await runner.abortWorktreeRun?.({ attemptId: 'attempt-1', worktreePath: '/wt/attempt-1', gracePeriodSeconds: 1 })).toEqual({
      outcome: 'aborted',
      endedAtIso: NOW,
    });
    expect(await runner.listSessions?.({ worktreePath: '/wt/attempt-1' })).toEqual({ ok: true, sessions: ['s1'] });

    const bare = decorate(fakeInner(async () => STARTED), realLedger());
    expect(bare.describeRunner).toBeUndefined();
    expect(bare.inspectWorktreeRun).toBeUndefined();
    expect(bare.abortWorktreeRun).toBeUndefined();
    expect(bare.listSessions).toBeUndefined();
  });
});
