// PASSTIME-A: the detached review job adapter against a real local shell.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReviewJob } from '../../../application/ports/out/ReviewJobPort.out-port.js';
import type { ReviewRequest } from '../../../application/ports/out/ReviewRequestPort.out-port.js';
import {
  DetachedReviewJobAdapter,
  formatReviewJobExit,
  parseReviewJobExitFields,
} from '../DetachedReviewJobAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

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

describe('DetachedReviewJobAdapter', () => {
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
    const result = await adapter.start(jobOf());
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
    expect((await dumper.start(jobOf())).outcome).toBe('started');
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
    expect((await adapter.start(jobOf({}, request))).outcome).toBe('started');
    await started();
    const copy = join(dirOf(), 'stdin.copy');
    const text = await until(() => (existsSync(copy) ? readFileSync(copy, 'utf8') : ''), (t) => t.length >= JSON.stringify(request).length);
    expect(text).toBe(JSON.stringify(request));
    expect(readdirSync(dirOf()).filter((name) => name.startsWith('request'))).toEqual([]);
  });

  it('refuses a second start for the same request id on another head', async () => {
    expect((await adapter.start(jobOf())).outcome).toBe('started');
    await started();
    const other = requestOf({ candidateHeadSha: OTHER_HEAD });
    expect(await adapter.start(jobOf({}, other))).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
    expect(await adapter.start(jobOf({}, requestOf({ attemptId: 'attempt-2' })))).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
    expect(await adapter.start(jobOf({}, requestOf({ kind: 'pre-merge' })))).toEqual({ outcome: 'refused', reason: 'job-dir-exists-other-head' });
    expect((await adapter.status({ requestId: ID })).state).toBe('running');
  });

  it('answers already-running for the same request id, attempt, head and kind', async () => {
    const first = await adapter.start(jobOf());
    expect(first.outcome).toBe('started');
    await started();
    const second = await adapter.start(jobOf());
    expect(second.outcome).toBe('already-running');
    expect(readdirSync(root)).toEqual([ID]);
  });

  it('lets exactly one of two drivers starting the same request run the job', async () => {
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
    expect((await finisher.start(jobOf())).outcome).toBe('started');
    const status = await until(() => finisher.status({ requestId: ID }), (s) => s.state === 'finished');
    expect(status).toMatchObject({ state: 'finished', exit: { kind: 'no-receipt', reason: 'review-unavailable', detail: 'seat-busy' } });
    const sleepingId = 'review-01JB0000000000000000000001';
    await adapter.start(jobOf({}, requestOf({ requestId: sleepingId })));
    await started(sleepingId);
    expect((await adapter.status({ requestId: sleepingId })).state).toBe('running');
  });

  it('reads died when the process is gone without an exit file', async () => {
    const crasher = adapterWith(fakeCli('crasher.sh', 'cat > /dev/null; exit 3'));
    expect((await crasher.start(jobOf())).outcome).toBe('started');
    const status = await until(() => crasher.status({ requestId: ID }), (s) => s.state === 'died');
    expect(status.state).toBe('died');
    const killedId = 'review-01JB0000000000000000000002';
    await adapter.start(jobOf({}, requestOf({ requestId: killedId })));
    const pid = await started(killedId);
    process.kill(-pid, 'SIGKILL');
    expect((await until(() => adapter.status({ requestId: killedId }), (s) => s.state === 'died')).state).toBe('died');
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

  it('reads timeout once the deadline has passed', async () => {
    const now = Math.floor(Date.now() / 1000);
    writeJobDir(ID, { start: now - 2000, deadline: now - 10 });
    expect(await adapter.status({ requestId: ID })).toMatchObject({ state: 'timeout' });
    const liveId = 'review-01JB0000000000000000000005';
    await adapter.start(jobOf({}, requestOf({ requestId: liveId })));
    await started(liveId);
    expect((await adapter.status({ requestId: liveId })).state).toBe('running');
    const meta = join(dirOf(liveId), 'meta');
    writeFileSync(meta, `${now - 2000} ${now - 10} ${liveId} attempt-1 ${HEAD} code-review\n`);
    expect((await adapter.status({ requestId: liveId })).state).toBe('timeout');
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
    expect((await quick.start(jobOf())).outcome).toBe('started');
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
    await adapter.start(jobOf());
    await started();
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
    expect((await adapter.start(jobOf({ deadlineSeconds: 2100 }))).outcome).toBe('started');
    await started();
    const low = 'review-01JB0000000000000000000010';
    expect((await adapter.start(jobOf({ deadlineSeconds: 1860 }, requestOf({ requestId: low })))).outcome).toBe('started');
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
