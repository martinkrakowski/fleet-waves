import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import type {
  ShadowAdmissionPort,
  ShadowAdmissionResult,
  ShadowJobSubmitResult,
  ShadowLedgerAppendResult,
  ShadowLedgerEntry,
  ShadowLedgerEntriesResult,
  ShadowLedgerPort,
  ShadowPendingEntry,
  ShadowResultEntry,
  ShadowSkippedEntry,
  ShadowSubmittedEntry,
} from '@fleet/work-execution';

import { observeShadowPullBeforePass } from '../conductor.js';
import {
  ShadowPullObserver,
  type ShadowPullObserverProducer,
} from '../shadow-pull-observer.js';
import type {
  ShadowPullCancelResult,
  ShadowPullStatusResult,
} from '../shadow-pull-client.js';

const NOW_ISO = '2026-12-19T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function pending(index: number): ShadowPendingEntry {
  return {
    kind: 'shadow-pending',
    attemptId: `attempt-${index}`,
    runId: 'run-1',
    jobId: `attempt-${index}.s1`,
    leaseId: `attempt-${index}.s1.l1`,
    epoch: index,
    runnerId: 'runner-1',
    baseCommit: 'a'.repeat(40),
    sshSessionId: `session-${index}`,
    at: NOW_ISO,
    repository: 'owner/repository',
    worktree: `/tmp/fleet-shadow-worktree-${index}`,
    briefRef: 'brief.md',
    seat: { agent: 'opencode', model: 'model-1', variant: null },
    timeoutSeconds: 60,
  };
}

function submitted(entry: ShadowPendingEntry, at = NOW_ISO): ShadowSubmittedEntry {
  return {
    kind: 'shadow-submitted',
    jobId: entry.jobId,
    leaseId: entry.leaseId,
    epoch: entry.epoch,
    at,
  };
}

function result(
  jobId: string,
  state: ShadowResultEntry['state'],
  reason: string,
): ShadowResultEntry {
  return {
    kind: 'shadow-result',
    jobId,
    state,
    outcome: state,
    reason,
    at: NOW_ISO,
  };
}

class MemoryLedger implements ShadowLedgerPort {
  readonly entries: ShadowLedgerEntry[];

  constructor(entries: readonly ShadowLedgerEntry[] = []) {
    this.entries = [...entries];
  }

  async appendPending(input: unknown): Promise<ShadowLedgerAppendResult<ShadowPendingEntry>> {
    const fields = input as Omit<ShadowPendingEntry, 'kind' | 'jobId' | 'leaseId' | 'epoch'>;
    const entry: ShadowPendingEntry = {
      ...fields,
      kind: 'shadow-pending',
      jobId: `${fields.attemptId}.s1`,
      leaseId: `${fields.attemptId}.s1.l1`,
      epoch: 1,
    };
    this.entries.push(entry);
    return { ok: true, entry };
  }

  async appendSkipped(input: unknown): Promise<ShadowLedgerAppendResult<ShadowSkippedEntry>> {
    const entry: ShadowSkippedEntry = {
      kind: 'shadow-skipped',
      ...(input as Omit<ShadowSkippedEntry, 'kind'>),
    };
    this.entries.push(entry);
    return { ok: true, entry };
  }

  async appendSubmitted(input: unknown): Promise<ShadowLedgerAppendResult<ShadowSubmittedEntry>> {
    const entry: ShadowSubmittedEntry = {
      kind: 'shadow-submitted',
      ...(input as Omit<ShadowSubmittedEntry, 'kind'>),
    };
    this.entries.push(entry);
    return { ok: true, entry };
  }

  async appendResult(input: unknown): Promise<ShadowLedgerAppendResult<ShadowResultEntry>> {
    const entry: ShadowResultEntry = {
      kind: 'shadow-result',
      ...(input as Omit<ShadowResultEntry, 'kind'>),
    };
    this.entries.push(entry);
    return { ok: true, entry };
  }

  async readEntries(): Promise<ShadowLedgerEntriesResult> {
    return { ok: true, entries: [...this.entries] };
  }
}

interface ProducerOptions {
  readonly submit?: ShadowPullObserverProducer['submit'];
  readonly status?: ShadowPullStatusResult;
  readonly cancel?: ShadowPullCancelResult;
  readonly cancelMethod?: boolean;
  /** The server already holds every job id asked for, whatever the ledger says. */
  readonly knownToServer?: boolean;
}

