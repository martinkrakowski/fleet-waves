// Gate sequence read states: a command whose directory the supervisor has not created yet reads `queued` while the
// supervisor lives and `notrun` once it ended or died; never as a result. The batched status read reports the same
// words in one read-only call. Real scripts on a local shell.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, type DetachedPollRequest } from '../DetachedGateJobs.helper.js';
import { sequenceSupervisorRef } from '../GateSequence.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const HASH = 'b2'.repeat(12);
const RUN = 'c3'.repeat(32);
const KEY = 'd4'.repeat(32);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('GateSequence read states', () => {
  let base: string;
  let root: string;
  let ptrace: string;
  let jobs: DetachedGateJobs;
  const children: ChildProcess[] = [];

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-seq-read-'));
    root = join(base, 'state');
    mkdirSync(root);
    ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
    jobs = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace });
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      child.kill('SIGKILL');
    }
    rmSync(base, { recursive: true, force: true });
  });

  const sdir = (): string => join(root, sequenceSupervisorRef(HASH));
  const ref = (index: number): string => `${HASH}-c${String(index)}`;
  const readRequest = (jobRef: string): DetachedPollRequest => ({
    jobRef,
    mode: 'read',
    key: KEY,
    timeoutMs: 60_000,
    argv: ['true'],
    maxOutputBytes: 1_000_000,
  });
  const nowSec = (): number => Math.floor(Date.now() / 1000);

  /** A supervisor directory with a meta of `n` commands and a live process whose command line holds the directory. */
  async function liveSupervisor(n: number): Promise<ChildProcess> {
    mkdirSync(sdir(), { mode: 0o700 });
    writeFileSync(join(sdir(), 'meta'), `${nowSec() - 5} ${nowSec() + 600} ${RUN}\n`);
    writeFileSync(join(sdir(), 'plan'), `${String(n)} /work tree\n`);
    const child = spawn('sh', ['-c', 'sleep 60', 'fleet-gate-seq', sdir()], { stdio: 'ignore' });
    children.push(child);
    writeFileSync(join(sdir(), 'pid'), `${String(child.pid)}\n`);
    await sleep(100);
    return child;
  }

  it('reads queued while the supervisor lives and notrun once it ended or died', async () => {
    const child = await liveSupervisor(3);
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'queued' });
    writeFileSync(join(sdir(), 'ended'), `failed ${String(nowSec())} 0 1\n`);
    expect(await jobs.poll(readRequest(ref(1)))).toMatchObject({ state: 'notrun' });
    rmSync(join(sdir(), 'ended'));
    child.kill('SIGKILL');
    await sleep(200);
    expect(await jobs.poll(readRequest(ref(2)))).toMatchObject({ state: 'notrun' });
  });

  it('reads notrun and never finished when the supervisor was killed in the middle', async () => {
    const child = await liveSupervisor(2);
    // The running command's job directory exists; the next one does not.
    mkdirSync(join(root, ref(0)));
    child.kill('SIGKILL');
    await sleep(200);
    const next = await jobs.poll(readRequest(ref(1)));
    expect(next.state).toBe('notrun');
    expect(next.state).not.toBe('done');
  });

  it('reads a command directory with no supervisor directory as lost, as before', async () => {
    const result = await jobs.poll(readRequest(ref(1)));
    expect(result.state).toBe('done');
    if (result.state === 'done') {
      expect(result.run.error).toContain('gone');
    }
  });

  it('reads a command index at or above n and a half-written marker as unknown', async () => {
    await liveSupervisor(2);
    expect((await jobs.poll(readRequest(ref(5)))).state).toBe('unreachable');
    writeFileSync(join(sdir(), 'meta'), 'garbage\n');
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    writeFileSync(join(sdir(), 'meta'), `${nowSec()} ${nowSec() + 9} ${RUN}\n`);
    writeFileSync(join(sdir(), 'plan'), 'garbage\n');
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
    rmSync(join(sdir(), 'plan'));
    expect((await jobs.poll(readRequest(ref(1)))).state).toBe('unreachable');
  });

  it('reports queued and notrun in the batched status read without writing or signalling', async () => {
    const child = await liveSupervisor(3);
    mkdirSync(join(root, ref(0)));
    writeFileSync(join(root, ref(0), 'meta'), `${nowSec() - 4} ${nowSec() + 500} ${RUN}\n`);
    const snapshot = (): string =>
      readdirSync(root, { recursive: true })
        .map((name) => `${String(name)}:${String(statSync(join(root, String(name))).mtimeMs)}`)
        .sort()
        .join('|');
    const before = snapshot();
    const queued = await jobs.readStatuses([HASH]);
    expect(queued.ok).toBe(true);
    if (queued.ok) {
      expect(queued.statuses.get(ref(1))?.state).toBe('QUEUED');
      expect(queued.statuses.get(ref(2))?.state).toBe('QUEUED');
      expect(queued.statuses.get(ref(0))?.state).toBe('DIED');
      expect(queued.statuses.get(ref(900))?.state).toBe('RUNNING');
    }
    expect(snapshot()).toBe(before);
    writeFileSync(join(sdir(), 'ended'), `failed ${String(nowSec())} 0 1\n`);
    child.kill('SIGKILL');
    await sleep(200);
    const ended = await jobs.readStatuses([HASH]);
    expect(ended.ok).toBe(true);
    if (ended.ok) {
      expect(ended.statuses.get(ref(1))?.state).toBe('NOTRUN');
      expect(ended.statuses.get(ref(900))?.state).toBe('DIED');
    }
  });

  it('answers queued for every command without a directory in one batched read', async () => {
    await liveSupervisor(4);
    const inner = new LocalExecutor();
    const run = vi.fn((...args: Parameters<CommandExecutorPort['run']>) => inner.run(...args));
    const counted = new DetachedGateJobs({ run } as unknown as CommandExecutorPort, { root, ptraceScopeFile: ptrace });
    const result = await counted.readStatuses([HASH]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect([...result.statuses.values()].filter((s) => s.state === 'QUEUED').map((s) => s.jobRef).sort()).toEqual(
        [ref(0), ref(1), ref(2), ref(3)],
      );
    }
  });

  it('reads a half-written supervisor marker as unknown in the batched read', async () => {
    await liveSupervisor(3);
    writeFileSync(join(sdir(), 'meta'), 'garbage\n');
    const result = await jobs.readStatuses([HASH]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.statuses.get(ref(1))).toBeUndefined();
      expect(result.statuses.get(ref(900))?.state).toBe('DIED');
    }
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
  });

  it('reads the supervisor directory as a running or died job', async () => {
    const child = await liveSupervisor(2);
    const running = await jobs.poll(readRequest(sequenceSupervisorRef(HASH)));
    expect(running.state).toBe('running');
    child.kill('SIGKILL');
    await sleep(200);
    const died = await jobs.poll(readRequest(sequenceSupervisorRef(HASH)));
    expect(died.state).toBe('done');
    expect(readFileSync(join(sdir(), 'meta'), 'utf8')).toContain(RUN);
  });
});

