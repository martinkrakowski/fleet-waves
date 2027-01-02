// PASSTIME-A: the detached review job adapter against a real local shell.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReviewJob, ReviewJobStartResult } from '../../../application/ports/out/ReviewJobPort.out-port.js';
import type { ReviewRequest } from '../../../application/ports/out/ReviewRequestPort.out-port.js';
import {
  DetachedReviewJobAdapter,
  formatReviewJobExit,
  parseReviewJobExitFields,
} from '../DetachedReviewJobAdapter.adapter.js';
import { AGY_LANE_JOB_DEFAULT_LAUNCHER } from '../DetachedAgyLaneJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { withProcessTable, type ShownProcess } from './process-table-fake.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ID = 'review-01JB0000000000000000000000';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const SECRET_BODY = 'TOKEN-LIKE-BRIEF-BODY-0123456789';

function requestOf(over: Partial<ReviewRequest> = {}): ReviewRequest {
  return {
    requestId: ID, kind: 'code-review', attemptId: 'attempt-1', projectId: 'p', candidateHeadSha: HEAD,
    policyRevision: 'r1', implementerModel: 'm-a', reviewerModel: 'm-b', briefText: SECRET_BODY, ...over,
  };
}

function jobOf(over: Partial<ReviewJob> = {}, request: ReviewRequest = requestOf()): ReviewJob {
  return {
    requestId: request.requestId, attemptId: request.attemptId, candidateHeadSha: request.candidateHeadSha,
    kind: request.kind, deadlineSeconds: 1860, request, ...over,
  };
}

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < end) {
    await sleep(50);
    value = await read();
  }
  return value;
}

