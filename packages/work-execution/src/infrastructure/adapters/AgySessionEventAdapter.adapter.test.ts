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
    state: 'running',
    createdAtIso: '2026-12-22T09:59:00.000Z',
    sessionId: null,
    completionReceipt: null,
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

  const LOCK = '1\nTue Dec 22 10:00:00 2026\nmodel-b\nfull\nhash\n';

  it('reads only the status of a running lane and delivers the whole error text after it ends', async () => {
    writeFileSync(join(runDir, 'lock'), LOCK);
    writeFileSync(join(runDir, 'err'), 'first line\n');
    const running = await read({}, { liveTailContent: 'full' });
    expect(running.events.map((event) => event.summary)).toEqual([{ model: 'model-b' }]);
    expect(running).toMatchObject({ cursor: 'runner:1' });
    writeFileSync(join(runDir, 'err'), 'first line\nsecond line\n');
    rmSync(join(runDir, 'lock'));
    const ended = await read({ after: 'runner:1' }, { liveTailContent: 'full' });
    expect(ended.events[0].text).toBe('first line\nsecond line\n');
  });

  describe('runs of a shared worktree', () => {
    const released = (endedAtIso: string) => ({
      state: 'collected',
      completionReceipt: { endedAtIso },
    });

    it.each([
      ['created after the run started', { createdAtIso: '2026-12-22T10:00:30.000Z' }],
      ['ended before the run started', released('2026-12-22T09:59:30.000Z')],
      ['released without a receipt', { state: 'cancelled' }],
      ['holding another conversation', { sessionId: 'conversation-a' }],
    ])('refuses a finished run for an attempt %s', async (_name, fields) => {
      writeFileSync(join(runDir, 'out'), JSON.stringify({ conversation_id: 'conversation-b', response: 'other' }));
      expect(await reasonOf(read({ attempt: attempt(fields) }))).toBe('run of another attempt');
    });

    it.each([
      ['its own conversation', { sessionId: 'conversation-b', ...released('2026-12-22T09:00:00.000Z') }],
      ['a receipt after the run started', released('2026-12-22T10:00:06.000Z')],
      ['the fallback session id', { sessionId: 'agy-attempt-1' }],
    ])('reads a finished run for an attempt with %s', async (_name, fields) => {
      writeFileSync(join(runDir, 'out'), JSON.stringify({ conversation_id: 'conversation-b', response: 'own' }));
      expect(await read({ attempt: attempt(fields) })).toMatchObject({ outcome: 'read' });
    });

    it.each([
      ['created after the run started', { createdAtIso: '2026-12-22T10:00:30.000Z' }],
      ['that already has a session', { sessionId: 'conversation-a' }],
      ['that has ended', released('2026-12-22T10:00:06.000Z')],
    ])('refuses a running lane for an attempt %s', async (_name, fields) => {
      writeFileSync(join(runDir, 'lock'), LOCK);
      expect(await reasonOf(read({ attempt: attempt(fields) }))).toBe('run of another attempt');
    });

    it.each([
      ['whose dispatch is only recorded', { state: 'intent-recorded' }],
      ['that is blocked', { state: 'blocked' }],
      ['dispatched after the run started', { state: 'dispatching', updatedAtIso: '2026-12-22T10:00:30.000Z' }],
    ])('refuses a sibling created before the run and %s', async (_name, fields) => {
      expect(await reasonOf(read({ attempt: attempt(fields) }))).toBe('run of another attempt');
      writeFileSync(join(runDir, 'lock'), LOCK);
      expect(await reasonOf(read({ attempt: attempt(fields) }))).toBe('run of another attempt');
    });

    it.each([
      ['dispatching', { state: 'dispatching', updatedAtIso: '2026-12-22T09:59:30.000Z' }],
      ['reconciling', { state: 'reconciling' }],
    ])('reads a run for an attempt that is %s', async (_name, fields) => {
      expect(await read({ attempt: attempt(fields) })).toMatchObject({ outcome: 'read' });
    });

    it('refuses a run with no readable start time', async () => {
      rmSync(join(runDir, 'last'));
      expect(await reasonOf(read())).toBe('run of another attempt');
      writeFileSync(join(runDir, 'lock'), '1\nunknown\nmodel-b\n');
      expect(await reasonOf(read())).toBe('run of another attempt');
    });

    it('refuses a read during which another run started', async () => {
      const racing: CommandExecutorPort = {
        run(argv, options) {
          if (argv[0] === 'tail') writeFileSync(join(runDir, 'lock'), LOCK);
          return recording.run(argv, options);
        },
      };
      expect(await reasonOf(read({}, { executorForAttempt: () => racing }))).toBe('run changed during read');
    });
  });

  it('uses the handoff lane worktree and host first', async () => {
    const handoff = { laneHost: attempt().runner, laneWorktreePath: worktree };
    const result = await read({ attempt: attempt({ worktreePath: join(root, 'absent'), runner: null, handoff }) });
    expect(result).toMatchObject({ outcome: 'read', cursor: 'runner:3' });
  });

  it.each([
    ['set', 'state', 'unused', 'runner:3'],
    ['unset', undefined, 'home', 'runner:2'],
    ['empty', '', 'home', 'runner:2'],
  ])('asks the host for the state directory when none is configured: %s', async (_name, state, home, cursor) => {
    const variables = new Map([['XDG_STATE_HOME', state], ['HOME', home]]);
    const nested = join(root, 'home', '.local', 'state');
    mkdirSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree)), { recursive: true });
    for (const file of ['out', 'err']) writeFileSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree), file), '');
    writeFileSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree), 'last'), LAST);
    const host: CommandExecutorPort = {
      run(argv, options) {
        if (argv[0] !== 'printenv') return recording.run(argv, options);
        const value = variables.get(argv[1]);
        const found = value !== undefined;
        const stdout = found ? `${value === '' ? '' : join(root, value)}\n` : '';
        return Promise.resolve({ exitCode: found ? 0 : 1, signal: null, stdout, stderr: '' });
      },
    };
    const result = await read({}, { stateHome: undefined, executorForAttempt: () => host });
    expect(result).toMatchObject({ outcome: 'read', cursor });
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

  const OLD = LAST.replace('10:00:05Z', '08:00:05Z');

  it('reads the newest run from a run record longer than its bound', async () => {
    writeFileSync(join(runDir, 'last'), `${OLD.repeat(1_000)}${LAST}`);
    const result = await read();
    expect(result).toMatchObject({ outcome: 'read', cursor: 'runner:3' });
    expect(result.events[2].at).toBe('2026-12-22T10:00:05.000Z');
  });

  it('never takes a cut first line for a run', async () => {
    // One unbroken line whose last bytes, up to the bound, look like a run.
    writeFileSync(join(runDir, 'last'), `${'x'.repeat(100)}${LAST}`);
    expect(await reasonOf(read({}, { maxReadBytes: LAST.length }))).toBe('oversized-last');
  });

  it('refuses a run record whose last line is longer than the bound', async () => {
    writeFileSync(join(runDir, 'last'), `${LAST}${LAST.trimEnd()}${'y'.repeat(64 * 1024)}\n`);
    expect(await reasonOf(read())).toBe('oversized-last');
  });

  it('refuses an attempt id outside the event limits before any host command', async () => {
    for (const id of ['', 'a'.repeat(129)]) {
      expect(await reasonOf(read({ attempt: attempt({ id }) }))).toBe('malformed');
    }
    expect(calls).toEqual([]);
    expect(await reasonOf(read({ attempt: attempt({ id: 'a'.repeat(128) }) }))).toBe('read');
  });

  it('refuses an invalid clock before any host command', async () => {
    expect(await reasonOf(read({}, { now: () => new Date(Number.NaN) }))).toBe('malformed');
    expect(calls).toEqual([]);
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