interface MockProducer extends ShadowPullObserverProducer {
  readonly submit: Mock<ShadowPullObserverProducer['submit']>;
  readonly status: Mock<NonNullable<ShadowPullObserverProducer['status']>>;
  readonly cancel?: Mock<NonNullable<ShadowPullObserverProducer['cancel']>>;
}

/** The ledger of the observer under test: the fake server knows exactly the jobs the ledger holds as submitted. */
let serverLedger: MemoryLedger | undefined;

function producer(options: ProducerOptions = {}): MockProducer {
  const submit = vi.fn<ShadowPullObserverProducer['submit']>(
    options.submit ??
      (async (job): Promise<ShadowJobSubmitResult> => ({
        outcome: 'submitted',
        jobId: job.jobId,
      })),
  );
  const status = vi.fn<NonNullable<ShadowPullObserverProducer['status']>>(async (jobId) => {
    const held = serverLedger?.entries.some((entry) => entry.kind === 'shadow-submitted' && entry.jobId === jobId) === true;
    if (!held && options.knownToServer !== true) return { ok: false, reason: 'not-found' };
    return options.status ?? { ok: true, state: 'pending', outcome: 'pending' };
  });
  const cancel = vi.fn<NonNullable<ShadowPullObserverProducer['cancel']>>(
    async () => options.cancel ?? { ok: true, outcome: 'cancelled' },
  );
  return {
    submit,
    status,
    ...(options.cancelMethod === false ? {} : { cancel }),
  };
}

function admitted(): ShadowAdmissionResult {
  return { outcome: 'admitted', reasonCode: null };
}

function observer(
  ledger: ShadowLedgerPort,
  client: ShadowPullObserverProducer,
  admission: ShadowAdmissionPort = { check: async () => admitted() },
  totalTimeoutMs?: number,
): ShadowPullObserver {
  serverLedger = ledger instanceof MemoryLedger ? ledger : undefined;
  return new ShadowPullObserver({
    ledger,
    producer: client,
    admission,
    now: () => new Date(NOW_MS),
    nowIso: () => NOW_ISO,
    totalTimeoutMs,
  });
}

