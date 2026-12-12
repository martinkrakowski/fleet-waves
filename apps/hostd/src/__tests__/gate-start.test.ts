import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { encodeFrame, type JsonObject } from '@fleet/hostd-protocol';
import { describe, expect, it } from 'vitest';
import { createAuditLog } from '../audit-log.js';
import { loadConfig, type ConfigLoadResult } from '../config.js';
import { createGatePollHandler } from '../handlers/gate-read.js';
import { createGateStartHandler } from '../handlers/gate-start.js';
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

function handlerFor(fx: Fixture, argv: readonly string[], extra: { metaWaitMs?: number; toolDirs?: readonly string[] } = {}) {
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
    for (const name of ['sh', 'timeout', 'python3', 'date', 'mv']) {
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

  it('the gate child receives an allow-listed environment without hostd secret-looking variables', async () => {
    const fx = await fixture();
    const outFile = path.join(fx.dir, 'child-env.txt');
    const extras = { FLEET_TEST_SECRET_TOKEN: 'canary-value-not-for-children', FLEET_TEST_PLAIN_ONE: 'x1', FLEET_TEST_PLAIN_TWO: 'x2' };
    Object.assign(process.env, extras);
    try {
      const argv = ['/bin/sh', '-c', `exec env > ${outFile}`];
      const handler = handlerFor(fx, argv);
      expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
      await until(() => existsSync(path.join(fx.stateDir, JOB_REF, 'exit')));
    } finally {
      for (const name of Object.keys(extras)) delete process.env[name];
    }
    const lines = readFileSync(outFile, 'utf8').split('\n');
    expect(lines.some((line) => line.startsWith('FLEET_TEST_SECRET_TOKEN='))).toBe(false);
    expect(readFileSync(outFile, 'utf8')).not.toContain('canary-value-not-for-children');
    expect(lines.some((line) => line.startsWith('PATH='))).toBe(true);
    const keys = lines.filter((line) => line.includes('=')).map((line) => line.slice(0, line.indexOf('=')));
    // PWD is set by the wrapper shell itself, not copied from hostd.
    expect(keys.filter((key) => !['PATH', 'HOME', 'TMPDIR', 'LANG', 'PWD'].includes(key))).toEqual([]);
  });

  it('the wrapper pid recorded for the job is the leader of its own process group and session', async () => {
    const fx = await fixture();
    const handler = handlerFor(fx, ['/bin/sh', '-c', 'sleep 3']);
    const jobDir = path.join(fx.stateDir, JOB_REF);
    expect(resultOf(await handler.handle(startArgs(fx)))).toMatchObject({ state: 'RUNNING' });
    await until(() => existsSync(path.join(jobDir, 'pid')));
    const pid = Number(readFileSync(path.join(jobDir, 'pid'), 'utf8').trim());
    // The spawn-wait timeout signals -child.pid, which is only the wrapper's group when
    // the spawned process is the wrapper itself (setsid did not fork): pgrp and session equal the pid.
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

    for (const name of readdirSync(jobDir)) {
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
});
