import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { PullStartClientPort, PullStartRead } from '../../ports/out/PullStartClientPort.out-port.js';
import type { PullStartJob, PullStartLedgerPort } from '../../ports/out/PullStartLedgerPort.out-port.js';
import { PullStartLedgerFileAdapter } from '../../../infrastructure/adapters/PullStartLedgerFileAdapter.adapter.js';
import {
  createLatePullStartReader,
  pullStartJobId,
  type LatePullStartAttempt,
} from '../read-late-pull-start.js';

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const OLD_AT = new Date(NOW - 181_000).toISOString();
const BOUNDARY_AT = new Date(NOW - 180_000).toISOString();
const MAX_INTENT_BYTES = 64 * 1024;
const DEFAULT_SEAT: PullStartJob['seat'] = {
  model: 'stored/model',
  agent: 'stored/agent',
  variant: 'stored/variant',
};
const ATTEMPT_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'box-1',
  hostName: 'lane-host-1',
  agent: 'attempt/agent',
  model: 'attempt/model',
  variant: 'attempt/variant',
};

const ended = (
  outcome: Extract<PullStartRead, { state: 'ended' }>['outcome'],
  reason: string | null = 'runner-reason',
  sessionId: string | null = null,
): PullStartRead => ({ state: 'ended', outcome, reason, sessionId });

