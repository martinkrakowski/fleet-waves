/**
 * Relay gate worktree adoption and the per-key evaluation lock. The lock
 * commands (test, ln, readlink, rm) run for real in a temporary directory; git
 * and the gate commands are scripted.
 */

import { execFile, spawnSync } from 'node:child_process';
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
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import type { GatePredicateAdapterOptions } from '../GatePredicateAdapter.adapter.js';
import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import type { EvaluateGatePredicatesRequest } from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const REAL_COMMANDS = ['test', 'ln', 'readlink', 'rm'];
const HOUR_MS = 60 * 60 * 1000;
const HELD = { outcome: 'pending', jobs: [] };
const CONFLICT = { outcome: 'unavailable', reason: 'relay gate worktree path conflict' };

const HOST = hostname().replace(/[^A-Za-z0-9._-]/g, '-');
const BOOT = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const PIDNS = readlinkSync('/proc/self/ns/pid').replace(/\D/g, '');

interface Owner {
  readonly host?: string;
  readonly pidns?: string;
  readonly pid?: number;
  readonly boot?: string;
  readonly epochMs?: number;
}

function ownerText(owner: Owner = {}): string {
  return [
    'v1',
    owner.host ?? HOST,
    owner.pidns ?? PIDNS,
    String(owner.pid ?? process.ppid),
    owner.boot ?? BOOT,
    String(owner.epochMs ?? Date.now()),
    'abc123',
  ].join(':');
}

function deadPid(): number {
  return spawnSync('true').pid;
}

function runReal(argv: readonly string[]): Promise<CommandRunResult> {
  return new Promise((resolve) => {
    execFile(argv[0] as string, argv.slice(1), (error, stdout, stderr) => {
      const exitCode = error === null ? 0 : Number(error.code);
      resolve({ exitCode, signal: null, stdout, stderr });
    });
  });
}

interface Hooks {
  status?: string;
  beforeGit?: (argv: readonly string[]) => void | Promise<void>;
  beforeCommand?: () => void | Promise<void>;
  afterReal?: (argv: readonly string[]) => void;
}

