import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaneDispatchLaunchOutcome, LaneDispatchLaunchRequest } from './handlers/lane-dispatch.js';
import {
  createStartResultOutbox,
  decodeStartResultText,
  recordingLauncher,
  type StartResultEntry,
  type StartResultInput,
} from './start-result-outbox.js';

const DAY = 24 * 60 * 60 * 1000;
const STARTED = { outcome: 'started', sessionId: 'ses_abc123', reason: null } as const;
const REFUSED = { outcome: 'refused', sessionId: null, reason: 'lane-start-refused' } as const;

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'start-result-outbox-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const outboxDir = (): string => path.join(dir, 'outbox');
const entryName = (jobId: string): string => createHash('sha256').update(jobId).digest('hex');
const entryPath = (jobId: string): string => path.join(outboxDir(), entryName(jobId));
const conflictPath = (jobId: string): string => `${entryPath(jobId)}.conflict`;

const input = (jobId: string, over: Partial<StartResultInput> = {}): StartResultInput => ({
  jobId,
  leaseId: `${jobId}.l1`,
  epoch: 1,
  result: STARTED,
  ...over,
});

const entryOf = (jobId: string, at: number, over: Partial<StartResultEntry> = {}): StartResultEntry => ({
  v: 1,
  jobId,
  leaseId: `${jobId}.l1`,
  epoch: 1,
  at,
  result: STARTED,
  ...over,
});

const request = (over: Partial<LaneDispatchLaunchRequest> = {}): LaneDispatchLaunchRequest => ({
  repository: 'org/repo',
  worktree: '/work/repo',
  requestedWorktree: '/work/repo',
  briefRef: '.lane/brief.md',
  attemptId: 'attempt-1',
  jobId: 'attempt-1.p1',
  leaseId: 'lease-1',
  epoch: 2,
  seat: { model: 'provider/model-1' },
  timeoutSeconds: 600,
  baseCommit: 'a'.repeat(40),
  ...over,
});

async function writeRaw(name: string, contents: string, mode = 0o600): Promise<string> {
  await mkdir(outboxDir(), { recursive: true, mode: 0o700 });
  const filePath = path.join(outboxDir(), name);
  await writeFile(filePath, contents);
  await chmod(filePath, mode);
  return filePath;
}

/** Fills the outbox with stored answers, without writing them one answer at a time. */
async function fillOutbox(count: number): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    const jobId = `job-fill-${String(i).padStart(3, '0')}`;
    await writeRaw(entryName(jobId), JSON.stringify(entryOf(jobId, 5000)));
  }
}

