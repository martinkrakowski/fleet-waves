/**
 * The relay gate worktree name (an attempt hash, never the attempt id), the
 * old-name rule, and the sweep of one attempt's kept worktrees. The lock
 * commands (test, ln, readlink, rm) run for real in a temporary directory; git
 * and the gate commands are scripted.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import type {
  EvaluateGatePredicatesRequest,
  ReapRelayGateWorktreesRequest,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const ATTEMPT = 'attempt-1';
const OTHER_ATTEMPT = 'attempt-other';
const MARGIN_MS = 5 * 60 * 1000;
const REAL_COMMANDS = ['test', 'ln', 'readlink', 'rm'];
const HOST = hostname().replace(/[^A-Za-z0-9._-]/g, '-');
const BOOT = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const PIDNS = readlinkSync('/proc/self/ns/pid').replace(/\D/g, '');
const DEADLINE = '2026-06-01T00:00:00.000Z';
const DEADLINE_MS = Date.parse(DEADLINE);

function ownerText(epochMs = Date.now(), pid: number = process.ppid): string {
  return ['v1', HOST, PIDNS, String(pid), BOOT, String(epochMs), 'abc123'].join(':');
}

function runReal(argv: readonly string[]): Promise<CommandRunResult> {
  return new Promise((resolve) => {
    execFile(argv[0] as string, argv.slice(1), (error, stdout, stderr) => {
      const exitCode = error === null ? 0 : Number(error.code);
      resolve({ exitCode, signal: null, stdout, stderr });
    });
  });
}

/** A candidate name of one attempt: the attempt hash, then the key suffix. */
function gateName(attemptId: string, tag: string): string {
  const hash = createHash('sha256').update(attemptId).digest('hex').slice(0, 24);
  return `pf-gate-${hash}-${tag}`;
}

/** The old name of a key: only the key suffix, before names carried the attempt hash. */
function oldGateName(jobKey: string): string {
  const suffix = createHash('sha256')
    .update(ATTEMPT + '\0' + HEAD + '\0' + jobKey)
    .digest('hex')
    .slice(0, 24);
  return `pf-gate-${suffix}`;
}

function hexTag(index: number): string {
  return index.toString(16).padStart(24, '0');
}

interface Hooks {
  readonly status?: string;
  listOutput?: string;
  listExitCode?: number;
  listError?: boolean;
  removeExitCode?: number;
  removeError?: boolean;
  /** What the old-name probe does instead of running: answers this, throws in the call or rejects. */
  probeOld?: Partial<CommandRunResult> | 'throws' | 'rejects';
  throwOnTestLOf?: (path: string) => boolean;
}

let base: string;
let worktreeRoot: string;
let hooks: Hooks;
let records: string[][];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'relay-reap-')));
  worktreeRoot = join(base, 'gates');
  mkdirSync(worktreeRoot);
  hooks = {};
  records = [];
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** The porcelain listing of every real entry under the worktree root. */
function scannedList(): string {
  return readdirSync(worktreeRoot)
    .filter((name) => !name.includes('.lock'))
    .map((name) => `worktree ${join(worktreeRoot, name)}\nHEAD ${HEAD}\ndetached\n`)
    .join('\n');
}

function gitAnswer(argv: readonly string[]): Partial<CommandRunResult> {
  if (argv.includes('worktree')) {
    if (argv.includes('add')) {
      mkdirSync(argv[argv.indexOf('--detach') + 1] as string);
    }
    if (argv.includes('remove')) {
      if (hooks.removeError === true) {
        return { exitCode: null, error: 'remove failed', errorCode: 'timeout' };
      }
      if ((hooks.removeExitCode ?? 0) === 0) {
        rmSync(argv[argv.length - 1] as string, { recursive: true, force: true });
      }
      return { exitCode: hooks.removeExitCode ?? 0 };
    }
    if (argv.includes('list')) {
      if (hooks.listError === true) {
        return { exitCode: null, error: 'list failed', errorCode: 'timeout' };
      }
      return { exitCode: hooks.listExitCode ?? 0, stdout: hooks.listOutput ?? scannedList() };
    }
    return {};
  }
  if (argv.includes('symbolic-ref')) {
    return { exitCode: 1 };
  }
  if (argv.includes('rev-parse')) {
    return { stdout: HEAD + '\n' };
  }
  if (argv.includes('rev-list')) {
    return { stdout: '2\n' };
  }
  if (argv.includes('status')) {
    return { stdout: hooks.status ?? '' };
  }
  return {};
}

