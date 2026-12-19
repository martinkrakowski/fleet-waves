// The finished-job sweep against a real local shell (job directories written by hand): it removes only a
// real directory with a real exit file past the retention that no live key hash names, and it never throws.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const HASH_A = 'a1b2c3d4e5f60718293a4b5c';
const HASH_B = 'b1b2c3d4e5f60718293a4b5c';
const HASH_C = 'c1b2c3d4e5f60718293a4b5c';
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);

const RUN_OWN = createHash('sha256').update('gate-run:own').digest('hex');
const RUN_FOREIGN = createHash('sha256').update('gate-run:foreign').digest('hex');
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
/** 24-hex job hashes that never collide with HASH_A..C. */
const hashN = (n: number): string => sha(`job-${n}`).slice(0, 24);
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** The pid of a process that has already exited: not alive now. */
const DEAD_PID = String(spawnSync('true').pid);

interface JobOptions {
  exitAgeSec?: number;
  noExit?: boolean;
  /** The meta file's content; null writes none. Default: an ancient deadline and no run id. */
  meta?: string | null;
  /** The pid file's content; absent writes none. */
  pid?: string;
  /** Sets the directory's own mtime (after every file is written). */
  dirAgeSec?: number;
}

function job(root: string, ref: string, options: JobOptions = {}): string {
  const dir = join(root, ref);
  mkdirSync(dir, { recursive: true });
  if (options.meta !== null) writeFileSync(join(dir, 'meta'), options.meta ?? `1 2 -\n`);
  if (options.pid !== undefined) writeFileSync(join(dir, 'pid'), options.pid);
  if (options.noExit !== true) {
    const exit = join(dir, 'exit');
    writeFileSync(exit, '0 5 mac\n');
    const at = NOW - (options.exitAgeSec ?? 10 * DAY);
    utimesSync(exit, at, at);
  }
  if (options.dirAgeSec !== undefined) utimesSync(dir, NOW - options.dirAgeSec, NOW - options.dirAgeSec);
  return dir;
}

const metaOf = (deadlineAgeSec: number, run: string): string => `${NOW - deadlineAgeSec - 60} ${NOW - deadlineAgeSec} ${run}\n`;

