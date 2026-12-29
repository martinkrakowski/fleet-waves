import { createHash } from 'node:crypto';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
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

/**
 * Two doubles on `node:fs/promises`, both off until a test turns them on, so every other test in this file uses the
 * real module. The first one fails the flush of a directory that is opened for reading; the second one swaps a file
 * for another one when the file is closed for the first time, which is the moment between the reading of an entry
 * and the removal of an expired one. The third one ends the process right after a file was moved aside, which is the
 * moment between the moving of a file and the looking at it again.
 */
const doubles = vi.hoisted(() => ({
  /** The directory whose flush fails, or nothing when no flush fails. */
  failFlushPath: undefined as string | undefined,
  /** How many flushes failed. */
  failedFlushes: 0,
  /** The swaps to run on a close of their file. */
  swaps: [] as Array<{ path: string; done: boolean; run: () => Promise<void>; atClose?: number; closes?: number }>,
  /** The moves after which the process ends. */
  endAfterMove: [] as Array<{ path: string; done: boolean; atMove?: number; moves?: number }>,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const target = String(args[0]);
      if (args[1] === 'r' && target === doubles.failFlushPath) {
        handle.sync = async () => {
          doubles.failedFlushes += 1;
          throw Object.assign(new Error('directory flush blocked by the test double'), { code: 'EIO' });
        };
      }
      const close = handle.close.bind(handle);
      handle.close = async () => {
        for (const swap of doubles.swaps) {
          if (!swap.done && swap.path === target) {
            swap.closes = (swap.closes ?? 0) + 1;
            if (swap.closes === (swap.atClose ?? 1)) {
              swap.done = true;
              await swap.run();
              break;
            }
          }
        }
        await close();
      };
      return handle;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await actual.rename(...args);
      const source = String(args[0]);
      for (const end of doubles.endAfterMove) {
        if (!end.done && end.path === source) {
          end.moves = (end.moves ?? 0) + 1;
          if (end.moves === (end.atMove ?? 1)) {
            end.done = true;
            throw new Error('the process ended after the file was moved');
          }
        }
      }
    },
  };
});

const DAY = 24 * 60 * 60 * 1000;
const STARTED = { outcome: 'started', sessionId: 'ses_abc123', reason: null } as const;
const REFUSED = { outcome: 'refused', sessionId: null, reason: 'lane-start-refused' } as const;

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'start-result-outbox-'));
  doubles.failFlushPath = undefined;
  doubles.failedFlushes = 0;
  doubles.swaps = [];
  doubles.endAfterMove = [];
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

/** The bytes of a stored answer, as the outbox writes them. */
const textOf = (jobId: string, at: number): string => JSON.stringify(entryOf(jobId, at));

/** Puts the same bytes under the name again, but with another inode, so it is not the file that was read. */
const replaceInode = async (filePath: string, bytes: string): Promise<void> => {
  const staged = path.join(dir, `staged-${path.basename(filePath)}`);
  await writeFile(staged, bytes, { mode: 0o600 });
  await chmod(staged, 0o600);
  await rename(staged, filePath);
};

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

/** Fills the outbox with stored answers, written one millisecond apart from 5001 on. */
async function fillOutbox(count: number): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    const jobId = fillId(i);
    await writeRaw(entryName(jobId), JSON.stringify(entryOf(jobId, 5000 + i)));
  }
}

const fillId = (index: number): string => `job-fill-${String(index).padStart(3, '0')}`;
const filesIn = async (): Promise<string[]> => (await readdir(outboxDir())).sort();

