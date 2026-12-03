// The finished-job sweep against a real local shell (job directories written by hand): it removes only a
// real directory with a real exit file past the retention that no live key hash names, and it never throws.

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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

function job(root: string, ref: string, options: { exitAgeSec?: number; noExit?: boolean } = {}): string {
  const dir = join(root, ref);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta'), `1 2 -\n`);
  if (options.noExit !== true) {
    const exit = join(dir, 'exit');
    writeFileSync(exit, '0 5 mac\n');
    const at = NOW - (options.exitAgeSec ?? 10 * DAY);
    utimesSync(exit, at, at);
  }
  return dir;
}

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
    const running = job(root, `${HASH_A}-c3`, { noExit: true });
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
});
