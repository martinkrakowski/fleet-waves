// What a per-job poll does with the recorded process of a job, with the real script: a process is signalled only when
// it is identified as the job's own, and one that cannot be identified is waited for, for a bounded time.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, type DetachedPollResult } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { withProcessTable, type ShownProcess } from './process-table-fake.js';

const REF = 'a'.repeat(24) + '-c0';
const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('the recorded process of a gate job', { timeout: 30_000 }, () => {
  let base: string;
  let dir: string;
  let standIn: ChildProcess;
  let ended: Promise<NodeJS.Signals | null>;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-presence-'));
    dir = join(base, 'state', REF);
    mkdirSync(dir, { recursive: true });
    for (const name of ['stdout', 'stderr']) writeFileSync(join(dir, name), '');
    // A process group of its own, which a wrong signal would end.
    standIn = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
    ended = new Promise((resolve) => standIn.on('exit', (_code, signal) => resolve(signal)));
  });
  afterEach(async () => {
    standIn.kill('SIGKILL');
    await ended;
    rmSync(base, { recursive: true, force: true });
  });

  /** The signals other than the probe `-0` that the script sent, as `kill` got them. */
  const sent = (): string[] => (existsSync(join(base, 'kills')) ? readFileSync(join(base, 'kills'), 'utf8').trim().split('\n') : []);
  const overdue = { state: 'done', run: { exitCode: null, errorCode: 'timeout' } };

  /**
   * One read of a job whose deadline was `overdueBy` seconds ago. The `kill` put before the script only notes what it
   * is given; `exists` decides what the probe answers.
   */
  async function read(overdueBy: number, shown: ShownProcess, over: { pid?: string; exists?: boolean } = {}): Promise<DetachedPollResult> {
    const deadline = nowSec() - overdueBy;
    writeFileSync(join(dir, 'meta'), `${deadline - 600} ${deadline} \n`);
    writeFileSync(join(dir, 'pid'), `${over.pid ?? standIn.pid}\n`);
    const kill = `kill() { [ "$1" = -0 ] && return ${over.exists === false ? '1' : '0'}; echo "$*" >> "${base}/kills"; }`;
    const local = new LocalExecutor();
    const noted: CommandExecutorPort = {
      run: (argv, options) =>
        local.run(argv.map((part, at) => (at === 2 && argv[3] === 'fleet-gate-poll' ? `${kill}\n${part}` : part)), options),
    };
    const jobs = new DetachedGateJobs(withProcessTable(noted, base, standIn.pid!, shown), { root: join(base, 'state'), diedRetryCount: 0 });
    return jobs.poll({ jobRef: REF, mode: 'read', key: 'b'.repeat(64), timeoutMs: 600_000, argv: [], maxOutputBytes: 1000 });
  }

  const OPAQUE: ShownProcess = { args: null, state: 'S' };

  it('does not signal a process that cannot be identified, and reads the job as running just past its deadline', async () => {
    expect((await read(5, OPAQUE)).state).toBe('running');
    expect(sent()).toEqual([]);
    expect(existsSync(join(dir, 'timed-out'))).toBe(false);
  });

  it('ends that wait with the timeout, still without a signal', async () => {
    expect(await read(121, OPAQUE)).toMatchObject(overdue);
    expect(sent()).toEqual([]);
    expect(existsSync(join(dir, 'timed-out'))).toBe(true);
    // The mark stands: a later read answers the same whatever the process shows.
    expect(await read(-600, OPAQUE)).toMatchObject(overdue);
  });

  it('reads the job as running before its deadline while its process cannot be identified', async () => {
    expect((await read(-600, OPAQUE)).state).toBe('running');
    expect((await read(-600, { args: [], state: 'S' })).state).toBe('running');
  });

  it('kills the group of a process that names the job directory at the deadline', async () => {
    expect(await read(5, { args: ['sh', dir], state: 'S' })).toMatchObject(overdue);
    expect(sent()).toEqual([`-s KILL -- -${standIn.pid}`]);
  });

  it.each<[string, ShownProcess, boolean]>([
    ['belongs to another program', { args: ['sleep', '60'], state: 'S' }, true],
    ['has ended but is not collected', { args: [], state: 'Z' }, true],
    ['is gone', OPAQUE, false],
  ])('ends the job at once, without a signal, when its pid %s', async (_name, shown, exists) => {
    expect(await read(-600, shown, { exists })).toMatchObject({ state: 'done', run: { exitCode: null, errorCode: 'spawn-error' } });
    expect(await read(5, shown, { exists })).toMatchObject(overdue);
    expect(sent()).toEqual([]);
  });

  it.each(['0', '-1', '1', '007', 'x'])('never signals for the recorded pid %s', async (pid) => {
    expect((await read(5, OPAQUE, { pid })).state).toBe('running');
    expect(await read(121, OPAQUE, { pid })).toMatchObject(overdue);
    expect(sent()).toEqual([]);
  });

  it('leaves a live process group alone when its arguments cannot be read, with the real kill', async () => {
    const deadline = nowSec() - 5;
    writeFileSync(join(dir, 'meta'), `${deadline - 600} ${deadline} \n`);
    writeFileSync(join(dir, 'pid'), `${standIn.pid}\n`);
    const jobs = new DetachedGateJobs(withProcessTable(new LocalExecutor(), base, standIn.pid!, OPAQUE), { root: join(base, 'state') });
    const answer = await jobs.poll({ jobRef: REF, mode: 'read', key: 'b'.repeat(64), timeoutMs: 600_000, argv: [], maxOutputBytes: 1000 });
    // The stand-in ends by this signal only if none came before it.
    standIn.kill('SIGTERM');
    expect(await ended).toBe('SIGTERM');
    expect(answer.state).toBe('running');
  });
});
