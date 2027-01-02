import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { decodeGateListArgs, decodeGateStartArgs, encodeFrame, type JsonObject } from '@fleet/hostd-protocol';
import { describe, expect, it } from 'vitest';
import { createAuditLog } from '../audit-log.js';
import { loadConfig, type ConfigLoadResult } from '../config.js';
import { createGatePollHandler } from '../handlers/gate-read.js';
import { createGateStartHandler, worktreeLockFile } from '../handlers/gate-start.js';
import { listWorktreeJobs, registerWorktreeJob } from '../worktree-index.js';
import { runSession, type VerbHandlerOutcome } from '../session.js';

const TMP_ROOT = '/tmp/opencode';
const FLEET_TEST_CANARY_A = createHash('sha256').update('canary-a').digest('hex');
const FLEET_TEST_CANARY_B = createHash('sha256').update('canary-b').digest('hex');
const JOB_REF = `${'a'.repeat(24)}-c1`;
const EXIT_ARGV = ['/bin/sh', '-c', 'exit 3'];

interface Fixture {
  readonly dir: string;
  readonly worktreeRoot: string;
  readonly worktree: string;
  readonly stateDir: string;
  readonly ptrace: string;
}

async function fixture(): Promise<Fixture> {
  await mkdir(TMP_ROOT, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_ROOT, 'gate-start-'));
  const worktreeRoot = path.join(dir, 'wt');
  const worktree = path.join(worktreeRoot, 'a');
  await mkdir(worktree, { recursive: true });
  const ptrace = path.join(dir, 'ptrace_scope');
  await writeFile(ptrace, '1\n');
  return { dir, worktreeRoot, worktree, stateDir: path.join(dir, 'state', 'gate-jobs'), ptrace };
}

function loaded(fx: Fixture, argv: readonly string[]): ConfigLoadResult {
  return {
    ok: true,
    config: {
      worktreeRoots: [fx.worktreeRoot],
      auditLogPath: path.join(fx.dir, 'audit.jsonl'),
      gateStateDir: fx.stateDir,
      gateCommands: new Map([['org/repo', new Map([['yarn-test', argv]])]]),
    },
  };
}

function handlerFor(fx: Fixture, argv: readonly string[], extra: { metaWaitMs?: number; toolDirs?: readonly string[]; supersedeWaitMs?: number } = {}) {
  return createGateStartHandler({ config: loaded(fx, argv), ptraceScopeFile: fx.ptrace, ...extra });
}

function startArgs(fx: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repository: 'org/repo',
    worktree: fx.worktree,
    command: 'yarn-test',
    jobRef: JOB_REF,
    runId: 'run-1',
    timeoutSeconds: 600,
    key: FLEET_TEST_CANARY_A,
    ...overrides,
  };
}

function resultOf(outcome: VerbHandlerOutcome): JsonObject {
  if (!outcome.ok) throw new Error(`refused: ${outcome.code}`);
  return outcome.result;
}

const NULL_SHAPE = { start: null, deadline: null, code: null, ended: null, mac: null };

async function until(predicate: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function verifies(key: string, jobRef: string, code: number, ended: string, mac: string): boolean {
  const expected = createHmac('sha256', key).update(`${jobRef}|${code}|${ended}`).digest();
  const actual = Buffer.from(mac, 'hex');
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}

function sourceOf(name: string): string {
  return existsSync(`/usr/bin/${name}`) ? `/usr/bin/${name}` : `/bin/${name}`;
}

const HOSTD_BIN = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const SUPERVISOR_BIN = fileURLToPath(new URL('../../dist/job-supervisor.js', import.meta.url));

function statFields(pid: number): string[] | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return statFields(pid)?.[0] !== 'Z';
}

