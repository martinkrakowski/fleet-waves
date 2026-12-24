import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReadLaneSessionEventsRequest } from '../../application/ports/out/LaneSessionEventPort.out-port.js';
import type { AttemptRecord } from '../../domain/execution-records.js';

import { AgySessionEventAdapter, type AgySessionEventAdapterOptions } from './AgySessionEventAdapter.adapter.js';
import { LocalExecutor } from './LocalExecutor.adapter.js';

const AT = '2026-12-22T10:00:05.000Z';
const LAST = 'end=2026-12-22T10:00:05Z exit=0 secs=5 tokens=42 denied=0 model=model-a mode=full before=none\n';

let root: string;
let worktree: string;
let stateHome: string;
let runDir: string;
let calls: string[][];

/** The hash `sha256_str` in bin/agy-run computes for the worktree's `pwd -P`. */
function shellRunHash(dir: string): string {
  return execFileSync('sh', ['-c', 'cd "$1" && printf %s "$(pwd -P)" | sha256sum', 'sh', dir])
    .toString()
    .split(' ')[0];
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-tail-')));
  mkdirSync(join(root, 'real-worktree'));
  worktree = join(root, 'linked-worktree');
  symlinkSync(join(root, 'real-worktree'), worktree);
  stateHome = join(root, 'state');
  runDir = join(stateHome, 'agy-run', 'runs', shellRunHash(worktree));
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'out'), JSON.stringify({ response: 'finished the work' }));
  writeFileSync(join(runDir, 'err'), '');
  writeFileSync(join(runDir, 'last'), LAST);
  calls = [];
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const recording: CommandExecutorPort = {
  run(argv, options) {
    calls.push([...argv]);
    return new LocalExecutor().run(argv, options);
  },
};

function scripted(result: Partial<CommandRunResult>): CommandExecutorPort {
  return {
    async run(argv) {
      calls.push([...argv]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '', ...result };
    },
  };
}

function attempt(overrides: Record<string, unknown> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    worktreePath: worktree,
    runner: { kind: 'agy', remotePort: null, host: null, agent: null, model: 'model-a', variant: null },
    ...overrides,
  } as unknown as AttemptRecord;
}

function adapter(options: Partial<AgySessionEventAdapterOptions> = {}): AgySessionEventAdapter {
  return new AgySessionEventAdapter({
    executorForAttempt: () => recording,
    stateHome,
    now: () => new Date(AT),
    ...options,
  });
}

function read(
  request: Partial<ReadLaneSessionEventsRequest> = {},
  options: Partial<AgySessionEventAdapterOptions> = {},
) {
  return adapter(options).readEvents({ attempt: attempt(), ...request });
}

const reasonOf = async (result: ReturnType<typeof read>) => {
  const value = await result;
  return value.outcome === 'unavailable' ? value.reason : value.outcome;
};

