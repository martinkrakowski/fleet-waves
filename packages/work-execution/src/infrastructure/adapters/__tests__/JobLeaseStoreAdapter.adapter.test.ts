import { existsSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_TTL_MS } from '@fleet/hostd-protocol';

import type { ExecutionJournalPort } from '../../../application/ports/out/ExecutionJournalPort.out-port.js';
import type { ActionJournalEntryRecord } from '../../../domain/execution-records.js';
import type {
  JobLeaseMutationResult,
  JobLeaseRecord,
} from '../../../application/ports/out/JobLeaseStorePort.out-port.js';
import { ActionJournalEntry } from '../../../domain/entities/ActionJournalEntry.js';
import { withFileLock } from '../file-store.js';

const failAfterWrite = vi.hoisted(() => ({ armed: false, failBefore: false, afterWrite: undefined as (() => void) | undefined }));
vi.mock('../file-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../file-store.js')>();
  return {
    ...original,
    writeJsonAtomically: async (filePath: string, data: unknown) => {
      if (failAfterWrite.failBefore) {
        failAfterWrite.failBefore = false;
        throw new Error('rename failed');
      }
      await original.writeJsonAtomically(filePath, data);
      if (failAfterWrite.armed) {
        failAfterWrite.armed = false;
        failAfterWrite.afterWrite?.();
        failAfterWrite.afterWrite = undefined;
        throw new Error('directory sync failed after rename');
      }
    },
  };
});
import { JobLeaseStoreAdapter } from '../JobLeaseStoreAdapter.adapter.js';

const TTL = 60_000;
const RUNNER = 'runner-1';
const SUBJECT = { attemptId: 'attempt-1', workOrderId: 'wo-1', baseCommit: 'base-commit' };

class FakeJournal {
  readonly entries: ActionJournalEntryRecord[] = [];
  onAppend?: (entry: ActionJournalEntryRecord) => void | Promise<void>;

  async appendJournalEntry(entry: ActionJournalEntryRecord): Promise<void> {
    if (this.onAppend !== undefined) await this.onAppend(entry);
    this.entries.push({ ...entry });
  }
}

function makeAdapter(
  stateDir: string,
  journal: FakeJournal,
  options: { nowMs?: () => number; lockTimeoutMs?: number; maxLeases?: number } = {},
): JobLeaseStoreAdapter {
  return new JobLeaseStoreAdapter({
    stateDir,
    journal: journal as unknown as ExecutionJournalPort,
    ...options,
  });
}

function grantRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { jobId: 'job-1', runnerId: RUNNER, ttlMs: TTL, subject: SUBJECT, ...overrides };
}

function renewRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId: 'job-1',
    leaseId: `l-${'a'.repeat(32)}`,
    epoch: 1,
    runnerId: RUNNER,
    ttlMs: TTL,
    ...overrides,
  };
}

function releaseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId: 'job-1',
    leaseId: `l-${'a'.repeat(32)}`,
    epoch: 1,
    runnerId: RUNNER,
    result: 'succeeded',
    ...overrides,
  };
}

function storedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId: 'job-1',
    leaseId: `l-${'a'.repeat(32)}`,
    epoch: 1,
    runnerId: RUNNER,
    grantedAtMs: 1000,
    expiresAtMs: 2000,
    renewals: 0,
    state: 'held',
    result: null,
    subject: SUBJECT,
    ...overrides,
  };
}

function grantOf(result: JobLeaseMutationResult): JobLeaseRecord {
  if (result.outcome !== 'granted' && result.outcome !== 'renewed' && result.outcome !== 'released') {
    throw new Error(`expected a lease, got ${result.outcome}`);
  }
  return result.lease;
}

