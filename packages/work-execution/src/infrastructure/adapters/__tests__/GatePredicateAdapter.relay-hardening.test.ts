/**
 * Relay gate worktree adoption and the per-key evaluation lock. The lock
 * commands (test, ln, readlink, rm) run for real in a temporary directory; git
 * and the gate commands are scripted.
 */

import { execFile, spawn, spawnSync } from 'node:child_process';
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
import { createInterface } from 'node:readline';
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
  beforeReal?: (argv: readonly string[]) => Promise<void>;
  afterReal?: (argv: readonly string[]) => void | Promise<void>;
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
      await hooks.beforeReal?.(argv);
      const result = await runReal(argv);
      await hooks.afterReal?.(argv);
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

const claimOf = (path: string, text: string): string =>
  path + '.t-' + createHash('sha256').update(text).digest('hex').slice(0, 16);

/** A dead lock with one claim of each given owner stacked on it, first on the lock. */
function stackClaims(...claimTexts: string[]): { paths: string[]; texts: string[] } {
  const texts = [ownerText({ pid: deadPid() }), ...claimTexts];
  const paths = [lockPath()];
  symlinkSync(texts[0] as string, paths[0] as string);
  for (const [index, text] of claimTexts.entries()) {
    const path = claimOf(paths[index] as string, texts[index] as string);
    symlinkSync(text, path);
    paths.push(path);
  }
  return { paths, texts };
}

const deadClaim = (): string => ownerText({ pid: deadPid() });
const linkCommands = () =>
  records.filter((argv) => ['ln', 'readlink', 'rm'].includes(argv[0] as string)).map((argv) => argv[0]);

/**
 * Takes the lock of one worktree in another process. It stops after reading the claim and before removing the
 * lock, each time until a line arrives on stdin, then reports its state and holds the lock until stdin ends.
 */
const OTHER_EVALUATION = `
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
const [helper, worktreePath, claimPath] = process.argv.slice(1);
const { acquireRelayGateLock } = await import(helper);
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const pause = async (point) => {
  console.log(point);
  await lines.next();
};
const run = (argv) =>
  new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), (error, stdout, stderr) => {
      resolve({ exitCode: error === null ? 0 : Number(error.code), signal: null, stdout, stderr });
    });
  });
let claimRead = false;
const executor = {
  run: async (argv) => {
    if (argv[0] === 'rm' && argv.at(-1) === worktreePath + '.lock') await pause('removal');
    const result = await run(argv);
    if (!claimRead && argv[0] === 'readlink' && argv.at(-1) === claimPath) {
      claimRead = true;
      await pause('claim');
    }
    return result;
  },
};
const lock = await acquireRelayGateLock(executor, { relayHost: 'relay-host', worktreePath, nowMs: Date.now, timeoutMs: 10000 });
console.log('state ' + lock.state);
while (!(await lines.next()).done);
if (lock.state === 'owned') await lock.release();
`;

function signal(): { reached: Promise<void>; reach: () => void } {
  let reach = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return { reached, reach };
}

function startOtherEvaluation(claimPath: string) {
  const helper = new URL('../RelayGateLock.helper.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', OTHER_EVALUATION, helper, worktreePath(), claimPath],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const claim = signal();
  const removal = signal();
  const state = new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line === 'claim') claim.reach();
      else if (line === 'removal') removal.reach();
      else resolve(line.replace('state ', ''));
    });
    child.once('exit', (code) => reject(new Error(`the other evaluation exited early: ${code}`)));
  });
  return {
    claimRead: claim.reached,
    atRemoval: removal.reached,
    state,
    resume: () => {
      child.stdin.write('go\n');
    },
    finish: () => {
      child.stdin.end();
      return exited;
    },
    stop: () => {
      child.kill();
    },
  };
}