let base: string;
let worktreeRoot: string;
let hooks: Hooks;
let records: string[][];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'relay-gate-')));
  worktreeRoot = join(base, 'gates');
  mkdirSync(worktreeRoot);
  hooks = {};
  records = [];
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function request(extra: Record<string, unknown> = {}): EvaluateGatePredicatesRequest {
  return {
    attemptId: 'attempt-1',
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

function worktreePath(jobKey = 'job-1'): string {
  const attempt = createHash('sha256').update('attempt-1').digest('hex').slice(0, 24);
  const suffix = createHash('sha256').update('attempt-1\0' + HEAD + '\0' + jobKey).digest('hex').slice(0, 24);
  return join(worktreeRoot, 'pf-gate-' + attempt + '-' + suffix);
}

const lockPath = (): string => worktreePath() + '.lock';

function gitAnswer(argv: readonly string[]): Partial<CommandRunResult> {
  if (argv.includes('worktree')) {
    if (argv.includes('add')) {
      mkdirSync(argv[argv.indexOf('--detach') + 1] as string);
    }
    if (argv.includes('remove')) {
      rmSync(argv[argv.length - 1] as string, { recursive: true });
    }
    if (argv.includes('list')) {
      return { stdout: `worktree ${worktreePath()}\nHEAD ${HEAD}\ndetached\n\nworktree ${worktreePath('')}\nHEAD ${HEAD}\ndetached\n\n` };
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

const executor: CommandExecutorPort = {
  async run(argv) {
    records.push([...argv]);
    if (REAL_COMMANDS.includes(argv[0] as string)) {
      const result = await runReal(argv);
      hooks.afterReal?.(argv);
      return result;
    }
    if (argv.includes('git')) {
      await hooks.beforeGit?.(argv);
    } else if (argv.includes('corepack')) {
      await hooks.beforeCommand?.();
    }
    return { exitCode: 0, signal: null, stdout: '', stderr: '', ...gitAnswer(argv) };
  },
};

function makeAdapter(options: Partial<GatePredicateAdapterOptions> = {}): GatePredicateAdapter {
  return new GatePredicateAdapter({
    executorForRecordedHost: () => ({ ok: true, executor }),
    laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
    trustedRelayRoots: { bareRoots: [base], worktreeRoots: [base] },
    ...options,
  });
}

const evaluate = (extra: Record<string, unknown> = {}) => makeAdapter().evaluateGatePredicates(request(extra));
const worktreeCalls = () => records.filter((argv) => argv.includes('worktree'));
const locks = () => readdirSync(worktreeRoot).filter((name) => name.includes('.lock'));

function knownJob(jobKey: string): Record<string, string> {
  return {
    jobRef: gateJobKeyHash(jobKey) + '-c0',
    host: 'relay-host',
    startedAtIso: '2026-12-18T00:00:00.000Z',
    deadlineIso: '2099-12-18T00:00:00.000Z',
    key: 'd'.repeat(64),
  };
}

describe('relay gate worktree adoption', () => {
  it('never adopts a relay gate worktree whose status is not empty, and removes nothing', async () => {
    mkdirSync(worktreePath());
    hooks.status = ' D src/a.ts\n';

    for (const knownJobs of [undefined, [], [knownJob('another-gate')], [{ jobRef: 'x' }]]) {
      expect(await evaluate(knownJobs === undefined ? {} : { knownJobs })).toEqual(CONFLICT);
    }
    expect(existsSync(worktreePath())).toBe(true);
    expect(worktreeCalls().every((argv) => argv.includes('list'))).toBe(true);
    expect(locks()).toEqual([]);
  });

  it('adopts a clean worktree when no job is journalled', async () => {
    mkdirSync(worktreePath());

    expect((await evaluate()).outcome).toBe('evaluated');
    expect(worktreeCalls().some((argv) => argv.includes('add'))).toBe(false);
  });

  it('adopts a dirty worktree when a job of this gate is already journalled', async () => {
    mkdirSync(worktreePath());
    hooks.status = ' M src/a.ts\n';

    expect((await evaluate({ knownJobs: [knownJob('job-1')] })).outcome).toBe('evaluated');
  });
});

describe('relay gate lock', () => {
  it('answers pending with no jobs and touches no worktree while another evaluation holds the key', async () => {
    const adapter = makeAdapter();
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    hooks.beforeCommand = async () => {
      started();
      await blocked;
    };

    const first = adapter.evaluateGatePredicates(request());
    await running;
    const before = worktreeCalls().length;
    expect(await adapter.evaluateGatePredicates(request())).toEqual(HELD);
    expect(worktreeCalls()).toHaveLength(before);
    expect(existsSync(worktreePath())).toBe(true);
    release();
    expect((await first).outcome).toBe('evaluated');

    symlinkSync(ownerText({ host: 'another-host', pid: deadPid() }), lockPath());
    records = [];
    expect(await adapter.evaluateGatePredicates(request())).toEqual(HELD);
    expect(worktreeCalls()).toEqual([]);
  });

  it('answers unavailable, not pending, for a held key when the request has no job key', async () => {
    symlinkSync(ownerText(), worktreePath('') + '.lock');

    expect(await evaluate({ jobKey: undefined })).toEqual({
      outcome: 'unavailable',
      reason: 'relay gate is being evaluated by another process',
    });
  });

  it.each([-3, 3])('turns a lock held for more than two hours into unavailable (%i h)', async (hours) => {
    symlinkSync(ownerText({ epochMs: Date.now() + hours * HOUR_MS }), lockPath());

    expect(await evaluate()).toEqual({ outcome: 'unavailable', reason: 'relay gate lock stale' });
    expect(worktreeCalls()).toEqual([]);
  });

  it('leaves a lock it cannot read untouched', async () => {
    const unreadable = { outcome: 'unavailable', reason: 'relay gate lock is not readable' };
    writeFileSync(lockPath(), 'x');
    expect(await evaluate()).toEqual(unreadable);
    expect(readFileSync(lockPath(), 'utf8')).toBe('x');

    unlinkSync(lockPath());
    symlinkSync('someone-else', lockPath());
    expect(await evaluate()).toEqual(unreadable);
    expect(readlinkSync(lockPath())).toBe('someone-else');
  });

  it.each([
    ['a dead process', () => ownerText({ pid: deadPid() })],
    ['a dead process, long ago', () => ownerText({ pid: deadPid(), epochMs: 1 })],
    ['an earlier boot', () => ownerText({ boot: 'earlier-boot', pid: process.pid, pidns: '1' })],
    ['a leftover of this process', () => ownerText({ pid: process.pid })],
  ])('takes over the lock of %s', async (_label, owner) => {
    symlinkSync(owner(), lockPath());

    expect((await evaluate()).outcome).toBe('evaluated');
    expect(locks()).toEqual([]);
  });

  it.each([
    ['a live process', () => ownerText()],
    ['a process of another user', () => ownerText({ pid: 1 })],
    ['another host', () => ownerText({ host: 'another-host', boot: 'earlier-boot', pid: deadPid() })],
    ['another pid namespace', () => ownerText({ pidns: '1', pid: deadPid() })],
    ['an unknown boot', () => ownerText({ boot: 'unknown', pid: deadPid() })],
  ])('never takes over the lock of %s', async (_label, owner) => {
    const text = owner();
    symlinkSync(text, lockPath());

    expect(await evaluate()).toEqual(HELD);
    expect(readlinkSync(lockPath())).toBe(text);
    expect(locks()).toHaveLength(1);
  });

  it('does not remove a lock that changed owner between the read and the takeover', async () => {
    const stale = ownerText({ pid: deadPid() });
    const next = ownerText({ host: 'another-host' });
    symlinkSync(stale, lockPath());
    hooks.afterReal = (argv) => {
      if (argv[0] === 'ln' && argv[argv.length - 1]?.includes('.lock.t-') === true) {
        unlinkSync(lockPath());
        symlinkSync(next, lockPath());
      }
    };

    expect(await evaluate()).toEqual(HELD);
    expect(readlinkSync(lockPath())).toBe(next);
    expect(locks()).toHaveLength(1);
  });

  it('holds the key while a takeover claim of another process remains', async () => {
    const stale = ownerText({ pid: deadPid() });
    const claim = lockPath() + '.t-' + createHash('sha256').update(stale).digest('hex').slice(0, 16);
    symlinkSync(stale, lockPath());
    symlinkSync(ownerText(), claim);

    expect(await evaluate()).toEqual(HELD);
    expect(readlinkSync(lockPath())).toBe(stale);
    expect(locks()).toHaveLength(2);
  });

  it.each([
    ['a fresh claim holds the key', Date.now(), HELD],
    ['a claim left behind long ago is reported', 1, { outcome: 'unavailable', reason: 'relay gate lock stale' }],
  ])('judges a blocked takeover of a very old lock by its claim: %s', async (_label, epochMs, expected) => {
    const stale = ownerText({ pid: deadPid(), epochMs: 1 });
    const claim = lockPath() + '.t-' + createHash('sha256').update(stale).digest('hex').slice(0, 16);
    symlinkSync(stale, lockPath());
    symlinkSync(ownerText({ epochMs }), claim);

    expect(await evaluate()).toEqual(expected);
    expect(locks()).toHaveLength(2);
  });

  it('answers held, not stale, when the new link cannot be created after a very old lock was removed', async () => {
    symlinkSync(ownerText({ pid: deadPid(), epochMs: 1 }), lockPath());
    hooks.afterReal = (argv) => {
      if (argv[0] === 'rm' && argv[argv.length - 1] === lockPath()) {
        writeFileSync(lockPath(), 'x');
      }
    };

    expect(await evaluate()).toEqual(HELD);
    expect(worktreeCalls()).toEqual([]);
  });

  it('releases the lock after a verdict, a pending answer and a throw', async () => {
    let seen: string[] = [];
    hooks.beforeCommand = () => {
      seen = locks();
    };
    expect((await evaluate()).outcome).toBe('evaluated');
    expect(seen).toHaveLength(1);
    expect(locks()).toEqual([]);

    hooks = {};
    const detached = makeAdapter({
      detachedGateJobs: true,
      detachedGateJobOptions: { root: '/state/gate-jobs' },
      gateSettleMs: 0,
    });
    expect((await detached.evaluateGatePredicates(request({ knownJobs: [knownJob('job-1')] }))).outcome).toBe('pending');
    expect(existsSync(worktreePath())).toBe(true);
    expect(locks()).toEqual([]);

    hooks.beforeGit = (argv) => {
      if (argv.includes('list')) {
        throw new Error('list failed');
      }
    };
    expect(await evaluate()).toEqual({
      outcome: 'unavailable',
      reason: 'gate predicate evaluation did not complete',
    });
    expect(locks()).toEqual([]);

    hooks = {};
    expect((await evaluate()).outcome).toBe('evaluated');
  });

  it('frees the key when the clock throws before the lock is taken', async () => {
    const unavailable = { outcome: 'unavailable', reason: 'gate predicate evaluation did not complete' };
    const broken = makeAdapter({
      nowMs: () => {
        throw new Error('clock failed');
      },
    });
    expect(await broken.evaluateGatePredicates(request())).toEqual(unavailable);
    expect(locks()).toEqual([]);
    expect((await evaluate()).outcome).toBe('evaluated');
  });

  it('releases only a lock it still owns', async () => {
    const next = ownerText({ host: 'another-host' });
    hooks.beforeCommand = () => {
      unlinkSync(lockPath());
      symlinkSync(next, lockPath());
    };

    expect((await evaluate()).outcome).toBe('evaluated');
    expect(readlinkSync(lockPath())).toBe(next);
  });
});

describe('relay gate refusals', () => {
  it('refuses an agy attempt without a relay target', async () => {
    expect(await evaluate({ relay: undefined })).toMatchObject({ outcome: 'unavailable' });
    expect(records).toEqual([]);
  });

  it('refuses every relay target when no trusted roots are configured', async () => {
    const adapter = new GatePredicateAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });

    expect(await adapter.evaluateGatePredicates(request())).toEqual({
      outcome: 'unavailable',
      reason: 'relay target is not trusted',
    });
    expect(records).toEqual([]);
  });

  it('refuses a relay worktree root that is not a directory', async () => {
    rmSync(worktreeRoot, { recursive: true });

    expect(await evaluate()).toEqual({ outcome: 'unavailable', reason: 'relay target is not trusted' });
    expect(records.every((argv) => argv[0] === 'test')).toBe(true);
  });
});