describe('start result outbox', () => {
  it('returns the answer of the start when the entry cannot be written', async () => {
    const blocked = path.join(dir, 'blocked');
    await writeFile(blocked, 'not a directory');
    const outbox = createStartResultOutbox({ directory: blocked, now: () => 1000 });
    const realPut = outbox.put.bind(outbox);
    const putAttempts = vi.fn((value: StartResultInput) => realPut(value));
    const answer: LaneDispatchLaunchOutcome = { outcome: 'started', sessionId: 'ses_kept', reason: null };
    const inner = { launch: vi.fn(async () => answer) };
    const wrapped = recordingLauncher(inner, { ...outbox, put: putAttempts }, vi.fn());
    await expect(wrapped.launch(request())).resolves.toEqual(answer);
    expect(inner.launch).toHaveBeenCalledTimes(1);
    expect(putAttempts).toHaveBeenCalledTimes(1);
    await expect(outbox.put(input('attempt-1.p1'))).resolves.toEqual({ state: 'failed', dropped: 0 });
  });

  it('does not list a link, an oversized file or a file others can read', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-good'));
    const validText = JSON.stringify(entryOf('job-link', 5000));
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

  it('returns stored when the entry is linked and only the directory flush fails', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000, maxEntries: 1 });
    await expect(outbox.put(input('job-keep'))).resolves.toEqual({ state: 'stored', dropped: 0 });
    doubles.failFlushPath = outboxDir();
    try {
      await expect(outbox.put(input('job-new'))).resolves.toEqual({ state: 'stored', dropped: 1 });
    } finally {
      doubles.failFlushPath = undefined;
    }
    expect(doubles.failedFlushes).toBeGreaterThan(0);
    await expect(lstat(entryPath('job-keep'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(entryPath('job-new'), 'utf8'))).toEqual({
      v: 1,
      jobId: 'job-new',
      leaseId: 'job-new.l1',
      epoch: 1,
      at: 5000,
      result: { outcome: 'started', sessionId: 'ses_abc123', reason: null },
    });
    await expect(outbox.put(input('job-new', { result: REFUSED }))).resolves.toEqual({ state: 'exists', dropped: 0 });
    await expect(outbox.list()).resolves.toEqual([entryOf('job-new', 5000)]);
  });

  it('returns failed when the parent directory flush fails before the entry is linked', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    doubles.failFlushPath = path.dirname(outboxDir());
    try {
      await expect(outbox.put(input('job-1'))).resolves.toEqual({ state: 'failed', dropped: 0 });
    } finally {
      doubles.failFlushPath = undefined;
    }
    expect(doubles.failedFlushes).toBeGreaterThan(0);
    expect(await filesIn()).toEqual([]);
  });

  it('stores the result of a job whose name is taken by a file that is no answer of it', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await writeRaw(entryName('job-torn'), '{"v":1,');
    await writeRaw(entryName('job-other'), JSON.stringify(entryOf('job-1', 4000)));
    await symlink(path.join(dir, 'nowhere'), entryPath('job-link'));
    for (const jobId of ['job-link', 'job-other', 'job-torn']) {
      const isLink = jobId === 'job-link';
      // What a link leads to is never read, so a link counts as a file that cannot be read now, and it stays.
      await expect(outbox.put(input(jobId)), jobId).resolves.toEqual({ state: isLink ? 'exists' : 'stored', dropped: 0 });
    }
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['job-other', 'job-torn']);
    // The files that were in the way are kept for a day like any leftover file.
    expect((await filesIn()).filter((name) => name.startsWith('.tmp-'))).toHaveLength(2);
    const later = createStartResultOutbox({ directory: outboxDir(), now: () => Date.now() + 2 * DAY });
    await later.list();
    expect((await filesIn()).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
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

  it('reports an entry that was removed for a newer one', async () => {
    let clock = 1000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock, maxEntries: 5 });
    for (let i = 1; i <= 5; i += 1) {
      clock += 1;
      await expect(outbox.put(input(`job-${String(i).padStart(3, '0')}`))).resolves.toEqual({
        state: 'stored',
        dropped: 0,
      });
    }
    clock += 1;
    await expect(outbox.put(input('job-new'))).resolves.toEqual({ state: 'stored', dropped: 1 });
    const listed = await outbox.list();
    expect(listed).toHaveLength(5);
    expect(listed.some((entry) => entry.jobId === 'job-001')).toBe(false);
    expect(listed.some((entry) => entry.jobId === 'job-new')).toBe(true);
    await expect(lstat(entryPath('job-001'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a quarantined entry that was removed for a newer one', async () => {
    let clock = 2000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock, maxQuarantined: 4 });
    for (let i = 1; i <= 4; i += 1) {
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
  });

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

  it('lists entries oldest first and drops those older than a day', async () => {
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
    expect(listed.map((entry) => entry.jobId)).toEqual(['job-boundary', 'job-a', 'job-c', 'job-b']);
    await expect(lstat(entryPath('job-old'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(entryPath('job-boundary'))).resolves.toBeDefined();
  });

  it('removes an expired file that is still the one read, and keeps one that was replaced or rewritten', async () => {
    const expiredAt = 10 * DAY - DAY - 1;
    const youngAt = 10 * DAY - 1000;
    await writeRaw(entryName('job-untouched'), textOf('job-untouched', expiredAt));
    await writeRaw(entryName('job-rewritten'), textOf('job-rewritten', expiredAt));
    await writeRaw(entryName('job-replaced'), textOf('job-replaced', expiredAt));
    await writeRaw(entryName('job-young'), textOf('job-young', youngAt));
    doubles.swaps.push({
      path: entryPath('job-rewritten'),
      done: false,
      run: async () => {
        await writeFile(entryPath('job-rewritten'), textOf('job-rewritten', 10 * DAY));
      },
    });
    doubles.swaps.push({
      path: entryPath('job-replaced'),
      done: false,
      run: async () => {
        await replaceInode(entryPath('job-replaced'), textOf('job-replaced', expiredAt));
      },
    });
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    await expect(outbox.list()).resolves.toEqual([entryOf('job-young', youngAt)]);
    await expect(lstat(entryPath('job-untouched'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(entryPath('job-rewritten'), 'utf8'))).toEqual(entryOf('job-rewritten', 10 * DAY));
    await expect(lstat(entryPath('job-replaced'))).resolves.toBeDefined();
    const listed = await outbox.list();
    expect(listed.map((entry) => entry.jobId).sort()).toEqual(['job-rewritten', 'job-young']);
    await expect(lstat(entryPath('job-replaced'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not unlink an expired entry when the confirming read fails', async () => {
    const expiredAt = 10 * DAY - DAY - 1;
    await writeRaw(entryName('job-linked'), textOf('job-linked', expiredAt));
    const target = path.join(dir, 'target.json');
    await writeFile(target, 'untouched');
    doubles.swaps.push({
      path: entryPath('job-linked'),
      done: false,
      run: async () => {
        await unlink(entryPath('job-linked'));
        await symlink(target, entryPath('job-linked'));
      },
    });
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(lstat(entryPath('job-linked'))).resolves.toBeDefined();
    expect((await lstat(entryPath('job-linked'))).isSymbolicLink()).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('untouched');
  });

  it('keeps a fresh answer stored after the confirming read of an expired entry', async () => {
    const expiredAt = 10 * DAY - DAY - 1;
    await writeRaw(entryName('job-fresh'), textOf('job-fresh', expiredAt));
    const other = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    doubles.swaps.push({
      path: entryPath('job-fresh'),
      done: false,
      atClose: 2,
      run: async () => {
        await other.list();
        await other.put(input('job-fresh'));
      },
    });
    const stale = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    await expect(stale.list()).resolves.toEqual([]);
    expect(JSON.parse(await readFile(entryPath('job-fresh'), 'utf8'))).toEqual(entryOf('job-fresh', 10 * DAY));
    await expect(other.list()).resolves.toEqual([entryOf('job-fresh', 10 * DAY)]);
    await expect(filesIn()).resolves.toEqual([entryName('job-fresh')]);
  });

  it('puts back an answer that was moved aside before the process ended', async () => {
    const expiredAt = 10 * DAY - DAY - 1;
    await writeRaw(entryName('job-fresh'), textOf('job-fresh', expiredAt));
    const other = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    doubles.swaps.push({
      path: entryPath('job-fresh'),
      done: false,
      atClose: 2,
      run: async () => {
        await other.list();
        await other.put(input('job-fresh'));
      },
    });
    // The first move is the removal of the expired answer; the second one moves the fresh answer aside.
    doubles.endAfterMove.push({ path: entryPath('job-fresh'), done: false, atMove: 2 });
    const stale = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    await expect(stale.list()).resolves.toEqual([]);
    await expect(lstat(entryPath('job-fresh'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await filesIn()).filter((name) => name.startsWith('.aside-'))).toHaveLength(1);
    const restarted = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    await expect(restarted.list()).resolves.toEqual([entryOf('job-fresh', 10 * DAY)]);
    await expect(filesIn()).resolves.toEqual([entryName('job-fresh')]);
  });

  it('answers exists for a job whose answer was moved aside and left behind', async () => {
    await writeRaw(`.aside-${'d'.repeat(24)}`, textOf('job-fresh', 10 * DAY));
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    await expect(outbox.put(input('job-fresh'))).resolves.toEqual({ state: 'exists', dropped: 0 });
    await expect(filesIn()).resolves.toEqual([entryName('job-fresh')]);
    await expect(outbox.list()).resolves.toEqual([entryOf('job-fresh', 10 * DAY)]);
  });

  it('removes an expired answer that was moved aside', async () => {
    const expiredAt = 10 * DAY - DAY - 1;
    await writeRaw(`.aside-${'e'.repeat(24)}`, textOf('job-old', expiredAt));
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 10 * DAY });
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(filesIn()).resolves.toEqual([]);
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

  it('returns the answer of a start after five seconds when the store hangs, and still counts the start', async () => {
    vi.useFakeTimers();
    try {
      let finishPut!: (value: { state: 'stored'; dropped: number }) => void;
      const put = vi.fn(() => new Promise<{ state: 'stored'; dropped: number }>((resolve) => { finishPut = resolve; }));
      const outbox = { ...createStartResultOutbox({ directory: outboxDir() }), put };
      const onDropped = vi.fn();
      const wrapped = recordingLauncher({ launch: async () => STARTED }, outbox, onDropped);
      const returned = vi.fn();
      const settled = vi.fn();
      void wrapped.launch(request()).then(returned);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(returned).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(returned).toHaveBeenCalledWith(STARTED);
      void wrapped.settled().then(settled);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).not.toHaveBeenCalled();
      finishPut({ state: 'stored', dropped: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(onDropped).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count a start whose launcher failed as in progress', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir() });
    const wrapped = recordingLauncher({ launch: async () => Promise.reject(new Error('launcher failed')) }, outbox);
    await expect(wrapped.launch(request())).rejects.toThrow('launcher failed');
    await wrapped.settled();
    await expect(outbox.list()).resolves.toEqual([]);
  });

  it('keeps at most the newest entries', async () => {
    let clock = 1000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock, maxEntries: 5 });
    let dropped = 0;
    for (let i = 1; i <= 8; i += 1) {
      clock += 1;
      const answer = await outbox.put(input(`job-${String(i).padStart(3, '0')}`));
      expect(answer.state).toBe('stored');
      dropped += answer.dropped;
    }
    const listed = await outbox.list();
    expect(listed).toHaveLength(5);
    expect(listed[0]?.jobId).toBe('job-004');
    expect(listed.at(-1)?.jobId).toBe('job-008');
    expect(dropped).toBe(3);
  });

  it('keeps a quarantined entry on disk, does not list it and keeps no more than the bound', async () => {
    let clock = 1000;
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock, maxQuarantined: 4 });
    await outbox.put(input('job-old'));
    await expect(outbox.quarantine('job-old')).resolves.toEqual({ ok: true, dropped: 0 });
    await expect(lstat(entryPath('job-old'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(conflictPath('job-old'))).resolves.toBeDefined();
    clock += DAY + 1000;
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(lstat(conflictPath('job-old'))).resolves.toBeDefined();
    for (let i = 1; i <= 6; i += 1) {
      clock += 1;
      const jobId = `job-q-${String(i).padStart(3, '0')}`;
      await outbox.put(input(jobId));
      await outbox.quarantine(jobId);
    }
    await expect(outbox.list()).resolves.toEqual([]);
    const conflicts = (await readdir(outboxDir())).filter((name) => name.endsWith('.conflict'));
    expect(conflicts).toHaveLength(4);
    await expect(lstat(conflictPath('job-old'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(conflictPath('job-q-006'))).resolves.toBeDefined();
  });

  it('removes a confirmed entry and answers whether it removed one', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-remove'));
    await expect(outbox.remove('job-remove')).resolves.toBe(true);
    await expect(outbox.remove('job-remove')).resolves.toBe(false);
    await expect(outbox.list()).resolves.toEqual([]);
  });
});

describe('start result outbox under pressure', () => {
  // The files are written without the flushes of a put, so the real bounds are checked without many of them.
  it('keeps 256 entries and 64 entries set aside when no bound is given', async () => {
    await fillOutbox(256);
    for (let i = 1; i <= 64; i += 1) {
      const jobId = `job-aside-${i}`;
      await writeRaw(`${entryName(jobId)}.conflict`, JSON.stringify(entryOf(jobId, 5000 + i)));
    }
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 9000 });
    await expect(outbox.put(input('job-new'))).resolves.toEqual({ state: 'stored', dropped: 1 });
    expect(await outbox.list()).toHaveLength(256);
    await expect(outbox.quarantine('job-new')).resolves.toEqual({ ok: true, dropped: 1 });
    expect((await filesIn()).filter((name) => name.endsWith('.conflict'))).toHaveLength(64);
  });

  it('keeps the bound when several results are stored at once', async () => {
    await fillOutbox(255);
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 9000 });
    const answers = await Promise.all(['a', 'b', 'c', 'd'].map((name) => outbox.put(input(`job-${name}`))));
    expect(answers.map((answer) => answer.state)).toEqual(['stored', 'stored', 'stored', 'stored']);
    expect(answers.map((answer) => answer.dropped)).toEqual([0, 1, 1, 1]);
    const listed = (await outbox.list()).map((entry) => entry.jobId);
    expect(listed).toHaveLength(256);
    expect(listed[0]).toBe(fillId(4));
    expect(listed.slice(-4)).toEqual(['job-a', 'job-b', 'job-c', 'job-d']);
  });

  it('keeps the bound when two outboxes store into one directory at once', async () => {
    await fillOutbox(255);
    const outboxes = [1, 2].map(() => createStartResultOutbox({ directory: outboxDir(), now: () => 9000 }));
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, index) => outboxes[index % 2]!.put(input(`job-${index}`))),
    );
    expect(answers.every((answer) => answer.state === 'stored')).toBe(true);
    expect(answers.reduce((sum, answer) => sum + answer.dropped, 0)).toBe(9);
    expect(await outboxes[0]!.list()).toHaveLength(256);
  });

  it('answers exists for a stored job when the outbox is full and removes nothing', async () => {
    await fillOutbox(256);
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 9000 });
    const before = await filesIn();
    await expect(outbox.put(input(fillId(1), { result: REFUSED }))).resolves.toEqual({ state: 'exists', dropped: 0 });
    expect(await filesIn()).toEqual(before);
    expect((await outbox.list())[0]).toEqual(entryOf(fillId(1), 5001));
  });

  it('keeps the entry it just stored when the clock was set back', async () => {
    await fillOutbox(256);
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 100 });
    await expect(outbox.put(input('job-new'))).resolves.toEqual({ state: 'stored', dropped: 1 });
    const listed = (await outbox.list()).map((entry) => entry.jobId);
    expect(listed).toHaveLength(256);
    expect(listed.slice(0, 2)).toEqual(['job-new', fillId(2)]);
  });

  it('calls the notification once when several entries were removed for a new one', async () => {
    await fillOutbox(258);
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 9000 });
    const onDropped = vi.fn(() => {
      throw new Error('ignored');
    });
    const wrapped = recordingLauncher({ launch: async () => STARTED }, outbox, onDropped);
    await expect(wrapped.launch(request())).resolves.toEqual(STARTED);
    expect(onDropped.mock.calls).toEqual([[]]);
    expect(await outbox.list()).toHaveLength(256);
  });

  it('answers exists for a job that is set aside at the same moment', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-1'));
    const [aside, second] = await Promise.all([outbox.quarantine('job-1'), outbox.put(input('job-1'))]);
    expect(aside).toEqual({ ok: true, dropped: 0 });
    expect(second).toEqual({ state: 'exists', dropped: 0 });
    expect(await filesIn()).toEqual([`${entryName('job-1')}.conflict`]);
  });

  it('does not remove an entry that was set aside', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-1'));
    await outbox.quarantine('job-1');
    await expect(outbox.remove('job-1')).resolves.toBe(false);
    await expect(outbox.quarantine('job-1')).resolves.toEqual({ ok: false, dropped: 0 });
    expect(await filesIn()).toEqual([`${entryName('job-1')}.conflict`]);
  });

  it('removes a temporary file only when it is older than a day', async () => {
    const clock = 10 * DAY;
    const stale = await writeRaw(`.tmp-${'a'.repeat(24)}`, '{');
    const fresh = await writeRaw(`.tmp-${'b'.repeat(24)}`, '{');
    await utimes(stale, 0, (clock - DAY - 1000) / 1000);
    await utimes(fresh, 0, (clock - DAY + 1000) / 1000);
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => clock });
    await outbox.put(input('job-1'));
    await expect(outbox.list()).resolves.toEqual([entryOf('job-1', clock)]);
    expect(await filesIn()).toEqual([path.basename(fresh), entryName('job-1')].sort());
  });

  it('leaves no temporary file behind', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-1'));
    await outbox.put(input('job-1'));
    expect(await filesIn()).toEqual([entryName('job-1')]);
  });

  it('refuses a link in the place of its directory and does not read through it', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await expect(outbox.put(input('job-1'))).resolves.toEqual({ state: 'stored', dropped: 0 });
    await expect(outbox.list()).resolves.toEqual([entryOf('job-1', 5000)]);
    const target = path.join(dir, 'elsewhere');
    await rename(outboxDir(), target);
    await chmod(target, 0o755);
    await symlink(target, outboxDir());
    await expect(outbox.list()).resolves.toEqual([]);
    await expect(outbox.put(input('job-2'))).resolves.toEqual({ state: 'failed', dropped: 0 });
    expect(await readdir(target)).toEqual([entryName('job-1')]);
    expect((await stat(target)).mode & 0o777).toBe(0o755);
  });

  it('neither removes nor sets aside an entry through a link in the place of its directory', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-1'));
    await outbox.put(input('job-2'));
    const target = path.join(dir, 'elsewhere');
    await rename(outboxDir(), target);
    await symlink(target, outboxDir());
    await expect(outbox.remove('job-1')).resolves.toBe(false);
    await expect(outbox.quarantine('job-2')).resolves.toEqual({ ok: false, dropped: 0 });
    expect((await readdir(target)).sort()).toEqual([entryName('job-1'), entryName('job-2')].sort());
    await rm(outboxDir());
    await rename(target, outboxDir());
    await expect(outbox.remove('job-1')).resolves.toBe(true);
    await expect(outbox.quarantine('job-2')).resolves.toEqual({ ok: true, dropped: 0 });
  });

  it('keeps another file under the conflict name and answers that the entry was not set aside', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-1'));
    const earlier = JSON.stringify(entryOf('job-1', 4000, { result: REFUSED }));
    await writeRaw(`${entryName('job-1')}.conflict`, earlier);
    await expect(outbox.quarantine('job-1')).resolves.toEqual({ ok: false, dropped: 0 });
    expect(await readFile(conflictPath('job-1'), 'utf8')).toBe(earlier);
    await expect(outbox.list()).resolves.toEqual([entryOf('job-1', 5000)]);
  });

  it('finishes setting an entry aside that has both names after a crash', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    await outbox.put(input('job-1'));
    await link(entryPath('job-1'), conflictPath('job-1'));
    await expect(outbox.list()).resolves.toEqual([entryOf('job-1', 5000)]);
    await expect(outbox.put(input('job-1', { result: REFUSED }))).resolves.toEqual({ state: 'exists', dropped: 0 });
    await expect(outbox.quarantine('job-1')).resolves.toEqual({ ok: true, dropped: 0 });
    await expect(outbox.list()).resolves.toEqual([]);
    expect(await filesIn()).toEqual([`${entryName('job-1')}.conflict`]);
    expect(JSON.parse(await readFile(conflictPath('job-1'), 'utf8'))).toEqual(entryOf('job-1', 5000));
  });

  it('keeps the entry it just set aside when it is the oldest one', async () => {
    for (let i = 1; i <= 64; i += 1) {
      await writeRaw(`${entryName(fillId(i))}.conflict`, JSON.stringify(entryOf(fillId(i), 5000 + i)));
    }
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 100 });
    await outbox.put(input('job-old'));
    await expect(outbox.quarantine('job-old')).resolves.toEqual({ ok: true, dropped: 1 });
    const files = await filesIn();
    expect(files).toHaveLength(64);
    expect(files).toContain(`${entryName('job-old')}.conflict`);
    expect(files).not.toContain(`${entryName(fillId(1))}.conflict`);
  });

  it('answers failed for a result that could not be read back', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    const unusable = { outcome: 'started', sessionId: null, reason: null } as const;
    await expect(outbox.put(input('job-1', { result: unusable }))).resolves.toEqual({ state: 'failed', dropped: 0 });
    expect(await filesIn()).toEqual([]);
    await expect(outbox.put(input('job-1'))).resolves.toEqual({ state: 'stored', dropped: 0 });
    await expect(outbox.list()).resolves.toEqual([entryOf('job-1', 5000)]);
  });

  it('does not count a shadow job as a start in progress', async () => {
    const outbox = createStartResultOutbox({ directory: outboxDir(), now: () => 5000 });
    let finish!: (value: LaneDispatchLaunchOutcome) => void;
    const inner = { launch: () => new Promise<LaneDispatchLaunchOutcome>((resolve) => (finish = resolve)) };
    const wrapped = recordingLauncher(inner, outbox);
    const shadow = wrapped.launch(request({ jobId: 'attempt-1.s1' }));
    await expect(wrapped.settled()).resolves.toBeUndefined();
    finish(REFUSED);
    await expect(shadow).resolves.toEqual(REFUSED);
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