describe('ShadowPullObserver', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('observer stops at its 2 s total cap', async () => {
    vi.useFakeTimers();
    const ledger = new MemoryLedger([pending(1)]);
    const client = producer({
      submit: async () => await new Promise<ShadowJobSubmitResult>(() => undefined),
    });
    let settled = false;
    const running = observer(ledger, client).observe().then((report) => {
      settled = true;
      return report;
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(running).resolves.toMatchObject({ outcome: 'capped' });
  });

  it('observer timeout writes timeout and cancels once', async () => {
    const entry = pending(1);
    const ledger = new MemoryLedger([entry, submitted(entry, '2026-12-19T09:56:00.000Z')]);
    const client = producer();

    await observer(ledger, client).observe();

    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(client.status).not.toHaveBeenCalled();
    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toEqual([
      expect.objectContaining({ jobId: entry.jobId, state: 'timeout' }),
    ]);
  });

  it('a job cancelled by its own timeout stays timeout and is not polled again', async () => {
    const entry = pending(1);
    const ledger = new MemoryLedger([
      entry,
      submitted(entry, '2026-12-19T09:56:00.000Z'),
      result(entry.jobId, 'timeout', 'cancel-cancelled'),
    ]);
    const client = producer();

    await observer(ledger, client).observe();

    expect(client.status).not.toHaveBeenCalled();
    expect(client.cancel).not.toHaveBeenCalled();
    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toHaveLength(1);
  });

  it('repeats a failed cancel at most three times without polling', async () => {
    const entry = pending(1);
    const ledger = new MemoryLedger([
      entry,
      submitted(entry, '2026-12-19T09:56:00.000Z'),
      result(entry.jobId, 'timeout', 'cancel-conflict'),
    ]);
    const client = producer({ cancel: { ok: true, outcome: 'conflict' } });
    const subject = observer(ledger, client);

    await subject.observe();
    await subject.observe();
    await subject.observe();
    await subject.observe();

    expect(client.cancel).toHaveBeenCalledTimes(3);
    expect(client.status).not.toHaveBeenCalled();
    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toHaveLength(4);
  });

  it.each([
    ['cancel-conflict', true],
    ['cancel-request-failed', true],
    ['cancel-timeout', true],
    ['cancel-malformed-response', true],
    ['cancel-token-unavailable', true],
    ['cancel-cancelled', false],
    ['cancel-not-live', false],
    ['cancel-unavailable', false],
  ] as const)('an unconfirmed cancel (%s) is repeated on a later pass: %s', async (reason, repeated) => {
    const entry = pending(1);
    const ledger = new MemoryLedger([
      entry,
      submitted(entry, '2026-12-19T09:56:00.000Z'),
      result(entry.jobId, 'timeout', reason),
    ]);
    const client = producer();

    await observer(ledger, client).observe();

    expect(client.cancel).toHaveBeenCalledTimes(repeated ? 1 : 0);
    expect(client.status).not.toHaveBeenCalled();
  });

  it('a cancel that fails or throws still records timeout at once, and never lost', async () => {
    for (const cancel of [
      async () => ({ ok: false, reason: 'request-failed' }) as ShadowPullCancelResult,
      async () => {
        throw new Error('network down');
      },
    ]) {
      const entry = pending(1);
      const ledger = new MemoryLedger([entry, submitted(entry, '2026-12-19T09:56:00.000Z')]);
      const client = producer();
      (client as { cancel: unknown }).cancel = vi.fn(cancel);

      await observer(ledger, client).observe();

      expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toEqual([
        expect.objectContaining({ jobId: entry.jobId, state: 'timeout', reason: 'cancel-request-failed' }),
      ]);
      expect(client.status).not.toHaveBeenCalled();
    }
  });

  it('the pass bound holds when the observer itself never answers', async () => {
    vi.useFakeTimers();
    const hanging = { observe: async () => await new Promise<never>(() => undefined) } as unknown as ShadowPullObserver;
    let settled = false;
    const running = observeShadowPullBeforePass(hanging).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(settled).toBe(true);
  });

  it.each([
    [{ ok: true, outcome: 'cancelled' }, 'cancel-cancelled'],
    [{ ok: true, outcome: 'not-live' }, 'cancel-not-live'],
    [{ ok: true, outcome: 'conflict' }, 'cancel-conflict'],
  ] as const)('cancel answers 200, 404 and 409 are each mapped and none changes the timeout state', async (answer, reason) => {
    const entry = pending(1);
    const ledger = new MemoryLedger([entry, submitted(entry, '2026-12-19T09:56:00.000Z')]);
    const client = producer({ cancel: answer });

    await observer(ledger, client).observe();

    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toEqual([
      expect.objectContaining({ jobId: entry.jobId, state: 'timeout', reason }),
    ]);
  });

  it.each(['not-found', 'unauthorized'] as const)('status 404 or 401 writes lost, not timeout', async (reason) => {
    const entry = pending(1);
    const ledger = new MemoryLedger([entry, submitted(entry)]);
    const client = producer({ status: { ok: false, reason } });

    await observer(ledger, client).observe();

    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toEqual([
      expect.objectContaining({ jobId: entry.jobId, state: 'lost' }),
    ]);
  });

  it('observer failure never fails the pass', async () => {
    const failing = {
      observe: async () => {
        throw new Error('boom');
      },
    } as unknown as ShadowPullObserver;

    await expect(observeShadowPullBeforePass(failing)).resolves.toBeUndefined();
  });

  it('records an unreadable ledger without throwing', async () => {
    const ledger: ShadowLedgerPort = {
      appendPending: async () => ({ ok: false, reason: 'invalid-request' }),
      appendSkipped: async () => ({ ok: false, reason: 'invalid-request' }),
      appendSubmitted: async () => ({ ok: false, reason: 'invalid-request' }),
      appendResult: async () => ({ ok: false, reason: 'invalid-request' }),
      readEntries: async () => {
        throw new Error('boom');
      },
    };

    await expect(observer(ledger, producer()).observe()).resolves.toMatchObject({
      outcome: 'failed',
    });
  });

  it('ledger replay after restart resumes observation', async () => {
    const ledger = new MemoryLedger([pending(1)]);
    const firstClient = producer();
    await observer(ledger, firstClient).observe();
    expect(firstClient.submit).toHaveBeenCalledTimes(1);

    const secondClient = producer({ status: { ok: true, state: 'completed', outcome: 'started' } });
    const restarted = observer(ledger, secondClient);
    await restarted.observe();

    expect(secondClient.submit).not.toHaveBeenCalled();
    expect(secondClient.status).toHaveBeenCalledWith('attempt-1.s1', expect.anything());
    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toEqual([
      expect.objectContaining({ jobId: 'attempt-1.s1', state: 'completed' }),
    ]);
  });

  it('asks the server for a pending job id before submitting: a held job is recorded once, never submitted again', async () => {
    const entry = pending(1);
    const ledger = new MemoryLedger([entry]);
    const held = producer({ knownToServer: true });

    const report = await observer(ledger, held).observe();

    expect(held.status).toHaveBeenCalledWith('attempt-1.s1', expect.anything());
    expect(held.submit).not.toHaveBeenCalled();
    expect(ledger.entries.filter((item) => item.kind === 'shadow-submitted')).toHaveLength(1);
    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toHaveLength(0);
    expect(report.submitted).toBe(1);
  });

  it('submits only a job id the server answers 404 for', async () => {
    const ledger = new MemoryLedger([pending(1)]);
    const unknown = producer();

    await observer(ledger, unknown).observe();

    expect(unknown.submit).toHaveBeenCalledTimes(1);
    expect(ledger.entries.filter((item) => item.kind === 'shadow-submitted')).toHaveLength(1);
  });

  it.each([
    [{ ok: false, reason: 'request-failed' }],
    [{ ok: false, reason: 'unauthorized' }],
    [{ ok: false, reason: 'timeout' }],
    [{ ok: false, reason: 'malformed-response' }],
    [null],
  ] as const)('leaves a pending entry for the next pass when the job id cannot be asked about (%j)', async (answer) => {
    const ledger = new MemoryLedger([pending(1)]);
    const client = producer();
    client.status.mockImplementation(async () => answer as unknown as ShadowPullStatusResult);

    const report = await observer(ledger, client).observe();

    expect(client.submit).not.toHaveBeenCalled();
    expect(ledger.entries.filter((item) => item.kind !== 'shadow-pending')).toHaveLength(0);
    expect(report.errors).toEqual([{ code: 'submit-precheck-failed', jobId: 'attempt-1.s1' }]);
  });

  it('leaves a pending entry for the next pass when asking about the job id throws', async () => {
    const ledger = new MemoryLedger([pending(1)]);
    const client = producer();
    client.status.mockImplementation(async () => {
      throw new Error('network down');
    });

    await observer(ledger, client).observe();

    expect(client.submit).not.toHaveBeenCalled();
    expect(ledger.entries.filter((item) => item.kind !== 'shadow-pending')).toHaveLength(0);
  });

  it('observer processes at most 8 pending entries per pass', async () => {
    const ledger = new MemoryLedger(Array.from({ length: 9 }, (_, index) => pending(index + 1)));
    const client = producer();

    await observer(ledger, client).observe();

    expect(client.submit).toHaveBeenCalledTimes(8);
    expect(ledger.entries.filter((item) => item.kind === 'shadow-pending')).toHaveLength(9);
    expect(ledger.entries.filter((item) => item.kind === 'shadow-submitted')).toHaveLength(8);
  });

  it('missing optional cancel method is skipped safely', async () => {
    const entry = pending(1);
    const ledger = new MemoryLedger([entry, submitted(entry, '2026-12-19T09:56:00.000Z')]);
    const client = producer({ cancelMethod: false });

    await expect(observer(ledger, client).observe()).resolves.toBeDefined();
    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toEqual([
      expect.objectContaining({ jobId: entry.jobId, state: 'timeout', reason: 'cancel-unavailable' }),
    ]);
  });

  it('unrecognized job status is recorded as unknown, never success', async () => {
    const entry = pending(1);
    const ledger = new MemoryLedger([entry, submitted(entry)]);
    const client = producer({ status: { ok: true, state: 'unknown', outcome: 'unrecognized-status' } });

    await observer(ledger, client).observe();

    expect(ledger.entries.filter((item) => item.kind === 'shadow-result')).toEqual([
      expect.objectContaining({ jobId: entry.jobId, state: 'unknown' }),
    ]);
  });
});