function isOldNameProbe(argv: readonly string[]): boolean {
  return argv[0] === 'test' && argv[1] === '-e' && /\/pf-gate-[0-9a-f]{24}$/.test(argv[2] ?? '');
}

function makeExecutor(): CommandExecutorPort {
  const scripted = makeScriptedExecutor();
  return {
    // Not async: a scripted throw leaves the call itself, before any promise exists.
    run(argv, options) {
      if (hooks.probeOld === 'throws' && isOldNameProbe(argv)) {
        records.push([...argv]);
        throw new Error('old-name probe threw');
      }
      return scripted.run(argv, options);
    },
  };
}

function makeScriptedExecutor(): CommandExecutorPort {
  return {
    async run(argv) {
      records.push([...argv]);
      if (hooks.probeOld !== undefined && isOldNameProbe(argv)) {
        if (typeof hooks.probeOld === 'string') {
          throw new Error('old-name probe rejected');
        }
        return { exitCode: null, signal: null, stdout: '', stderr: '', ...hooks.probeOld };
      }
      if (argv[0] === 'test' && argv.includes('-L')) {
        if (hooks.throwOnTestLOf?.(argv[2] ?? '') === true) {
          throw new Error('probe threw');
        }
      }
      if (REAL_COMMANDS.includes(argv[0] as string)) {
        return await runReal(argv);
      }
      return { exitCode: 0, signal: null, stdout: '', stderr: '', ...gitAnswer(argv) };
    },
  };
}

interface AdapterOptions {
  readonly nowMs?: () => number;
  readonly detached?: boolean;
  readonly relayResolution?: 'ok' | 'refused';
  readonly trusted?: { readonly bareRoots: readonly string[]; readonly worktreeRoots: readonly string[] };
}

function makeAdapter(options: AdapterOptions = {}): GatePredicateAdapter {
  const executor = makeExecutor();
  return new GatePredicateAdapter({
    executorForRecordedHost: () =>
      options.relayResolution === 'refused'
        ? { ok: false, reason: 'unknown relay host' }
        : { ok: true, executor },
    laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
    nowMs: options.nowMs ?? (() => Date.now()),
    trustedRelayRoots: options.trusted ?? { bareRoots: [base], worktreeRoots: [base] },
    ...(options.detached === true
      ? {
          detachedGateJobs: true,
          detachedGateJobOptions: { root: '/state/gate-jobs' },
          gateSettleMs: 0,
        }
      : {}),
  });
}

function request(extra: Record<string, unknown> = {}): EvaluateGatePredicatesRequest {
  return {
    attemptId: ATTEMPT,
    worktreePath: '/container/attempt',
    runner: { kind: 'agy', remotePort: null, host: 'agy-container', hostName: 'agy', agent: null, model: null, variant: null },
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
    relay: {
      runner: { kind: 'opencode', remotePort: 4096, host: 'relay-host', hostName: 'relay', agent: null, model: null, variant: null },
      barePath: join(base, 'fleet.git'),
      worktreeRoot,
    },
    jobKey: 'job-1',
    ...extra,
  } as unknown as EvaluateGatePredicatesRequest;
}