describe('AgySessionEventAdapter', () => {
  it('reads the run directory named by the hash of the physical worktree path and returns events with a cursor', async () => {
    const result = await read();
    expect(result).toMatchObject({ outcome: 'read', cursor: 'runner:3' });
    expect(result.events.map((event) => [event.seq, event.kind])).toEqual([
      [1, 'status'], [2, 'message'], [3, 'status'],
    ]);
    expect(result.events[2].summary).toEqual({ exit: 0, elapsedMs: 5000 });
    expect(result.events[1]).not.toHaveProperty('text');
    expect(calls).toContainEqual(expect.arrayContaining([join(runDir, 'out')]));
  });

  it('reads a running lane from its lock and ignores the earlier run line', async () => {
    writeFileSync(join(runDir, 'lock'), '1\nstart\nmodel-b\nfull\nhash\n');
    writeFileSync(join(runDir, 'out'), '');
    const result = await read();
    expect(result.events.map((event) => event.summary)).toEqual([{ model: 'model-b' }]);
  });

  it('uses the handoff lane worktree and host first', async () => {
    const handoff = { laneHost: attempt().runner, laneWorktreePath: worktree };
    const result = await read({ attempt: attempt({ worktreePath: join(root, 'absent'), runner: null, handoff }) });
    expect(result).toMatchObject({ outcome: 'read', cursor: 'runner:3' });
  });

  it.each([
    [{ XDG_STATE_HOME: 'state', HOME: 'unused' }],
    [{ XDG_STATE_HOME: undefined, HOME: 'home' }],
    [{ XDG_STATE_HOME: '', HOME: 'home' }],
  ])('asks the host for the state directory when none is configured: %o', async (env) => {
    const nested = join(root, 'home', '.local', 'state');
    mkdirSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree)), { recursive: true });
    for (const file of ['out', 'err']) writeFileSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree), file), '');
    const host: CommandExecutorPort = {
      run(argv, options) {
        if (argv[0] !== 'printenv') return recording.run(argv, options);
        const value = env[argv[1] as keyof typeof env];
        const found = value !== undefined;
        const stdout = found ? `${value === '' ? '' : join(root, value)}\n` : '';
        return Promise.resolve({ exitCode: found ? 0 : 1, signal: null, stdout, stderr: '' });
      },
    };
    const result = await read({}, { stateHome: undefined, executorForAttempt: () => host });
    expect(result).toMatchObject({ outcome: 'read', cursor: env.XDG_STATE_HOME ? 'runner:3' : 'runner:1' });
  });

  it('resumes after the cursor and reports a cursor past the tail as one gap', async () => {
    const resumed = await read({ after: 'runner:2' });
    expect(resumed.events.map((event) => event.seq)).toEqual([3]);
    expect(await read({ after: 'runner:3' })).toEqual({ outcome: 'read', events: [], cursor: null });
    const past = await read({ after: 'runner:5' });
    expect(past).toMatchObject({ cursor: 'runner:5' });
    expect(past.events.map((event) => [event.kind, event.summary.missing])).toEqual([['gap', 2]]);
  });

  it('bounds a page by maxEvents and reports the remainder as one gap', async () => {
    const page = await read({ maxEvents: 2 });
    expect(page.events.map((event) => [event.seq, event.kind])).toEqual([[1, 'status'], [3, 'gap']]);
    expect(page).toMatchObject({ cursor: 'runner:3' });
    const clamped = await read({ maxEvents: 0 });
    expect(clamped.events.map((event) => event.kind)).toEqual(['gap']);
  });

  it('never widens the content policy', async () => {
    const narrow = await read({ contentPolicy: 'full' });
    expect(narrow.events.some((event) => 'text' in event)).toBe(false);
    const full = await read({}, { liveTailContent: 'full' });
    expect(full.events[1].text).toBe('finished the work');
    const lowered = await read({ contentPolicy: 'summaries' }, { liveTailContent: 'full' });
    expect(lowered.events.some((event) => 'text' in event)).toBe(false);
  });

  it('reports the dropped head of a long error file and keeps its tail', async () => {
    writeFileSync(join(runDir, 'err'), `${'a\n'.repeat(200_000)}the end`);
    const result = await read({}, { liveTailContent: 'full', maxReadBytes: 1024 });
    expect(result.events.map((event) => event.kind)).toEqual(['status', 'gap', 'error', 'message', 'status']);
    expect(result.events[2].text?.endsWith('the end')).toBe(true);
  });

  it('refuses a file longer than its read bound', async () => {
    writeFileSync(join(runDir, 'out'), 'x'.repeat(256 * 1024 + 10));
    expect(await reasonOf(read())).toBe('oversized-out');
    writeFileSync(join(runDir, 'out'), '{"response":"short"}');
    expect(await reasonOf(read({}, { maxReadBytes: 40 }))).toBe('oversized-last');
  });

  it('runs nothing for an attempt without an agy runner record', async () => {
    const opencode = { ...attempt().runner, kind: 'opencode' };
    expect(await reasonOf(read({ attempt: attempt({ runner: null }) }))).toBe('unsupported runner kind');
    expect(await reasonOf(read({ attempt: attempt({ runner: opencode }) }))).toBe('unsupported runner kind');
    expect(await reasonOf(read({ attempt: attempt({ worktreePath: '' }) }))).toBe('no worktree path');
    expect(await reasonOf(read({ attempt: attempt({ worktreePath: 'relative' }) }))).toBe('no worktree path');
    expect(await reasonOf(read({ attempt: attempt({ handoff: 'x' }) }))).toBe('malformed');
    expect(await reasonOf(read({}, { executorForAttempt: () => null }))).toBe('no executor');
    expect(calls).toEqual([]);
  });

  it.each([
    [{ exitCode: 1 }, 'executor error'],
    [{ exitCode: null, errorCode: 'timeout' as const }, 'timeout'],
    [{ exitCode: 0, stdout: '\n' }, 'executor error'],
  ])('is unavailable when the host read fails or times out: %o', async (result, reason) => {
    expect(await reasonOf(read({}, { executorForAttempt: () => scripted(result) }))).toBe(reason);
    expect(calls).toHaveLength(1);
  });

  it('is unavailable when a file read fails after the checks passed', async () => {
    const failing: CommandExecutorPort = {
      run: (argv, options) => argv[0] === 'head' || argv[0] === 'tail'
        ? scripted({ exitCode: 2 }).run(argv, options)
        : recording.run(argv, options),
    };
    expect(await reasonOf(read({}, { executorForAttempt: () => failing }))).toBe('executor error');
  });

  it('is unavailable when a path check itself fails', async () => {
    const failing: CommandExecutorPort = {
      run: (argv, options) => argv[0] === 'test'
        ? scripted({ exitCode: 255 }).run(argv, options)
        : recording.run(argv, options),
    };
    expect(await reasonOf(read({}, { executorForAttempt: () => failing }))).toBe('executor error');
  });

  it('refuses a missing or symlinked run directory', async () => {
    const aside = join(root, 'aside');
    writeFileSync(aside, '{"response":"elsewhere"}');
    rmSync(join(runDir, 'out'));
    expect(await reasonOf(read())).toBe('missing run file');
    symlinkSync(aside, join(runDir, 'out'));
    expect(await reasonOf(read())).toBe('symlinked run file');
    rmSync(join(runDir, 'out'));
    mkdirSync(join(runDir, 'out'));
    expect(await reasonOf(read())).toBe('irregular run file');
    rmSync(runDir, { recursive: true });
    expect(await reasonOf(read())).toBe('missing run directory');
    symlinkSync(root, runDir);
    expect(await reasonOf(read())).toBe('symlinked run directory');
    rmSync(join(stateHome, 'agy-run'), { recursive: true });
    symlinkSync(root, join(stateHome, 'agy-run'));
    expect(await reasonOf(read())).toBe('symlinked run directory');
  });

  it.each([
    [{ after: 'nonsense' }],
    [{ after: 'conductor:1' }],
    [{ contentPolicy: 'all' }],
    [{ maxEvents: 1.5 }],
    [{ maxEvents: '2' }],
  ])('refuses a malformed request: %o', async (request) => {
    const result = await read(request as never);
    expect(result).toMatchObject({ outcome: 'unavailable', events: [], cursor: null });
    expect(calls).toEqual([]);
  });

  it('refuses caller objects that carry accessors without running them', async () => {
    let ran = 0;
    const trap = { get attempt() { ran += 1; return attempt(); } };
    expect(await reasonOf(adapter().readEvents(trap))).toBe('malformed');
    const options = { stateHome, get executorForAttempt() { ran += 1; return () => recording; } };
    expect(await reasonOf(new AgySessionEventAdapter(options).readEvents({ attempt: attempt() }))).toBe('malformed');
    expect(ran).toBe(0);
  });

  it.each([
    [{ stateHome: 'relative' }],
    [{ liveTailContent: 'all' }],
    [{ timeoutMs: 0 }],
    [{ maxReadBytes: -1 }],
    [{ maxEvents: 1.5 }],
  ])('runs nothing with a malformed option: %o', async (options) => {
    expect(await reasonOf(read({}, options as never))).toBe('malformed');
    expect(calls).toEqual([]);
  });
});