/** Ends a process, or a group when `target` is negative; one that has ended by itself in the meantime is no fault. */
function end(target: number): void {
  try {
    process.kill(target, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function groupOf(pid: number): number | undefined {
  const pgrp = statFields(pid)?.[2];
  return pgrp === undefined ? undefined : Number(pgrp);
}

function pidFrom(file: string): number {
  return Number(readFileSync(file, 'utf8').trim());
}

function exitTokens(jobDir: string): string[] {
  return readFileSync(path.join(jobDir, 'exit'), 'utf8').trim().split(/\s+/);
}

describe('gate.start handler', () => {
  it('a command name that is not in the host set for that repository is refused not-registered', async () => {
    const fx = await fixture();
    const argv = ['/bin/sh', '-c', 'exit 0'];
    const scoped: ConfigLoadResult = {
      ok: true,
      config: {
        worktreeRoots: [fx.worktreeRoot],
        auditLogPath: path.join(fx.dir, 'audit.jsonl'),
        gateStateDir: fx.stateDir,
        gateCommands: new Map([
          ['org/repo', new Map([['yarn-test', argv]])],
          ['other/repo', new Map([['only-other', argv]])],
        ]),
      },
    };
    const withoutCommands: ConfigLoadResult = {
      ok: true,
      config: { worktreeRoots: [fx.worktreeRoot], auditLogPath: path.join(fx.dir, 'audit.jsonl'), gateStateDir: fx.stateDir },
    };
    const failed: ConfigLoadResult = { ok: false, reason: 'malformed' };
    const cases: Array<[ConfigLoadResult, Record<string, unknown>]> = [
      [scoped, startArgs(fx, { command: 'unknown' })],
      [scoped, startArgs(fx, { repository: 'other/repo' })],
      [scoped, startArgs(fx, { repository: 'unknown/repo' })],
      [scoped, startArgs(fx, { command: 'only-other' })],
      [scoped, startArgs(fx, { command: 'constructor' })],
      [scoped, startArgs(fx, { command: 'prototype' })],
      [scoped, startArgs(fx, { repository: 'constructor' })],
      [withoutCommands, startArgs(fx)],
      [failed, startArgs(fx)],
    ];
    for (const [config, args] of cases) {
      const outcome = await createGateStartHandler({ config, ptraceScopeFile: fx.ptrace }).handle(args);
      expect(outcome).toEqual({ ok: false, code: 'not-registered' });
    }
    // The argument decoder refuses `__proto__` (it is not a command name) before the lookup runs.
    const proto = await createGateStartHandler({ config: scoped, ptraceScopeFile: fx.ptrace }).handle(
      startArgs(fx, { command: '__proto__' }),
    );
    // The protocol decoder rejects `__proto__` before the handler runs, hence invalid-args rather than not-registered.
    expect(proto).toEqual({ ok: false, code: 'invalid-args' });
    expect(existsSync(fx.stateDir)).toBe(false);
  });

  it('a second start of an existing job ref with another run id is refused, with the same run id re-attaches', async () => {
    const fx = await fixture();
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'sleep 3'], { metaWaitMs: 400 });
    const jobDir = path.join(fx.stateDir, JOB_REF);

    const first = resultOf(await handler.handle(startArgs(fx)));
    expect(first).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(jobDir, 'pid')));

    const second = resultOf(await handler.handle(startArgs(fx, { runId: 'run-2', key: FLEET_TEST_CANARY_B })));
    expect(second).toEqual({ state: 'EXISTS', ...NULL_SHAPE });
    expect(await readFile(path.join(jobDir, 'meta'), 'utf8')).toMatch(/ run-1\n$/);
    expect(readdirSync(jobDir).filter((name) => name === 'pid')).toHaveLength(1);

    const again = resultOf(await handler.handle(startArgs(fx)));
    expect(again).toMatchObject({ state: 'RUNNING', start: first['start'], deadline: first['deadline'] });

    const absent = `${'b'.repeat(24)}-c1`;
    await mkdir(path.join(fx.stateDir, absent));
    expect(resultOf(await handler.handle(startArgs(fx, { jobRef: absent })))).toEqual({ state: 'EXISTS', ...NULL_SHAPE });

    const linked = `${'c'.repeat(24)}-c1`;
    await mkdir(path.join(fx.stateDir, linked));
    const target = path.join(fx.dir, 'linked-meta');
    await writeFile(target, '0 0 run-1\n');
    await symlink(target, path.join(fx.stateDir, linked, 'meta'));
    expect(resultOf(await handler.handle(startArgs(fx, { jobRef: linked })))).toEqual({ state: 'EXISTS', ...NULL_SHAPE });

    const bare = await fixture();
    const none = resultOf(await handlerFor(bare, ['/bin/sh', '-c', 'exit 0'], { toolDirs: [] }).handle(startArgs(bare)));
    expect(none).toEqual({ state: 'NOTOOLS', ...NULL_SHAPE });
    expect(existsSync(bare.stateDir)).toBe(false);

    const toolDir = path.join(bare.dir, 'tools');
    await mkdir(toolDir);
    for (const name of ['timeout', 'flock']) {
      await copyFile(sourceOf(name), path.join(toolDir, name));
      await chmod(path.join(toolDir, name), 0o755);
    }
    await writeFile(path.join(toolDir, 'setsid'), '#!/nonexistent\n');
    await chmod(path.join(toolDir, 'setsid'), 0o755);
    const broken = handlerFor(bare, ['/bin/sh', '-c', 'exit 0'], { toolDirs: [toolDir] });
    expect(resultOf(await broken.handle(startArgs(bare)))).toEqual({ state: 'ERROR', ...NULL_SHAPE });
    expect(existsSync(path.join(bare.stateDir, JOB_REF))).toBe(false);

    const locked = await fixture();
    await mkdir(locked.stateDir, { recursive: true });
    await chmod(locked.stateDir, 0o500);
    try {
      expect(resultOf(await handlerFor(locked, ['/bin/sh', '-c', 'exit 0']).handle(startArgs(locked)))).toEqual({
        state: 'ERROR',
        ...NULL_SHAPE,
      });
    } finally {
      await chmod(locked.stateDir, 0o700);
    }
  });

  it('a new gate on a worktree writes a superseded marker and the old job ends itself', async () => {
    const fx = await fixture();
    const first = handlerFor(fx, ['/bin/sh', '-c', 'sleep 60'], { metaWaitMs: 400 });
    const firstDir = path.join(fx.stateDir, JOB_REF);
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(firstDir, 'pid')));
    const oldPid = pidFrom(path.join(firstDir, 'pid'));
    expect(alive(oldPid)).toBe(true);

    const secondRef = `${'b'.repeat(24)}-c1`;
    const second = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    expect(resultOf(await second.handle(startArgs(fx, { jobRef: secondRef, runId: 'run-2' })))).toMatchObject({ state: 'RUNNING' });
    expect(existsSync(path.join(firstDir, 'superseded'))).toBe(true);
    expect(existsSync(path.join(fx.stateDir, secondRef, 'superseded'))).toBe(false);
    await until(() => existsSync(path.join(firstDir, 'exit')), 15_000);
    expect(existsSync(path.join(firstDir, 'exit'))).toBe(true);
    await until(() => !alive(oldPid), 5_000);
    expect(alive(oldPid)).toBe(false);
  });

  it('no gate path signals a pid read from disk to supersede a job', () => {
    const read = readFileSync(fileURLToPath(new URL('../handlers/gate-read.ts', import.meta.url)), 'utf8');
    const start = readFileSync(fileURLToPath(new URL('../handlers/gate-start.ts', import.meta.url)), 'utf8');
    const marker = read.slice(read.indexOf('export function markSupersededWorktreeJobs'));
    expect(marker).not.toContain('process.kill');
    expect(marker).not.toContain('.kill(');
    expect(start).not.toContain('markSupersededWorktreeJobs(config.gateStateDir, worktree.realPath, jobDir);\n      process.kill');
  });

  it('concurrent starts for one worktree serialise and mark exactly the earlier job', async () => {
    const fx = await fixture();
    const refs = [`${'d'.repeat(24)}-c1`, `${'e'.repeat(24)}-c1`];
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'sleep 30'], { metaWaitMs: 400 });
    const outcomes = await Promise.all(
      refs.map((jobRef, index) => handler.handle(startArgs(fx, { jobRef, runId: `run-${index}` }))),
    );
    for (const outcome of outcomes) expect(resultOf(outcome)).toMatchObject({ state: 'RUNNING' });
    const marked = refs.filter((ref) => existsSync(path.join(fx.stateDir, ref, 'superseded')));
    expect(marked).toHaveLength(1);
  });

  it('a start waits while another process holds the worktree lock and runs only after it is released', async () => {
    const fx = await fixture();
    await mkdir(fx.stateDir, { recursive: true, mode: 0o700 });
    const real = await import('node:fs').then((fs) => fs.realpathSync(fx.worktree));
    const holder = spawn(sourceOf('flock'), ['-x', worktreeLockFile(fx.stateDir, real), '/bin/sh', '-c', 'echo held; sleep 1.5'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let held = false;
    holder.stdout.on('data', () => {
      held = true;
    });
    await until(() => held, 5_000);
    expect(held).toBe(true);

    const handler = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    const jobDir = path.join(fx.stateDir, JOB_REF);
    const started = handler.handle(startArgs(fx));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(existsSync(jobDir)).toBe(false);
    expect(resultOf(await started)).toMatchObject({ state: 'RUNNING' });
    expect(existsSync(jobDir)).toBe(true);
    holder.kill();
  });

  it('a superseded job whose command ignores SIGTERM and has a grandchild loses both after the grace period', async () => {
    const fx = await fixture();
    const argv = [
      '/bin/sh',
      '-c',
      'trap "" TERM; echo $$ > "$TMPDIR/../cmd"; sleep 300 & echo $! > "$TMPDIR/../gc"; wait',
    ];
    const firstDir = path.join(fx.stateDir, JOB_REF);
    const first = handlerFor(fx, argv, { metaWaitMs: 400 });
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(firstDir, 'gc')) && readFileSync(path.join(firstDir, 'gc'), 'utf8').trim() !== '');
    const cmd = pidFrom(path.join(firstDir, 'cmd'));
    const grandchild = pidFrom(path.join(firstDir, 'gc'));
    expect(alive(cmd)).toBe(true);
    expect(alive(grandchild)).toBe(true);

    const second = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    await second.handle(startArgs(fx, { jobRef: `${'b'.repeat(24)}-c1`, runId: 'run-2' }));
    await until(() => !alive(cmd) && !alive(grandchild), 20_000);
    expect(alive(cmd)).toBe(false);
    expect(alive(grandchild)).toBe(false);
  }, 40_000);

  it('a superseded job whose leader exits on TERM still loses a TERM-ignoring command and its grandchild', async () => {
    const fx = await fixture();
    const argv = [
      '/bin/sh',
      '-c',
      '(trap "" TERM; sleep 300 & echo $! > "$TMPDIR/../gc"; wait) & echo $! > "$TMPDIR/../sub"; wait',
    ];
    const firstDir = path.join(fx.stateDir, JOB_REF);
    const first = handlerFor(fx, argv, { metaWaitMs: 400 });
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(firstDir, 'gc')) && readFileSync(path.join(firstDir, 'gc'), 'utf8').trim() !== '');
    await until(() => existsSync(path.join(firstDir, 'sub')) && readFileSync(path.join(firstDir, 'sub'), 'utf8').trim() !== '');
    const sub = pidFrom(path.join(firstDir, 'sub'));
    const grandchild = pidFrom(path.join(firstDir, 'gc'));
    expect(alive(sub)).toBe(true);
    expect(alive(grandchild)).toBe(true);

    const second = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    await second.handle(startArgs(fx, { jobRef: `${'b'.repeat(24)}-c1`, runId: 'run-2' }));
    await until(() => !alive(sub) && !alive(grandchild), 25_000);
    expect(alive(sub)).toBe(false);
    expect(alive(grandchild)).toBe(false);
    await until(() => existsSync(path.join(firstDir, 'exit')), 10_000);
    expect(existsSync(path.join(firstDir, 'exit'))).toBe(true);
  }, 60_000);

  it('with 2000 unrelated job dirs present, the one active job of this worktree is still superseded', async () => {
    const fx = await fixture();
    await mkdir(fx.stateDir, { recursive: true, mode: 0o700 });
    for (let index = 0; index < 2000; index += 1) {
      await mkdir(path.join(fx.stateDir, `${(index + 4096).toString(16).padStart(24, '0')}-c1`));
    }
    const firstDir = path.join(fx.stateDir, JOB_REF);
    const first = handlerFor(fx, ['/bin/sh', '-c', 'sleep 60'], { metaWaitMs: 400 });
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    const secondRef = `${'b'.repeat(24)}-c1`;
    const second = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    expect(resultOf(await second.handle(startArgs(fx, { jobRef: secondRef, runId: 'run-2' })))).toMatchObject({ state: 'RUNNING' });
    expect(existsSync(path.join(firstDir, 'superseded'))).toBe(true);
    expect(existsSync(path.join(fx.stateDir, secondRef, 'superseded'))).toBe(false);
  }, 60_000);

  it('stale index entries (missing dir, ended job, crash before the supervisor removed it) are cleaned on the next start', async () => {
    const fx = await fixture();
    const real = realpathSync(fx.worktree);
    await mkdir(fx.stateDir, { recursive: true, mode: 0o700 });
    const missing = `${'c'.repeat(24)}-c1`;
    const ended = `${'d'.repeat(24)}-c1`;
    await mkdir(path.join(fx.stateDir, ended));
    await writeFile(path.join(fx.stateDir, ended, 'exit'), '0 1 mac\n');
    expect(registerWorktreeJob(fx.stateDir, real, missing)).toBe(true);
    expect(registerWorktreeJob(fx.stateDir, real, ended)).toBe(true);

    const handler = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    expect(listWorktreeJobs(fx.stateDir, real)).toEqual([JOB_REF]);
    expect(existsSync(path.join(fx.stateDir, ended, 'superseded'))).toBe(false);
  });

  it('the supervisor removes its own index entry when the job ends', async () => {
    const fx = await fixture();
    const real = realpathSync(fx.worktree);
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'exit 0'], { metaWaitMs: 400 });
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(fx.stateDir, JOB_REF, 'exit')));
    await until(() => (listWorktreeJobs(fx.stateDir, real) ?? ['x']).length === 0, 5_000);
    expect(listWorktreeJobs(fx.stateDir, real)).toEqual([]);
  });

  it('a leader that exits right after the supersede marker, before the next poll, still loses a TERM-ignoring grandchild', async () => {
    const fx = await fixture();
    const argv = [
      '/bin/sh',
      '-c',
      '(trap "" TERM; sleep 300 & echo $! > "$TMPDIR/../gc"; wait) & while [ ! -e "$TMPDIR/../superseded" ]; do sleep 0.02; done; exit 0',
    ];
    const firstDir = path.join(fx.stateDir, JOB_REF);
    const first = handlerFor(fx, argv, { metaWaitMs: 400 });
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(firstDir, 'gc')) && readFileSync(path.join(firstDir, 'gc'), 'utf8').trim() !== '');
    const grandchild = pidFrom(path.join(firstDir, 'gc'));
    expect(alive(grandchild)).toBe(true);

    const second = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    await second.handle(startArgs(fx, { jobRef: `${'b'.repeat(24)}-c1`, runId: 'run-2' }));
    // The record may exist only once the group is gone: the descendant is dead the moment it appears.
    await until(() => existsSync(path.join(firstDir, 'exit')), 25_000);
    expect(existsSync(path.join(firstDir, 'exit'))).toBe(true);
    expect(alive(grandchild)).toBe(false);
    expect(existsSync(path.join(firstDir, 'group-not-empty'))).toBe(false);
  }, 60_000);

  it('a start is refused ERROR, launching nothing, when a running prior job cannot be marked superseded', async () => {
    const fx = await fixture();
    const firstDir = path.join(fx.stateDir, JOB_REF);
    const first = handlerFor(fx, ['/bin/sh', '-c', 'sleep 60'], { metaWaitMs: 400 });
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await chmod(firstDir, 0o500);
    try {
      if (process.getuid?.() !== 0) {
        const secondRef = `${'b'.repeat(24)}-c1`;
        const second = handlerFor(fx, ['/bin/sh', '-c', 'exit 0'], { metaWaitMs: 400 });
        expect(resultOf(await second.handle(startArgs(fx, { jobRef: secondRef, runId: 'run-2' })))).toEqual({ state: 'ERROR', ...NULL_SHAPE });
        expect(existsSync(path.join(fx.stateDir, secondRef))).toBe(false);
      }
    } finally {
      await chmod(firstDir, 0o700);
    }
  });

  it('a prior job whose exit record state cannot be read refuses the start', async () => {
    const fx = await fixture();
    const firstDir = path.join(fx.stateDir, JOB_REF);
    const first = handlerFor(fx, ['/bin/sh', '-c', 'sleep 60'], { metaWaitMs: 400 });
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await chmod(firstDir, 0o600);
    try {
      if (process.getuid?.() !== 0) {
        const secondRef = `${'b'.repeat(24)}-c1`;
        const second = handlerFor(fx, ['/bin/sh', '-c', 'exit 0'], { metaWaitMs: 400 });
        expect(resultOf(await second.handle(startArgs(fx, { jobRef: secondRef, runId: 'run-2' })))).toEqual({ state: 'ERROR', ...NULL_SHAPE });
        expect(existsSync(path.join(fx.stateDir, secondRef))).toBe(false);
      }
    } finally {
      await chmod(firstDir, 0o700);
    }
  });

  it('the index entry stays when the supervisor could not write the exit record', async () => {
    const fx = await fixture();
    const real = realpathSync(fx.worktree);
    const firstDir = path.join(fx.stateDir, JOB_REF);
    // The command makes `exit.tmp` a directory, so the supervisor cannot create its exit record.
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'mkdir "$TMPDIR/../exit.tmp"'], { metaWaitMs: 400 });
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(firstDir, 'exit.tmp')));
    const supervisor = pidFrom(path.join(firstDir, 'pid'));
    await until(() => !alive(supervisor), 10_000);
    expect(existsSync(path.join(firstDir, 'exit'))).toBe(false);
    expect(listWorktreeJobs(fx.stateDir, real)).toEqual([JOB_REF]);
  });

  it('the new gate launches only after a slow-stopping superseded job has a clean exit record', async () => {
    const fx = await fixture();
    const firstDir = path.join(fx.stateDir, JOB_REF);
    const first = handlerFor(fx, ['/bin/sh', '-c', "trap 'sleep 3; exit 0' TERM; sleep 60 & wait"], { metaWaitMs: 400 });
    expect(resultOf(await first.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(firstDir, 'pid')));
    await new Promise((resolve) => setTimeout(resolve, 300));

    const began = Date.now();
    const second = handlerFor(fx, ['/bin/sh', '-c', 'sleep 1'], { metaWaitMs: 400 });
    const secondRef = `${'b'.repeat(24)}-c1`;
    expect(resultOf(await second.handle(startArgs(fx, { jobRef: secondRef, runId: 'run-2' })))).toMatchObject({ state: 'RUNNING' });
    expect(Date.now() - began).toBeGreaterThanOrEqual(3000);
    expect(existsSync(path.join(firstDir, 'exit'))).toBe(true);
    expect(existsSync(path.join(firstDir, 'group-not-empty'))).toBe(false);
  }, 60_000);

  it('a superseded job that never stops refuses the start, launches nothing and keeps its marker', async () => {
    const fx = await fixture();
    const real = realpathSync(fx.worktree);
    const stuck = `${'c'.repeat(24)}-c1`;
    await mkdir(path.join(fx.stateDir, stuck), { recursive: true, mode: 0o700 });
    expect(registerWorktreeJob(fx.stateDir, real, stuck)).toBe(true);
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'exit 0'], { metaWaitMs: 400, supersedeWaitMs: 800 });
    expect(resultOf(await handler.handle(startArgs(fx)))).toEqual({ state: 'ERROR', ...NULL_SHAPE });
    expect(existsSync(path.join(fx.stateDir, JOB_REF))).toBe(false);
    expect(existsSync(path.join(fx.stateDir, stuck, 'superseded'))).toBe(true);
  });

  it('an entry whose job ended with group-not-empty stays active: never cleaned up, and it refuses the start', async () => {
    const fx = await fixture();
    const real = realpathSync(fx.worktree);
    const dirty = `${'d'.repeat(24)}-c1`;
    await mkdir(path.join(fx.stateDir, dirty), { recursive: true, mode: 0o700 });
    await writeFile(path.join(fx.stateDir, dirty, 'exit'), '0 1 mac\n');
    await writeFile(path.join(fx.stateDir, dirty, 'group-not-empty'), '');
    expect(registerWorktreeJob(fx.stateDir, real, dirty)).toBe(true);
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'exit 0'], { metaWaitMs: 400 });
    expect(resultOf(await handler.handle(startArgs(fx)))).toEqual({ state: 'ERROR', ...NULL_SHAPE });
    expect(existsSync(path.join(fx.stateDir, JOB_REF))).toBe(false);
    expect(listWorktreeJobs(fx.stateDir, real)).toEqual([dirty]);
  });

  it('an unreadable worktree index refuses the start without creating the job', async () => {
    const fx = await fixture();
    const real = realpathSync(fx.worktree);
    expect(registerWorktreeJob(fx.stateDir, real, `${'c'.repeat(24)}-c1`)).toBe(true);
    const indexDir = path.join(fx.stateDir, 'worktree-jobs', createHash('sha256').update(real).digest('hex'));
    await chmod(indexDir, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        const handler = handlerFor(fx, ['/bin/sh', '-c', 'exit 0'], { metaWaitMs: 400 });
        expect(resultOf(await handler.handle(startArgs(fx)))).toEqual({ state: 'ERROR', ...NULL_SHAPE });
        expect(existsSync(path.join(fx.stateDir, JOB_REF))).toBe(false);
      }
    } finally {
      await chmod(indexDir, 0o700);
    }
  });

  it('each gate attempt runs with its own TMPDIR under its job dir', async () => {
    const fx = await fixture();
    const argv = ['/bin/sh', '-c', 'printf %s "$TMPDIR" > "$TMPDIR/../tmpval"'];
    const refs = [`${'f'.repeat(24)}-c1`, `${'0'.repeat(24)}-c1`];
    for (const [index, jobRef] of refs.entries()) {
      const handler = handlerFor(fx, argv, { metaWaitMs: 400 });
      expect(resultOf(await handler.handle(startArgs(fx, { jobRef, runId: `run-${index}` })))).toMatchObject({ state: 'RUNNING' });
      // `tmpval` exists from the redirection on, before its content: the exit record says the command is done.
      await until(() => existsSync(path.join(fx.stateDir, jobRef, 'exit')));
    }
    const values = refs.map((ref) => readFileSync(path.join(fx.stateDir, ref, 'tmpval'), 'utf8'));
    expect(values[0]).toBe(path.join(fx.stateDir, refs[0]!, 'tmp'));
    expect(values[1]).toBe(path.join(fx.stateDir, refs[1]!, 'tmp'));
    expect(values[0]).not.toBe(values[1]);
  });

  it('the gate child receives an allow-listed environment without hostd secret-looking variables', async () => {
    const fx = await fixture();
    const allowed = ['PATH', 'HOME', 'TMPDIR', 'LANG'];
    const extras = { FLEET_TEST_SECRET_TOKEN: 'canary-value-not-for-children', FLEET_TEST_PLAIN_ONE: 'x1', FLEET_TEST_PLAIN_TWO: 'x2' };
    const saved = Object.fromEntries(allowed.map((name) => [name, process.env[name]]));
    Object.assign(process.env, extras, { TMPDIR: '/tmp/opencode', LANG: 'C', PATH: '/usr/bin:/bin', HOME: fx.dir });
    try {
      const handler = handlerFor(fx, ['/usr/bin/env']);
      expect(resultOf(await handler.handle(startArgs(fx, { key: FLEET_TEST_CANARY_A })))).toMatchObject({ state: 'RUNNING' });
      await until(() => existsSync(path.join(fx.stateDir, JOB_REF, 'exit')));
    } finally {
      for (const name of Object.keys(extras)) delete process.env[name];
      for (const name of allowed) {
        const value = saved[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const jobDir = path.join(fx.stateDir, JOB_REF);
    const output = readFileSync(path.join(jobDir, 'stdout'), 'utf8');
    const keys = output
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.slice(0, line.indexOf('=')))
      .sort();
    expect(keys).toEqual([...allowed].sort());
    expect(output).not.toContain('canary-value-not-for-children');
    expect(output).not.toContain(FLEET_TEST_CANARY_A);
  });

  it('the lock helper receives the same environment names as the gate command', async () => {
    const fx = await fixture();
    const toolDir = path.join(fx.dir, 'tools');
    await mkdir(toolDir);
    for (const name of ['timeout', 'setsid']) {
      await copyFile(sourceOf(name), path.join(toolDir, name));
      await chmod(path.join(toolDir, name), 0o755);
    }
    // `/proc/$$/environ` is what the helper was started with, before the shell adds anything of its own.
    const lockEnv = path.join(fx.dir, 'lock-env');
    await writeFile(path.join(toolDir, 'flock'), `#!/bin/sh\ncat /proc/$$/environ > '${lockEnv}'\nexec ${sourceOf('flock')} "$@"\n`);
    await chmod(path.join(toolDir, 'flock'), 0o755);
    const allowed = ['PATH', 'HOME', 'TMPDIR', 'LANG'];
    const saved = Object.fromEntries([...allowed, 'FLEET_TEST_PLAIN_ONE'].map((name) => [name, process.env[name]]));
    Object.assign(process.env, { TMPDIR: '/tmp/opencode', LANG: 'C', PATH: '/usr/bin:/bin', HOME: fx.dir, FLEET_TEST_PLAIN_ONE: 'x1' });
    try {
      const handler = handlerFor(fx, ['/usr/bin/env'], { toolDirs: [toolDir] });
      expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
      await until(() => existsSync(path.join(fx.stateDir, JOB_REF, 'exit')));
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const namesOf = (text: string, separator: string): string[] =>
      text
        .split(separator)
        .filter((line) => line.includes('='))
        .map((line) => line.slice(0, line.indexOf('=')))
        .sort();
    const gateNames = namesOf(readFileSync(path.join(fx.stateDir, JOB_REF, 'stdout'), 'utf8'), '\n');
    expect(gateNames).toEqual([...allowed].sort());
    expect(namesOf(readFileSync(lockEnv, 'utf8'), '\u0000')).toEqual(gateNames);
  });

  it('the pid recorded for the job is the leader of its own process group and session', async () => {
    const fx = await fixture();
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'sleep 3']);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(jobDir, 'pid')));
    const pid = Number(readFileSync(path.join(jobDir, 'pid'), 'utf8').trim());
    // The spawn-wait timeout signals -child.pid, which is only the supervisor's group when
    // the spawned process is the supervisor itself (setsid did not fork): pgrp and session equal the pid.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    expect(Number(fields[2])).toBe(pid);
    expect(Number(fields[3])).toBe(pid);
    process.kill(-pid, 'SIGKILL');
  });

  it('the exit record carries a MAC the conductor existing verifier accepts', async () => {
    const fx = await fixture();
    const handler = handlerFor(fx, EXIT_ARGV);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(jobDir, 'exit')));

    const [code, ended = '', mac = ''] = (await readFile(path.join(jobDir, 'exit'), 'utf8')).trim().split(' ');
    expect(code).toBe('3');
    expect(ended).toMatch(/^[0-9]+$/);
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    expect(verifies(FLEET_TEST_CANARY_A, JOB_REF, 3, ended, mac)).toBe(true);
    expect(verifies(FLEET_TEST_CANARY_B, JOB_REF, 3, ended, mac)).toBe(false);
    expect(verifies(FLEET_TEST_CANARY_A, JOB_REF, 4, ended, mac)).toBe(false);
    expect(verifies(FLEET_TEST_CANARY_A, `${'b'.repeat(24)}-c1`, 3, ended, mac)).toBe(false);

    const polled = resultOf(await createGatePollHandler({ config: loaded(fx, EXIT_ARGV) }).handle({ jobRef: JOB_REF }));
    expect(polled).toMatchObject({ state: 'FINISHED', code: 3, mac });

    for (const name of readdirSync(jobDir).filter((entry) => entry !== 'tmp')) {
      expect(readFileSync(path.join(jobDir, name), 'utf8')).not.toContain(FLEET_TEST_CANARY_A);
    }
  });

  it('a host without the required ptrace scope finishes the job 126 with no MAC', async () => {
    for (const scope of ['0', 'x', undefined]) {
      const fx = await fixture();
      const marker = path.join(fx.dir, 'marker');
      const ptraceFile = path.join(fx.dir, 'scope');
      if (scope !== undefined) await writeFile(ptraceFile, `${scope}\n`);
      const handler = createGateStartHandler({ config: loaded(fx, ['/bin/sh', '-c', `touch ${marker}`]), ptraceScopeFile: ptraceFile });
      expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });

      const jobDir = path.join(fx.stateDir, JOB_REF);
      await until(() => existsSync(path.join(jobDir, 'exit')));
      const tokens = (await readFile(path.join(jobDir, 'exit'), 'utf8')).trim().split(/\s+/);
      expect(tokens).toHaveLength(2);
      expect(tokens[0]).toBe('126');
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(path.join(jobDir, 'stdout'))).toBe(false);
    }
  });

  it('a worktree path with dot segments, a doubled slash or a control character is refused', async () => {
    const fx = await fixture();
    await mkdir(path.join(fx.dir, 'outside'));
    await symlink(path.join(fx.dir, 'outside'), path.join(fx.worktreeRoot, 'escape'));
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'exit 0']);
    for (const worktree of ['/srv//a', '/srv/./a', '/srv/a/..', '/srv/a/../b', '/srv/a\n']) {
      expect(await handler.handle(startArgs(fx, { worktree }))).toEqual({ ok: false, code: 'invalid-args' });
    }
    expect(await handler.handle(startArgs(fx, { worktree: path.join(fx.worktreeRoot, 'escape') }))).toEqual({
      ok: false,
      code: 'path-refused',
    });
    expect(existsSync(fx.stateDir)).toBe(false);
  });

  it('a request carrying an argv field is refused', async () => {
    const fx = await fixture();
    const marker = path.join(fx.dir, 'marker');
    const handler = handlerFor(fx, ['/bin/sh', '-c', `touch ${marker}`]);
    for (const extra of [{ argv: ['/bin/sh', '-c', `touch ${marker}`] }, { env: { A: '1' } }, { shell: '/bin/sh' }]) {
      expect(await handler.handle(startArgs(fx, extra))).toEqual({ ok: false, code: 'invalid-args' });
    }
    expect(existsSync(fx.stateDir)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('gateCommands config refuses every malformed shape', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'gate-config-'));
    const stateDir = path.join(dir, 'state');
    const roots = [path.join(dir, 'wt')];
    const repo = (name: string, commands: unknown) => Object.fromEntries([[name, commands]]);
    const one = (argv: unknown) => repo('org/repo', { 'yarn-test': argv });
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`c${i}`, ['/bin/sh']]));
    const cases: Array<[string, unknown]> = [
      ['string', 'x'],
      ['null', null],
      ['array', []],
      ['null repository entry', repo('org/repo', null)],
      ['array repository entry', repo('org/repo', [])],
      ['string repository entry', repo('org/repo', 'x')],
      ['empty repository', repo('', { 'yarn-test': ['/bin/sh'] })],
      ['long repository', repo('r'.repeat(129), { 'yarn-test': ['/bin/sh'] })],
      ['control repository', repo('a\u0001b', { 'yarn-test': ['/bin/sh'] })],
      ['dot-dot repository', repo('a/../b', { 'yarn-test': ['/bin/sh'] })],
      ['reserved repository __proto__', Object.fromEntries([['__proto__', { 'yarn-test': ['/bin/sh'] }]])],
      ['reserved repository constructor', repo('constructor', { 'yarn-test': ['/bin/sh'] })],
      ['reserved repository prototype', repo('prototype', { 'yarn-test': ['/bin/sh'] })],
      ['sixty-five repositories', Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`r${i}/x`, { c: ['/bin/sh'] }]))],
      ['thirty-three commands', repo('org/repo', many(33))],
      ['bad command name', repo('org/repo', { 'a b': ['/bin/sh'] })],
      ['dash command name', repo('org/repo', { '-x': ['/bin/sh'] })],
      ['empty command name', repo('org/repo', { '': ['/bin/sh'] })],
      ['long command name', repo('org/repo', { ['x'.repeat(129)]: ['/bin/sh'] })],
      ['reserved command __proto__', repo('org/repo', Object.fromEntries([['__proto__', ['/bin/sh']]]))],
      ['reserved command constructor', repo('org/repo', { constructor: ['/bin/sh'] })],
      ['reserved command prototype', repo('org/repo', { prototype: ['/bin/sh'] })],
      ['argv as string', one('sh')],
      ['empty argv', one([])],
      ['sixty-five argv items', one(Array.from({ length: 65 }, () => '/bin/sh'))],
      ['non-string argv item', one([1])],
      ['null argv item', one([null])],
      ['argv item with NUL', one(['/bin/sh', 'a\u0000b'])],
      ['empty argv item', one(['/bin/sh', ''])],
      ['argv item over 4096', one(['/bin/sh', 'x'.repeat(4097)])],
    ];
    let index = 0;
    for (const [name, gateCommands] of cases) {
      index += 1;
      const configPath = path.join(dir, `case-${index}.json`);
      await writeFile(configPath, JSON.stringify({ worktreeRoots: roots, gateCommands }));
      expect(await loadConfig(configPath, stateDir), name).toEqual({ ok: false, reason: 'malformed' });
    }

    const plainPath = path.join(dir, 'plain.json');
    await writeFile(plainPath, JSON.stringify({ worktreeRoots: roots }));
    const plain = await loadConfig(plainPath, stateDir);
    expect(plain.ok && 'gateCommands' in plain.config).toBe(false);

    const validPath = path.join(dir, 'valid.json');
    await writeFile(validPath, JSON.stringify({ worktreeRoots: roots, gateCommands: one(['/bin/sh', '-c', 'exit 0']) }));
    const valid = await loadConfig(validPath, stateDir);
    expect(valid.ok && valid.config.gateCommands?.get('org/repo')?.get('yarn-test')).toEqual(['/bin/sh', '-c', 'exit 0']);
  });

  it('gate.start is answered through a session', async () => {
    const fx = await fixture();
    const config = loaded(fx, ['/bin/sh', '-c', 'exit 0']);
    const input = new PassThrough();
    const written: string[] = [];
    const done = runSession({
      input,
      output: {
        write: (chunk: Uint8Array) => {
          written.push(Buffer.from(chunk).toString('utf8'));
          return true;
        },
      },
      config,
      handlers: new Map([['gate.start', createGateStartHandler({ config, ptraceScopeFile: fx.ptrace })]]),
      audit: createAuditLog({ append: async () => undefined }),
      agentVersion: '0.1.0',
    });
    input.write(encodeFrame({ v: 1, id: 'start-1', epoch: 0, verb: 'gate.start', args: startArgs(fx) }));
    input.end();
    await done;
    const frames = written
      .join('')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(frames.find((frame) => frame['id'] === 'start-1')).toMatchObject({ ok: true, result: { state: 'RUNNING' } });
  });

  it('the job supervisor outlives the hostd session that started it and the job finishes with a verifiable MAC', async () => {
    const fx = await fixture();
    const argv = ['/bin/sleep', '3'];
    const configPath = path.join(fx.dir, 'hostd.json');
    await writeFile(configPath, JSON.stringify({ worktreeRoots: [fx.worktreeRoot], gateCommands: { 'org/repo': { 'yarn-test': argv } } }));
    const hostd = spawn(process.execPath, [HOSTD_BIN, '--stdio', '--config', configPath, '--state-dir', path.join(fx.dir, 'state')], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let supervisorPid: number | undefined;
    try {
      let output = '';
      hostd.stdout.setEncoding('utf8');
      hostd.stdout.on('data', (chunk: string) => {
        output += chunk;
      });
      const exited = new Promise<number | null>((resolve) => hostd.once('exit', (code) => resolve(code)));
      hostd.stdin.write(encodeFrame({ v: 1, id: 'start-1', epoch: 0, verb: 'gate.start', args: startArgs(fx, { key: FLEET_TEST_CANARY_A }) }));
      await until(() => output.includes('"RUNNING"'));
      expect(output).toContain('"RUNNING"');
      const jobDir = path.join(fx.stateDir, JOB_REF);
      await until(() => existsSync(path.join(jobDir, 'pid')));
      supervisorPid = pidFrom(path.join(jobDir, 'pid'));
      expect(existsSync(path.join(jobDir, 'exit'))).toBe(false);
      hostd.stdin.end();
      expect(await exited).toBe(0);
      expect(existsSync(path.join(jobDir, 'exit'))).toBe(false);
      expect(alive(supervisorPid)).toBe(true);

      await until(() => existsSync(path.join(jobDir, 'exit')), 8000);
      const polled = resultOf(await createGatePollHandler({ config: loaded(fx, argv) }).handle({ jobRef: JOB_REF }));
      expect(polled).toMatchObject({ state: 'FINISHED', code: 0 });
      expect(polled['mac']).toMatch(/^[0-9a-f]{64}$/);
      expect(verifies(FLEET_TEST_CANARY_A, JOB_REF, 0, String(polled['ended']), String(polled['mac']))).toBe(true);
    } finally {
      if (supervisorPid !== undefined && alive(supervisorPid)) end(supervisorPid);
    }
  });

  it('the job supervisor refuses a malformed command line without spawning or writing any file', async () => {
    const fx = await fixture();
    const jobDir = path.join(fx.dir, 'job');
    await mkdir(jobDir);
    const timeout = sourceOf('timeout');
    const marker = path.join(fx.dir, 'spawn-marker');
    const markArgv = ['/bin/sh', '-c', `touch ${marker}`];
    const malformed: string[][] = [
      [jobDir, '600', '1', JOB_REF, fx.ptrace, timeout, '--'],
      [jobDir, '0', '1', JOB_REF, fx.ptrace, timeout, '--', ...markArgv],
      [jobDir, '600', '-1', JOB_REF, fx.ptrace, timeout, '--', ...markArgv],
      [jobDir, 'soon', '1', JOB_REF, fx.ptrace, timeout, '--', ...markArgv],
      [jobDir, '600', '1', JOB_REF, fx.ptrace, timeout, ...markArgv],
      ['relative', '600', '1', JOB_REF, fx.ptrace, timeout, '--', ...markArgv],
    ];
    for (const args of malformed) {
      const result = spawnSync(process.execPath, [SUPERVISOR_BIN, ...args], { input: `${FLEET_TEST_CANARY_A}\n` });
      expect(result.status).toBe(2);
    }
    expect(readdirSync(jobDir)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it('a registered argument carrying shell metacharacters is passed literally and nothing expands', async () => {
    const fx = await fixture();
    const marker = path.join(fx.dir, 'marker');
    const items = [`$(touch ${marker})`, `\`touch ${marker}\``, `; touch ${marker}`, '$HOME'];
    const handler = handlerFor(fx, ['/bin/echo', ...items]);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(jobDir, 'exit')));
    expect(readFileSync(path.join(jobDir, 'stdout'), 'utf8')).toBe(`${items.join(' ')}\n`);
    expect(existsSync(marker)).toBe(false);
  });

  it('timeout -s KILL ends a grandchild that traps TERM before the backup timer fires', async () => {
    const fx = await fixture();
    const grandchildFile = path.join(fx.dir, 'grandchild.pid');
    const argv = ['/bin/sh', '-c', `trap '' TERM; sleep 30 & echo $! > ${grandchildFile}; wait`];
    const handler = handlerFor(fx, argv);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    let grandchild: number | undefined;
    try {
      expect(resultOf(await handler.handle(startArgs(fx, { timeoutSeconds: 1 })))).toMatchObject({ state: 'RUNNING' });
      await until(() => existsSync(grandchildFile) && readFileSync(grandchildFile, 'utf8').trim() !== '');
      grandchild = pidFrom(grandchildFile);
      expect(alive(grandchild)).toBe(true);
      // timeoutSeconds + 3: the backup kill at timeoutSeconds + 5 must not be what ends the job.
      await until(() => existsSync(path.join(jobDir, 'exit')), 4000);
      expect(existsSync(path.join(jobDir, 'exit'))).toBe(true);
      // The exit record can land before the kernel has finished delivering SIGKILL to the rest of
      // the group, so wait for the grandchild to go. Still failing if KILL never reaches it.
      const target = grandchild;
      await until(() => !alive(target), 3000);
      expect(alive(grandchild)).toBe(false);
    } finally {
      if (grandchild !== undefined && alive(grandchild)) end(grandchild);
    }
  });

  it('the supervisor never receives the MAC key in its command line, its environment or the job files', async () => {
    const fx = await fixture();
    const handler = handlerFor(fx, ['/bin/sleep', '2']);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(jobDir, 'pid')));
    const supervisor = pidFrom(path.join(jobDir, 'pid'));
    expect(readFileSync(`/proc/${supervisor}/cmdline`, 'utf8')).not.toContain(FLEET_TEST_CANARY_A);
    expect(readFileSync(`/proc/${supervisor}/environ`, 'utf8')).not.toContain(FLEET_TEST_CANARY_A);
    await until(() => existsSync(path.join(jobDir, 'exit')));
    for (const name of readdirSync(jobDir).filter((entry) => entry !== 'tmp')) {
      expect(readFileSync(path.join(jobDir, name), 'utf8')).not.toContain(FLEET_TEST_CANARY_A);
    }
  });

  it('a registered target that is missing exits 127 with a valid three-token MAC record', async () => {
    const fx = await fixture();
    const argv = ['/nonexistent/fleet-missing-target'];
    const handler = handlerFor(fx, argv);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    expect(resultOf(await handler.handle(startArgs(fx, { key: FLEET_TEST_CANARY_A })))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(jobDir, 'exit')));
    const tokens = exitTokens(jobDir);
    expect(tokens).toHaveLength(3);
    const [code, ended = '', mac = ''] = tokens;
    expect(code).toBe('127');
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    expect(verifies(FLEET_TEST_CANARY_A, JOB_REF, 127, ended, mac)).toBe(true);
    const polled = resultOf(await createGatePollHandler({ config: loaded(fx, argv) }).handle({ jobRef: JOB_REF }));
    expect(polled).toMatchObject({ state: 'FINISHED', code: 127, mac });
  });

  it('a job whose supervisor is killed before it writes the exit record polls as DIED', async () => {
    const fx = await fixture();
    const jobPidFile = path.join(fx.dir, 'job.pid');
    const argv = ['/bin/sh', '-c', `echo $$ > ${jobPidFile}; exec sleep 30`];
    const handler = handlerFor(fx, argv);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    let job: number | undefined;
    try {
      expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
      await until(() => existsSync(jobPidFile) && readFileSync(jobPidFile, 'utf8').trim() !== '');
      job = pidFrom(jobPidFile);
      const supervisor = pidFrom(path.join(jobDir, 'pid'));
      process.kill(supervisor, 'SIGKILL');
      await until(() => !alive(supervisor));
      expect(existsSync(path.join(jobDir, 'exit'))).toBe(false);
      const polled = resultOf(await createGatePollHandler({ config: loaded(fx, argv) }).handle({ jobRef: JOB_REF }));
      expect(polled).toMatchObject({ state: 'DIED', start: expect.any(Number), deadline: expect.any(Number), code: null, ended: null, mac: null });
    } finally {
      const group = job === undefined ? undefined : groupOf(job);
      if (group !== undefined) end(-group);
    }
  });

  it('hostile and malformed gate.start arguments are refused the same way by the decoder and by the handler', async () => {
    const fx = await fixture();
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'exit 0']);
    const valid = startArgs(fx);
    let getterCalls = 0;
    const hostileGetter = { ...valid };
    Object.defineProperty(hostileGetter, 'key', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        throw new Error('getter must not run');
      },
    });
    let trapCalls = 0;
    const proxied = new Proxy(valid, {
      get: (target, property) => {
        trapCalls += 1;
        return Reflect.get(target, property);
      },
      ownKeys: (target) => {
        trapCalls += 1;
        return Reflect.ownKeys(target);
      },
    });
    const cases: Array<[unknown, string]> = [
      [null, 'not-an-object'],
      [undefined, 'not-an-object'],
      [proxied, 'not-an-object'],
      [{ ...valid, timeoutSeconds: '600' }, 'invalid-field'],
      [{ ...valid, command: 7 }, 'invalid-field'],
      [hostileGetter, 'invalid-field'],
      [JSON.parse('{"__proto__": {"polluted": true}, "repository": "org/repo"}'), 'unknown-key'],
      [{ ...valid, constructor: 'x' }, 'unknown-key'],
      [{ ...valid, prototype: 'x' }, 'unknown-key'],
    ];
    for (const [args, code] of cases) {
      expect(decodeGateStartArgs(args)).toEqual({ ok: false, code });
      expect(await handler.handle(args)).toEqual({ ok: false, code: 'invalid-args' });
    }
    expect(getterCalls).toBe(0);
    expect(trapCalls).toBe(0);
    expect(existsSync(fx.stateDir)).toBe(false);
  });

  it('a non-iterable, sparse or array-like value is refused by the list decoder with the pinned code', () => {
    const sparse: string[] = [];
    sparse[1] = 'org/';
    expect(decodeGateListArgs({ prefixes: 'org/' })).toEqual({ ok: false, code: 'invalid-field' });
    expect(decodeGateListArgs({ prefixes: sparse })).toEqual({ ok: false, code: 'invalid-field' });
    expect(decodeGateListArgs({ length: 3, 0: 'org/' })).toEqual({ ok: false, code: 'not-an-object' });
  });

  it('a toolDirs value that is not an array of strings throws a TypeError when the handler is built', async () => {
    const fx = await fixture();
    expect(() => handlerFor(fx, ['/bin/true'], { toolDirs: 'x' as unknown as string[] })).toThrow(
      new TypeError('toolDirs must be an array of strings'),
    );
  });
});