function reapRequest(
  extra: Record<string, unknown> = {},
): ReapRelayGateWorktreesRequest {
  return {
    attemptId: ATTEMPT,
    relay: {
      runner: { kind: 'opencode', remotePort: 4096, host: 'relay-host', hostName: 'relay', agent: null, model: null, variant: null },
      barePath: join(base, 'fleet.git'),
      worktreeRoot,
    },
    jobsEndByIso: null,
    ...extra,
  } as unknown as ReapRelayGateWorktreesRequest;
}

const locks = (): string[] =>
  readdirSync(worktreeRoot).filter((name) => name.endsWith('.lock'));
const noRmOnAWorktree = (): boolean =>
  records.every((argv) => argv[0] !== 'rm' || (argv[argv.length - 1] ?? '').endsWith('.lock'));

describe('relay gate worktree name', () => {
  it('names a new relay gate worktree with the attempt hash and never with the attempt id', async () => {
    const adapter = makeAdapter();
    const outcome = await adapter.evaluateGatePredicates(request());
    expect(outcome.outcome).toBe('evaluated');
    const added = records.find((argv) => argv.includes('worktree') && argv.includes('add'));
    const path = added?.[added.indexOf('--detach') + 1];
    const expected = join(worktreeRoot, gateName(ATTEMPT, createHash('sha256')
      .update(ATTEMPT + '\0' + HEAD + '\0job-1')
      .digest('hex')
      .slice(0, 24)));
    expect(path).toBe(expected);
    expect(path ?? '').toMatch(/^\/.*\/pf-gate-[0-9a-f]{24}-[0-9a-f]{24}$/);
    // The attempt id itself never appears in any path the evaluation used.
    expect(records.some((argv) => argv.some((part) => part.includes(ATTEMPT)))).toBe(false);
  });

  it('keeps using the old-name worktree of a pending key', async () => {
    const oldPath = join(worktreeRoot, oldGateName('job-1'));
    mkdirSync(oldPath);

    // The journalled job still runs: the pending answer keeps the old-name
    // worktree, adds no new one and leaves no lock.
    const knownJobs = [
      {
        jobRef: gateJobKeyHash('job-1') + '-c0',
        host: 'relay-host',
        startedAtIso: '2026-12-18T00:00:00.000Z',
        deadlineIso: '2099-12-18T00:00:00.000Z',
        key: 'd'.repeat(64),
      },
    ];
    const pending = await makeAdapter({ detached: true }).evaluateGatePredicates(request({ knownJobs }));
    expect(pending.outcome).toBe('pending');
    expect(records.some((argv) => argv.includes(oldPath) && argv.includes('rev-parse'))).toBe(true);
    expect(records.some((argv) => argv.includes('worktree') && (argv.includes('add') || argv.includes('remove')))).toBe(false);
    expect(readdirSync(worktreeRoot)).toEqual([oldGateName('job-1')]);

    records = [];
    const outcome = await makeAdapter().evaluateGatePredicates(request());
    expect(outcome.outcome).toBe('evaluated');
    expect(records.some((argv) => argv.includes('worktree') && argv.includes('add'))).toBe(false);
    expect(records.some((argv) => argv.includes(oldPath) && argv.includes('rev-parse'))).toBe(true);
    // The verdict reaps the old-name worktree it used, and the new name never existed.
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(join(worktreeRoot, gateName(ATTEMPT, hexTag(0))))).toBe(false);
    expect(readdirSync(worktreeRoot)).toEqual([]);
  });

  it('refuses when the old-name probe does not complete', async () => {
    const incomplete: NonNullable<Hooks['probeOld']>[] = [
      { exitCode: 2 },
      { exitCode: null },
      { exitCode: null, error: 'probe failed', errorCode: 'timeout' },
      'throws',
      'rejects',
    ];
    for (const probeOld of incomplete) {
      hooks = { probeOld };
      records = [];

      expect(await makeAdapter().evaluateGatePredicates(request())).toEqual({
        outcome: 'unavailable',
        reason: 'relay worktree probe did not complete',
      });
      // The probe is the last command: no lock, no second probe, no new name.
      expect(isOldNameProbe(records.at(-1) ?? [])).toBe(true);
      expect(records.some((argv) => argv[0] === 'ln')).toBe(false);
      expect(readdirSync(worktreeRoot)).toEqual([]);
    }
  });
});