describe('DetachedGateJobs.sweepFinished against a real shell', () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-sweep-'));
    root = join(base, 'state');
    mkdirSync(root, { recursive: true });
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const sweep = (over: Partial<Parameters<DetachedGateJobs['sweepFinished']>[0]> = {}) =>
    new DetachedGateJobs(new LocalExecutor(), { root }).sweepFinished({
      retentionSeconds: 3 * DAY, maxRemovals: 100, dryRun: false, liveKeyHashes: [], ...over,
    });

  it('removes an old finished job and keeps a young one', async () => {
    const old = job(root, `${HASH_A}-c1`);
    const young = job(root, `${HASH_B}-c1`, { exitAgeSec: DAY });
    expect(await sweep()).toMatchObject({ ok: true, examined: 2, removed: 1, keptYoung: 1 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });

  it('keeps the directory of a live run even when its exit file is old', async () => {
    const live = job(root, `${HASH_A}-c2`);
    const other = job(root, `${HASH_B}-c2`);
    expect(await sweep({ liveKeyHashes: [HASH_A] })).toMatchObject({ ok: true, removed: 1, keptLive: 1 });
    expect(existsSync(live)).toBe(true);
    expect(existsSync(other)).toBe(false);
  });

  it('never touches a running job (no exit file)', async () => {
    const running = job(root, `${HASH_A}-c3`, { noExit: true, pid: `${process.pid}\n` });
    expect(await sweep()).toMatchObject({ ok: true, removed: 0, keptNoExit: 1 });
    expect(existsSync(running)).toBe(true);
  });

  it('refuses a symlinked job directory and leaves its target alone', async () => {
    const target = job(join(base, 'elsewhere'), 'target');
    symlinkSync(target, join(root, `${HASH_A}-c4`));
    expect(await sweep()).toMatchObject({ ok: true, removed: 0, refused: 1 });
    expect(existsSync(target)).toBe(true);
  });

  it('refuses a symlinked exit file', async () => {
    const dir = job(root, `${HASH_A}-c5`, { noExit: true });
    const real = join(base, 'real-exit');
    writeFileSync(real, '0 5 mac\n');
    utimesSync(real, NOW - 10 * DAY, NOW - 10 * DAY);
    symlinkSync(real, join(dir, 'exit'));
    expect(await sweep()).toMatchObject({ ok: true, removed: 0, keptNoExit: 1 });
    expect(existsSync(dir)).toBe(true);
  });

  it('ignores entries that are not job directories', async () => {
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'stray-file'), 'x');
    job(root, `${HASH_A}-other`);
    job(root, `${HASH_A}-c`);
    expect(await sweep()).toMatchObject({ ok: true, examined: 0, removed: 0 });
    expect(existsSync(join(root, 'notes'))).toBe(true);
    expect(existsSync(join(root, `${HASH_A}-other`))).toBe(true);
  });

  it('sweeps the install role like a command role', async () => {
    const install = job(root, `${HASH_A}-install`);
    expect(await sweep()).toMatchObject({ ok: true, removed: 1 });
    expect(existsSync(install)).toBe(false);
  });

  it('dry run counts what it would remove and removes nothing', async () => {
    const old = job(root, `${HASH_A}-c1`);
    expect(await sweep({ dryRun: true })).toMatchObject({ ok: true, removed: 1 });
    expect(existsSync(old)).toBe(true);
  });

  it('stops at the removal bound and says so', async () => {
    for (const hash of [HASH_A, HASH_B, HASH_C]) job(root, `${hash}-c1`);
    expect(await sweep({ maxRemovals: 2 })).toMatchObject({ ok: true, removed: 2, capped: true });
  });

  it('a symlinked root is refused, a missing root is empty', async () => {
    const link = join(base, 'link');
    symlinkSync(root, link);
    job(root, `${HASH_A}-c1`);
    const request = { retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [] as string[] };
    expect(await new DetachedGateJobs(new LocalExecutor(), { root: link }).sweepFinished(request)).toMatchObject({ ok: true, removed: 0, refused: 1 });
    expect(await new DetachedGateJobs(new LocalExecutor(), { root: join(base, 'none') }).sweepFinished(request)).toMatchObject({ ok: true, examined: 0, removed: 0 });
  });

  it('rejects an unbounded request without running anything', async () => {
    let ran = false;
    const executor: CommandExecutorPort = { run: async () => { ran = true; return {} as CommandRunResult; } };
    const jobs = new DetachedGateJobs(executor, { root });
    const request = { retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [] as string[] };
    expect(await jobs.sweepFinished({ ...request, retentionSeconds: 10 })).toEqual({ ok: false });
    expect(await jobs.sweepFinished({ ...request, maxRemovals: 0 })).toEqual({ ok: false });
    expect(await jobs.sweepFinished({ ...request, liveKeyHashes: ['nothex'] })).toEqual({ ok: false });
    expect(ran).toBe(false);
  });

  it('a failed run or a malformed answer is not ok', async () => {
    const run = (result: unknown): CommandExecutorPort => ({ run: async () => result as CommandRunResult });
    const request = { retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [] as string[] };
    expect(await new DetachedGateJobs(run({ exitCode: 1, signal: null, stdout: '', stderr: '' })).sweepFinished(request)).toEqual({ ok: false });
    expect(await new DetachedGateJobs(run({ exitCode: 0, signal: null, stdout: 'garbage', stderr: '' })).sweepFinished(request)).toEqual({ ok: false });
    expect(await new DetachedGateJobs({ run: async () => { throw new Error('x'); } }).sweepFinished(request)).toEqual({ ok: false });
  });

  it('returns ok false on empty output or malformed SWEEP counts', async () => {
    const answer = (stdout: string): CommandExecutorPort => ({ run: async () => ({ exitCode: 0, signal: null, stdout, stderr: '' }) });
    const request = { retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [] as string[] };
    for (const stdout of ['', '\n', 'SWEEP 1 2 3', 'SWEEP a 0 0 0 0 0 0 0', 'SWEEP 0 0 0 0 0 0 2 0', 'SWEEP 0 0 0 0 0 0 0 0 0', 'SWEEP 0 0 0 0 0 0 0 -1']) {
      expect(await new DetachedGateJobs(answer(stdout)).sweepFinished(request)).toEqual({ ok: false });
    }
  });

  it('parses a legacy 7-field SWEEP line with removedNoExit defaulted to 0', async () => {
    const answer = (stdout: string): CommandExecutorPort => ({ run: async () => ({ exitCode: 0, signal: null, stdout, stderr: '' }) });
    const request = { retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [] as string[] };
    expect(await new DetachedGateJobs(answer('SWEEP 5 2 1 1 0 0 1\n')).sweepFinished(request)).toEqual({
      ok: true, examined: 5, removed: 2, removedNoExit: 0, keptLive: 1, keptYoung: 1, keptNoExit: 0, refused: 0, capped: true,
    });
    expect(await new DetachedGateJobs(answer('SWEEP 5 2 1 1 0 0 0 1\n')).sweepFinished(request)).toMatchObject({
      ok: true, removed: 2, removedNoExit: 1, capped: false,
    });
  });

  it('removes a dead no-exit directory older than retention and counts removedNoExit', async () => {
    const dead = job(root, `${HASH_A}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: metaOf(10 * DAY, RUN_OWN) });
    const finished = job(root, `${HASH_B}-c1`, { meta: metaOf(10 * DAY, RUN_OWN) });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, examined: 2, removed: 2, removedNoExit: 1, refused: 0 });
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(finished)).toBe(false);
  });

  it('removes a dead no-exit directory that never wrote a pid file', async () => {
    const dir = job(root, `${HASH_A}-c1`, { noExit: true, meta: metaOf(10 * DAY, RUN_OWN) });
    expect(await sweep()).toMatchObject({ ok: true, removed: 1, removedNoExit: 1 });
    expect(existsSync(dir)).toBe(false);
  });

  it('keeps a running no-exit directory (pid alive) even when deadline is past retention', async () => {
    const dir = job(root, `${HASH_A}-c1`, { noExit: true, pid: `${process.pid}\n`, meta: metaOf(30 * DAY, RUN_OWN), dirAgeSec: 30 * DAY });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 0, removedNoExit: 0, keptNoExit: 1 });
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a young dead no-exit directory whose deadline is within retention', async () => {
    const dir = job(root, `${HASH_A}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: metaOf(DAY, RUN_OWN), dirAgeSec: 30 * DAY });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 0, removedNoExit: 0, keptYoung: 1 });
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a lost-meta no-exit directory past 2x but under 3x retention, and removes it past 3x', async () => {
    const dir = job(root, `${HASH_A}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: null, dirAgeSec: 5 * DAY });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 0, keptNoExit: 1 });
    expect(existsSync(dir)).toBe(true);
    // Past twice the retention is not enough: an unknown-owner directory (no run id) is held for three times it,
    // including on the directory-mtime fallback.
    utimesSync(dir, NOW - 7 * DAY, NOW - 7 * DAY);
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 0, removedNoExit: 0, keptNoExit: 1 });
    expect(existsSync(dir)).toBe(true);
    utimesSync(dir, NOW - 10 * DAY, NOW - 10 * DAY);
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 1, removedNoExit: 1 });
    expect(existsSync(dir)).toBe(false);
  });

  it('treats a meta without a numeric deadline like a lost meta', async () => {
    const young = job(root, `${HASH_A}-c1`, { noExit: true, meta: 'x y z\n', dirAgeSec: 5 * DAY });
    const old = job(root, `${HASH_B}-c1`, { noExit: true, meta: 'x y z\n', dirAgeSec: 7 * DAY });
    expect(await sweep()).toMatchObject({ ok: true, removed: 1, removedNoExit: 1, keptNoExit: 1 });
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it('honours a leading-zero or 13+ digit deadline directly, never the directory mtime', async () => {
    // A zero-padded past deadline is removed although the directory itself is brand new.
    const padded = job(root, `${HASH_A}-c1`, { noExit: true, meta: `1 00${NOW - 10 * DAY} ${RUN_OWN}\n` });
    // Leading zeros that would be an invalid octal literal in shell arithmetic.
    const octalLooking = job(root, `${HASH_B}-c1`, { noExit: true, meta: `1 0000000089 ${RUN_OWN}\n` });
    // A 13-digit (far future) and a 25-digit deadline are young although the directory mtime is old.
    const future13 = job(root, `${HASH_C}-c1`, { noExit: true, meta: `1 9999999999999 ${RUN_OWN}\n`, dirAgeSec: 30 * DAY });
    const future25 = job(root, `${hashN(1)}-c1`, { noExit: true, meta: `1 ${'9'.repeat(25)} ${RUN_OWN}\n`, dirAgeSec: 30 * DAY });
    // A zero-padded recent deadline is young although the directory mtime is old.
    const paddedYoung = job(root, `${hashN(2)}-c1`, { noExit: true, meta: `1 00${NOW - DAY} ${RUN_OWN}\n`, dirAgeSec: 30 * DAY });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 2, removedNoExit: 2, keptYoung: 3, refused: 0 });
    expect(existsSync(padded)).toBe(false);
    expect(existsSync(octalLooking)).toBe(false);
    for (const dir of [future13, future25, paddedYoung]) expect(existsSync(dir)).toBe(true);
  });

  it('refuses a no-exit directory whose pid file is damaged and never removes it', async () => {
    const dirs = [
      job(root, `${hashN(1)}-c1`, { noExit: true, pid: 'not-a-pid\n', meta: metaOf(30 * DAY, RUN_OWN) }),
      job(root, `${hashN(2)}-c1`, { noExit: true, pid: '', meta: metaOf(30 * DAY, RUN_OWN) }),
      job(root, `${hashN(3)}-c1`, { noExit: true, pid: '0\n', meta: metaOf(30 * DAY, RUN_OWN) }),
      job(root, `${hashN(4)}-c1`, { noExit: true, pid: '12\n34\n', meta: metaOf(30 * DAY, RUN_OWN) }),
      job(root, `${hashN(5)}-c1`, { noExit: true, pid: '99999999999999\n', meta: metaOf(30 * DAY, RUN_OWN) }),
    ];
    const notAFile = job(root, `${hashN(6)}-c1`, { noExit: true, meta: metaOf(30 * DAY, RUN_OWN) });
    mkdirSync(join(notAFile, 'pid'));
    dirs.push(notAFile);
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 0, removedNoExit: 0, refused: 6 });
    for (const dir of dirs) expect(existsSync(dir)).toBe(true);
  });

  it('refuses symlinked meta or pid files', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    writeFileSync(join(real, 'meta'), metaOf(30 * DAY, RUN_OWN));
    writeFileSync(join(real, 'pid'), `${DEAD_PID}\n`);
    const linkedPid = job(root, `${HASH_A}-c1`, { noExit: true, meta: metaOf(30 * DAY, RUN_OWN) });
    symlinkSync(join(real, 'pid'), join(linkedPid, 'pid'));
    const linkedMetaNoExit = job(root, `${HASH_B}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: null });
    symlinkSync(join(real, 'meta'), join(linkedMetaNoExit, 'meta'));
    const linkedMetaFinished = job(root, `${HASH_C}-c1`, { meta: null });
    symlinkSync(join(real, 'meta'), join(linkedMetaFinished, 'meta'));
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 0, refused: 3 });
    for (const dir of [linkedPid, linkedMetaNoExit, linkedMetaFinished, real]) expect(existsSync(dir)).toBe(true);
  });

  it('keeps a directory whose meta run id is not in knownRunIds', async () => {
    const foreignFinished = job(root, `${HASH_A}-c1`, { meta: metaOf(10 * DAY, RUN_FOREIGN) });
    const foreignNoExit = job(root, `${HASH_B}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: metaOf(10 * DAY, RUN_FOREIGN) });
    const own = job(root, `${HASH_C}-c1`, { meta: metaOf(10 * DAY, RUN_OWN) });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 1, removedNoExit: 0, refused: 2 });
    expect(existsSync(foreignFinished)).toBe(true);
    expect(existsSync(foreignNoExit)).toBe(true);
    expect(existsSync(own)).toBe(false);
  });

  it('keeps every directory that names a run when the known set is empty, and enforces nothing when omitted', async () => {
    const named = job(root, `${HASH_A}-c1`, { meta: metaOf(10 * DAY, RUN_FOREIGN) });
    expect(await sweep({ knownRunIds: [] })).toMatchObject({ ok: true, removed: 0, refused: 1 });
    expect(existsSync(named)).toBe(true);
    expect(await sweep()).toMatchObject({ ok: true, removed: 1, refused: 0 });
    expect(existsSync(named)).toBe(false);
  });

  it('refuses a meta run id with unexpected characters', async () => {
    const dir = job(root, `${HASH_A}-c1`, { meta: `1 2 bad;id\n` });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 0, refused: 1 });
    expect(await sweep()).toMatchObject({ ok: true, removed: 0, refused: 1 });
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps an unknown-owner (-) directory until 3x retention', async () => {
    const finishedYoung = job(root, `${HASH_A}-c1`, { exitAgeSec: 8 * DAY });
    const finishedOld = job(root, `${HASH_B}-c1`, { exitAgeSec: 10 * DAY });
    const noMetaFinished = job(root, `${HASH_C}-c1`, { exitAgeSec: 8 * DAY, meta: null });
    const noExitYoung = job(root, `${hashN(1)}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: metaOf(8 * DAY, '-') });
    const noExitOld = job(root, `${hashN(2)}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: metaOf(10 * DAY, '-') });
    expect(await sweep({ knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 2, removedNoExit: 1, keptYoung: 3, refused: 0 });
    for (const dir of [finishedYoung, noMetaFinished, noExitYoung]) expect(existsSync(dir)).toBe(true);
    expect(existsSync(finishedOld)).toBe(false);
    expect(existsSync(noExitOld)).toBe(false);
  });

  it('dry run counts removed and removedNoExit without deleting', async () => {
    const dead = job(root, `${HASH_A}-c1`, { noExit: true, pid: `${DEAD_PID}\n`, meta: metaOf(10 * DAY, RUN_OWN) });
    const finished = job(root, `${HASH_B}-c1`, { meta: metaOf(10 * DAY, RUN_OWN) });
    expect(await sweep({ dryRun: true, knownRunIds: [RUN_OWN] })).toMatchObject({ ok: true, removed: 2, removedNoExit: 1 });
    expect(existsSync(dead)).toBe(true);
    expect(existsSync(finished)).toBe(true);
  });

  it('a failed temp-file creation or stdin copy reports ok:false instead of an all-zero refusal count', async () => {
    const local = new LocalExecutor();
    const failing = (prefix: string): CommandExecutorPort => ({
      run: (argv, options) => local.run(argv[0] === 'sh' && argv[1] === '-c' ? ['sh', '-c', prefix + argv[2], ...argv.slice(3)] : argv, options),
    });
    job(root, `${HASH_A}-c1`);
    for (const prefix of ['mktemp() { return 1; }\n', 'cat() { return 1; }\n']) {
      const jobs = new DetachedGateJobs(failing(prefix), { root });
      expect(
        await jobs.sweepFinished({ retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [], knownRunIds: [RUN_OWN] }),
      ).toEqual({ ok: false });
    }
    expect(existsSync(join(root, `${HASH_A}-c1`))).toBe(true);
  });

  it('the sweep script removes its temp file on a PIPE signal as well as INT, TERM and HUP', async () => {
    const local = new LocalExecutor();
    for (const signal of ['PIPE', 'INT', 'TERM', 'HUP'] as const) {
      const recordPath = join(base, `signal-${signal}.path`);
      const tempTemplate = join(base, `signal-${signal}-temp.XXXXXX`);
      const prefix = [
        `mktemp() { command mktemp ${shellQuote(tempTemplate)}; }`,
        `cat() { printf '%s\\n' "$rf" > ${shellQuote(recordPath)}; kill -s ${shellQuote(signal)} "$$"; }`,
        '',
      ].join('\n');
      let outcome: CommandRunResult | undefined;
      const executor: CommandExecutorPort = {
        run: async (argv, options) => {
          const command = argv[0] === 'sh' && argv[1] === '-c'
            ? ['sh', '-c', prefix + argv[2], ...argv.slice(3)]
            : argv;
          outcome = await local.run(command, options);
          return outcome;
        },
      };
      const result = await new DetachedGateJobs(executor, { root }).sweepFinished({
        retentionSeconds: 3 * DAY,
        maxRemovals: 10,
        dryRun: false,
        liveKeyHashes: [],
        knownRunIds: [RUN_OWN],
      });
      expect(result).toEqual({ ok: false });
      expect(outcome?.exitCode).toBe(1);
      expect(outcome?.signal).toBeNull();
      expect(outcome?.error).toBeUndefined();
      expect(existsSync(recordPath)).toBe(true);
      const tempPath = readFileSync(recordPath, 'utf8').trim();
      expect(tempPath).not.toBe('');
      expect(tempPath.startsWith(`${base}/`)).toBe(true);
      expect(existsSync(tempPath)).toBe(false);
    }
  });

  it('rejects knownRunIds over the cap or with invalid characters without running anything', async () => {
    let ran = false;
    const executor: CommandExecutorPort = { run: async () => { ran = true; return {} as CommandRunResult; } };
    const jobs = new DetachedGateJobs(executor, { root });
    const request = { retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [] as string[] };
    const sparse = new Array<string>(2);
    sparse[0] = RUN_OWN;
    const getter = [RUN_OWN];
    Object.defineProperty(getter, 0, { get: () => RUN_OWN });
    const bad: unknown[] = [
      Array.from({ length: 20_001 }, (_, i) => sha(String(i))),
      ['-'], [''], ['has space'], ['line\nbreak'], ['semi;colon'], ['x'.repeat(129)], [`.${RUN_OWN}`], [42], sparse, getter, 'not-an-array',
    ];
    for (const knownRunIds of bad) {
      expect(await jobs.sweepFinished({ ...request, knownRunIds: knownRunIds as string[] })).toEqual({ ok: false });
    }
    expect(ran).toBe(false);
    expect(await jobs.sweepFinished({ ...request, knownRunIds: Array.from({ length: 20_000 }, (_, i) => sha(String(i))) })).toEqual({ ok: false });
    expect(ran).toBe(true);
  });

  it('sends the known run ids on stdin and the enforce flag as an argument, never the ids in argv', async () => {
    const seen: { argv: readonly string[]; input: string | undefined }[] = [];
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        seen.push({ argv, input: options?.input });
        return { exitCode: 0, signal: null, stdout: 'SWEEP 0 0 0 0 0 0 0 0\n', stderr: '' };
      },
    };
    const jobs = new DetachedGateJobs(executor, { root });
    const request = { retentionSeconds: 3 * DAY, maxRemovals: 10, dryRun: false, liveKeyHashes: [HASH_A] };
    await jobs.sweepFinished({ ...request, knownRunIds: [RUN_OWN, 'run-2'] });
    await jobs.sweepFinished({ ...request, knownRunIds: [] });
    await jobs.sweepFinished(request);
    expect(seen[0]?.input).toBe(`${RUN_OWN}\nrun-2\n`);
    expect(seen[1]?.input).toBe('');
    expect(seen[2]?.input).toBeUndefined();
    expect(seen.map((call) => call.argv[8])).toEqual(['1', '1', '0']);
    expect(seen.map((call) => call.argv[9])).toEqual([HASH_A, HASH_A, HASH_A]);
    expect(seen.every((call) => !call.argv.includes(RUN_OWN))).toBe(true);
  });
});