describe('read a late pull start', () => {
  let directory = '';
  let sequence = 0;
  let ledger: PullStartLedgerFileAdapter;
  let readStart: ReturnType<typeof vi.fn<PullStartClientPort['readStart']>>;
  let clientFactory: ReturnType<typeof vi.fn<() => PullStartClientPort | null>>;
  let reader: ReturnType<typeof createLatePullStartReader>;

  const unique = (prefix: string): string => `${prefix}-${++sequence}`;
  const attemptOf = (
    id = unique('attempt'),
    dispatchRevision = 1,
    runner: AttemptRunnerRecord | null = ATTEMPT_RUNNER,
  ): LatePullStartAttempt => ({
    id,
    dispatchRevision,
    worktreePath: `/worktrees/${id}`,
    runner,
  });
  const jobOf = (
    current: LatePullStartAttempt,
    seat: PullStartJob['seat'] = DEFAULT_SEAT,
  ): PullStartJob => {
    const dispatchRevision = current.dispatchRevision ?? 0;
    const jobId = pullStartJobId(current.id, dispatchRevision);
    return {
      jobId,
      leaseId: `${jobId}.l1`,
      epoch: 1,
      attemptId: current.id,
      repository: 'org/repo',
      worktree: current.worktreePath,
      briefRef: '.lane/brief.md',
      baseCommit: 'a'.repeat(40),
      timeoutSeconds: 600,
      seat,
    };
  };
  const intentPath = (jobId: string): string => join(directory, 'pull-starts', `${jobId}.json`);
  const record = async (job: PullStartJob, at = OLD_AT): Promise<void> => {
    await expect(ledger.recordIntent(job, at)).resolves.toBe('recorded');
  };
  const validControl = async (): Promise<unknown> => {
    const current = attemptOf(unique('control'));
    await record(jobOf(current));
    readStart.mockResolvedValueOnce(ended('started', null, 'ses-control'));
    return reader(current);
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'late-pull-start-'));
    sequence = 0;
    ledger = new PullStartLedgerFileAdapter({ stateDir: directory });
    readStart = vi.fn<PullStartClientPort['readStart']>();
    const client: PullStartClientPort = {
      admitStart: vi.fn(async () => ({ admitted: true as const })),
      submitStart: vi.fn(async () => ({ outcome: 'submitted' as const })),
      readStart,
      cancelStart: vi.fn(async () => undefined),
    };
    clientFactory = vi.fn<() => PullStartClientPort | null>(() => client);
    reader = createLatePullStartReader({ ledger, client: clientFactory, now: () => NOW });
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('has no result of any kind for a start that is 180 seconds old', async () => {
    const outcomes: readonly PullStartRead[] = [
      ended('started', null, 'ses-old'),
      ended('refused'),
      ended('runner-unavailable'),
    ];
    for (const [index, outcome] of outcomes.entries()) {
      const current = attemptOf(unique(`old-${index}`));
      await record(jobOf(current), BOUNDARY_AT);
      readStart.mockResolvedValue(outcome);
      await expect(reader(current)).resolves.toBeNull();
    }
    expect(readStart).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started', sessionId: 'ses-control' });
  });

  it('has no result for a start that is younger, in the future, or has an unreadable time', async () => {
    const times = [
      new Date(NOW - 179_999).toISOString(),
      new Date(NOW + 1).toISOString(),
      'not-an-instant',
    ];
    for (const [index, at] of times.entries()) {
      const current = attemptOf(unique(`time-${index}`));
      await record(jobOf(current), at);
      await expect(reader(current)).resolves.toBeNull();
    }
    expect(readStart).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('has no result when the record names another lease, attempt or worktree', async () => {
    const lease = attemptOf(unique('lease'));
    const attempt = attemptOf(unique('attempt'));
    const worktree = attemptOf(unique('worktree'));
    const epoch = attemptOf(unique('epoch'));
    const jobs = [
      { ...jobOf(lease), leaseId: 'another.l1' },
      { ...jobOf(attempt), attemptId: 'another-attempt' },
      { ...jobOf(worktree), worktree: '/worktrees/another' },
      { ...jobOf(epoch), epoch: 2 },
    ];
    for (const [index, job] of jobs.entries()) {
      await record(job);
      await expect(reader([lease, attempt, worktree, epoch][index]!)).resolves.toBeNull();
    }
    const wrongId = attemptOf(unique('wrong-id'));
    const wrongIdJob = jobOf(wrongId);
    await record(wrongIdJob);
    writeFileSync(intentPath(wrongIdJob.jobId), JSON.stringify({ ...wrongIdJob, jobId: 'another-job', at: OLD_AT }));
    await expect(reader(wrongId)).resolves.toBeNull();
    expect(readStart).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('asks nothing when the attempt has no valid pull start record', async () => {
    const missing = attemptOf(unique('missing'));
    await expect(reader(missing)).resolves.toBeNull();

    const linked = attemptOf(unique('linked'));
    const linkedJob = jobOf(linked);
    mkdirSync(join(directory, 'pull-starts'), { recursive: true });
    writeFileSync(join(directory, 'intent-target'), JSON.stringify({ ...linkedJob, at: OLD_AT }));
    symlinkSync(join(directory, 'intent-target'), intentPath(linkedJob.jobId));
    await expect(reader(linked)).resolves.toBeNull();

    const oversized = attemptOf(unique('oversized'));
    const oversizedJob = jobOf(oversized);
    await record(oversizedJob);
    const json = Buffer.from(JSON.stringify({ ...oversizedJob, at: OLD_AT }));
    writeFileSync(intentPath(oversizedJob.jobId), Buffer.concat([json, Buffer.alloc(MAX_INTENT_BYTES + 1 - json.length, 0x20)]));
    await expect(reader(oversized)).resolves.toBeNull();

    const malformed = attemptOf(unique('malformed'));
    const malformedJob = jobOf(malformed);
    await record(malformedJob);
    writeFileSync(intentPath(malformedJob.jobId), 'not-json');
    await expect(reader(malformed)).resolves.toBeNull();
    expect(readStart).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('refuses a stored intent whose schema does not match', async () => {
    const values = [
      'null',
      '[]',
      '{"0":"x","length":1}',
      (job: PullStartJob): string => JSON.stringify({ ...job, seat: undefined, at: OLD_AT }),
      (job: PullStartJob): string => JSON.stringify({ ...job, epoch: '1', at: OLD_AT }),
    ];
    for (const [index, value] of values.entries()) {
      const current = attemptOf(unique(`schema-${index}`));
      const job = jobOf(current);
      await record(job);
      const raw = typeof value === 'function' ? value(job) : value;
      writeFileSync(intentPath(job.jobId), raw);
      await expect(ledger.readIntent(job.jobId)).resolves.toBeNull();
      await expect(reader(current)).resolves.toBeNull();
    }
    expect(readStart).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('refuses a stored intent with an unknown key', async () => {
    const top = attemptOf(unique('unknown-top'));
    const topJob = jobOf(top);
    await record(topJob);
    writeFileSync(intentPath(topJob.jobId), JSON.stringify({ ...topJob, at: OLD_AT, extra: true }));
    await expect(ledger.readIntent(topJob.jobId)).resolves.toBeNull();

    const seat = attemptOf(unique('unknown-seat'));
    const seatJob = jobOf(seat);
    await record(seatJob);
    writeFileSync(intentPath(seatJob.jobId), JSON.stringify({ ...seatJob, at: OLD_AT, seat: { ...seatJob.seat, extra: true } }));
    await expect(ledger.readIntent(seatJob.jobId)).resolves.toBeNull();
    expect(readStart).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('refuses a stored intent with a reserved key', async () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const current = attemptOf(unique(`reserved-${key}`));
      const job = jobOf(current);
      await record(job);
      const fields = JSON.stringify({ ...job, at: OLD_AT }).slice(1);
      writeFileSync(intentPath(job.jobId), `{"${key}":"reserved",${fields}`);
      await expect(ledger.readIntent(job.jobId)).resolves.toBeNull();
    }
    expect(readStart).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('reads an intent of exactly 64 KiB and refuses one byte more', async () => {
    const exact = attemptOf(unique('exact-size'));
    const exactJob = jobOf(exact);
    await record(exactJob);
    const exactBytes = Buffer.from(JSON.stringify({ ...exactJob, at: OLD_AT }));
    writeFileSync(intentPath(exactJob.jobId), Buffer.concat([exactBytes, Buffer.alloc(MAX_INTENT_BYTES - exactBytes.length, 0x20)]));
    await expect(ledger.readIntent(exactJob.jobId)).resolves.toEqual({ ...exactJob, at: OLD_AT });

    const over = attemptOf(unique('over-size'));
    const overJob = jobOf(over);
    await record(overJob);
    const overBytes = Buffer.from(JSON.stringify({ ...overJob, at: OLD_AT }));
    writeFileSync(intentPath(overJob.jobId), Buffer.concat([overBytes, Buffer.alloc(MAX_INTENT_BYTES + 1 - overBytes.length, 0x20)]));
    await expect(ledger.readIntent(overJob.jobId)).resolves.toBeNull();
  });

  it('has no result while the job is pending or cannot be read', async () => {
    const pending = attemptOf(unique('pending'));
    await record(jobOf(pending));
    readStart.mockResolvedValueOnce({ state: 'pending' });
    await expect(reader(pending)).resolves.toBeNull();

    const unreadable = attemptOf(unique('unreadable'));
    await record(jobOf(unreadable));
    readStart.mockResolvedValueOnce({ state: 'unreadable', reason: 'timeout' });
    await expect(reader(unreadable)).resolves.toBeNull();

    const absent = attemptOf(unique('absent-client'));
    await record(jobOf(absent));
    clientFactory.mockReturnValueOnce(null);
    await expect(reader(absent)).resolves.toBeNull();

    const throwing = attemptOf(unique('throwing-client'));
    await record(jobOf(throwing));
    readStart.mockRejectedValueOnce(new Error('unreachable'));
    await expect(reader(throwing)).resolves.toBeNull();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('returns a start and a refusal once the start is more than 180 seconds old', async () => {
    const started = attemptOf(unique('started'));
    const startedJob = jobOf(started);
    await record(startedJob);
    readStart.mockResolvedValueOnce(ended('started', null, 'ses-started'));
    await expect(reader(started)).resolves.toEqual({
      outcome: 'started',
      sessionId: 'ses-started',
      runner: { ...ATTEMPT_RUNNER, model: DEFAULT_SEAT.model, agent: DEFAULT_SEAT.agent, variant: DEFAULT_SEAT.variant },
    });

    const refused = attemptOf(unique('refused'));
    await record(jobOf(refused));
    readStart.mockResolvedValueOnce(ended('refused', 'refused-by-runner'));
    await expect(reader(refused)).resolves.toEqual({ outcome: 'refused', reason: 'refused-by-runner' });
    expect(readStart.mock.calls).toEqual([[startedJob.jobId], [jobOf(refused).jobId]]);
  });

  it('maps a failed pull start through the pull-start result rule', async () => {
    const current = attemptOf(unique('failed'));
    await record(jobOf(current));
    readStart.mockResolvedValueOnce({ state: 'failed', code: 'busy' });
    await expect(reader(current)).resolves.toEqual({
      outcome: 'runner-unavailable',
      reason: 'pull-start-busy',
    });
  });

  it('gives the runner record with the model of the stored job', async () => {
    const current = attemptOf(unique('runner'));
    await record(jobOf(current, { model: 'new/model', agent: 'new/agent', variant: 'new/variant' }));
    readStart.mockResolvedValueOnce(ended('started', null, 'ses-runner'));
    await expect(reader(current)).resolves.toEqual({
      outcome: 'started',
      sessionId: 'ses-runner',
      runner: { ...ATTEMPT_RUNNER, model: 'new/model', agent: 'new/agent', variant: 'new/variant' },
    });

    const absent = attemptOf(unique('absent-seat'));
    await record(jobOf(absent, { model: 'new/model' }));
    readStart.mockResolvedValueOnce(ended('started', null, 'ses-absent'));
    await expect(reader(absent)).resolves.toEqual({
      outcome: 'started',
      sessionId: 'ses-absent',
      runner: { ...ATTEMPT_RUNNER, model: 'new/model', agent: null, variant: null },
    });

    const noRunner = attemptOf(unique('no-runner'), 1, null);
    await record(jobOf(noRunner));
    readStart.mockResolvedValueOnce(ended('started', null, 'ses-no-runner'));
    await expect(reader(noRunner)).resolves.toEqual({ outcome: 'started', sessionId: 'ses-no-runner' });
  });

  it('has no result when the ledger, clock or client cannot be read', async () => {
    const current = attemptOf(unique('unreadable-dependency'));
    await record(jobOf(current));
    const noRead: PullStartLedgerPort = {
      recordIntent: async () => 'recorded',
      recordOutcome: async () => false,
    };
    const withoutReader = createLatePullStartReader({ ledger: noRead, client: clientFactory, now: () => NOW });
    await expect(withoutReader(current)).resolves.toBeNull();

    const throwingLedger = createLatePullStartReader({
      ledger: { ...noRead, readIntent: async () => { throw new Error('unreadable'); } },
      client: clientFactory,
      now: () => NOW,
    });
    await expect(throwingLedger(current)).resolves.toBeNull();

    const throwingClock = createLatePullStartReader({
      ledger,
      client: clientFactory,
      now: () => { throw new Error('unreadable'); },
    });
    await expect(throwingClock(current)).resolves.toBeNull();

    const throwingFactory = createLatePullStartReader({
      ledger,
      client: () => { throw new Error('unreadable'); },
      now: () => NOW,
    });
    await expect(throwingFactory(current)).resolves.toBeNull();
    await expect(reader({ ...current, dispatchRevision: undefined })).resolves.toBeNull();
    await expect(validControl()).resolves.toMatchObject({ outcome: 'started' });
  });

  it('refuses a symlinked or non-directory pull-starts folder on intent write, read, and outcome write', async () => {
    const folder = join(directory, 'pull-starts');
    const target = join(directory, 'elsewhere');
    const absent = join(directory, 'absent');
    const job = jobOf(attemptOf(unique('folder')));
    const outcome = { outcome: 'started', reason: null, sessionId: 'ses-1', at: OLD_AT } as const;
    const stored = `${JSON.stringify({ ...job, at: OLD_AT })}\n`;
    mkdirSync(target);
    writeFileSync(join(target, `${job.jobId}.json`), stored);
    const cases: readonly (readonly [string, () => void])[] = [
      ['a link to a folder', () => symlinkSync(target, folder)],
      ['a dangling link', () => symlinkSync(absent, folder)],
      ['a regular file', () => writeFileSync(folder, 'a file')],
    ];
    for (const [name, prepare] of cases) {
      prepare();
      // One job that the link target already holds, and one that it does not.
      await expect(ledger.recordIntent(job, OLD_AT), name).resolves.toBe('failed');
      await expect(ledger.recordIntent({ ...job, jobId: 'other.p0' }, OLD_AT), name).resolves.toBe('failed');
      await expect(ledger.readIntent(job.jobId), name).resolves.toBeNull();
      await expect(ledger.recordOutcome(job.jobId, outcome), name).resolves.toBe(false);
      expect(readdirSync(target), name).toEqual([`${job.jobId}.json`]);
      expect(existsSync(absent), name).toBe(false);
      rmSync(folder);
    }

    await expect(ledger.recordIntent(job, OLD_AT)).resolves.toBe('recorded');
    await expect(ledger.recordIntent(job, OLD_AT)).resolves.toBe('exists');
    await expect(ledger.recordOutcome(job.jobId, outcome)).resolves.toBe(true);
    await expect(ledger.readIntent(job.jobId)).resolves.toEqual({ ...job, at: OLD_AT });
  });

  it('rejects non-integer and negative timeoutSeconds at write with failed instead of writing an unreadable intent', async () => {
    const job = jobOf(attemptOf(unique('timeout')));
    const invalid = [-1, 0.5, 600.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    for (const timeoutSeconds of invalid) {
      await expect(ledger.recordIntent({ ...job, timeoutSeconds }, OLD_AT), String(timeoutSeconds)).resolves.toBe('failed');
    }
    // The other fields are held to the same rule as on reading.
    await expect(ledger.recordIntent({ ...job, epoch: 0 }, OLD_AT)).resolves.toBe('failed');
    expect(existsSync(join(directory, 'pull-starts'))).toBe(false);

    await expect(ledger.recordIntent({ ...job, timeoutSeconds: 0 }, OLD_AT)).resolves.toBe('recorded');
    await expect(ledger.readIntent(job.jobId)).resolves.toEqual({ ...job, timeoutSeconds: 0, at: OLD_AT });
  });
});
