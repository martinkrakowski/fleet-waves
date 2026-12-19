// Gate sequence read states against a REAL supervisor: a command whose directory has not been created yet reads
// `queued` while the supervisor lives and `notrun` once it ended, was stopped, died or is gone; never a result. The
// batched status read reports the same words in one read-only call. Hand-written directories cover the refusals
// (symlink, FIFO, count above the cap, missing grace). Real scripts on a local shell.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import * as detachedModule from '../DetachedGateJobs.helper.js';
import { DetachedGateJobs, type DetachedPollRequest } from '../DetachedGateJobs.helper.js';
import * as sequenceModule from '../GateSequence.helper.js';
import { sequenceSupervisorRef, type SequenceCommand } from '../GateSequence.helper.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const HASH = 'b2'.repeat(12);
const RUN = 'c3'.repeat(32);
const KEY = 'd4'.repeat(32);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const nowSec = (): number => Math.floor(Date.now() / 1000);

const PLAN_TAIL = `${'ab'.repeat(20)} ${'c3'.repeat(32)} /work tree`;

describe('GateSequence read states', () => {
  let base: string;
  let root: string;
  let ptrace: string;
  let worktree: string;
  let head: string;
  let jobs: DetachedGateJobs;
  const children: ChildProcess[] = [];

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-seq-read-'));
    root = join(base, 'state');
    mkdirSync(root);
    ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
    worktree = join(base, 'work tree');
    mkdirSync(worktree);
    const git = (...args: string[]): string => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'a');
    head = git('rev-parse', 'HEAD').trim();
    jobs = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace });
  });

  // The sleeping test commands write their own pid and start time into the test folder; exactly those processes are
  // ended, and only when the pid still has the recorded start time.
  const startTimeOf = (pid: string): string | null => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
    } catch {
      return null;
    }
  };
  const endRecordedProcesses = (): void => {
    let lines: string[] = [];
    try {
      lines = readFileSync(join(base, 'pids'), 'utf8').split('\n');
    } catch {
      return;
    }
    for (const line of lines) {
      const [pid, started] = line.split(' ');
      if (pid !== undefined && /^[0-9]+$/.test(pid) && started !== undefined && startTimeOf(pid) === started) {
        process.kill(Number(pid), 'SIGKILL');
      }
    }
  };

  afterEach(() => {
    for (const child of children.splice(0)) {
      child.kill('SIGKILL');
    }
    endRecordedProcesses();
    rmSync(base, { recursive: true, force: true });
  });

  const sdir = (): string => join(root, sequenceSupervisorRef(HASH));
  const ref = (index: number): string => `${HASH}-c${String(index)}`;
  const recorded = (script: string): string =>
    `echo "$$ $(sed 's/^.*) //' /proc/$$/stat | cut -d' ' -f20)" >> "${join(base, 'pids')}"; exec ${script}`;
  const command = (index: number, script: string): SequenceCommand => ({
    ref: ref(index),
    timeoutSeconds: 120,
    argv: ['sh', '-c', script.startsWith('sleep ') ? recorded(script) : script],
    key: randomBytes(32).toString('hex'),
  });
  const readRequest = (jobRef: string, extra: Partial<DetachedPollRequest> = {}): DetachedPollRequest => ({
    jobRef,
    mode: 'read',
    key: KEY,
    timeoutMs: 60_000,
    argv: ['true'],
    maxOutputBytes: 1_000_000,
    ...extra,
  });
  async function startReal(commands: SequenceCommand[]): Promise<void> {
    const started = await jobs.startSequence({ keyHash: HASH, runId: RUN, headSha: head, worktree, commands });
    expect(started.ok).toBe(true);
    for (let i = 0; i < 100 && !existsSync(join(root, commands[0]?.ref ?? '', 'pid')); i += 1) {
      await sleep(100);
    }
  }
  const supervisorPid = (): number => Number(readFileSync(join(sdir(), 'pid'), 'utf8').trim());
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** A hand-written supervisor directory, for the refusal cases. */
  function handWritten(over: { meta?: string; plan?: string; pid?: string; startedAgo?: number } = {}): void {
    mkdirSync(sdir(), { mode: 0o700 });
    const started = nowSec() - (over.startedAgo ?? 5);
    writeFileSync(join(sdir(), 'meta'), over.meta ?? `${String(started)} ${String(Math.max(nowSec(), started) + 600)} ${RUN}\n`);
    writeFileSync(join(sdir(), 'plan'), over.plan ?? `3 ${PLAN_TAIL}\n`);
    if (over.pid !== undefined) {
      writeFileSync(join(sdir(), 'pid'), over.pid);
    }
  }

  it('reads queued while the supervisor lives and notrun once it ended or died', async () => {
    await startReal([command(0, 'sleep 62.01'), command(1, 'true')]);
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'queued' });
    process.kill(supervisorPid(), 'SIGKILL');
    await sleep(300);
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'notrun' });
    writeFileSync(join(sdir(), 'ended'), `failed ${String(nowSec())} 0 1\n`);
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'notrun' });
  }, 30_000);

  it('reads notrun for every later command once the supervisor was stopped inside a long command', async () => {
    await startReal([command(0, 'sleep 62.02'), command(1, 'true'), command(2, 'true')]);
    expect(await jobs.poll(readRequest(ref(2)))).toMatchObject({ state: 'queued' });
    writeFileSync(join(sdir(), 'stop'), '');
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'notrun' });
    expect(await jobs.poll(readRequest(ref(2)))).toMatchObject({ state: 'notrun' });
    const batch = await jobs.readStatuses([HASH]);
    expect(batch.ok && batch.statuses.get(ref(2))?.state).toBe('NOTRUN');
  }, 30_000);

  it('reads notrun and never finished when the supervisor was killed in the middle', async () => {
    await startReal([command(0, 'sleep 62.03'), command(1, 'true')]);
    process.kill(supervisorPid(), 'SIGKILL');
    await sleep(300);
    const next = await jobs.poll(readRequest(ref(1)));
    expect(next.state).toBe('notrun');
    expect(next.state).not.toBe('done');
  }, 30_000);

  it('reads the command itself once its directory exists, never queued or notrun', async () => {
    await startReal([command(0, 'sleep 62.04'), command(1, 'true')]);
    const running = await jobs.poll(readRequest(ref(0)));
    expect(running.state).toBe('running');
    writeFileSync(join(sdir(), 'ended'), `done ${String(nowSec())} 2\n`);
    const still = await jobs.poll(readRequest(ref(0)));
    expect(still.state).toBe('running');
  }, 30_000);

  it('reads a command directory with no supervisor directory as lost, as before', async () => {
    const result = await jobs.poll(readRequest(ref(1)));
    expect(result.state).toBe('done');
    if (result.state === 'done') {
      expect(result.run.error).toContain('gone');
    }
  });

  it('reads a command index at or above n and a half-written marker as unknown', async () => {
    handWritten({ plan: `2 ${PLAN_TAIL}\n`, pid: '999999\n' });
    expect((await jobs.poll(readRequest(ref(5)))).state).toBe('unreachable');
    writeFileSync(join(sdir(), 'meta'), 'garbage\n');
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    writeFileSync(join(sdir(), 'meta'), `${String(nowSec())} ${String(nowSec() + 9)} ${RUN}\n`);
    writeFileSync(join(sdir(), 'plan'), 'garbage\n');
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    rmSync(join(sdir(), 'plan'));
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
  });

  it('reads only a whole plan line: a count alone, a short head or a missing worktree is unknown', async () => {
    handWritten({ plan: '2\n', pid: '999999\n' });
    for (const plan of ['2\n', `2 ${'ab'.repeat(20)} ${RUN}\n`, `2 nothex ${RUN} /wt\n`, `0 ${PLAN_TAIL}\n`, `2 ${'ab'.repeat(21)} ${'c3'.repeat(32)} /wt\n`, `2 ${'ab'.repeat(20)} ${'c3'.repeat(31)} /wt\n`, `2 ${'ab'.repeat(20)} ${'c3'.repeat(32)} wt\n`, `2 ${PLAN_TAIL}\n\n2 x\n`, '']) {
      writeFileSync(join(sdir(), 'plan'), plan);
      expect((await jobs.poll(readRequest(ref(1)))).state, JSON.stringify(plan)).toBe('unreachable');
    }
    writeFileSync(join(sdir(), 'plan'), `2 ${PLAN_TAIL}\n`);
    rmSync(join(sdir(), 'pid'));
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('queued');
  });

  it('reads a command index only in its canonical form: c00 and c01 are not index 0 and 1', async () => {
    handWritten({ pid: `${String(process.pid)}\n` });
    writeFileSync(join(sdir(), 'pid'), '999999\n');
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('notrun');
    for (const odd of ['c00', 'c01', 'c001']) {
      const state = (await jobs.poll(readRequest(`${HASH}-${odd}`))).state;
      expect(state, odd).not.toBe('notrun');
      expect(state, odd).not.toBe('queued');
    }
  });

  it('refuses a symlink, a FIFO and a count above the cap instead of reading them', async () => {
    handWritten({ plan: `21 ${PLAN_TAIL}\n`, pid: '999999\n' });
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    rmSync(join(sdir(), 'plan'));
    execFileSync('mkfifo', [join(sdir(), 'plan')]);
    const started = Date.now();
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    expect(Date.now() - started).toBeLessThan(5000);
    rmSync(join(sdir(), 'plan'));
    writeFileSync(join(base, 'real-plan'), `3 ${PLAN_TAIL}\n`);
    symlinkSync(join(base, 'real-plan'), join(sdir(), 'plan'));
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    rmSync(sdir(), { recursive: true });
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(base, 'elsewhere'), sdir());
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    const batch = await jobs.readStatuses([HASH]);
    expect(batch.ok && [...batch.statuses.keys()].filter((key) => key !== ref(900))).toEqual([]);
  });

  it.each([['pid'], ['ended'], ['stop']])(
    'reads a symlink or a FIFO at the %s marker as unknown in both reads, never as not run',
    async (marker) => {
      for (const kind of ['symlink', 'fifo']) {
        handWritten({ pid: '999999\n' });
        rmSync(join(sdir(), marker), { force: true });
        if (kind === 'symlink') {
          writeFileSync(join(base, 'target'), 'x\n');
          symlinkSync(join(base, 'target'), join(sdir(), marker));
        } else {
          execFileSync('mkfifo', [join(sdir(), marker)]);
        }
        const started = Date.now();
        expect((await jobs.poll(readRequest(ref(1)))).state, `${marker} ${kind}`).toBe('unreachable');
        const batch = await jobs.readStatuses([HASH]);
        expect(batch.ok && batch.statuses.get(ref(1)), `${marker} ${kind} batch`).toBeUndefined();
        expect(Date.now() - started).toBeLessThan(8000);
        rmSync(sdir(), { recursive: true, force: true });
      }
    },
    60_000,
  );

  it('refuses a linked supervisor directory with a good meta and plan behind it in both reads', async () => {
    const target = join(base, 'elsewhere');
    mkdirSync(target);
    writeFileSync(join(target, 'meta'), `${String(nowSec() - 5)} ${String(nowSec() + 600)} ${RUN}\n`);
    writeFileSync(join(target, 'plan'), `3 ${PLAN_TAIL}\n`);
    symlinkSync(target, sdir());
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    const batch = await jobs.readStatuses([HASH]);
    expect(batch.ok && batch.statuses.get(ref(1))).toBeUndefined();
    expect(batch.ok && batch.statuses.get(ref(900))).toBeUndefined();
    expect(batch.ok && batch.statuses.size).toBe(0);
  });

  it('refuses a linked job directory for a plain job and for a sequence command in both reads', async () => {
    await startReal([command(0, 'sleep 62.09'), command(1, 'true'), command(2, 'true')]);
    const target = join(base, 'elsewhere-job');
    mkdirSync(target);
    writeFileSync(join(target, 'meta'), `${String(nowSec() - 5)} ${String(nowSec() + 600)} ${RUN}\n`);
    symlinkSync(target, join(root, ref(1)));
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    const plainHash = 'f6'.repeat(12);
    symlinkSync(target, join(root, `${plainHash}-c0`));
    expect((await jobs.poll(readRequest(`${plainHash}-c0`))).state).toBe('unreachable');
    const batch = await jobs.readStatuses([HASH, plainHash]);
    expect(batch.ok && batch.statuses.get(ref(1))).toBeUndefined();
    expect(batch.ok && batch.statuses.get(`${plainHash}-c0`)).toBeUndefined();
    expect(batch.ok && batch.statuses.get(ref(2))?.state).toBe('QUEUED');
  }, 30_000);

  it('reads no marker in any script of the helper files except through the open and marker functions, except the list and sweep scripts', () => {
    // Every exported script constant is enumerated, so a new script is checked by itself. The two listed here are the
    // older listing and sweep scripts, which still read markers directly (the listing's tests use job names that the open
    // function's name pattern refuses; the sweep is about a hundred lines of refusal counting) and are to move onto the
    // functions in a unit of their own; any other script, present or future, must pass.
    const legacy = new Set(['LIST_SCRIPT', 'SWEEP_SCRIPT']);
    const scripts: [string, string][] = [];
    for (const module of [detachedModule, sequenceModule] as Record<string, unknown>[]) {
      for (const [name, value] of Object.entries(module)) {
        if (name.endsWith('_SCRIPT') && typeof value === 'string') {
          scripts.push([name, value]);
        }
      }
    }
    expect(scripts.map(([name]) => name).sort()).toEqual(
      [
        'LIST_SCRIPT',
        'POLL_SCRIPT',
        'SEQUENCE_START_SCRIPT',
        'SEQUENCE_STOP_SCRIPT',
        'SEQUENCE_SUPERVISOR_SCRIPT',
        'SEQUENCE_WRAPPER_SCRIPT',
        'STATUS_SCRIPT',
        'SWEEP_SCRIPT',
      ].filter((name) => scripts.some(([found]) => found === name)),
    );
    expect(scripts.length).toBeGreaterThanOrEqual(7);
    const markerName = '(pid|meta|plan|exit|ended|stop|timed-out)';
    const forbidden = [
      new RegExp(`\\[ -[a-zA-Z] "\\$[A-Za-z_]+\\/${markerName}"`),
      /\[ -d "\$(?!root")[A-Za-z_]+" \]/,
      new RegExp(`< "\\$[A-Za-z_]+\\/${markerName}"`),
      new RegExp(`\\bcat "\\$[A-Za-z_]+\\/${markerName}"`),
      /\[ -[a-zA-Z] "\$root\/\$sh-c/,
    ];
    for (const [name, script] of scripts) {
      if (legacy.has(name)) {
        continue;
      }
      const stripped = script.replace(/# One function opens[\s\S]*?\nany\(\) [^\n]*\n/, '');
      for (const line of stripped.split('\n')) {
        for (const pattern of forbidden) {
          expect(pattern.test(line), `${name}: ${line.trim()}`).toBe(false);
        }
      }
    }
    // The shared functions really are in the scripts that read markers.
    for (const [name, script] of scripts) {
      if (['POLL_SCRIPT', 'STATUS_SCRIPT', 'SEQUENCE_START_SCRIPT', 'SEQUENCE_STOP_SCRIPT', 'SEQUENCE_SUPERVISOR_SCRIPT'].includes(name)) {
        expect(script, name).toContain(sequenceModule.JOB_READ_FUNCTIONS);
      }
    }
  });

  it('refuses a linked directory on a start of an existing job', async () => {
    const target = join(base, 'elsewhere-start');
    mkdirSync(target);
    writeFileSync(join(target, 'meta'), `${String(nowSec())} ${String(nowSec() + 600)} ${RUN}\n`);
    symlinkSync(target, join(root, ref(0)));
    const answer = await jobs.poll({
      jobRef: ref(0),
      mode: 'start',
      key: KEY,
      runId: RUN,
      timeoutMs: 60_000,
      argv: ['true'],
      maxOutputBytes: 1000,
    });
    expect(answer.state).toBe('done');
    if (answer.state === 'done') {
      expect(answer.run.error).toContain('already exists');
    }
    expect(readdirSync(target)).toEqual(['meta']);
  });

  it.each([['meta'], ['pid'], ['exit'], ['plan']])(
    'reads an oversized %s marker as unknown in both reads, not as running, queued, not run or finished',
    async (marker) => {
      const big = 'x'.repeat(5000) + '\n';
      const plainHash = 'e7'.repeat(12);
      const plain = join(root, `${plainHash}-c0`);
      mkdirSync(plain);
      const good: Record<string, string> = {
        meta: `${String(nowSec() - 5)} ${String(nowSec() + 600)} ${RUN}\n`,
        pid: `${String(process.pid)}\n`,
        exit: `0 ${String(nowSec())} ${'0'.repeat(64)}\n`,
      };
      if (marker !== 'plan') {
        for (const [key, value] of Object.entries(good)) {
          writeFileSync(join(plain, key), key === marker ? big : value);
        }
        if (marker !== 'exit') {
          rmSync(join(plain, 'exit'));
        }
        expect((await jobs.poll(readRequest(`${plainHash}-c0`))).state).toBe('unreachable');
        const batch = await jobs.readStatuses([plainHash]);
        const state = batch.ok ? batch.statuses.get(`${plainHash}-c0`)?.state : undefined;
        expect(['RUNNING', 'QUEUED', 'NOTRUN', 'FINISHED']).not.toContain(state);
      } else {
        handWritten({ pid: '999999\n', plan: big });
        expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
        const batch = await jobs.readStatuses([HASH]);
        expect(batch.ok && batch.statuses.get(ref(1))).toBeUndefined();
      }
    },
  );

  it('gives a supervisor with no pid file the same grace in the per-job and the batched read', async () => {
    handWritten({ startedAgo: 2 });
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'queued' });
    const fresh = await jobs.readStatuses([HASH]);
    expect(fresh.ok && fresh.statuses.get(ref(1))?.state).toBe('QUEUED');
    rmSync(sdir(), { recursive: true });
    handWritten({ startedAgo: 60 });
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'notrun' });
    const stale = await jobs.readStatuses([HASH]);
    expect(stale.ok && stale.statuses.get(ref(1))?.state).toBe('NOTRUN');
  });

  it('gives no grace to a start time in the future in the per-job and the batched read', async () => {
    for (const [ago, state, word] of [
      [-3600, 'notrun', 'NOTRUN'],
      [-30, 'notrun', 'NOTRUN'],
      [-1, 'queued', 'QUEUED'],
    ] as const) {
      handWritten({ startedAgo: ago });
      expect((await jobs.poll(readRequest(ref(1)))).state, String(ago)).toBe(state);
      const batch = await jobs.readStatuses([HASH]);
      expect(batch.ok && batch.statuses.get(ref(1))?.state, String(ago)).toBe(word);
      rmSync(sdir(), { recursive: true });
    }
  });

  it('reads a plan or a pid only as one line with one newline: extra newlines are unknown', async () => {
    handWritten({ startedAgo: 2 });
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('queued');
    writeFileSync(join(sdir(), 'plan'), `2 ${PLAN_TAIL}\n\n\n`);
    expect((await jobs.poll(readRequest(ref(1)))).state, 'plan').toBe('unreachable');
    writeFileSync(join(sdir(), 'plan'), `2 ${PLAN_TAIL}\n`);
    writeFileSync(join(sdir(), 'pid'), '999999\n\n');
    expect((await jobs.poll(readRequest(ref(1)))).state, 'pid').toBe('unreachable');
  });

  it('reports queued and notrun in the batched status read without writing or signalling', async () => {
    await startReal([command(0, 'sleep 62.05'), command(1, 'true'), command(2, 'true')]);
    const snapshot = (): string =>
      (readdirSync(root, { recursive: true }) as string[])
        .map((name) => `${name}:${String(statSync(join(root, name)).mtimeMs)}`)
        .sort()
        .join('|');
    const supervisor = supervisorPid();
    const commandPid = Number(readFileSync(join(root, ref(0), 'pid'), 'utf8').trim());
    const before = snapshot();
    const queued = await jobs.readStatuses([HASH]);
    expect(queued.ok).toBe(true);
    if (queued.ok) {
      expect(queued.statuses.get(ref(0))?.state).toBe('RUNNING');
      expect(queued.statuses.get(ref(1))?.state).toBe('QUEUED');
      expect(queued.statuses.get(ref(2))?.state).toBe('QUEUED');
      expect(queued.statuses.get(ref(900))).toBeUndefined();
    }
    expect(snapshot()).toBe(before);
    expect(alive(supervisor)).toBe(true);
    expect(alive(commandPid)).toBe(true);
    process.kill(supervisor, 'SIGKILL');
    await sleep(300);
    const ended = await jobs.readStatuses([HASH]);
    expect(ended.ok && ended.statuses.get(ref(1))?.state).toBe('NOTRUN');
    expect(ended.ok && ended.statuses.get(ref(900))).toBeUndefined();
  }, 30_000);

  it('answers queued for every command without a directory in one batched read', async () => {
    handWritten({ plan: `4 ${PLAN_TAIL}\n`, pid: `${String(process.pid)}\n` });
    // A live pid that does not hold the directory is not the supervisor: the commands read not run.
    const mismatch = await jobs.readStatuses([HASH]);
    expect(mismatch.ok && [...mismatch.statuses.values()].filter((s) => s.state === 'NOTRUN').length).toBe(4);
    const holder = spawn('sh', ['-c', 'sleep 62.06', 'fleet-gate-seq', sdir()], { stdio: 'ignore' });
    children.push(holder);
    writeFileSync(join(sdir(), 'pid'), `${String(holder.pid)}\n`);
    await sleep(150);
    const inner = new LocalExecutor();
    const run = vi.fn((...args: Parameters<CommandExecutorPort['run']>) => inner.run(...args));
    const counted = new DetachedGateJobs({ run } as unknown as CommandExecutorPort, { root, ptraceScopeFile: ptrace });
    const result = await counted.readStatuses([HASH]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect([...result.statuses.values()].filter((s) => s.state === 'QUEUED').map((s) => s.jobRef).sort()).toEqual([
        ref(0),
        ref(1),
        ref(2),
        ref(3),
      ]);
    }
  });

  it('reads the sequence commands over the script path, never the host verbs, when told they are sequence commands', async () => {
    // No state root option: a read goes over the host verbs when they are on. The default root follows XDG_STATE_HOME.
    const xdg = join(base, 'xdg');
    const defaultRoot = join(xdg, 'fleet-v2', 'gate-jobs');
    mkdirSync(defaultRoot, { recursive: true });
    root = defaultRoot;
    handWritten({ plan: `3 ${PLAN_TAIL}\n`, startedAgo: 2 });
    const holder = spawn('sh', ['-c', 'sleep 62.08', 'fleet-gate-seq', sdir()], { stdio: 'ignore' });
    children.push(holder);
    writeFileSync(join(sdir(), 'pid'), `${String(holder.pid)}\n`);
    await sleep(150);
    const executor = new HostdExecutor({ host: 'h', mode: 'on' });
    const verb = vi.spyOn(executor, 'verb').mockImplementation(async () => ({ ok: false, reason: 'unavailable' }) as never);
    const local = new LocalExecutor();
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', XDG_STATE_HOME: xdg };
    vi.spyOn(executor, 'run').mockImplementation((argv, options) => local.run(argv, { ...options, env }));
    const viaVerbs = new DetachedGateJobs(executor, { ptraceScopeFile: ptrace });
    await viaVerbs.poll(readRequest(ref(1)));
    expect(verb).toHaveBeenCalled();
    verb.mockClear();
    const answer = await viaVerbs.poll(readRequest(ref(1), { sequence: true }));
    expect(answer.state).toBe('queued');
    expect(verb).not.toHaveBeenCalled();
  });

  it('pins the reserved name c900 against the job reference pattern and nothing else new', async () => {
    const invalid = async (jobRef: string): Promise<boolean> => {
      const result = await jobs.poll(readRequest(jobRef));
      return result.state === 'done' && (result.run.error ?? '').includes('invalid gate job reference');
    };
    expect(await invalid(ref(900))).toBe(false);
    expect(await invalid(ref(0))).toBe(false);
    expect(await invalid(ref(303))).toBe(false);
    expect(await invalid(`${HASH}-install`)).toBe(false);
    expect(await invalid(`${HASH}-c900x`)).toBe(true);
    expect(await invalid(`${HASH}-c1234567`)).toBe(true);
    expect(await invalid(`${HASH}-seq`)).toBe(true);
    expect(await invalid(`${HASH.slice(1)}-c900`)).toBe(true);
    // The batched pattern accepts the new words for a job reference and refuses anything else.
    const lines = (text: string): CommandExecutorPort => ({
      run: async () => ({ exitCode: 0, signal: null, stdout: text, stderr: '' }),
    }) as unknown as CommandExecutorPort;
    const accepted = await new DetachedGateJobs(lines(`J ${ref(900)} DIED 1 2\nJ ${ref(1)} QUEUED 1 2\nJ ${ref(2)} NOTRUN 1 2\nEND 3\n`)).readStatuses([HASH]);
    expect(accepted.ok && accepted.statuses.size).toBe(3);
    const refused = await new DetachedGateJobs(lines(`J ${HASH}-seq QUEUED 1 2\nEND 1\n`)).readStatuses([HASH]);
    expect(refused.ok).toBe(false);
  });

  it('never reads the supervisor reference as an ordinary job, alive or dead', async () => {
    await startReal([command(0, 'sleep 62.07'), command(1, 'true')]);
    expect((await jobs.poll(readRequest(sequenceSupervisorRef(HASH)))).state).toBe('unreachable');
    process.kill(supervisorPid(), 'SIGKILL');
    await sleep(300);
    expect((await jobs.poll(readRequest(sequenceSupervisorRef(HASH)))).state).toBe('unreachable');
  }, 30_000);
});