describe('JobLeaseStoreAdapter', () => {
  let tempDir: string;
  let tablePath: string;
  let journal: FakeJournal;
  let now: number;
  let adapter: JobLeaseStoreAdapter;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-job-lease-test-'));
    tablePath = path.join(tempDir, 'job-leases.json');
    journal = new FakeJournal();
    now = 1_000_000;
    adapter = makeAdapter(tempDir, journal, { nowMs: () => now });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('grants epoch 1 then renews the same lease and extends expiry', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    expect(granted.epoch).toBe(1);
    expect(granted.grantedAtMs).toBe(1_000_000);
    expect(granted.expiresAtMs).toBe(1_060_000);
    expect(granted.renewals).toBe(0);
    expect(granted.state).toBe('held');
    expect(granted.result).toBeNull();
    expect(granted.leaseId).toMatch(/^l-[0-9a-f]{32}$/);

    now = 1_002_000;
    const renewed = grantOf(
      await adapter.renew(
        renewRequest({ leaseId: granted.leaseId, epoch: 1, ttlMs: 60_000 }),
      ),
    );
    expect(renewed.epoch).toBe(1);
    expect(renewed.expiresAtMs).toBe(1_062_000);
    expect(renewed.renewals).toBe(1);

    const stored = JSON.parse(await fs.readFile(tablePath, 'utf8'));
    expect(stored).toEqual({
      schemaVersion: 1,
      leases: [
        {
          jobId: 'job-1',
          leaseId: granted.leaseId,
          epoch: 1,
          runnerId: RUNNER,
          grantedAtMs: 1_000_000,
          expiresAtMs: 1_062_000,
          renewals: 1,
          state: 'held',
          result: null,
          subject: SUBJECT,
        },
      ],
    });
  });

  it('a held lease cannot be granted again until it expires', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    const refusedAgain = await adapter.grant(grantRequest({ runnerId: 'runner-2' }));
    expect(refusedAgain).toEqual({ outcome: 'refused', reason: 'held-by-another' });

    now = granted.expiresAtMs;
    const regrant = await adapter.grant(grantRequest());
    expect(regrant.outcome).toBe('granted');
    expect(regrant.outcome === 'granted' && regrant.lease.epoch).toBe(2);
  });

  it('re-grants after expiry with a strictly higher epoch', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    now = granted.expiresAtMs + 1;
    const regranted = grantOf(await adapter.grant(grantRequest()));
    expect(regranted.epoch).toBe(2);
    expect(regranted.leaseId).not.toBe(granted.leaseId);
    expect(regranted.leaseId).toMatch(/^l-[0-9a-f]{32}$/);

    const stored = JSON.parse(await fs.readFile(tablePath, 'utf8'));
    expect(stored.leases).toHaveLength(1);
    expect(stored.leases[0].epoch).toBe(2);
  });

  it('refuses a stale epoch on renew and release after a re-grant', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    now = granted.expiresAtMs + 1;
    const regranted = grantOf(await adapter.grant(grantRequest()));
    expect(regranted.epoch).toBe(2);

    const before = await fs.readFile(tablePath);
    const staleRenew = await adapter.renew(
      renewRequest({ leaseId: regranted.leaseId, epoch: 1 }),
    );
    expect(staleRenew).toEqual({ outcome: 'refused', reason: 'stale-epoch' });
    const staleRelease = await adapter.release(
      releaseRequest({ leaseId: regranted.leaseId, epoch: 1 }),
    );
    expect(staleRelease).toEqual({ outcome: 'refused', reason: 'stale-epoch' });
    expect(await fs.readFile(tablePath)).toEqual(before);
  });

  it('refuses a higher epoch than the stored one', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    const refused = await adapter.renew(
      renewRequest({ leaseId: granted.leaseId, epoch: 2 }),
    );
    expect(refused).toEqual({ outcome: 'refused', reason: 'stale-epoch' });
  });

  it('refuses a replayed release as already-released', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    const first = await adapter.release(
      releaseRequest({ leaseId: granted.leaseId, epoch: 1, result: 'succeeded' }),
    );
    expect(first.outcome).toBe('released');
    const replay = await adapter.release(
      releaseRequest({ leaseId: granted.leaseId, epoch: 1, result: 'succeeded' }),
    );
    expect(replay).toEqual({ outcome: 'refused', reason: 'already-released' });
    const releaseResults = journal.entries.filter(
      (entry) => entry.id.includes(':release:') && entry.id.endsWith(':result'),
    );
    expect(releaseResults).toHaveLength(1);
  });

  it('refuses a renew from a different runner and a wrong lease id', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    const wrongHolder = await adapter.renew(
      renewRequest({ leaseId: granted.leaseId, epoch: 1, runnerId: 'runner-2' }),
    );
    expect(wrongHolder).toEqual({ outcome: 'refused', reason: 'wrong-holder' });
    const wrongLeaseId = await adapter.renew(
      renewRequest({ leaseId: `l-${'b'.repeat(32)}`, epoch: 1 }),
    );
    expect(wrongLeaseId).toEqual({ outcome: 'refused', reason: 'wrong-lease-id' });
  });

  it('refuses renew after expiry with lease-expired and never extends it', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    now = granted.expiresAtMs + 1;
    const refused = await adapter.renew(
      renewRequest({ leaseId: granted.leaseId, epoch: 1 }),
    );
    expect(refused).toEqual({ outcome: 'refused', reason: 'lease-expired' });
    const read = await adapter.read('job-1');
    expect(read.outcome).toBe('found');
    expect(read.outcome === 'found' && read.lease.expiresAtMs).toBe(granted.expiresAtMs);
  });

  it('writes the intent entry before the lease is visible and the result entry after', async () => {
    const intentSeen: (Record<string, unknown> | null)[] = [];
    const resultSeen: (Record<string, unknown> | null)[] = [];
    journal.onAppend = (entry) => {
      const stored = existsSync(tablePath)
        ? (JSON.parse(readFileSync(tablePath, 'utf8')) as Record<string, unknown>)
        : null;
      if (entry.status === 'intent-recorded') intentSeen.push(stored);
      if (entry.status === 'completed') resultSeen.push(stored);
    };
    const granted = grantOf(await adapter.grant(grantRequest()));
    expect(intentSeen).toHaveLength(1);
    expect(intentSeen[0]).toBeNull();
    expect(resultSeen).toHaveLength(1);
    expect(resultSeen[0]).toEqual({
      schemaVersion: 1,
      leases: [{ ...granted, subject: SUBJECT }],
    });
    expect(journal.entries.map((entry) => entry.status)).toEqual([
      'intent-recorded',
      'completed',
    ]);
    for (const entry of journal.entries) {
      expect(entry.id.startsWith('job-lease:job-1:1:grant:')).toBe(true);
    }
  });

  it('a failed intent append writes nothing and returns journal-unavailable', async () => {
    journal.onAppend = () => {
      throw new Error('journal down');
    };
    const result = await adapter.grant(grantRequest());
    expect(result).toEqual({ outcome: 'refused', reason: 'journal-unavailable' });
    expect(existsSync(tablePath)).toBe(false);
  });

  it('a failed result append returns unknown result-unjournaled, never granted', async () => {
    journal.onAppend = (entry) => {
      if (entry.status === 'completed') throw new Error('journal down');
    };
    const result = await adapter.grant(grantRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'result-unjournaled' });
    expect(journal.entries).toHaveLength(1);
    expect(journal.entries[0].status).toBe('intent-recorded');
  });

  it('refuses a clock or expiry beyond the Date range and writes nothing', async () => {
    await adapter.grant(grantRequest());
    const entries = journal.entries.length;
    const huge = makeAdapter(tempDir, journal, { nowMs: () => Number.MAX_SAFE_INTEGER });
    expect(await huge.grant(grantRequest({ jobId: 'job-2' }))).toEqual({
      outcome: 'refused',
      reason: 'clock-invalid',
    });
    const aboveDate = makeAdapter(tempDir, journal, { nowMs: () => 8.64e15 + 1 });
    expect(await aboveDate.grant(grantRequest({ jobId: 'job-2' }))).toEqual({
      outcome: 'refused',
      reason: 'clock-invalid',
    });
    // The clock is a valid Date value but now + ttl is not.
    const edge = makeAdapter(tempDir, journal, { nowMs: () => 8.64e15 });
    expect(await edge.grant(grantRequest({ jobId: 'job-2' }))).toEqual({
      outcome: 'refused',
      reason: 'clock-invalid',
    });
    const renewLeaseId = `l-${'a'.repeat(32)}`;
    const nearMax = JSON.stringify(
      { schemaVersion: 1, leases: [storedRow({ expiresAtMs: 8.64e15, leaseId: renewLeaseId })] },
      null,
      2,
    );
    await fs.writeFile(tablePath, nearMax, 'utf8');
    const lateRenew = makeAdapter(tempDir, journal, { nowMs: () => 8.64e15 - 1 });
    expect(await lateRenew.renew(renewRequest({ leaseId: renewLeaseId }))).toEqual({
      outcome: 'refused',
      reason: 'clock-invalid',
    });
    expect(readFileSync(tablePath, 'utf8')).toBe(nearMax);
    expect(journal.entries).toHaveLength(entries);
    expect((await adapter.read('job-1')).outcome).toBe('found');
  });

  it('a failed table write returns unknown write-failed', async () => {
    failAfterWrite.failBefore = true; // the write fails before anything lands
    const result = await adapter.grant(grantRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'write-failed' });
    expect(journal.entries).toHaveLength(2);
    expect(journal.entries[0].status).toBe('intent-recorded');
    expect(journal.entries[1].status).toBe('refused');
    expect(journal.entries[1].detail).toBe(
      'job-lease grant result epoch=1 job=job-1 runner=runner-1 failed=write-failed outcome=refused',
    );
    // Nothing became visible.
    expect(await adapter.read('job-1')).toEqual({ outcome: 'absent' });
  });

  it('a write that lands before the error is journaled as landed, matching the visible row', async () => {
    failAfterWrite.armed = true;
    const result = await adapter.grant(grantRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'write-failed' });
    const read = await adapter.read('job-1');
    if (read.outcome !== 'found') throw new Error('expected the row to be visible');
    expect(read.lease.epoch).toBe(1);
    expect(journal.entries.map((entry) => entry.status)).toEqual(['intent-recorded', 'completed']);
    expect(journal.entries[1].detail).toBe('job-lease grant result epoch=1 job=job-1 runner=runner-1');
  });

  it('journals an ambiguous entry the journal validator accepts when the re-read also fails', async () => {
    failAfterWrite.armed = true;
    // The write lands, then the intent-time obstruction is not possible; make the
    // re-read fail by corrupting the table right after the real write.
    failAfterWrite.afterWrite = () => writeFileSync(tablePath, '{not json');
    const result = await adapter.grant(grantRequest());
    expect(result).toEqual({ outcome: 'unknown', reason: 'write-failed' });
    expect(journal.entries.map((entry) => entry.status)).toEqual(['intent-recorded', 'ambiguous']);
    for (const entry of journal.entries) {
      expect(() => ActionJournalEntry.fromRecord(entry)).not.toThrow();
    }
    expect(journal.entries[1].detail).toBe(
      'job-lease grant result epoch=1 job=job-1 runner=runner-1 failed=write-failed outcome=ambiguous',
    );
  });

  it('renew or release of a job with no lease returns not-granted', async () => {
    expect(await adapter.renew(renewRequest())).toEqual({
      outcome: 'refused',
      reason: 'not-granted',
    });
    expect(await adapter.release(releaseRequest())).toEqual({
      outcome: 'refused',
      reason: 'not-granted',
    });
  });

  it('a new adapter instance on the same state dir sees the same leases and epochs', async () => {
    const granted = grantOf(await adapter.grant(grantRequest()));
    now = granted.expiresAtMs + 1;
    const regranted = grantOf(await adapter.grant(grantRequest()));
    expect(regranted.epoch).toBe(2);

    const restarted = makeAdapter(tempDir, new FakeJournal(), { nowMs: () => now });
    const read = await restarted.read('job-1');
    expect(read.outcome).toBe('found');
    expect(read.outcome === 'found' && read.lease.epoch).toBe(2);
    expect(read.outcome === 'found' && read.lease.leaseId).toBe(regranted.leaseId);

    const renewed = await restarted.renew(
      renewRequest({ leaseId: regranted.leaseId, epoch: 2 }),
    );
    expect(renewed.outcome).toBe('renewed');
    expect(renewed.outcome === 'renewed' && renewed.lease.renewals).toBe(1);
  });

  it('refuses a malformed store file and never treats it as empty', async () => {
    const validRow = storedRow();
    const cases: [string, string][] = [
      ['invalid JSON', '{not json'],
      ['the JSON literal null', 'null'],
      ['leases an object instead of an array', JSON.stringify({ schemaVersion: 1, leases: {} })],
      ['a row missing a key', JSON.stringify({ schemaVersion: 1, leases: [omit(validRow, 'renewals')] })],
      ['a row with an extra key', JSON.stringify({ schemaVersion: 1, leases: [{ ...validRow, extra: 1 }] })],
      [
        'a duplicate jobId',
        JSON.stringify({
          schemaVersion: 1,
          leases: [validRow, storedRow({ epoch: 2, leaseId: `l-${'b'.repeat(32)}` })],
        }),
      ],
      ['epoch 0', JSON.stringify({ schemaVersion: 1, leases: [storedRow({ epoch: 0 })] })],
      ['a string epoch', JSON.stringify({ schemaVersion: 1, leases: [storedRow({ epoch: '1' })] })],
      [
        'a __proto__ key',
        `{"schemaVersion":1,"leases":[${JSON.stringify(validRow).slice(0, -1)},"__proto__":{"injected":true}}]}`,
      ],
      ['an empty file', ''],
    ];
    for (const [name, bytes] of cases) {
      if (name === 'a __proto__ key') expect(() => JSON.parse(bytes)).not.toThrow();
      journal.entries.length = 0;
      await fs.writeFile(tablePath, bytes, 'utf8');
      const grant = await adapter.grant(grantRequest());
      expect(grant, name).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
      const read = await adapter.read('job-1');
      expect(read, name).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
      expect(await fs.readFile(tablePath, 'utf8'), name).toBe(bytes);
      expect(journal.entries, name).toHaveLength(0);
    }
  });

  it('refuses an unknown schema version', async () => {
    const bytes = JSON.stringify({ schemaVersion: 2, leases: [] });
    await fs.writeFile(tablePath, bytes, 'utf8');
    expect(await adapter.grant(grantRequest())).toEqual({
      outcome: 'refused',
      reason: 'store-unknown-version',
    });
    expect(await adapter.read('job-1')).toEqual({
      outcome: 'refused',
      reason: 'store-unknown-version',
    });
    expect(await fs.readFile(tablePath, 'utf8')).toBe(bytes);
  });

  it('rejects hostile requests as invalid-request', async () => {
    const hostile: [string, unknown][] = [
      ['null', null],
      ['undefined', undefined],
      ['an array', [1, 2, 3]],
      [
        'a throwing getter',
        {
          get jobId() {
            throw new Error('getter ran');
          },
          runnerId: RUNNER,
          ttlMs: TTL,
          subject: SUBJECT,
        },
      ],
      ['a Proxy', new Proxy(grantRequest(), {})],
      [
        'an own __proto__ key',
        JSON.parse(
          '{"jobId":"job-1","runnerId":"runner-1","ttlMs":60000,"subject":{"attemptId":"attempt-1","workOrderId":"wo-1","baseCommit":"base-commit"},"__proto__":{"x":1}}',
        ),
      ],
      ['a numeric jobId', grantRequest({ jobId: 7 })],
      ['a string ttlMs', grantRequest({ ttlMs: '60000' })],
      ['ttlMs 0', grantRequest({ ttlMs: 0 })],
      [`ttlMs MAX_TTL_MS + 1`, grantRequest({ ttlMs: MAX_TTL_MS + 1 })],
      ['an extra unknown key', grantRequest({ extra: 1 })],
      ['an over-long jobId', grantRequest({ jobId: 'a'.repeat(129) })],
    ];
    for (const [name, request] of hostile) {
      const result = await adapter.grant(request);
      expect(result, name).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(journal.entries, name).toHaveLength(0);
      expect(existsSync(tablePath), name).toBe(false);
    }
  });

  it('refuses a new job when the table is full', async () => {
    adapter = makeAdapter(tempDir, journal, { nowMs: () => now, maxLeases: 1 });
    expect((await adapter.grant(grantRequest())).outcome).toBe('granted');
    expect(await adapter.grant(grantRequest({ jobId: 'job-2' }))).toEqual({
      outcome: 'refused',
      reason: 'table-full',
    });
  });

  it('a held table lock yields lock-timeout', async () => {
    let releaseHold!: () => void;
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    const hold = withFileLock(
      path.join(tempDir, 'job-leases.json.lock'),
      () => {
        markAcquired();
        return new Promise<void>((resolve) => {
          releaseHold = resolve;
        });
      },
    );
    await acquired;
    try {
      const result = await makeAdapter(tempDir, journal, {
        nowMs: () => now,
        lockTimeoutMs: 50,
      }).grant(grantRequest());
      expect(result).toEqual({ outcome: 'refused', reason: 'lock-timeout' });
    } finally {
      releaseHold();
      await hold;
    }
  });

  it('an invalid clock yields clock-invalid', async () => {
    for (const value of [Number.NaN, -1]) {
      const clockAdapter = makeAdapter(tempDir, journal, { nowMs: () => value });
      expect(await clockAdapter.grant(grantRequest())).toEqual({
        outcome: 'refused',
        reason: 'clock-invalid',
      });
    }
    const throwingAdapter = makeAdapter(tempDir, journal, {
      nowMs: () => {
        throw new Error('clock broke');
      },
    });
    expect(await throwingAdapter.grant(grantRequest())).toEqual({
      outcome: 'refused',
      reason: 'clock-invalid',
    });
    expect(journal.entries).toHaveLength(0);
    expect(existsSync(tablePath)).toBe(false);
  });

  it('the constructor refuses a blank state dir and a journal without appendJournalEntry', () => {
    expect(
      () =>
        new JobLeaseStoreAdapter({
          stateDir: '',
          journal: new FakeJournal() as unknown as ExecutionJournalPort,
        }),
    ).toThrow(/^JobLeaseStoreAdapter requires/);
    expect(
      () =>
        new JobLeaseStoreAdapter({
          stateDir: '   ',
          journal: new FakeJournal() as unknown as ExecutionJournalPort,
        }),
    ).toThrow(/^JobLeaseStoreAdapter requires/);
    expect(
      () =>
        new JobLeaseStoreAdapter({
          stateDir: tempDir,
          journal: {} as unknown as ExecutionJournalPort,
        }),
    ).toThrow(/^JobLeaseStoreAdapter requires/);
  });

  it('samples the clock after the table lock is held, never returning an expired grant', async () => {
    let releaseHold!: () => void;
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    const hold = withFileLock(path.join(tempDir, 'job-leases.json.lock'), () => {
      markAcquired();
      return new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
    });
    await acquired;
    const shortTtl = 1000;
    const pending = makeAdapter(tempDir, journal, {
      nowMs: () => now,
      lockTimeoutMs: 20_000,
    }).grant(grantRequest({ ttlMs: shortTtl }));
    // The lock is held past the requested TTL before the grant can proceed.
    now += 10 * shortTtl;
    const afterWait = now;
    releaseHold();
    await hold;
    const lease = grantOf(await pending);
    expect(lease.grantedAtMs).toBe(afterWait);
    expect(lease.expiresAtMs).toBe(afterWait + shortTtl);
    expect(lease.expiresAtMs).toBeGreaterThan(now);
  });

  it('falls back to defaults for non-finite numeric options', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const built = makeAdapter(tempDir, journal, { lockTimeoutMs: bad, maxLeases: bad }) as unknown as {
        lockTimeoutMs: number;
        maxLeases: number;
      };
      expect(built.lockTimeoutMs).toBe(10_000);
      expect(built.maxLeases).toBe(10_000);
    }
    const clamped = makeAdapter(tempDir, journal, { lockTimeoutMs: 1e9, maxLeases: 1e9 }) as unknown as {
      lockTimeoutMs: number;
      maxLeases: number;
    };
    expect(clamped.lockTimeoutMs).toBe(120_000);
    expect(clamped.maxLeases).toBe(10_000);
  });

  it('two concurrent grants for one job yield exactly one granted', async () => {
    const other = makeAdapter(tempDir, new FakeJournal(), { nowMs: () => now });
    const [first, second] = await Promise.all([
      adapter.grant(grantRequest({ runnerId: 'runner-1' })),
      other.grant(grantRequest({ runnerId: 'runner-2' })),
    ]);
    const outcomes = [first.outcome, second.outcome].sort();
    expect(outcomes).toEqual(['granted', 'refused']);
    const winner = first.outcome === 'granted' ? first : second;
    const loser = first.outcome === 'granted' ? second : first;
    expect(loser.outcome === 'refused' && loser.reason).toBe('held-by-another');
    const stored = JSON.parse(await fs.readFile(tablePath, 'utf8'));
    expect(stored.leases).toHaveLength(1);
    expect(stored.leases[0].runnerId).toBe(
      winner.outcome === 'granted' ? winner.lease.runnerId : null,
    );
  });
});

function omit(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}