describe('start result outbox', () => {
  it('returns the answer of the start when the entry cannot be written', async () => {
    const blocked = path.join(dir, 'blocked');
    await writeFile(blocked, 'not a directory');
    const outbox = createStartResultOutbox({ directory: blocked, now: () => 1000 });
    const realPut = outbox.put.bind(outbox);
    const putAttempts = vi.fn((value: StartResultInput) => realPut(value));
    const answer: LaneDispatchLaunchOutcome = { outcome: 'started', sessionId: 'ses_kept', reason: null };
    const inner = { launch: vi.fn(async () => answer) };
    const onDropped = vi.fn();
    const wrapped = recordingLauncher(inner, { ...outbox, put: putAttempts }, onDropped);
    await expect(wrapped.launch(request())).resolves.toEqual(answer);
    expect(inner.launch).toHaveBeenCalledTimes(1);
    expect(putAttempts).toHaveBeenCalledTimes(1);
    await expect(outbox.put(input('attempt-1.p1'))).resolves.toEqual({ state: 'failed', dropped: 1 });
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith();
  });

  it('does not list a link, an oversized file or a file others can read', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-good'));
    const validText = JSON.stringify(entryOf('job-target', 5000));
    const target = await writeRaw('plain-target.json', validText);
    await symlink(target, entryPath('job-link'));
    const oversized = `${JSON.stringify(entryOf('job-big', 5000))}${' '.repeat(33 * 1024)}`;
    const bigPath = await writeRaw(entryName('job-big'), oversized);
    const openPath = await writeRaw(entryName('job-open'), JSON.stringify(entryOf('job-open', 5000)), 0o644);
    await expect(outbox.list()).resolves.toEqual([entryOf('job-good', 5000)]);
    await expect(lstat(bigPath)).resolves.toBeDefined();
    await expect(lstat(openPath)).resolves.toBeDefined();
  });

  it('keeps the first result of a job', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await expect(outbox.put(input('job-1', { result: STARTED }))).resolves.toEqual({ state: 'stored', dropped: 0 });
    await expect(outbox.put(input('job-1', { result: REFUSED }))).resolves.toEqual({ state: 'exists', dropped: 0 });
    await expect(outbox.list()).resolves.toEqual([entryOf('job-1', 5000)]);
  });

  it('writes exactly the six fields of an entry', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 123456 });
    await expect(outbox.put(input('attempt-1.p1', { epoch: 2, result: STARTED }))).resolves.toEqual({
      state: 'stored',
      dropped: 0,
    });
    const parsed = JSON.parse(await readFile(entryPath('attempt-1.p1'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['at', 'epoch', 'jobId', 'leaseId', 'result', 'v']);
    expect(parsed).toEqual({
      v: 1,
      jobId: 'attempt-1.p1',
      leaseId: 'attempt-1.p1.l1',
      epoch: 2,
      at: 123456,
      result: { outcome: 'started', sessionId: 'ses_abc123', reason: null },
    });
    expect(Object.keys(parsed['result'] as object).sort()).toEqual(['outcome', 'reason', 'sessionId']);
    expect((await stat(outboxDir())).mode & 0o777).toBe(0o700);
    expect((await stat(entryPath('attempt-1.p1'))).mode & 0o777).toBe(0o600);
  });

  it('reports a result that was not kept when the outbox is full', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await fillOutbox(256);
    await expect(outbox.put(input('job-new'))).resolves.toEqual({ state: 'failed', dropped: 1 });
    await expect(lstat(entryPath('job-new'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a quarantined entry that was removed for a newer one', async () => {
    let clock = 2000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock });
    for (let i = 1; i <= 64; i += 1) {
      clock += 1;
      await outbox.put(input(`job-${String(i).padStart(3, '0')}`));
      await expect(outbox.quarantine(`job-${String(i).padStart(3, '0')}`)).resolves.toEqual({
        ok: true,
        dropped: 0,
      });
    }
    clock += 1;
    await outbox.put(input('job-new'));
    await expect(outbox.quarantine('job-new')).resolves.toEqual({ ok: true, dropped: 1 });
    await expect(lstat(conflictPath('job-001'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(conflictPath('job-new'))).resolves.toBeDefined();
  }, 30000);

  it('writes the entry before the answer is returned', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    let putFinished = false;
    const realPut = outbox.put.bind(outbox);
    const observed = {
      ...outbox,
      put: async (value: StartResultInput) => {
        const answer = await realPut(value);
        putFinished = true;
        return answer;
      },
    };
    const inner = { launch: async () => STARTED };
    const wrapped = recordingLauncher(inner, observed);
    await expect(wrapped.launch(request({ jobId: 'attempt-1.p7' }))).resolves.toEqual(STARTED);
    expect(putFinished).toBe(true);
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p7']);
  });

  it('keeps the session id of a start whose lease was lost', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    const answer = { outcome: 'started', sessionId: 'ses_lost_lease', reason: null } as const;
    const wrapped = recordingLauncher({ launch: async () => answer }, outbox);
    await expect(wrapped.launch(request({ jobId: 'attempt-1.p2' }))).resolves.toEqual(answer);
    const listed = await outbox.list();
    expect(listed).toEqual([
      entryOf('attempt-1.p2', 5000, {
        leaseId: 'lease-1',
        epoch: 2,
        result: { outcome: 'started', sessionId: 'ses_lost_lease', reason: null },
      }),
    ]);
  });

  it('keeps an unconfirmed result until the reader confirms it', async () => {
    let clock = 1000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock });
    await outbox.put(input('job-late'));
    clock += 2 * DAY;
    const listed = await outbox.list();
    expect(listed.map((entry) => entry.jobId)).toEqual(['job-late']);
    expect(listed[0]?.result.sessionId).toBe('ses_abc123');
    await expect(lstat(entryPath('job-late'))).resolves.toBeDefined();
    await expect(outbox.remove('job-late')).resolves.toBe(true);
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(lstat(entryPath('job-late'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('calls the notification once when the outbox refuses a result', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await fillOutbox(256);
    const onDropped = vi.fn();
    const inner = { launch: vi.fn(async () => STARTED) };
    const wrapped = recordingLauncher(inner, outbox, onDropped);
    await expect(wrapped.launch(request())).resolves.toEqual(STARTED);
    expect(inner.launch).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith();
    await expect(lstat(entryPath('attempt-1.p1'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stores nothing for a shadow job', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    const putSpy = vi.fn(outbox.put);
    const answer = { outcome: 'refused', sessionId: null, reason: 'shadow-mode-not-launched' } as const;
    const inner = { launch: vi.fn(async () => answer) };
    const wrapped = recordingLauncher(inner, { ...outbox, put: putSpy });
    const shadow = request({ jobId: 'attempt-1.s1' });
    await expect(wrapped.launch(shadow)).resolves.toEqual(answer);
    expect(inner.launch).toHaveBeenCalledTimes(1);
    expect(putSpy).not.toHaveBeenCalled();
    await expect(outbox.list()).resolves.toEqual([]);
  });

  it('lists entries oldest first and keeps an entry older than a day', async () => {
    let clock = 10 * DAY;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock });
    clock = 10 * DAY - 5000;
    await outbox.put(input('job-a'));
    clock = 10 * DAY - 1000;
    await outbox.put(input('job-b'));
    clock = 10 * DAY - 3000;
    await outbox.put(input('job-c'));
    clock = 10 * DAY - DAY;
    await outbox.put(input('job-boundary'));
    clock = 10 * DAY - DAY - 1;
    await outbox.put(input('job-old'));
    clock = 10 * DAY;
    const listed = await outbox.list();
    expect(listed.map((entry) => entry.jobId)).toEqual(['job-old', 'job-boundary', 'job-a', 'job-c', 'job-b']);
    await expect(lstat(entryPath('job-old'))).resolves.toBeDefined();
    await expect(lstat(entryPath('job-boundary'))).resolves.toBeDefined();
  });

  it('waits for a start in progress and for nothing else', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    let resolveInner!: (value: LaneDispatchLaunchOutcome) => void;
    const inner = {
      launch: vi.fn(
        () =>
          new Promise<LaneDispatchLaunchOutcome>((resolve) => {
            resolveInner = resolve;
          }),
      ),
    };
    const wrapped = recordingLauncher(inner, outbox);
    let immediate = false;
    await wrapped.settled().then(() => {
      immediate = true;
    });
    expect(immediate).toBe(true);
    const launch = wrapped.launch(request());
    let settledDone = false;
    const waiting = wrapped.settled().then(() => {
      settledDone = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settledDone).toBe(false);
    resolveInner(STARTED);
    await launch;
    await waiting;
    expect(settledDone).toBe(true);
  });

  it('keeps every result and refuses a new one when the outbox is full', async () => {
    let clock = 1000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock });
    for (let i = 1; i <= 300; i += 1) {
      clock += 1;
      const answer = await outbox.put(input(`job-${String(i).padStart(3, '0')}`));
      if (i <= 256) {
        expect(answer).toEqual({ state: 'stored', dropped: 0 });
      } else {
        expect(answer).toEqual({ state: 'failed', dropped: 1 });
      }
    }
    const listed = await outbox.list();
    expect(listed).toHaveLength(256);
    expect(listed[0]?.jobId).toBe('job-001');
    expect(listed.at(-1)?.jobId).toBe('job-256');
    await expect(lstat(entryPath('job-001'))).resolves.toBeDefined();
    await expect(lstat(entryPath('job-300'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30000);

  it('keeps a quarantined entry on disk, does not list it and keeps at most 64', async () => {
    let clock = 1000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock });
    await outbox.put(input('job-old'));
    await expect(outbox.quarantine('job-old')).resolves.toEqual({ ok: true, dropped: 0 });
    await expect(lstat(entryPath('job-old'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(conflictPath('job-old'))).resolves.toBeDefined();
    clock += DAY + 1000;
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(lstat(conflictPath('job-old'))).resolves.toBeDefined();
    for (let i = 1; i <= 69; i += 1) {
      clock += 1;
      const jobId = `job-q-${String(i).padStart(3, '0')}`;
      await outbox.put(input(jobId));
      await outbox.quarantine(jobId);
    }
    await expect(outbox.list()).resolves.toEqual([]);
    const conflicts = (await readdir(outboxDir())).filter((name) => name.endsWith('.conflict'));
    expect(conflicts).toHaveLength(64);
    await expect(lstat(conflictPath('job-old'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(conflictPath('job-q-069'))).resolves.toBeDefined();
  }, 30000);

  it('removes a confirmed entry and answers whether it removed one', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-remove'));
    await expect(outbox.remove('job-remove')).resolves.toBe(true);
    await expect(outbox.remove('job-remove')).resolves.toBe(false);
    await expect(outbox.list()).resolves.toEqual([]);
  });
});

describe('start result outbox hostile input', () => {
  it('returns typed refusals for text that does not parse, a missing field, null and a wrong type', () => {
    const entry = entryOf('attempt-1.p1', 1000);
    expect(decodeStartResultText(JSON.stringify(entry))).toEqual({ ok: true, value: entry });
    expect(decodeStartResultText('not json')).toEqual({ ok: false, reason: 'malformed' });
    const missing = { v: entry.v, jobId: entry.jobId, epoch: entry.epoch, at: entry.at, result: entry.result };
    expect(decodeStartResultText(JSON.stringify(missing))).toEqual({ ok: false, reason: 'missing-key' });
    expect(decodeStartResultText('null')).toEqual({ ok: false, reason: 'not-an-object' });
    expect(decodeStartResultText(JSON.stringify({ ...entry, epoch: '1' }))).toEqual({
      ok: false,
      reason: 'wrong-type',
    });
    expect(decodeStartResultText(JSON.stringify({ ...entry, result: null }))).toEqual({
      ok: false,
      reason: 'invalid-field',
    });
  });

  it('refuses an unknown key with an unknown-key result and does not list the file', async () => {
    const entry = { ...entryOf('job-extra', 5000), extra: true };
    expect(decodeStartResultText(JSON.stringify(entry))).toEqual({ ok: false, reason: 'unknown-key' });
    const filePath = await writeRaw(entryName('job-extra'), JSON.stringify(entry));
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(lstat(filePath)).resolves.toBeDefined();
  });

  it('refuses reserved keys as keys with an unknown-key result', () => {
    const entry = entryOf('attempt-1.p1', 1000);
    const base = JSON.stringify(entry).slice(0, -1);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(decodeStartResultText(`${base},"${key}":{}}`), key).toEqual({ ok: false, reason: 'unknown-key' });
    }
  });

  it('refuses a reserved name as job id or lease id with a typed result', () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const asJob = { ...entryOf('attempt-1.p1', 1000), jobId: name };
      const asLease = { ...entryOf('attempt-1.p1', 1000), leaseId: name };
      expect(decodeStartResultText(JSON.stringify(asJob)), `job ${name}`).toEqual({
        ok: false,
        reason: 'invalid-field',
      });
      expect(decodeStartResultText(JSON.stringify(asLease)), `lease ${name}`).toEqual({
        ok: false,
        reason: 'invalid-field',
      });
    }
  });

  it('refuses an array or array-like object as the entry or result with a typed result', () => {
    const entry = entryOf('attempt-1.p1', 1000);
    expect(decodeStartResultText('[]')).toEqual({ ok: false, reason: 'not-an-object' });
    expect(decodeStartResultText(JSON.stringify({ 0: 'v', length: 1 }))).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
    expect(decodeStartResultText(JSON.stringify({ ...entry, result: [] }))).toEqual({
      ok: false,
      reason: 'invalid-field',
    });
    expect(
      decodeStartResultText(
        JSON.stringify({ ...entry, result: { 0: 'started', length: 1 } }),
      ),
    ).toEqual({ ok: false, reason: 'invalid-field' });
  });

  it('accepts an entry of 32 KiB and refuses one byte more with a typed result', async () => {
    const exact = entryOf('job-exact', 5000);
    const baseText = JSON.stringify(exact);
    const padded = `${baseText}${' '.repeat(32 * 1024 - baseText.length)}`;
    expect(Buffer.byteLength(padded, 'utf8')).toBe(32 * 1024);
    expect(decodeStartResultText(padded)).toEqual({ ok: true, value: exact });
    expect(decodeStartResultText(`${padded} `)).toEqual({ ok: false, reason: 'too-large' });
    await mkdir(outboxDir(), { recursive: true, mode: 0o700 });
    await writeRaw(entryName('job-exact'), padded);
    await writeRaw(entryName('job-over'), `${padded} `);
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    const listed = await outbox.list();
    expect(listed.map((item) => item.jobId)).toEqual(['job-exact']);
  });

  it('does not list a valid entry stored under another hash name', async () => {
    const entry = entryOf('job-actual', 5000);
    const wrongPath = await writeRaw(entryName('job-other'), JSON.stringify(entry));
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(lstat(wrongPath)).resolves.toBeDefined();
    await outbox.put(input('job-actual'));
    const listed = await outbox.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.jobId).toBe('job-actual');
  });

  it('leaves an invalid young file in place and does not list it', async () => {
    const filePath = await writeRaw(entryName('job-broken'), JSON.stringify({ ...entryOf('job-broken', 5000), v: 2 }));
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(lstat(filePath)).resolves.toBeDefined();
  });
});