describe('relay gate takeover claim', () => {
  it('takes over a lock whose takeover claim was left by a dead process', async () => {
    stackClaims(deadClaim());

    expect((await evaluate()).outcome).toBe('evaluated');
    expect(worktreeCalls().some((argv) => argv.includes('add'))).toBe(true);
  });

  it('takes over through two dead claims', async () => {
    stackClaims(deadClaim(), deadClaim());

    expect((await evaluate()).outcome).toBe('evaluated');
    expect(locks()).toEqual([]);
  });

  it.each([
    ['a live process', () => ownerText()],
    ['another host', () => ownerText({ host: 'another-host', pid: deadPid() })],
    ['another pid namespace', () => ownerText({ pidns: '1', pid: deadPid() })],
    ['an unknown boot', () => ownerText({ boot: 'unknown', pid: deadPid() })],
  ])('leaves a takeover claim whose owner may be alive (%s)', async (_label, claimant) => {
    const { paths, texts } = stackClaims(claimant());

    expect(await evaluate()).toEqual(HELD);
    expect(paths.map((path) => readlinkSync(path))).toEqual(texts);
    expect(locks()).toHaveLength(2);
    expect(records.some((argv) => argv[0] === 'rm')).toBe(false);
  });

  it('does not remove a claim that changed owner in between', async () => {
    const { paths, texts } = stackClaims(deadClaim());
    const [lock, claim] = paths as [string, string];
    const next = ownerText({ host: 'another-host' });
    hooks.afterReal = (argv) => {
      if (argv[0] === 'ln' && argv[argv.length - 1] === claimOf(claim, texts[1] as string)) {
        unlinkSync(claim);
        symlinkSync(next, claim);
      }
    };

    expect(await evaluate()).toEqual(HELD);
    expect(readlinkSync(claim)).toBe(next);
    expect(readlinkSync(lock)).toBe(texts[0]);
    expect(locks()).toHaveLength(2);
  });

  it.each([
    ['a link to other text', (path: string) => symlinkSync('someone-else', path)],
    ['a file', (path: string) => writeFileSync(path, 'x')],
  ])('leaves a takeover claim it cannot read (%s)', async (_label, create) => {
    const stale = ownerText({ pid: deadPid() });
    const claim = claimOf(lockPath(), stale);
    symlinkSync(stale, lockPath());
    create(claim);

    expect(await evaluate()).toEqual(HELD);
    expect(readlinkSync(lockPath())).toBe(stale);
    expect(locks()).toHaveLength(2);
    expect(records.some((argv) => argv[0] === 'rm')).toBe(false);
  });

  it('stops after three levels of dead claims', async () => {
    const { paths, texts } = stackClaims(deadClaim(), deadClaim(), deadClaim());

    expect(await evaluate()).toEqual(HELD);
    expect(paths.map((path) => readlinkSync(path))).toEqual(texts);
    expect(locks()).toHaveLength(4);
    expect(worktreeCalls()).toEqual([]);
  });

  it('leaves no link behind after a takeover through a dead claim', async () => {
    stackClaims(deadClaim());
    let during: string[] = [];
    hooks.beforeCommand = () => {
      during = locks();
    };

    expect((await evaluate()).outcome).toBe('evaluated');
    expect(during).toEqual([lockPath().slice(worktreeRoot.length + 1)]);
    expect(locks()).toEqual([]);
  });

  it.each([
    ['no lock', () => undefined, ['ln', 'readlink', 'rm']],
    [
      'a dead lock without a claim',
      () => symlinkSync(ownerText({ pid: deadPid() }), lockPath()),
      ['ln', 'readlink', 'ln', 'readlink', 'rm', 'ln', 'rm', 'readlink', 'rm'],
    ],
  ])('adds no host command for %s', async (_label, prepare, expected) => {
    prepare();

    expect((await evaluate()).outcome).toBe('evaluated');
    expect(linkCommands()).toEqual(expected);
  });

  it('lets exactly one of two processes that both read the dead claim evaluate', { timeout: 30_000 }, async () => {
    const { paths, texts } = stackClaims(deadClaim());
    const [lock, claim] = paths as [string, string];
    const other = startOtherEvaluation(claim);
    const mineDone = signal();
    let claimsRead = 0;
    // Both read the dead claim before either goes on.
    hooks.afterReal = async (argv) => {
      if (claimsRead === 0 && argv[0] === 'readlink' && argv.at(-1) === claim) {
        claimsRead += 1;
        await other.claimRead;
        claimsRead += 1;
        other.resume();
      }
    };
    // Neither removes the dead lock until the other is about to remove it too, or has its answer. The other
    // one then waits for this one to finish taking the lock.
    hooks.beforeReal = async (argv) => {
      if (argv[0] === 'rm' && argv.at(-1) === lock) {
        await Promise.race([other.atRemoval, other.state]);
      }
    };
    void Promise.all([other.atRemoval, mineDone.reached]).then(other.resume);
    // Holds this evaluation's lock until the other process has its answer.
    hooks.beforeCommand = async () => {
      mineDone.reach();
      await other.state;
    };

    try {
      expect(readlinkSync(claim)).toBe(texts[1]);
      const mine = await evaluate();
      mineDone.reach();
      const theirs = await other.state;
      await other.finish();

      expect(claimsRead).toBe(2);
      expect([mine.outcome === 'evaluated', theirs === 'owned'].filter(Boolean)).toHaveLength(1);
      expect(locks()).toEqual([]);
    } finally {
      other.stop();
    }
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