// These tests start shell scripts and wait for them: up to 6 s on an idle machine, so the default of 5 s is too tight.
describe('DetachedReviewJobAdapter', { timeout: 30_000 }, () => {
  let base: string;
  let root: string;
  let adapter: DetachedReviewJobAdapter;
  const pids: number[] = [];

  /** An executable stand-in for the CLI: `$7` is the job directory (argv: --state-dir <dir> conductor review-job run --job <dir>). */
  function fakeCli(name: string, body: string): string {
    const path = join(base, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return path;
  }
  function adapterWith(cli: string, executor: CommandExecutorPort = new LocalExecutor()): DetachedReviewJobAdapter {
    return new DetachedReviewJobAdapter(executor, { root, cliArgv: [cli, '--state-dir', join(base, 'state')] });
  }
  /** Reserves a slot as the conductor does, then starts. */
  async function startReserved(target: DetachedReviewJobAdapter, job: ReviewJob): Promise<ReviewJobStartResult> {
    const { requestId } = job;
    expect(await adapterWith('/usr/bin/true').reserve({ seatKey: 'seat-1', requestId })).toEqual({ outcome: 'reserved' });
    return target.start(job);
  }
  const dirOf = (id = ID): string => join(root, id);
  const pidOf = (id = ID): number => Number(readFileSync(join(dirOf(id), 'pid'), 'utf8').trim());
  async function started(id = ID): Promise<number> {
    await until(() => existsSync(join(dirOf(id), 'pid')), (ok) => ok);
    const pid = pidOf(id);
    pids.push(pid);
    return pid;
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'review-jobs-'));
    root = join(base, 'review-jobs');
    adapter = adapterWith(fakeCli('sleeper.sh', 'cat > "$7/stdin.copy"; exec sleep 30'));
  });
  afterEach(() => {
    for (const pid of pids.splice(0)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        continue;
      }
    }
    rmSync(base, { recursive: true, force: true });
  });

  it('starts a detached review job and reports it running', async () => {
    const result = await startReserved(adapter, jobOf());
    expect(result).toMatchObject({ outcome: 'started' });
    await started();
    expect((await adapter.status({ requestId: ID })).state).toBe('running');
    expect(statSync(dirOf()).mode & 0o777).toBe(0o700);
    expect(statSync(root).mode & 0o077).toBe(0);
    const copy = join(dirOf(), 'stdin.copy');
    await until(() => (existsSync(copy) ? readFileSync(copy, 'utf8') : ''), (text) => text.length > 0);
    expect(JSON.parse(readFileSync(copy, 'utf8'))).toEqual(requestOf());
  });

  it('keeps the request body out of argv, the meta record and the environment of the job', async () => {
    const dumper = adapterWith(
      fakeCli('dumper.sh', 'cat > "$7/stdin.copy"; env > "$7/env.dump"; printf "%s\\n" "$@" > "$7/argv.dump"; exec sleep 30'),
    );
    expect((await startReserved(dumper, jobOf())).outcome).toBe('started');
    await started();
    const argvDump = join(dirOf(), 'argv.dump');
    await until(() => (existsSync(argvDump) ? readFileSync(argvDump, 'utf8') : ''), (text) => text.length > 0);
    expect(readFileSync(join(dirOf(), 'stdin.copy'), 'utf8')).toContain(SECRET_BODY);
    for (const name of ['meta', 'env.dump', 'argv.dump']) {
      expect(readFileSync(join(dirOf(), name), 'utf8')).not.toContain(SECRET_BODY);
    }
    expect(readFileSync(join(dirOf(), 'argv.dump'), 'utf8')).toContain(`--request-id\n${ID}\n`);
  });

  it('passes the request on stdin with its digest on argv and the id fields', async () => {
    const calls: { argv: readonly string[]; options?: CommandRunOptions }[] = [];
    const spy: CommandExecutorPort = {
      run: async (argv, options) => {
        calls.push({ argv, ...(options === undefined ? {} : { options }) });
        return { exitCode: 0, signal: null, stdout: 'RUNNING 100 1960\n', stderr: '' };
      },
    };
    const result = await adapterWith('/usr/bin/true', spy).start(jobOf());
    expect(result).toEqual({ outcome: 'started', startedAtSec: 100, deadlineSec: 1960 });
    const [call] = calls;
    expect(call?.argv.join('\n')).not.toContain(SECRET_BODY);
    expect(call?.options?.input).toContain(SECRET_BODY);
    expect(call?.argv.slice(-15, -1)).toEqual([
      'conductor', 'review-job', 'run', '--job', dirOf(), '--request-id', ID, '--attempt', 'attempt-1', '--head', HEAD, '--kind',
      'code-review', '--digest',
    ]);
    expect(call?.argv.at(-1)).toBe(createHash('sha256').update(call?.options?.input ?? '').digest('hex'));
  });

  it('hands a 400 KiB request to the job whole and leaves no request file behind', async () => {
    const request = requestOf({ briefText: 'x'.repeat(400 * 1024) });
    expect((await startReserved(adapter, jobOf({}, request))).outcome).toBe('started');
    await started();
    const copy = join(dirOf(), 'stdin.copy');
    const text = await until(() => (existsSync(copy) ? readFileSync(copy, 'utf8') : ''), (t) => t.length >= JSON.stringify(request).length);
    expect(text).toBe(JSON.stringify(request));
    expect(readdirSync(dirOf()).filter((name) => name.startsWith('request'))).toEqual([]);
  });

  it('refuses a second start for the same request id on another head', async () => {
    expect((await startReserved(adapter, jobOf())).outcome).toBe('started');
    await started();
    const other = requestOf({ candidateHeadSha: OTHER_HEAD });
    expect(await adapter.start(jobOf({}, other))).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
    expect(await adapter.start(jobOf({}, requestOf({ attemptId: 'attempt-2' })))).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
    expect(await adapter.start(jobOf({}, requestOf({ kind: 'pre-merge' })))).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
    expect((await adapter.status({ requestId: ID })).state).toBe('running');
  });

  it('answers already-running for the same request id, attempt, head and kind', async () => {
    const first = await startReserved(adapter, jobOf());
    expect(first.outcome).toBe('started');
    await started();
    const second = await adapter.start(jobOf());
    expect(second.outcome).toBe('already-running');
    expect(readdirSync(root).sort()).toEqual([ID, 'slots']);
  });

  it('lets exactly one of two drivers starting the same request run the job', async () => {
    await adapter.reserve({ seatKey: 'seat-1', requestId: ID });
    const results = await Promise.all([adapter.start(jobOf()), adapter.start(jobOf())]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['already-running', 'started']);
    await started();
    await sleep(300);
    expect(readFileSync(join(dirOf(), 'stdin.copy'), 'utf8').length).toBeGreaterThan(0);
  });

  it('refuses an existing directory whose record cannot be read', async () => {
    mkdirSync(dirOf(), { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    expect(await adapter.start(jobOf())).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
  });

  it('reads finished only when the exit file exists', async () => {
    const finisher = adapterWith(
      fakeCli('finisher.sh', 'cat > /dev/null; echo "no-receipt review-unavailable seat-busy" > "$7/exit.tmp"; mv "$7/exit.tmp" "$7/exit"'),
    );
    expect((await startReserved(finisher, jobOf())).outcome).toBe('started');
    const status = await until(() => finisher.status({ requestId: ID }), (s) => s.state === 'finished');
    expect(status).toMatchObject({ state: 'finished', exit: { kind: 'no-receipt', reason: 'review-unavailable', detail: 'seat-busy' } });
    const sleepingId = 'review-01JB0000000000000000000001';
    await startReserved(adapter, jobOf({}, requestOf({ requestId: sleepingId })));
    await started(sleepingId);
    expect((await adapter.status({ requestId: sleepingId })).state).toBe('running');
  });

  it('reads died when the process is gone without an exit file', async () => {
    const crasher = adapterWith(fakeCli('crasher.sh', 'cat > /dev/null; exit 3'));
    expect((await startReserved(crasher, jobOf())).outcome).toBe('started');
    const status = await until(() => crasher.status({ requestId: ID }), (s) => s.state === 'died');
    expect(status.state).toBe('died');
    const killedId = 'review-01JB0000000000000000000002';
    await startReserved(adapter, jobOf({}, requestOf({ requestId: killedId })));
    const pid = await started(killedId);
    process.kill(-pid, 'SIGKILL');
    expect((await until(() => adapter.status({ requestId: killedId }), (s) => s.state === 'died')).state).toBe('died');
  });

  it('reads died, with no exit record, when a stop terminates every process of the job', async () => {
    await startReserved(adapter, jobOf());
    const pid = await started();
    process.kill(-pid, 'SIGTERM');
    expect((await until(() => adapter.status({ requestId: ID }), (s) => s.state !== 'running')).state).toBe('died');
    expect(existsSync(join(dirOf(), 'exit'))).toBe(false);
  });

  it('reads died when the recorded pid belongs to another process or to none (reboot)', async () => {
    const stranger = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    const strangerPid = stranger.pid as number;
    try {
      writeJobDir(ID, { pid: String(strangerPid) });
      expect((await adapter.status({ requestId: ID })).state).toBe('died');
      const gone = spawn('/bin/true', [], { stdio: 'ignore' });
      await new Promise((resolve) => gone.on('exit', resolve));
      writeJobDir('review-01JB0000000000000000000003', { pid: String(gone.pid) });
      expect((await adapter.status({ requestId: 'review-01JB0000000000000000000003' })).state).toBe('died');
      writeJobDir('review-01JB0000000000000000000004', { pid: 'not-a-pid' });
      expect((await adapter.status({ requestId: 'review-01JB0000000000000000000004' })).state).toBe('died');
    } finally {
      stranger.kill('SIGKILL');
    }
  });

  it('reads timeout once the deadline has passed and the process is gone', async () => {
    const now = Math.floor(Date.now() / 1000);
    writeJobDir(ID, { start: now - 2000, deadline: now - 10 });
    expect(await adapter.status({ requestId: ID })).toMatchObject({ state: 'timeout' });
    const liveId = 'review-01JB0000000000000000000005';
    await startReserved(adapter, jobOf({}, requestOf({ requestId: liveId })));
    await started(liveId);
    expect((await adapter.status({ requestId: liveId })).state).toBe('running');
    const meta = join(dirOf(liveId), 'meta');
    writeFileSync(meta, `${now - 2000} ${now - 10} ${liveId} attempt-1 ${HEAD} code-review\n`);
    expect((await adapter.status({ requestId: liveId })).state).toBe('running');
    process.kill(-pidOf(liveId), 'SIGKILL');
    expect((await until(() => adapter.status({ requestId: liveId }), (s) => s.state !== 'running')).state).toBe('timeout');
  });

  it('reads died when no pid file appeared within the start grace, running within it', async () => {
    const now = Math.floor(Date.now() / 1000);
    writeJobDir(ID, { start: now - 100, deadline: now + 1800 });
    expect((await adapter.status({ requestId: ID })).state).toBe('died');
    writeJobDir('review-01JB0000000000000000000011', { start: now - 5, deadline: now + 1900 });
    expect((await adapter.status({ requestId: 'review-01JB0000000000000000000011' })).state).toBe('running');
  });

  it('ends a job at its deadline with the real timeout and then reads timeout', async () => {
    const shortened: CommandExecutorPort = {
      run: (argv, options) => new LocalExecutor().run(argv.map((part, i) => (i === 6 ? '2' : part)), options),
    };
    const quick = adapterWith(fakeCli('long.sh', 'cat > /dev/null; exec sleep 30'), shortened);
    expect((await startReserved(quick, jobOf())).outcome).toBe('started');
    const pid = await started();
    const gone = (): boolean => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    expect(await until(gone, (done) => done, 6000)).toBe(true);
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(join(dirOf(), 'meta'), `${now - 2000} ${now - 10} ${ID} attempt-1 ${HEAD} code-review\n`);
    expect((await quick.status({ requestId: ID })).state).toBe('timeout');
  });

  it('removes a leftover request file when the job died or finished, and keeps nothing for a job that is gone', async () => {
    const leftovers = (id: string): string[] => readdirSync(dirOf(id)).filter((name) => name.startsWith('request'));
    writeJobDir(ID, { start: Math.floor(Date.now() / 1000) - 100, pid: '999999' });
    writeFileSync(join(dirOf(), 'request'), SECRET_BODY);
    writeFileSync(join(dirOf(), 'request.tmp'), SECRET_BODY);
    expect((await adapter.status({ requestId: ID })).state).toBe('died');
    expect(leftovers(ID)).toEqual([]);
    const done = 'review-01JB0000000000000000000012';
    writeJobDir(done, { exit: 'receipt - -\n' });
    writeFileSync(join(dirOf(done), 'request'), SECRET_BODY);
    expect((await adapter.status({ requestId: done })).state).toBe('finished');
    expect(leftovers(done)).toEqual([]);
  });

  it('removes a leftover request file when a later start finds the job dead', async () => {
    writeJobDir(ID, { start: Math.floor(Date.now() / 1000) - 100, pid: '999999' });
    writeFileSync(join(dirOf(), 'request'), SECRET_BODY);
    expect((await adapter.start(jobOf())).outcome).toBe('already-running');
    expect(existsSync(join(dirOf(), 'request'))).toBe(false);
  });

  it('reads an exit record before a passed deadline or a dead process', async () => {
    const now = Math.floor(Date.now() / 1000);
    writeJobDir(ID, { start: now - 2000, deadline: now - 10, exit: 'receipt - -\n', pid: '999999' });
    expect(await adapter.status({ requestId: ID })).toMatchObject({ state: 'finished', exit: { kind: 'receipt', reason: null, detail: null } });
  });

  it('reads lost when the job directory is gone', async () => {
    expect(await adapter.status({ requestId: ID })).toEqual({ state: 'lost' });
    await startReserved(adapter, jobOf());
    await started();
    // The copy is the last file the job makes: a removal beside a job that still writes fails.
    expect(await until(() => existsSync(join(dirOf(), 'stdin.copy')), (ok) => ok)).toBe(true);
    rmSync(dirOf(), { recursive: true, force: true });
    expect(await adapter.status({ requestId: ID })).toEqual({ state: 'lost' });
  });

  it.each([
    ['a malformed meta', (id: string) => writeJobDir(id, { meta: 'garbage\n' })],
    ['a meta of another request', (id: string) => writeJobDir(id, { meta: `1 100 review-01JB0000000000000000000009 a ${HEAD} code-review\n` })],
    ['a meta with a trailing field', (id: string) => writeJobDir(id, { meta: `1 100 ${id} a ${HEAD} code-review extra\n` })],
    ['a meta whose deadline is beyond the bound', (id: string) => writeJobDir(id, { meta: `1 100000 ${id} a ${HEAD} code-review\n` })],
    ['a meta whose span is 1 s, below the minimum', (id: string) => writeJobDir(id, { meta: `100 101 ${id} a ${HEAD} code-review\n` })],
    ['a meta of more than 4096 bytes', (id: string) => writeJobDir(id, { meta: `1 1900 ${id} a ${HEAD} code-review${' '.repeat(5000)}\n` })],
    ['an exit of more than 4096 bytes', (id: string) => writeJobDir(id, { exit: `no-receipt review-unavailable -${' '.repeat(5000)}\n` })],
    ['a meta of two lines', (id: string) => writeJobDir(id, { meta: `1 1900 ${id} a ${HEAD} code-review\nsecond\n` })],
    ['a meta whose deadline is not after its start', (id: string) => writeJobDir(id, { meta: `100 100 ${id} a ${HEAD} code-review\n` })],
    ['a missing meta', (id: string) => writeJobDir(id, { meta: null })],
    ['an exit of an unknown kind', (id: string) => writeJobDir(id, { exit: 'pass - -\n' })],
    ['an exit with a reason not of its kind', (id: string) => writeJobDir(id, { exit: 'receipt seat-busy -\n' })],
    ['an exit with free text as detail', (id: string) => writeJobDir(id, { exit: 'no-receipt review-unavailable Seat_Busy!\n' })],
    ['an exit with a trailing field', (id: string) => writeJobDir(id, { exit: 'receipt - - x\n' })],
    ['an unreadable meta', (id: string) => { writeJobDir(id, {}); chmodSync(join(dirOf(id), 'meta'), 0o000); }],
  ])('reads unknown for %s', async (_name, make) => {
    make(ID);
    expect(await adapter.status({ requestId: ID })).toEqual({ state: 'unknown' });
  });

  it('reads unknown for a symlinked job directory, a bad request id and a throwing request', async () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(base, 'elsewhere'), dirOf());
    expect(await adapter.status({ requestId: ID })).toEqual({ state: 'unknown' });
    expect(await adapter.status({ requestId: '../x' })).toEqual({ state: 'unknown' });
    const hostile = {};
    Object.defineProperty(hostile, 'requestId', { get: () => { throw new Error('boom'); } });
    expect(await adapter.status(hostile as { requestId: string })).toEqual({ state: 'unknown' });
  });

  it('reads unknown when the status run itself fails', async () => {
    const failing: CommandExecutorPort = { run: async () => ({ exitCode: 1, signal: null, stdout: '', stderr: '' }) };
    expect(await adapterWith('/usr/bin/true', failing).status({ requestId: ID })).toEqual({ state: 'unknown' });
    const throwing: CommandExecutorPort = { run: async () => { throw new Error('down'); } };
    expect(await adapterWith('/usr/bin/true', throwing).status({ requestId: ID })).toEqual({ state: 'unknown' });
  });

  it.each([
    ['a bad request id', jobOf({ requestId: 'review-x' }, requestOf({ requestId: 'review-x' }))],
    ['a bad head', jobOf({ candidateHeadSha: 'abc' }, requestOf({ candidateHeadSha: 'abc' }))],
    ['a bad kind', jobOf({ kind: 'nope' as never }, requestOf({ kind: 'nope' as never }))],
    ['a request naming another head', { ...jobOf(), request: requestOf({ candidateHeadSha: OTHER_HEAD }) }],
    ['a request naming another attempt', jobOf({ attemptId: 'attempt-9' })],
    ['a request naming another request id', jobOf({ requestId: 'review-01JB0000000000000000000007' })],
    ['a request naming another kind', jobOf({ kind: 'pre-merge' })],
    ['a deadline that is not an integer', jobOf({ deadlineSeconds: 60.5 })],
    ['a deadline that is not a number', jobOf({ deadlineSeconds: '60' as never })],
    ['a request of 600 KiB', jobOf({}, requestOf({ briefText: 'x'.repeat(600 * 1024) }))],
  ])('refuses %s as invalid-job without touching the host', async (_name, job) => {
    expect(await adapter.start(job)).toEqual({ outcome: 'refused', reason: 'invalid-job' });
    expect(existsSync(root)).toBe(false);
  });

  it('refuses a job that is not plain data', async () => {
    const hostile = { ...jobOf() };
    Object.defineProperty(hostile, 'attemptId', { get: () => { throw new Error('boom'); }, enumerable: true });
    expect(await adapter.start(hostile as ReviewJob)).toEqual({ outcome: 'refused', reason: 'invalid-job' });
    expect(await adapter.start(null as never)).toEqual({ outcome: 'refused', reason: 'invalid-job' });
  });

  it.each([[1859], [60], [2101], [0], [-1]])('refuses a deadline of %i seconds', async (seconds) => {
    expect(await adapter.start(jobOf({ deadlineSeconds: seconds }))).toEqual({ outcome: 'refused', reason: 'deadline-out-of-range' });
    expect(existsSync(root)).toBe(false);
  });

  it('accepts the deadline bounds', async () => {
    expect((await startReserved(adapter, jobOf({ deadlineSeconds: 2100 }))).outcome).toBe('started');
    await started();
    const low = 'review-01JB0000000000000000000010';
    expect((await startReserved(adapter, jobOf({ deadlineSeconds: 1860 }, requestOf({ requestId: low })))).outcome).toBe('started');
    await started(low);
    const meta = readFileSync(join(dirOf(), 'meta'), 'utf8').split(' ');
    expect(Number(meta[1]) - Number(meta[0])).toBe(2100);
  });

  it('refuses a root that is open to group or other, or is a symlink', async () => {
    mkdirSync(root, { mode: 0o755 });
    chmodSync(root, 0o755);
    expect(await adapter.start(jobOf())).toEqual({ outcome: 'refused', reason: 'job-dir-unwritable' });
    rmSync(root, { recursive: true });
    mkdirSync(join(base, 'real'), { mode: 0o700 });
    symlinkSync(join(base, 'real'), root);
    expect(await adapter.start(jobOf())).toEqual({ outcome: 'refused', reason: 'job-dir-unwritable' });
    expect(readdirSync(join(base, 'real'))).toEqual([]);
  });

  it('refuses a root or CLI argv that is not usable', async () => {
    const badRoot = new DetachedReviewJobAdapter(new LocalExecutor(), { root: 'relative/path', cliArgv: ['/usr/bin/true'] });
    expect(await badRoot.start(jobOf())).toEqual({ outcome: 'refused', reason: 'invalid-job' });
    const badCli = new DetachedReviewJobAdapter(new LocalExecutor(), { root, cliArgv: ['node'] });
    expect(await badCli.start(jobOf())).toEqual({ outcome: 'refused', reason: 'invalid-job' });
    expect(existsSync(root)).toBe(false);
  });

  it.each([
    ['NOTOOLS\n', 'no-trusted-timeout'],
    ['ERROR\n', 'job-dir-unwritable'],
    ['NOTICKET\n', 'no-reservation'],
    ['OTHER\n', 'job-dir-exists-other-head'],
    ['garbage\n', 'job-dir-unwritable'],
    ['RUNNING 1\n', 'job-dir-unwritable'],
  ])('maps the start answer %j to the refusal %s', async (stdout, reason) => {
    const stub: CommandExecutorPort = { run: async () => ({ exitCode: 0, signal: null, stdout, stderr: '' }) };
    expect(await adapterWith('/usr/bin/true', stub).start(jobOf())).toEqual({ outcome: 'refused', reason });
  });

  it('never throws when the executor does', async () => {
    const throwing: CommandExecutorPort = { run: async () => { throw new Error('down'); } };
    expect(await adapterWith('/usr/bin/true', throwing).start(jobOf())).toEqual({ outcome: 'refused', reason: 'job-dir-unwritable' });
  });

  describe('reservations', () => {
    const reserve = (requestId: string, seatKey = 'seat-1') => adapter.reserve({ seatKey, requestId });
    const nth = (n: number): string => `review-01JB00000000000000000001${String(n).padStart(2, '0')}`;
    const slot = (name: string): string => join(root, 'slots', name);
    const nowSec = (): number => Math.floor(Date.now() / 1000);
    const RESERVED = { outcome: 'reserved' };
    const FULL = { outcome: 'full' };
    /** Moves the recorded time of a ticket or queue file into the past. */
    function age(name: string, seconds: number): void {
      const [, ...rest] = readFileSync(slot(name), 'utf8').split(' ');
      writeFileSync(slot(name), [String(nowSec() - seconds), ...rest].join(' '));
    }

    it('refuses the seventh concurrent detached review in total', async () => {
      for (let n = 0; n < 6; n += 1) {
        expect(await reserve(nth(n), `seat-${n}`)).toEqual(RESERVED);
      }
      expect(await reserve(nth(6), 'seat-6')).toEqual(FULL);
      // The slots of jobs that run count as the tickets they consumed did.
      expect((await adapter.start(jobOf({}, requestOf({ requestId: nth(0) })))).outcome).toBe('started');
      const pid = await started(nth(0));
      expect(await reserve(nth(6), 'seat-6')).toEqual(FULL);
      process.kill(-pid, 'SIGKILL');
      await until(() => adapter.status({ requestId: nth(0) }), (status) => status.state === 'died');
      expect(await reserve(nth(6), 'seat-6')).toEqual(RESERVED);
    });

    it('refuses the third concurrent detached review on one seat and still serves another seat', async () => {
      expect((await startReserved(adapter, jobOf({}, requestOf({ requestId: nth(0) })))).outcome).toBe('started');
      await started(nth(0));
      expect(await reserve(nth(1))).toEqual(RESERVED);
      for (const n of [2, 3, 4]) {
        expect(await reserve(nth(n))).toEqual(FULL);
      }
      expect(await reserve(nth(5), 'seat-2')).toEqual(RESERVED);
    });

    describe('waiting reviews that no longer ask', () => {
      /** One time for all reviews of a test, so that "the same second" stays the same while the files are written. */
      let now = 0;
      beforeEach(() => {
        now = nowSec();
      });
      /** Places a waiting review: first refused `waited` seconds ago, asked last `asked` seconds ago. */
      function waiting(n: number, waited: number, asked: number, seat = 'seat-1'): void {
        mkdirSync(join(root, 'slots'), { recursive: true, mode: 0o700 });
        const name = slot(`queue-${nth(n)}`);
        const digest = createHash('sha256').update(seat).digest('hex').slice(0, 16);
        writeFileSync(name, `${now - waited} ${digest} ${nth(n)}\n`, { mode: 0o600 });
        utimesSync(name, now - asked, now - asked);
      }

      it('a recorded queue: no job on the seat, three older reviews asked once, the fourth asks in every pass and is served', async () => {
        waiting(1, 715, 715);
        waiting(2, 710, 710);
        waiting(3, 508, 508);
        waiting(4, 501, 75);
        expect(await reserve(nth(4))).toEqual(RESERVED);
        // The others keep their places: the next one that asks goes before a newcomer.
        for (const n of [1, 2, 3]) expect(existsSync(slot(`queue-${nth(n)}`))).toBe(true);
        expect(await reserve(nth(5))).toEqual(FULL);
        expect(await reserve(nth(1))).toEqual(RESERVED);
        expect(await reserve(nth(2))).toEqual(FULL);
      });

      it('two reviews that no longer ask do not use up the total for another seat', async () => {
        for (let n = 10; n < 15; n += 1) expect(await reserve(nth(n), `seat-${n}`)).toEqual(RESERVED);
        waiting(1, 700, 700, 'seat-2');
        waiting(2, 600, 90);
        expect(await reserve(nth(2))).toEqual(RESERVED);
        expect(await reserve(nth(3), 'seat-3')).toEqual(FULL);
      });

      it('an older review that asked since the last ask of the caller, or in the same second, keeps its turn', async () => {
        for (const asked of [60, 90]) {
          rmSync(root, { recursive: true, force: true });
          waiting(1, 700, asked);
          waiting(2, 650, asked);
          waiting(3, 600, 90);
          expect(await reserve(nth(3))).toEqual(FULL);
          expect(await reserve(nth(1))).toEqual(RESERVED);
          expect(await reserve(nth(2))).toEqual(RESERVED);
        }
      });

      it('a review that asks for the first time passes over nobody', async () => {
        waiting(1, 700, 700);
        waiting(2, 600, 600);
        expect(await reserve(nth(3))).toEqual(FULL);
      });

      it('a refused ask is noted without moving the place', async () => {
        await reserve(nth(10));
        await reserve(nth(11));
        waiting(1, 700, 700);
        const placed = readFileSync(slot(`queue-${nth(1)}`), 'utf8');
        expect(await reserve(nth(1))).toEqual(FULL);
        expect(nowSec() - statSync(slot(`queue-${nth(1)}`)).mtimeMs / 1000).toBeLessThan(60);
        expect(readFileSync(slot(`queue-${nth(1)}`), 'utf8')).toBe(placed);
      });
    });

    it('a review that holds a reservation keeps it when it asks again behind waiting reviews', async () => {
      await reserve(nth(0));
      await reserve(nth(1));
      expect(await reserve(nth(2))).toEqual(FULL);
      age(`queue-${nth(2)}`, 30);
      expect(await reserve(nth(1))).toEqual(RESERVED);
      expect(existsSync(slot(`queue-${nth(1)}`))).toBe(false);
      expect(await reserve(nth(2))).toEqual(FULL);
    });

    it('grants exactly one of two concurrent reservations for the last slot', async () => {
      for (let round = 0; round < 5; round += 1) {
        rmSync(root, { recursive: true, force: true });
        await reserve(nth(0));
        const answers = await Promise.all([1, 2, 3, 4].map((n) => reserve(nth(n))));
        expect(answers.filter((answer) => answer.outcome === 'reserved')).toHaveLength(1);
      }
    });

    it('frees a reservation that no job consumed after the ticket time', async () => {
      await reserve(nth(0));
      await reserve(nth(1));
      age(`ticket-${nth(0)}`, 100);
      expect(await reserve(nth(2))).toEqual(FULL);
      age(`ticket-${nth(0)}`, 125);
      expect(await reserve(nth(2))).toEqual(RESERVED);
      expect(await adapter.start(jobOf({}, requestOf({ requestId: nth(0) })))).toEqual({ outcome: 'refused', reason: 'no-reservation' });
    });

    it('grants waiting reviews oldest first and never lets a newcomer jump the queue', async () => {
      await reserve(nth(0));
      await reserve(nth(1));
      // Asked in the order 4, 3, 2; the order of the ids is the opposite.
      for (const [n, waited] of [[4, 90], [3, 60], [2, 30]] as const) {
        expect(await reserve(nth(n))).toEqual(FULL);
        age(`queue-${nth(n)}`, waited);
      }
      // All three asked last at the same time: one that asked before the others did would be passed over.
      const lastAsk = nowSec();
      for (const n of [4, 3, 2]) utimesSync(slot(`queue-${nth(n)}`), lastAsk, lastAsk);
      rmSync(slot(`ticket-${nth(0)}`));
      expect(await reserve(nth(5))).toEqual(FULL);
      expect(await reserve(nth(2))).toEqual(FULL);
      expect(await reserve(nth(3))).toEqual(FULL);
      expect(await reserve(nth(4))).toEqual(RESERVED);
      expect(existsSync(slot(`queue-${nth(4)}`))).toBe(false);
      rmSync(slot(`ticket-${nth(1)}`));
      expect(await reserve(nth(2))).toEqual(FULL);
      expect(await reserve(nth(3))).toEqual(RESERVED);
    });

    it('records the place of a waiting review once', async () => {
      await reserve(nth(0));
      await reserve(nth(1));
      await reserve(nth(2));
      age(`queue-${nth(2)}`, 50);
      const first = readFileSync(slot(`queue-${nth(2)}`), 'utf8');
      await reserve(nth(2));
      expect(readFileSync(slot(`queue-${nth(2)}`), 'utf8')).toBe(first);
      expect(statSync(slot(`queue-${nth(2)}`)).mode & 0o777).toBe(0o600);
    });

    it('ignores and removes a queue entry that is too old or whose job has started', async () => {
      await reserve(nth(0));
      await reserve(nth(1));
      await reserve(nth(2));
      await reserve(nth(3));
      rmSync(slot(`ticket-${nth(0)}`));
      expect(await reserve(nth(4))).toEqual(FULL);
      age(`queue-${nth(2)}`, 7300);
      writeJobDir(nth(3), { exit: 'receipt - -\n' });
      expect(await reserve(nth(4))).toEqual(RESERVED);
      expect(readdirSync(join(root, 'slots')).filter((name) => name.startsWith('queue'))).toEqual([]);
    });

    it('keeps the reservation of a request that asks again', async () => {
      expect(await reserve(nth(0))).toEqual(RESERVED);
      expect(await reserve(nth(1))).toEqual(RESERVED);
      expect(await reserve(nth(0))).toEqual(RESERVED);
      expect(readdirSync(join(root, 'slots')).filter((name) => name.startsWith('ticket'))).toHaveLength(2);
    });

    it('treats an unreadable job root as full', async () => {
      mkdirSync(root, { mode: 0o700 });
      chmodSync(root, 0o755);
      expect(await reserve(ID)).toEqual(FULL);
      rmSync(root, { recursive: true });
      mkdirSync(join(base, 'real'), { mode: 0o700 });
      symlinkSync(join(base, 'real'), root);
      expect(await reserve(ID)).toEqual(FULL);
      expect(readdirSync(join(base, 'real'))).toEqual([]);
      rmSync(root);
      mkdirSync(root, { mode: 0o700 });
      symlinkSync(join(base, 'real'), join(root, 'slots'));
      expect(await reserve(ID)).toEqual(FULL);
      const answers: Awaited<ReturnType<CommandExecutorPort['run']>>[] = [
        { exitCode: 1, signal: null, stdout: 'RESERVED\n', stderr: '' },
        { exitCode: null, signal: 'SIGKILL', stdout: 'RESERVED\n', stderr: '' },
        { exitCode: 0, signal: null, stdout: 'RESERVED', stderr: '' },
        { exitCode: 0, signal: null, stdout: '', stderr: '' },
      ];
      for (const answer of answers) {
        const stub: CommandExecutorPort = { run: async () => answer };
        expect(await adapterWith('/usr/bin/true', stub).reserve({ seatKey: 's', requestId: ID })).toEqual(FULL);
      }
      const throwing: CommandExecutorPort = { run: async () => { throw new Error('down'); } };
      expect(await adapterWith('/usr/bin/true', throwing).reserve({ seatKey: 's', requestId: ID })).toEqual(FULL);
      for (const bad of [{ seatKey: '', requestId: ID }, { seatKey: 's', requestId: '../x' }, null]) {
        expect(await adapter.reserve(bad as never)).toEqual(FULL);
      }
    });

    it('counts what it cannot read as occupied and never deletes it', async () => {
      await reserve(nth(0), 'seat-0');
      const broken = ['ticket-x', 'queue-x', `ticket-${nth(20)}`, `queue-${nth(21)}`];
      writeFileSync(slot(broken[0]!), 'garbage\n');
      writeFileSync(slot(broken[1]!), `${nowSec() - 9000} abc ${nth(9)}\n`);
      symlinkSync('/dev/null', slot(broken[2]!));
      mkdirSync(slot(broken[3]!));
      expect(await reserve(nth(1), 'seat-1')).toEqual(RESERVED);
      expect(await reserve(nth(2), 'seat-2')).toEqual(FULL);
      expect(readdirSync(join(root, 'slots'))).toEqual(expect.arrayContaining(broken));
    });

    it('counts a job directory without a readable record until its deadline must have passed', async () => {
      for (let n = 0; n < 6; n += 1) {
        writeJobDir(nth(n), { meta: n === 0 ? null : 'garbage\n' });
      }
      expect(await reserve(ID)).toEqual(FULL);
      const past = nowSec() - 2400;
      utimesSync(dirOf(nth(0)), past, past);
      expect(await reserve(ID)).toEqual(RESERVED);
    });

    it('does not count jobs that ended', async () => {
      const now = nowSec();
      writeJobDir(nth(0), { exit: 'receipt - -\n', pid: '999999' });
      writeJobDir(nth(1), { pid: '999999' });
      writeJobDir(nth(2), { start: now - 100 });
      writeJobDir(nth(3), { start: now - 2200, deadline: now - 100 });
      writeJobDir(nth(4), { start: now - 5 });
      writeJobDir(nth(5), { start: now - 5 });
      for (let n = 10; n < 14; n += 1) {
        expect(await reserve(nth(n), `seat-${n}`)).toEqual(RESERVED);
      }
      // Two jobs inside their start grace and four tickets.
      expect(await reserve(nth(14), 'seat-14')).toEqual(FULL);
    });

    it('counts a job past its deadline until its process is gone', async () => {
      expect((await startReserved(adapter, jobOf({}, requestOf({ requestId: nth(0) })))).outcome).toBe('started');
      const pid = await started(nth(0));
      const now = nowSec();
      writeFileSync(join(dirOf(nth(0)), 'meta'), `${now - 2000} ${now - 10} ${nth(0)} attempt-1 ${HEAD} code-review\n`);
      expect(await reserve(nth(1))).toEqual(RESERVED);
      expect(await reserve(nth(2))).toEqual(FULL);
      process.kill(-pid, 'SIGKILL');
      await until(() => existsSync(`/proc/${pid}`), (alive) => !alive);
      expect(await reserve(nth(2))).toEqual(RESERVED);
    });

    it.each([
      ['an empty', ''],
      ['a malformed', 'garbage\n'],
      ['a complete', 'receipt - -\n'],
    ])('counts a live job beside %s exit record', async (_name, exit) => {
      expect((await startReserved(adapter, jobOf({}, requestOf({ requestId: nth(0) })))).outcome).toBe('started');
      const pid = await started(nth(0));
      writeFileSync(join(dirOf(nth(0)), 'exit'), exit);
      expect(await reserve(nth(1))).toEqual(RESERVED);
      expect(await reserve(nth(2))).toEqual(FULL);
      process.kill(-pid, 'SIGKILL');
      await until(() => existsSync(`/proc/${pid}`), (alive) => !alive);
      expect(await reserve(nth(2))).toEqual(RESERVED);
    });

    /** A job that starts `reviewer` in a session of its own, records it as the job verb does, and is then killed alone. */
    async function deadJobWithReviewer(reviewer: string, born = '$(cut -d" " -f22 /proc/$g/stat)'): Promise<number> {
      const cli = fakeCli('reviewing.sh', `cat > /dev/null; setsid ${reviewer} </dev/null >/dev/null 2>&1 & g=$!; sleep 0.3
echo "$g ${born}" > "$7/reviewers.tmp"; mv "$7/reviewers.tmp" "$7/reviewers"; exec sleep 30`);
      expect((await startReserved(adapterWith(cli), jobOf({}, requestOf({ requestId: nth(0) })))).outcome).toBe('started');
      const pid = await started(nth(0));
      const record = join(dirOf(nth(0)), 'reviewers');
      await until(() => existsSync(record), (ok) => ok);
      const group = Number(readFileSync(record, 'utf8').split(' ')[0]);
      pids.push(group);
      process.kill(-pid, 'SIGKILL');
      await until(() => existsSync(`/proc/${pid}`), (alive) => !alive);
      return group;
    }
    const groupAlive = (group: number): boolean => {
      try {
        process.kill(-group, 0);
        return true;
      } catch {
        return false;
      }
    };

    it('ends the reviewer a dead job left, and only then reads the job as died', async () => {
      const group = await deadJobWithReviewer('sleep 30');
      expect(groupAlive(group)).toBe(true);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('running');
      expect((await until(() => adapter.status({ requestId: nth(0) }), (s) => s.state !== 'running')).state).toBe('died');
      expect(groupAlive(group)).toBe(false);
    });

    it('sends TERM first and lets the reviewer finish its own stop, reading the job as running until then', async () => {
      const stopped = join(base, 'stopped');
      const reviewer = fakeCli('trapper.sh', `trap 'sleep 1; echo done > ${stopped}; exit 0' TERM; while :; do sleep 0.1; done`);
      const group = await deadJobWithReviewer(reviewer);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('running');
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('running');
      expect((await until(() => adapter.status({ requestId: nth(0) }), (s) => s.state !== 'running')).state).toBe('died');
      expect(readFileSync(stopped, 'utf8')).toBe('done\n');
      expect(groupAlive(group)).toBe(false);
    });

    it('kills a reviewer that ignores TERM only once the grace is over', async () => {
      const group = await deadJobWithReviewer(fakeCli('deaf.sh', `trap '' TERM; while :; do sleep 0.1; done`));
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('running');
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('running');
      expect(groupAlive(group)).toBe(true);
      writeFileSync(join(dirOf(nth(0)), `term-${group}`), `${nowSec() - 60}\n`);
      expect((await until(() => adapter.status({ requestId: nth(0) }), (s) => s.state !== 'running')).state).toBe('died');
      expect(groupAlive(group)).toBe(false);
    });

    it('keeps the slot of a dead job while a group without its leader remains, and does not signal it', async () => {
      const group = await deadJobWithReviewer(`sh -c 'sleep 30 & sleep 0.6'`);
      await until(() => existsSync(`/proc/${group}`), (alive) => !alive);
      expect(await reserve(nth(1))).toEqual(RESERVED);
      expect(await reserve(nth(2))).toEqual(FULL);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('running');
      expect(groupAlive(group)).toBe(true);
      process.kill(-group, 'SIGKILL');
      await until(() => groupAlive(group), (alive) => !alive);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('died');
      expect(await reserve(nth(2))).toEqual(RESERVED);
    });

    it('neither signals nor counts a recorded pid that now belongs to another process', async () => {
      const group = await deadJobWithReviewer('sleep 30', '1');
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('died');
      expect(await reserve(nth(1))).toEqual(RESERVED);
      expect(await reserve(nth(2))).toEqual(RESERVED);
      expect(groupAlive(group)).toBe(true);
    });

    /** Rewrites the record of job 0 so that its deadline passed `seconds` ago. */
    function deadlinePassed(seconds: number): void {
      const deadline = nowSec() - seconds;
      writeFileSync(join(dirOf(nth(0)), 'meta'), `${deadline - 1900} ${deadline} ${nth(0)} attempt-1 ${HEAD} code-review\n`);
    }

    it('waits for a group without its leader only until the grace after the deadline is over, and never signals it', async () => {
      const group = await deadJobWithReviewer(`sh -c 'sleep 30 & sleep 0.6'`);
      await until(() => existsSync(`/proc/${group}`), (alive) => !alive);
      expect(await reserve(nth(1))).toEqual(RESERVED);
      deadlinePassed(60);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('running');
      expect(await reserve(nth(2))).toEqual(FULL);
      deadlinePassed(180);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('timeout');
      expect(await reserve(nth(2))).toEqual(RESERVED);
      expect(groupAlive(group)).toBe(true);
      expect(readdirSync(dirOf(nth(0))).filter((name) => name.startsWith('term-'))).toEqual([]);
    });

    it('past that grace still ends a reviewer that ignores TERM, but reads the job as timed out at once', async () => {
      const group = await deadJobWithReviewer(fakeCli('deaf.sh', `trap '' TERM; while :; do sleep 0.1; done`));
      deadlinePassed(180);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('timeout');
      expect(groupAlive(group)).toBe(true);
      writeFileSync(join(dirOf(nth(0)), `term-${group}`), `${nowSec() - 60}\n`);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('timeout');
      await until(() => groupAlive(group), (alive) => !alive);
      expect(groupAlive(group)).toBe(false);
    });

    it('guard: a recorded pid that now belongs to another process is not signalled past that grace either', async () => {
      const group = await deadJobWithReviewer('sleep 30', '1');
      deadlinePassed(180);
      expect((await adapter.status({ requestId: nth(0) })).state).toBe('timeout');
      expect(readdirSync(dirOf(nth(0))).filter((name) => name.startsWith('term-'))).toEqual([]);
      expect(groupAlive(group)).toBe(true);
    });

    it('waits for a held lock and takes over one whose holder is gone', async () => {
      await reserve(nth(0));
      const hold = (seconds: number): string => slot(`lock/${nowSec() - seconds}-1-${nth(9)}`);
      const live = hold(5);
      mkdirSync(live, { recursive: true });
      expect(await reserve(nth(1))).toEqual(FULL);
      expect(existsSync(live)).toBe(true);
      rmSync(live, { recursive: true });
      const gone = hold(500);
      mkdirSync(gone);
      expect(await reserve(nth(1))).toEqual(RESERVED);
      expect(readdirSync(slot('lock'))).toEqual([]);
      expect(readdirSync(join(root, 'slots')).filter((name) => name.startsWith('.'))).toEqual([]);
    }, 20_000);

    it('refuses to start a review without a live reservation', async () => {
      const refused = { outcome: 'refused', reason: 'no-reservation' };
      expect(await adapter.start(jobOf())).toEqual(refused);
      expect(existsSync(dirOf())).toBe(false);
      await reserve(ID);
      age(`ticket-${ID}`, 125);
      expect(await adapter.start(jobOf())).toEqual(refused);
      // A reservation is used once.
      expect((await startReserved(adapter, jobOf())).outcome).toBe('started');
      const pid = await started();
      process.kill(-pid, 'SIGKILL');
      rmSync(dirOf(), { recursive: true, force: true });
      expect(await adapter.start(jobOf())).toEqual(refused);
    });

    it('stores ids, times and a digest of the seat key only', async () => {
      await reserve(ID, 'seat with a name/and path');
      expect(readFileSync(slot(`ticket-${ID}`), 'utf8')).toMatch(new RegExp(`^\\d+ [0-9a-f]{16} ${ID}\\n$`));
    });
  });

  describe('the launcher that gives a job a process scope of its own', () => {
    const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/none', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/none' };
    function launchedWith(launcherArgv: readonly string[] | undefined, env: Record<string, string> = ENV): DetachedReviewJobAdapter {
      const cli = fakeCli('dumper.sh', 'cat > "$7/stdin.copy"; env > "$7/env.tmp"; mv "$7/env.tmp" "$7/env.dump"; exec sleep 30');
      const cliArgv = [cli, '--state-dir', join(base, 'state')];
      return new DetachedReviewJobAdapter(new LocalExecutor(), { root, cliArgv, env, ...(launcherArgv === undefined ? {} : { launcherArgv }) });
    }
    /** The environment the job's CLI was started with, once it has started. */
    async function jobEnvironment(): Promise<string> {
      const dump = join(dirOf(), 'env.dump');
      await until(() => existsSync(dump), (there) => there);
      await started();
      return readFileSync(dump, 'utf8');
    }

    it('starts the job through the launcher, once, and reads it as running', async () => {
      const log = join(base, 'launched');
      const launcher = fakeCli('launcher.sh', `[ "$1" = -- ] || exit 1; shift; echo "$1" >> ${log}; LAUNCHED=yes exec "$@"`);
      const target = launchedWith([launcher, '--']);
      expect((await startReserved(target, jobOf())).outcome).toBe('started');
      expect(await jobEnvironment()).toContain('LAUNCHED=yes\n');
      expect(readFileSync(log, 'utf8')).toBe('true\nsh\n');
      expect(existsSync(join(dirOf(), 'no-launcher'))).toBe(false);
      // A start that finds the job there tries no launcher.
      expect((await target.start(jobOf())).outcome).toBe('already-running');
      expect(readFileSync(log, 'utf8')).toBe('true\nsh\n');
      expect(JSON.parse(readFileSync(join(dirOf(), 'stdin.copy'), 'utf8'))).toEqual(requestOf());
      expect((await target.status({ requestId: ID })).state).toBe('running');
    });

    it.each([
      ['is missing', () => ['/nonexistent/launcher']],
      ['fails', () => [fakeCli('failing.sh', '[ "$1" = true ] && exit 1; LAUNCHED=yes exec "$@"')]],
      ['hangs', () => [fakeCli('hanging.sh', '[ "$1" = true ] && exec sleep 60; LAUNCHED=yes exec "$@"')]],
    ])('starts the job without a launcher that %s', async (_name, launcherOf) => {
      const target = launchedWith(launcherOf());
      expect((await startReserved(target, jobOf())).outcome).toBe('started');
      expect(await jobEnvironment()).not.toContain('LAUNCHED');
      expect(existsSync(join(dirOf(), 'no-launcher'))).toBe(true);
      expect((await target.status({ requestId: ID })).state).toBe('running');
    }, 30_000);

    /** Rewrites the job's record as if it had been started `seconds` ago. */
    function startedAgo(seconds: number): void {
      const start = Math.floor(Date.now() / 1000) - seconds;
      writeFileSync(join(dirOf(), 'meta'), `${start} ${start + 1860} ${ID} attempt-1 ${HEAD} code-review\n`);
    }

    it('starts nothing when the launcher works in its trial and then fails', async () => {
      const target = launchedWith([fakeCli('once.sh', `[ "$1" = true ] && exit 0; echo > ${join(base, 'over')}; exit 1`)]);
      expect((await startReserved(target, jobOf())).outcome).toBe('started');
      await until(() => existsSync(join(base, 'over')), (over) => over);
      expect((await target.status({ requestId: ID })).state).toBe('running');
      startedAgo(31);
      expect((await target.status({ requestId: ID })).state).toBe('died');
      expect(readdirSync(dirOf()).sort()).toEqual(['meta', 'ticket']);
    });

    // 25 seconds are within the reader's grace of 30: the job gives up first, so none that reads as died can begin.
    it.each([[25, 'running'], [31, 'died']])('a job that its launcher holds back for %i seconds starts nothing', async (seconds, state) => {
      const [held, go, over] = ['held', 'go', 'over'].map((name) => join(base, name)) as [string, string, string];
      const launcher = fakeCli('stalling.sh', `[ "$1" = true ] && exit 0
echo > ${held}; n=0; while [ ! -e ${go} ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n + 1)); done; "$@"; echo > ${over}`);
      const target = launchedWith([launcher]);
      expect((await startReserved(target, jobOf())).outcome).toBe('started');
      await until(() => existsSync(held), (there) => there);
      startedAgo(seconds);
      expect((await target.status({ requestId: ID })).state).toBe(state);
      writeFileSync(go, '');
      const pid = join(dirOf(), 'pid');
      await until(() => existsSync(over) || existsSync(pid), (done) => done);
      if (existsSync(pid) && !existsSync(over)) await started();
      expect(existsSync(over)).toBe(true);
      expect(readdirSync(dirOf()).sort()).toEqual(['meta', 'ticket']);
      expect((await target.status({ requestId: ID })).state).toBe(state);
    });

    it('a job that comes up in time after a short wait still runs', async () => {
      const launcher = fakeCli('slow.sh', `[ "$1" = true ] && exit 0; while [ ! -e ${join(base, 'go')} ]; do sleep 0.1; done; exec "$@"`);
      expect((await startReserved(launchedWith([launcher]), jobOf())).outcome).toBe('started');
      startedAgo(5);
      writeFileSync(join(base, 'go'), '');
      expect(await jobEnvironment()).toContain('PATH=');
    });

    it('keeps the variables that lead to the service manager from the job', async () => {
      expect((await startReserved(launchedWith(undefined), jobOf())).outcome).toBe('started');
      expect(await jobEnvironment()).not.toMatch(/XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS/);
    });

    it('refuses a launcher word that the shell would split or expand', async () => {
      for (const word of ['a b', '*', '$HOME', '']) {
        expect(await startReserved(launchedWith([word]), jobOf())).toEqual({ outcome: 'refused', reason: 'invalid-job' });
      }
      expect(existsSync(dirOf())).toBe(false);
    });

    it('runs the job outside the process scope of its starter where a user manager exists', async (ctx) => {
      const env: Record<string, string> = { PATH: ENV.PATH };
      const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${String(process.getuid?.())}`;
      if (existsSync(`${runtime}/bus`)) env.XDG_RUNTIME_DIR = runtime;
      const probe = await new LocalExecutor().run([...AGY_LANE_JOB_DEFAULT_LAUNCHER, 'true'], { env, timeoutMs: 4_000 });
      if (probe.exitCode !== 0) {
        process.stderr.write(`SKIP ${ctx.task.name}: no process scope can be started here\n`);
        ctx.skip('no process scope can be started here');
      }
      expect((await startReserved(launchedWith(AGY_LANE_JOB_DEFAULT_LAUNCHER, env), jobOf())).outcome).toBe('started');
      const jobGroup = readFileSync(`/proc/${await started()}/cgroup`, 'utf8');
      expect(jobGroup).toContain('.scope');
      expect(jobGroup).not.toBe(readFileSync('/proc/self/cgroup', 'utf8'));
    }, 30_000);
  });

  describe('a start that is ended or refused while it holds its new directory', () => {
    const real = (name: string): string => `/usr/bin/${name}`;
    const there = async (name: string): Promise<void> => {
      await until(() => existsSync(join(base, name)), (ok) => ok);
      expect(existsSync(join(base, name)), name).toBe(true);
    };
    /** Shell text that notes `name` and then waits for the test, or for the end of its base directory. */
    const hold = (name: string): string =>
      `: > "${base}/${name}"; while [ ! -e "${base}/release" ] && [ -d "${base}" ]; do sleep 0.05; done`;
    /** The real start script, run by this test so that it knows the pid and holds its stdin. `bin` shadows commands. */
    async function startScript(bin: Readonly<Record<string, string>>, launcher?: string) {
      let argv: readonly string[] = [];
      const spy: CommandExecutorPort = {
        run: async (call) => {
          argv = call;
          return { exitCode: 0, signal: null, stdout: 'ERROR\n', stderr: '' };
        },
      };
      const cliArgv = [join(base, 'sleeper.sh'), '--state-dir', join(base, 'state')];
      await new DetachedReviewJobAdapter(spy, { root, cliArgv, ...(launcher === undefined ? {} : { launcherArgv: [launcher] }) }).start(jobOf());
      mkdirSync(join(base, 'bin'));
      for (const [name, body] of Object.entries(bin)) writeFileSync(join(base, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      expect(await adapter.reserve({ seatKey: 'seat-1', requestId: ID })).toEqual({ outcome: 'reserved' });
      const child = spawn(argv[0]!, argv.slice(1), {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: `${join(base, 'bin')}:/usr/bin:/bin` },
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      const ended = new Promise<{ code: number | null; stdout: string }>((resolve) => child.on('close', (code) => resolve({ code, stdout })));
      /** Signals the one process this test started, after a check that it still is that one. */
      const signal = (name: 'SIGTERM' | 'SIGINT' | 'SIGHUP'): void => {
        expect(readFileSync(`/proc/${child.pid}/cmdline`, 'utf8')).toContain(root);
        child.kill(name);
      };
      return { child, ended, signal };
    }
    const release = (): void => writeFileSync(join(base, 'release'), '');

    it.each([['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const)(
      'ends on %s, removes its directory, and neither answers nor launches anything',
      async (name, code) => {
        const launcher = fakeCli('launcher.sh', `if [ "$1" = true ]; then ${hold('probing')}; else : > "${base}/launched"; fi\nexec "$@"`);
        const start = await startScript({}, launcher);
        start.child.stdin.end('{}');
        await there('probing');
        start.signal(name);
        release();
        expect(await start.ended).toEqual({ code, stdout: '' });
        expect(existsSync(dirOf())).toBe(false);
        expect(existsSync(join(base, 'launched'))).toBe(false);
      },
    );

    it('removes the directory when the signal comes before the start has noted that it made it', async () => {
      const start = await startScript({ mkdir: `${real('mkdir')} "$@" || exit\nif [ "$1" = -m ]; then ${hold('made')}; fi` });
      start.child.stdin.end('{}');
      await there('made');
      start.signal('SIGTERM');
      release();
      expect(await start.ended).toEqual({ code: 143, stdout: '' });
      expect(existsSync(dirOf())).toBe(false);
    });

    it('a start that failed does not remove the directory of a later start of the same request', async () => {
      const start = await startScript({
        mv: `case "$*" in */meta) exit 1;; esac\nexec ${real('mv')} "$@"`,
        cat: `: > "${base}/draining"\nexec ${real('cat')}`,
      });
      await there('draining');
      // The first start has failed and waits for the end of its request. Until it is over no other one gets the id.
      const during = await startReserved(adapter, jobOf());
      start.child.stdin.end('{}');
      expect(await start.ended).toEqual({ code: 0, stdout: 'ERROR\n' });
      if (during.outcome === 'refused') expect((await startReserved(adapter, jobOf())).outcome).toBe('started');
      await started();
      expect((await adapter.status({ requestId: ID })).state).toBe('running');
      expect(during).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
    });

    it('a refused start leaves a directory it did not make', async () => {
      writeJobDir(ID, { meta: 'not a record\n' });
      const start = await startScript({});
      start.child.stdin.end('{}');
      expect(await start.ended).toEqual({ code: 0, stdout: 'OTHER\n' });
      expect(readdirSync(dirOf())).toEqual(['meta']);
    });
  });

  describe('what the recorded process shows', () => {
    const NO_ARGUMENTS: ShownProcess = { args: [], state: 'R' };
    const nowSec = (): number => Math.floor(Date.now() / 1000);
    /** The pid is that of this test process: it is there, and a script that signalled it would end the test. */
    const showing = (shown: ShownProcess): DetachedReviewJobAdapter =>
      adapterWith('/usr/bin/true', withProcessTable(new LocalExecutor(), base, process.pid, shown));
    const jobStarted = (secondsAgo: number, id = ID): void =>
      writeJobDir(id, { start: nowSec() - secondsAgo, deadline: nowSec() - secondsAgo + 1860, pid: String(process.pid) });

    it('reads a job whose process shows no arguments yet as running and leaves its request', async () => {
      jobStarted(5);
      writeFileSync(join(dirOf(), 'request'), SECRET_BODY);
      expect((await showing(NO_ARGUMENTS).status({ requestId: ID })).state).toBe('running');
      expect(existsSync(join(dirOf(), 'request'))).toBe(true);
    });

    it('reads a job whose process still shows no arguments after the start grace as died', async () => {
      jobStarted(31);
      expect((await showing(NO_ARGUMENTS).status({ requestId: ID })).state).toBe('died');
    });

    it('after the start grace, a process without arguments does not hide a reviewer that is still there', async () => {
      const reviewer = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
      const ended = new Promise((resolve) => reviewer.on('exit', resolve));
      try {
        jobStarted(31);
        writeFileSync(join(dirOf(), 'reviewers'), `${reviewer.pid} 1\n`);
        expect((await showing(NO_ARGUMENTS).status({ requestId: ID })).state).toBe('running');
      } finally {
        reviewer.kill('SIGKILL');
        await ended;
      }
      expect((await showing(NO_ARGUMENTS).status({ requestId: ID })).state).toBe('died');
    });

    it('reads a job whose process shows no arguments as timeout once its deadline has passed', async () => {
      writeJobDir(ID, { meta: `${nowSec() - 1861} ${nowSec() - 1} ${ID} attempt-1 ${HEAD} code-review\n`, pid: String(process.pid) });
      expect((await showing(NO_ARGUMENTS).status({ requestId: ID })).state).toBe('timeout');
    });

    it.each<[string, (dir: string) => ShownProcess, string]>([
      ['names the job directory', (dir) => ({ args: ['timeout', dir], state: 'S' }), 'running'],
      ['has ended but is not collected', () => ({ args: [], state: 'Z' }), 'died'],
      ['belongs to another program', () => ({ args: ['sleep', '60'], state: 'S' }), 'died'],
      ['only contains the job directory in a longer argument', (dir) => ({ args: ['cat', `${dir}/meta`], state: 'S' }), 'died'],
      ['has only empty arguments', () => ({ args: ['', ''], state: 'S' }), 'died'],
      ['cannot be read', () => ({ args: null, state: 'S' }), 'died'],
    ])('within the start grace, a process that %s decides at once', async (_name, shown, state) => {
      jobStarted(5);
      expect((await showing(shown(dirOf())).status({ requestId: ID })).state).toBe(state);
    });

    it('a job whose process shows no arguments holds its slot until the start grace is over', async () => {
      const jobs = Array.from({ length: 6 }, (_, n) => `review-01JB000000000000000000001${n}`);
      for (const id of jobs) jobStarted(5, id);
      const target = showing(NO_ARGUMENTS);
      const next = { seatKey: 'seat-1', requestId: ID };
      expect(await target.reserve(next)).toEqual({ outcome: 'full' });
      const start = nowSec() - 31;
      for (const id of jobs) writeFileSync(join(dirOf(id), 'meta'), `${start} ${start + 1860} ${id} attempt-1 ${HEAD} code-review\n`);
      expect(await target.reserve(next)).toEqual({ outcome: 'reserved' });
    });
  });

  /** A job directory as the start script and the job's own process leave it. */
  function writeJobDir(
    id: string,
    parts: { start?: number; deadline?: number; meta?: string | null; pid?: string; exit?: string },
  ): void {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const dir = dirOf(id);
    mkdirSync(dir, { mode: 0o700 });
    const now = Math.floor(Date.now() / 1000);
    const meta = parts.meta === undefined
      ? `${parts.start ?? now} ${parts.deadline ?? now + 1900} ${id} attempt-1 ${HEAD} code-review\n`
      : parts.meta;
    if (meta !== null) writeFileSync(join(dir, 'meta'), meta);
    if (parts.pid !== undefined) writeFileSync(join(dir, 'pid'), `${parts.pid}\n`);
    if (parts.exit !== undefined) writeFileSync(join(dir, 'exit'), parts.exit);
  }
});

describe('review job exit records', () => {
  it('formats and parses exits by kind', () => {
    expect(formatReviewJobExit({ kind: 'receipt', reason: null, detail: null })).toBe('receipt - -\n');
    expect(formatReviewJobExit({ kind: 'refused', reason: 'not-independent', detail: 'seat-busy' })).toBe('refused not-independent seat-busy\n');
    expect(parseReviewJobExitFields('error', 'threw', '-')).toEqual({ kind: 'error', reason: 'threw', detail: null });
    expect(parseReviewJobExitFields('refused', 'not-independent', 'seat-busy')).toEqual({ kind: 'refused', reason: 'not-independent', detail: 'seat-busy' });
  });

  it.each([
    ['receipt', 'seat-busy', '-'],
    ['receipt', '-', 'seat-busy'],
    ['no-receipt', '-', '-'],
    ['no-receipt', 'not-independent', '-'],
    ['refused', 'review-unavailable', '-'],
    ['error', 'seat-busy', '-'],
    ['verdict', '-', '-'],
    ['no-receipt', 'review-unavailable', 'Free text'],
  ])('refuses the exit %s %s %s', (kind, reason, detail) => {
    expect(parseReviewJobExitFields(kind, reason, detail)).toBeNull();
  });
});
