import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ShadowLedgerFileAdapter,
  type ShadowAdmissionResult,
  type ShadowJobSubmitResult,
  type ShadowLedgerEntry,
  type ShadowLedgerPort,
  type ShadowPendingEntry,
} from '@fleet/work-execution';

import type { ShadowPullCancelResult, ShadowPullStatusResult } from '../shadow-pull-client.js';
import {
  createShadowPullObserver,
  hasUnfinishedShadowJob,
  SHADOW_PULL_JOB_TIMEOUT_MS,
  SHADOW_PULL_PASS_CALL_MS,
  SHADOW_PULL_PASS_TIMEOUT_MS,
  ShadowPullObserver,
  type ShadowPullObserverOptions,
} from '../shadow-pull-observer.js';

const START_MS = Date.parse('2026-12-19T10:00:00.000Z');
const PENDING: ShadowPullStatusResult = { ok: true, state: 'pending', outcome: 'pending', reason: 'none' };
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe('ShadowPullObserver', { timeout: 60_000 }, () => {
  let dir = '';
  let clock = START_MS;
  let ledger: ShadowLedgerFileAdapter;
  const submit = vi.fn<(job: ShadowPendingEntry) => Promise<ShadowJobSubmitResult>>();
  const status = vi.fn<(jobId: string) => Promise<ShadowPullStatusResult>>();
  const cancel = vi.fn<(jobId: string) => Promise<ShadowPullCancelResult>>();
  const check = vi.fn<() => Promise<ShadowAdmissionResult>>();

  beforeEach(() => {
    // A pass that reaches its real 2 s cap is abandoned while its append still holds the ledger lock, and the test's
    // next append is then refused. On a frozen pass clock only a test that advances it can cap a pass.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    dir = mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-observer-'));
    clock = START_MS;
    ledger = new ShadowLedgerFileAdapter({ stateDir: dir });
    submit.mockReset().mockImplementation(async (job) => ({ outcome: 'submitted', jobId: job.jobId }));
    status.mockReset().mockResolvedValue(PENDING);
    cancel.mockReset().mockResolvedValue({ ok: true, outcome: 'cancelled' });
    check.mockReset().mockResolvedValue({ outcome: 'admitted', reasonCode: null });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function observer(over: Partial<ShadowPullObserverOptions> = {}): ShadowPullObserver {
    return new ShadowPullObserver({ ledger, producer: { submit, status, cancel }, admission: { check }, now: () => new Date(clock), ...over });
  }
  async function record(attempt = 1, session = 'session-1'): Promise<ShadowPendingEntry> {
    const appended = await ledger.appendPending({
      attemptId: `attempt-${attempt}`,
      runId: 'run-1',
      runnerId: 'runner-1',
      baseCommit: 'a'.repeat(40),
      sshSessionId: session,
      at: new Date(clock).toISOString(),
      repository: 'owner/repository',
      worktree: '/work/tree-1',
      briefRef: '/work/tree-1/.lane/brief.md',
      seat: { agent: 'lane', model: 'provider/model-1', variant: null },
      timeoutSeconds: 60,
    });
    if (!appended.ok) throw new Error(appended.reason);
    return appended.entry;
  }
  /** The ledger as it reads on disk, without the pending rows. */
  async function rows(): Promise<string[]> {
    const read = await new ShadowLedgerFileAdapter({ stateDir: dir }).readEntries();
    if (!read.ok) throw new Error(read.reason);
    return read.entries.flatMap((entry: ShadowLedgerEntry) => {
      if (entry.kind === 'shadow-submitted') return [`submitted ${entry.jobId}`];
      if (entry.kind === 'shadow-skipped') return [`skipped ${entry.attemptId} ${entry.reason}`];
      return entry.kind === 'shadow-result' ? [`${entry.state} ${entry.jobId} ${entry.outcome} ${entry.reason}`] : [];
    });
  }
  const failing = async (): Promise<never> => {
    throw new Error('boom /secret/path');
  };

  it('submits a recorded start once and records the runner\'s answer', async () => {
    const entry = await record();
    submit.mockImplementationOnce(async (job) => {
      // The row is on disk before the request is sent.
      expect(await rows()).toEqual(['submitted attempt-1.s1']);
      return { outcome: 'submitted', jobId: job.jobId };
    });
    await expect(observer().observe()).resolves.toEqual([]);
    expect(submit).toHaveBeenCalledWith(entry, { timeoutMs: SHADOW_PULL_PASS_CALL_MS });
    expect(status).not.toHaveBeenCalled();

    await observer().observe();
    expect(await rows()).toEqual(['submitted attempt-1.s1']);
    status.mockResolvedValue({ ok: true, state: 'refused', outcome: 'refused', reason: 'shadow-mode-not-launched' });
    await observer().observe();
    await observer().observe();
    expect(await rows()).toEqual(['submitted attempt-1.s1', 'refused attempt-1.s1 refused shadow-mode-not-launched']);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('a submit without an answer is never sent again; the next status read settles it', async () => {
    for (const lost of [async () => ({ outcome: 'unknown', reason: 'submit-unconfirmed' }) as const, failing]) {
      submit.mockImplementationOnce(lost);
      await record();
      await expect(observer().observe()).resolves.toEqual(['submit-unconfirmed']);
      status.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
      await observer().observe();
    }
    expect(submit).toHaveBeenCalledTimes(2);
    expect(await rows()).toEqual([
      'submitted attempt-1.s1',
      'lost attempt-1.s1 lost status-not-found',
      'submitted attempt-1.s2',
      'lost attempt-1.s2 lost status-not-found',
    ]);
  });

  it('a refused submit ends the job with its reason', async () => {
    await record();
    submit.mockResolvedValue({ outcome: 'refused', reason: 'not-admitted' });
    await observer().observe();
    await observer().observe();
    expect(await rows()).toEqual(['submitted attempt-1.s1', 'refused attempt-1.s1 not-submitted submit-not-admitted']);
    expect(status).not.toHaveBeenCalled();
  });

  it('a refused admission is recorded for that start only and nothing is submitted', async () => {
    check
      .mockResolvedValueOnce({ outcome: 'refused', reasonCode: 'liveness-stale' })
      .mockImplementationOnce(failing)
      .mockResolvedValueOnce({ outcome: 'surprise' } as never);
    await record(1);
    await record(2);
    await record(3);
    await observer().observe();
    expect(await rows()).toEqual([
      'skipped attempt-1 liveness-stale',
      'skipped attempt-2 admission-unavailable',
      'skipped attempt-3 admission-invalid',
    ]);
    expect(submit).not.toHaveBeenCalled();
    // The same attempt started again in another session is a new start.
    await record(1, 'session-2');
    await observer().observe();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('observer processes at most 8 pending entries per pass', async () => {
    for (let attempt = 1; attempt <= 10; attempt += 1) await record(attempt);
    await observer().observe();
    expect(submit).toHaveBeenCalledTimes(8);
    await observer().observe();
    expect(submit).toHaveBeenCalledTimes(10);
  });

  async function submittedAgo(ageMs: number): Promise<void> {
    await record();
    await observer().observe();
    clock += ageMs;
  }

  it('observer timeout writes timeout and cancels once', async () => {
    await submittedAgo(SHADOW_PULL_JOB_TIMEOUT_MS - 1);
    await observer().observe();
    expect(cancel).not.toHaveBeenCalled();
    clock += 1;
    await observer().observe();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual(['submitted attempt-1.s1', 'timeout attempt-1.s1 timeout cancel-cancelled']);
  });

  it('a job that finished during a long pass is recorded as finished, not as timeout', async () => {
    await submittedAgo(10 * SHADOW_PULL_JOB_TIMEOUT_MS);
    status.mockResolvedValue({ ok: true, state: 'refused', outcome: 'job-failed', reason: 'path-refused' });
    await observer().observe();
    expect(await rows()).toEqual(['submitted attempt-1.s1', 'refused attempt-1.s1 job-failed path-refused']);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('a job cancelled by its own timeout stays timeout and is not polled again', async () => {
    await submittedAgo(SHADOW_PULL_JOB_TIMEOUT_MS);
    await observer().observe();
    status.mockClear().mockResolvedValue({ ok: false, reason: 'not-found' });
    await observer().observe();
    expect(status).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect((await rows()).at(-1)).toBe('timeout attempt-1.s1 timeout cancel-cancelled');
  });

  it('repeats a failed cancel at most three times without polling', async () => {
    cancel.mockResolvedValueOnce({ ok: true, outcome: 'conflict' }).mockImplementationOnce(failing).mockResolvedValue({ ok: false, reason: 'timeout' });
    await submittedAgo(SHADOW_PULL_JOB_TIMEOUT_MS);
    for (let pass = 0; pass < 6; pass += 1) await observer().observe();
    expect(cancel).toHaveBeenCalledTimes(4);
    expect(status).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([
      'submitted attempt-1.s1',
      'timeout attempt-1.s1 timeout cancel-conflict',
      'timeout attempt-1.s1 timeout cancel-request-failed',
      'timeout attempt-1.s1 timeout cancel-timeout',
      'timeout attempt-1.s1 timeout cancel-timeout',
    ]);
  });

  it('cancel answers 200, 404 and 409 are each mapped and none changes the timeout state', async () => {
    for (const outcome of ['cancelled', 'not-live', 'conflict'] as const) {
      cancel.mockResolvedValueOnce({ ok: true, outcome });
      await submittedAgo(SHADOW_PULL_JOB_TIMEOUT_MS);
      await observer().observe();
      expect((await rows()).at(-1)).toMatch(new RegExp(`^timeout .* cancel-${outcome}$`));
    }
  });

  it('missing optional cancel method is skipped safely', async () => {
    await submittedAgo(SHADOW_PULL_JOB_TIMEOUT_MS);
    const without = observer({ producer: { submit, status } });
    await without.observe();
    await without.observe();
    expect(await rows()).toEqual(['submitted attempt-1.s1', 'timeout attempt-1.s1 timeout cancel-unavailable']);
  });

  it('status 404 writes lost, not timeout', async () => {
    await submittedAgo(SHADOW_PULL_JOB_TIMEOUT_MS);
    status.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
    await observer().observe();
    expect((await rows()).at(-1)).toMatch(/^lost .* status-not-found$/);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('a refused read token is reported and leaves the job open for a later read', async () => {
    await submittedAgo(1);
    status.mockResolvedValueOnce({ ok: false, reason: 'unauthorized' });
    await expect(observer().observe()).resolves.toEqual(['status-unauthorized']);
    expect(await rows()).toEqual(['submitted attempt-1.s1']);
    status.mockResolvedValueOnce({ ok: true, state: 'refused', outcome: 'refused', reason: 'shadow-mode-not-launched' });
    await observer().observe();
    expect((await rows()).at(-1)).toBe('refused attempt-1.s1 refused shadow-mode-not-launched');
  });

  it('an unreadable status leaves the job open until its time limit, which still ends it', async () => {
    await submittedAgo(1);
    status.mockImplementationOnce(failing).mockResolvedValue({ ok: false, reason: 'malformed-response' });
    await expect(observer().observe()).resolves.toEqual(['status-request-failed']);
    await expect(observer().observe()).resolves.toEqual(['status-malformed-response']);
    expect(await rows()).toEqual(['submitted attempt-1.s1']);
    clock += SHADOW_PULL_JOB_TIMEOUT_MS;
    await observer().observe();
    expect((await rows()).at(-1)).toBe('timeout attempt-1.s1 timeout cancel-cancelled');
  });

  it('unrecognized job status is recorded as unknown, never success', async () => {
    await submittedAgo(1);
    status.mockResolvedValue({ ok: true, state: 'unknown', outcome: 'unrecognized-status', reason: 'none' });
    await observer().observe();
    expect((await rows()).at(-1)).toBe('unknown attempt-1.s1 unrecognized-status none');
  });

  it('ledger replay after restart resumes observation', async () => {
    await submittedAgo(1);
    await record(2);
    ledger = new ShadowLedgerFileAdapter({ stateDir: dir });
    await observer().observe();
    expect(status.mock.calls.map(([jobId]) => jobId)).toEqual(['attempt-1.s1']);
    expect(submit.mock.calls.map(([job]) => job.jobId)).toEqual(['attempt-1.s1', 'attempt-2.s1']);
  });

  it('observer stops at its 2 s total cap', async () => {
    await record(1);
    await record(2);
    submit.mockImplementation(never);
    const read = await ledger.readEntries();
    const memory = { ...memoryLedger(), readEntries: async () => read } as ShadowLedgerPort;
    const watched = observer({ ledger: memory });
    let codes: unknown;
    void watched.observe().then((value) => (codes = value));
    await vi.advanceTimersByTimeAsync(SHADOW_PULL_PASS_TIMEOUT_MS - 1);
    expect(codes).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(codes).toEqual(['observer-capped']);
    expect(submit).toHaveBeenCalledTimes(1);
    // The abandoned call is not doubled by the next pass.
    await expect(watched.observe()).resolves.toEqual(['observer-still-running']);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('starts nothing it has no time left to finish', async () => {
    await record(1);
    await record(2);
    const read = await ledger.readEntries();
    const memory = memoryLedger();
    check.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      return { outcome: 'admitted', reasonCode: null };
    });
    const done = observer({ ledger: { ...memory, readEntries: async () => read } }).observe();
    await vi.advanceTimersByTimeAsync(SHADOW_PULL_PASS_TIMEOUT_MS);
    await expect(done).resolves.toEqual([]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(memory.appendSubmitted).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  function memoryLedger() {
    return {
      appendPending: vi.fn(async () => ({ ok: false, reason: 'write-failed' }) as const),
      appendSkipped: vi.fn(async () => ({ ok: false, reason: 'write-failed' }) as const),
      appendSubmitted: vi.fn(async (entry: unknown) => ({ ok: true, entry }) as never),
      appendResult: vi.fn(async () => ({ ok: false, reason: 'write-failed' }) as const),
      readEntries: vi.fn(async () => ({ ok: true, entries: [] }) as const),
    };
  }

  it('an unreadable or unwritable ledger is a fixed code and sends nothing', async () => {
    await record();
    const read = await ledger.readEntries();
    const unreadable = { ...memoryLedger(), readEntries: async () => ({ ok: false, reason: 'ledger-malformed', line: 3 }) as const };
    await expect(observer({ ledger: unreadable }).observe()).resolves.toEqual(['ledger-malformed']);
    const unwritable = { ...memoryLedger(), readEntries: async () => read, appendSubmitted: async () => ({ ok: false, reason: 'write-failed' }) as const };
    await expect(observer({ ledger: unwritable }).observe()).resolves.toEqual(['write-failed']);
    await expect(observer({ ledger: { ...memoryLedger(), readEntries: failing } }).observe()).resolves.toEqual(['observer-failed']);
    expect(submit).not.toHaveBeenCalled();
    await expect(hasUnfinishedShadowJob(unreadable, 'runner-1')).rejects.toThrow('shadow ledger unavailable');
  });

  it('a runner is busy from the submitted row to the job\'s result', async () => {
    await record();
    await expect(hasUnfinishedShadowJob(ledger, 'runner-1')).resolves.toBe(false);
    await observer().observe();
    await expect(hasUnfinishedShadowJob(ledger, 'runner-1')).resolves.toBe(true);
    await expect(hasUnfinishedShadowJob(ledger, 'runner-2')).resolves.toBe(false);
    cancel.mockResolvedValue({ ok: true, outcome: 'conflict' });
    clock += SHADOW_PULL_JOB_TIMEOUT_MS;
    await observer().observe();
    await expect(hasUnfinishedShadowJob(ledger, 'runner-1')).resolves.toBe(false);
  });

  it('is composed only when the registry variable is set', () => {
    expect(createShadowPullObserver({ stateDir: dir, env: {} })).toBeNull();
    expect(createShadowPullObserver({ stateDir: dir, env: { FLEET_SHADOW_PULL_RUNNERS: '/etc/registry.json' } })).toBeInstanceOf(
      ShadowPullObserver,
    );
  });
});