describe('relay gate worktree sweep', () => {
  it('removes the kept worktrees of the attempt and leaves those of another attempt', async () => {
    const own = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    const other = join(worktreeRoot, gateName(OTHER_ATTEMPT, hexTag(1)));
    const old = join(worktreeRoot, oldGateName('job-9'));
    mkdirSync(own);
    mkdirSync(other);
    mkdirSync(old);

    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'swept',
      removed: 1,
      locked: 0,
      failed: 0,
    });
    expect(existsSync(own)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(old)).toBe(true);
    expect(noRmOnAWorktree()).toBe(true);
  });

  it('leaves and counts a worktree whose lock is held, stale or unreadable', async () => {
    const held = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    const stale = join(worktreeRoot, gateName(ATTEMPT, hexTag(2)));
    const unreadable = join(worktreeRoot, gateName(ATTEMPT, hexTag(3)));
    const heldText = ownerText();
    for (const path of [held, stale, unreadable]) {
      mkdirSync(path);
    }
    symlinkSync(heldText, held + '.lock');
    symlinkSync(ownerText(Date.now() - 3 * 60 * 60 * 1000, process.ppid), stale + '.lock');
    writeFileSync(unreadable + '.lock', 'x');

    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'swept',
      removed: 0,
      locked: 3,
      failed: 0,
    });
    expect(existsSync(held)).toBe(true);
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(unreadable)).toBe(true);
    expect(readlinkSync(held + '.lock')).toBe(heldText);
    expect(readFileSync(unreadable + '.lock', 'utf8')).toBe('x');
    expect(noRmOnAWorktree()).toBe(true);
  });

  it('refuses the sweep while a journalled job may still run', async () => {
    const own = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    mkdirSync(own);

    expect(
      await makeAdapter().reapRelayGateWorktrees(
        reapRequest({ jobsEndByIso: '2099-12-18T00:00:00.000Z' }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'jobs-may-run' });
    expect(records).toEqual([]);
    expect(existsSync(own)).toBe(true);
  });

  it('refuses the sweep one millisecond before the margin after the last deadline and sweeps exactly at it', async () => {
    const own = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    mkdirSync(own);

    const before = makeAdapter({ nowMs: () => DEADLINE_MS + MARGIN_MS - 1 });
    expect(await before.reapRelayGateWorktrees(reapRequest({ jobsEndByIso: DEADLINE }))).toEqual({
      outcome: 'refused',
      reason: 'jobs-may-run',
    });
    expect(existsSync(own)).toBe(true);

    const at = makeAdapter({ nowMs: () => DEADLINE_MS + MARGIN_MS });
    expect(await at.reapRelayGateWorktrees(reapRequest({ jobsEndByIso: DEADLINE }))).toEqual({
      outcome: 'swept',
      removed: 1,
      locked: 0,
      failed: 0,
    });
    expect(existsSync(own)).toBe(false);
  });

  it('sweeps at once when the attempt has no journalled job', async () => {
    const own = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    mkdirSync(own);

    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'swept',
      removed: 1,
      locked: 0,
      failed: 0,
    });
    expect(existsSync(own)).toBe(false);
    expect(locks()).toEqual([]);
  });

  it('answers unavailable and releases the lock when a step throws', async () => {
    const first = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    const second = join(worktreeRoot, gateName(ATTEMPT, hexTag(2)));
    mkdirSync(first);
    mkdirSync(second);
    hooks.throwOnTestLOf = (path) => path === first || path === second;

    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'unavailable',
      reason: 'relay gate sweep did not complete',
    });
    // The lock of the candidate in hand was released; nothing was removed.
    expect(locks()).toEqual([]);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
  });

  it('counts a worktree whose removal fails and never runs rm on a worktree', async () => {
    const own = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    mkdirSync(own);
    hooks.removeExitCode = 1;

    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'swept',
      removed: 0,
      locked: 0,
      failed: 1,
    });
    expect(existsSync(own)).toBe(true);
    expect(locks()).toEqual([]);
    expect(noRmOnAWorktree()).toBe(true);

    hooks = {};
    hooks.removeError = true;
    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'swept',
      removed: 0,
      locked: 0,
      failed: 1,
    });
    expect(noRmOnAWorktree()).toBe(true);
  });

  it('refuses a malformed sweep request without a host command', async () => {
    const validRelay = {
      runner: { kind: 'opencode', remotePort: 4096, host: 'relay-host', hostName: 'relay', agent: null, model: null, variant: null },
      barePath: join(base, 'fleet.git'),
      worktreeRoot,
    };
    class Instance {}
    const polluted = { ...reapRequest() };
    Object.defineProperty(polluted, '__proto__', { value: {}, enumerable: true });
    const pollutedKeyRequest = (): unknown => polluted;
    const cases: [string, unknown][] = [
      ['a null request', null],
      ['an undefined request', undefined],
      ['a primitive request', 42],
      ['a string request', 'sweep'],
      ['an array request', [validRelay]],
      ['an array-like request', { ...reapRequest(), length: 1_000_000_000 }],
      ['a class instance request', new Instance()],
      ['a request without a relay', { attemptId: ATTEMPT, jobsEndByIso: null }],
      ['a request without a jobs deadline', { attemptId: ATTEMPT, relay: validRelay }],
      ['a request without an attempt id', { relay: validRelay, jobsEndByIso: null }],
      ['an empty attempt id', reapRequest({ attemptId: '' })],
      ['an overlong attempt id', reapRequest({ attemptId: 'a'.repeat(257) })],
      ['a non-string attempt id', reapRequest({ attemptId: 7 })],
      ['an array attempt id', reapRequest({ attemptId: ['a', 'b'] })],
      ['a null relay', reapRequest({ relay: null })],
      ['a primitive relay', reapRequest({ relay: 'relay' })],
      ['an array relay', reapRequest({ relay: [] })],
      ['a relay with an unsafe bare path', reapRequest({ relay: { ...validRelay, barePath: 'repos/fleet.git' } })],
      ['a relay without a host', reapRequest({ relay: { ...validRelay, runner: { ...validRelay.runner, host: null, hostName: null } } })],
      ['a deadline string of null', reapRequest({ jobsEndByIso: 'null' })],
      ['a deadline without a zone', reapRequest({ jobsEndByIso: '2026-06-01T00:00:00.000' })],
      ['a deadline that is not a time', reapRequest({ jobsEndByIso: 'not-a-time' })],
      ['an overlong deadline', reapRequest({ jobsEndByIso: '2026-06-01T00:00:00.000000000000000000000000000000000000000000000000000000000Z' })],
      ['a non-string deadline', reapRequest({ jobsEndByIso: 0 })],
      ['a request with an unknown key', { ...reapRequest(), extra: true }],
      ['a request with a prototype-polluting key', pollutedKeyRequest()],
    ];
    for (const [label, candidate] of cases) {
      const adapter = makeAdapter();
      expect(
        await adapter.reapRelayGateWorktrees(candidate as ReapRelayGateWorktreesRequest),
        label,
      ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(records, label).toEqual([]);
    }
  });

  it('refuses a Proxy or getter-backed sweep request without running a trap, a getter or a host command', async () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const validRelay = {
      runner: { kind: 'opencode', remotePort: 4096, host: 'relay-host', hostName: 'relay', agent: null, model: null, variant: null },
      barePath: join(base, 'fleet.git'),
      worktreeRoot,
    };
    const getterField = (key: string, value: unknown): object => {
      const object: Record<string, unknown> = {
        attemptId: ATTEMPT,
        relay: validRelay,
        jobsEndByIso: null,
      };
      delete object[key];
      Object.defineProperty(object, key, {
        enumerable: true,
        get() {
          getterRuns += 1;
          return value;
        },
      });
      return object;
    };
    const relayBarePathGetter = { ...validRelay };
    Object.defineProperty(relayBarePathGetter, 'barePath', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return validRelay.barePath;
      },
    });
    const counted = (value: object): object =>
      new Proxy(value, {
        get(target, property, receiver) {
          trapRuns += 1;
          return Reflect.get(target, property, receiver);
        },
        getOwnPropertyDescriptor(target, property) {
          trapRuns += 1;
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
        ownKeys(target) {
          trapRuns += 1;
          return Reflect.ownKeys(target);
        },
      });
    const candidates: [string, unknown][] = [
      ['a getter-backed attempt id', getterField('attemptId', ATTEMPT)],
      ['a getter-backed relay', getterField('relay', validRelay)],
      ['a getter-backed jobs deadline', getterField('jobsEndByIso', null)],
      ['a getter-backed relay bare path', { attemptId: ATTEMPT, jobsEndByIso: null, relay: relayBarePathGetter }],
      ['a Proxy request', counted({ ...reapRequest() })],
      ['a Proxy relay', reapRequest({ relay: counted(validRelay) })],
    ];
    for (const [label, candidate] of candidates) {
      const adapter = makeAdapter();
      expect(
        await adapter.reapRelayGateWorktrees(candidate as ReapRelayGateWorktreesRequest),
        label,
      ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(records, label).toEqual([]);
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });

  it('removes nothing when the worktree list is empty, malformed, repeats a path or is too long', async () => {
    const own = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    mkdirSync(own);
    const repeatedPath = `worktree ${own}\nHEAD ${HEAD}\ndetached\n`;
    const cases: [string, string | undefined, number, string][] = [
      ['an empty list', '', 0, 'relay worktree list is not readable'],
      ['a malformed list', 'garbage\n', 0, 'relay worktree list is not readable'],
      ['a list that repeats a path', repeatedPath + '\n' + repeatedPath, 0, 'relay worktree list is not readable'],
      ['an overlong list', 'x'.repeat(1024 * 1024 + 1), 0, 'relay worktree list did not complete'],
      ['a failed list', undefined, 1, 'relay worktree list did not complete'],
    ];
    for (const [label, output, exitCode, reason] of cases) {
      hooks = { listOutput: output, listExitCode: exitCode };
      const adapter = makeAdapter();
      expect(await adapter.reapRelayGateWorktrees(reapRequest()), label).toEqual({
        outcome: 'unavailable',
        reason,
      });
      expect(existsSync(own), label).toBe(true);
      expect(records.some((argv) => argv.includes('worktree') && argv.includes('remove')), label).toBe(false);
      expect(noRmOnAWorktree(), label).toBe(true);
    }
  });

  it('never sweeps a listed worktree that is not detached, lies outside the worktree root or only starts with the attempt\'s name', async () => {
    const notDetached = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    const outside = join(base, 'outside-' + gateName(ATTEMPT, hexTag(2)));
    const prefixOnly = join(worktreeRoot, gateName(ATTEMPT, hexTag(3)) + 'zz');
    const old = join(worktreeRoot, oldGateName('job-9'));
    for (const path of [notDetached, outside, prefixOnly, old]) {
      mkdirSync(path);
    }
    hooks.listOutput = [
      `worktree ${notDetached}\nHEAD ${HEAD}\nbranch refs/heads/main\n`,
      `worktree ${outside}\nHEAD ${HEAD}\ndetached\n`,
      `worktree ${prefixOnly}\nHEAD ${HEAD}\ndetached\n`,
      `worktree ${old}\nHEAD ${HEAD}\ndetached\n`,
    ].join('\n');

    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'swept',
      removed: 0,
      locked: 0,
      failed: 0,
    });
    expect(existsSync(notDetached)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(prefixOnly)).toBe(true);
    expect(existsSync(old)).toBe(true);
  });

  it('sweeps nothing on an untrusted relay, a linked root or an unknown host', async () => {
    const own = join(worktreeRoot, gateName(ATTEMPT, hexTag(1)));
    mkdirSync(own);

    const untrusted = makeAdapter({
      trusted: { bareRoots: ['/srv/other'], worktreeRoots: ['/srv/other'] },
    });
    expect(await untrusted.reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'unavailable',
      reason: 'relay target is not trusted',
    });
    expect(records).toEqual([]);
    expect(existsSync(own)).toBe(true);

    const linked = join(base, 'gates-link');
    symlinkSync(worktreeRoot, linked);
    expect(
      await makeAdapter().reapRelayGateWorktrees(
        reapRequest({ relay: { ...reapRequest().relay, worktreeRoot: linked } }),
      ),
    ).toEqual({
      outcome: 'unavailable',
      reason: 'relay target is not trusted',
    });
    expect(records.some((argv) => argv.includes('worktree') && argv.includes('list'))).toBe(false);
    expect(existsSync(own)).toBe(true);

    expect(await makeAdapter({ relayResolution: 'refused' }).reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'unavailable',
      reason: 'unknown relay host',
    });
    expect(existsSync(own)).toBe(true);

    hooks.listError = true;
    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'unavailable',
      reason: 'relay worktree list did not complete',
    });
    expect(existsSync(own)).toBe(true);
    expect(noRmOnAWorktree()).toBe(true);
  });

  it('sweeps at most 64 worktrees in one call', async () => {
    for (let index = 0; index < 70; index += 1) {
      mkdirSync(join(worktreeRoot, gateName(ATTEMPT, hexTag(index))));
    }

    const first = await makeAdapter().reapRelayGateWorktrees(reapRequest());
    expect(first).toEqual({ outcome: 'swept', removed: 64, locked: 0, failed: 0 });
    expect(readdirSync(worktreeRoot).filter((name) => !name.includes('.lock'))).toHaveLength(6);

    const second = await makeAdapter().reapRelayGateWorktrees(reapRequest());
    expect(second).toEqual({ outcome: 'swept', removed: 6, locked: 0, failed: 0 });
    expect(readdirSync(worktreeRoot)).toEqual([]);
  });

  it('counts a locked worktree towards the work bound of one sweep call', async () => {
    const lockedPaths: string[] = [];
    const freePaths: string[] = [];
    for (let index = 0; index < 64; index += 1) {
      const path = join(worktreeRoot, gateName(ATTEMPT, hexTag(index)));
      mkdirSync(path);
      if (index < 32) {
        symlinkSync(ownerText(), path + '.lock');
        lockedPaths.push(path);
      } else {
        freePaths.push(path);
      }
    }
    const later = join(worktreeRoot, gateName(ATTEMPT, hexTag(64)));
    mkdirSync(later);
    hooks.listOutput = [...lockedPaths, ...freePaths, later]
      .map((path) => `worktree ${path}\nHEAD ${HEAD}\ndetached\n`)
      .join('\n');

    // A locked candidate is work of this call too: 64 candidates are worked
    // on, so the 65th one waits for the next call.
    expect(await makeAdapter().reapRelayGateWorktrees(reapRequest())).toEqual({
      outcome: 'swept',
      removed: 32,
      locked: 32,
      failed: 0,
    });
    expect(existsSync(later)).toBe(true);
    expect(locks()).toHaveLength(32);
    expect(
      records.filter((argv) => argv.includes('worktree') && argv.includes('remove')),
    ).toHaveLength(32);
    expect(noRmOnAWorktree()).toBe(true);
  });
});
