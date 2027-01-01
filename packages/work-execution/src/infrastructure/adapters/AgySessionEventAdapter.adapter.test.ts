import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ReadLaneSessionEventsRequest } from '../../application/ports/out/LaneSessionEventPort.out-port.js';
import type { AttemptRecord } from '../../domain/execution-records.js';

import { AgySessionEventAdapter, type AgySessionEventAdapterOptions } from './AgySessionEventAdapter.adapter.js';
import { AGY_RUN_FILES_OUTPUT_BYTES } from './AgyRunFiles.helper.js';
import { LocalExecutor } from './LocalExecutor.adapter.js';

// Every read starts a real shell and Python, and the setup starts a shell: over the default limit of 5 s on a busy host.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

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

/** The real script, after Python lines that change the files at a chosen step. */
function patched(patch: readonly string[]): CommandExecutorPort {
  return {
    run(argv, options) {
      const [python, isolated, command, script, ...values] = argv;
      return recording.run([python, isolated, command, `${patch.join('\n')}\n${script}`, ...values], options);
    },
  };
}

/** Runs `lines` once, just before the script opens `name`. */
function beforeOpening(name: string, ...lines: string[]): CommandExecutorPort {
  return patched([
    'import os',
    'real_open, done = os.open, []',
    'def hooked(path, *args, **kwargs):',
    `    if path == ${JSON.stringify(name)} and not done:`,
    '        done.append(True)',
    ...lines.map((line) => `        ${line}`),
    '    return real_open(path, *args, **kwargs)',
    'os.open = hooked',
  ]);
}

/** Runs the command with `HOME` and `XDG_STATE_HOME` as the lane host would have them. */
function hostWith(home: string, state: string | undefined): CommandExecutorPort {
  const variables = state === undefined ? ['-u', 'XDG_STATE_HOME', `HOME=${home}`] : [`HOME=${home}`, `XDG_STATE_HOME=${state}`];
  return { run: (argv, options) => recording.run(['env', ...variables, ...argv], options) };
}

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
  });

  it('reads a run with one host command', async () => {
    let limits: unknown;
    const measured: CommandExecutorPort = {
      run(argv, options) {
        limits = options;
        return recording.run(argv, options);
      },
    };
    expect(await reasonOf(read({}, { executorForAttempt: () => measured, timeoutMs: 7000 }))).toBe('read');
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 3)).toEqual(['python3', '-I', '-c']);
    expect(calls[0].slice(4)).toEqual([worktree, stateHome]);
    expect(limits).toMatchObject({ timeoutMs: 7000 });
  });

  it('reads files of the largest size in one answer', async () => {
    writeFileSync(join(runDir, 'out'), JSON.stringify({ response: 'x'.repeat(256 * 1024 - 15) }));
    writeFileSync(join(runDir, 'err'), 'e'.repeat(300 * 1024));
    writeFileSync(join(runDir, 'last'), `${LAST.repeat(1_000)}`);
    expect(await reasonOf(read())).toBe('read');
  });

  it('never follows a run file that is a link', async () => {
    const aside = join(root, 'aside');
    writeFileSync(aside, '{"response":"elsewhere"}');
    const out = JSON.stringify(join(runDir, 'out'));
    const swapping = beforeOpening('out', `os.remove(${out})`, `os.symlink(${JSON.stringify(aside)}, ${out})`);
    expect(await reasonOf(read({}, { executorForAttempt: () => swapping }))).toBe('symlinked run file');
  });

  it('keeps reading the directory it opened when its path is replaced by a link', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'out'), JSON.stringify({ response: 'elsewhere' }));
    writeFileSync(join(elsewhere, 'err'), '');
    writeFileSync(join(elsewhere, 'last'), LAST);
    const dir = JSON.stringify(runDir);
    const swapping = beforeOpening(
      'out',
      `os.rename(${dir}, ${JSON.stringify(join(root, 'moved'))})`,
      `os.symlink(${JSON.stringify(elsewhere)}, ${dir})`,
    );
    const result = await read({}, { executorForAttempt: () => swapping, liveTailContent: 'full' });
    expect(result.events[1].text).toBe('finished the work');
  });

  it('does not wait on a run file that is a pipe', async () => {
    rmSync(join(runDir, 'out'));
    execFileSync('mkfifo', [join(runDir, 'out')]);
    expect(await reasonOf(read({}, { timeoutMs: 3000 }))).toBe('irregular run file');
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

    it('reads a running lane for an attempt that holds its own job id', async () => {
      writeFileSync(join(runDir, 'lock'), LOCK);
      const result = await read({ attempt: attempt({ sessionId: 'agy-job-attempt-1-r0', dispatchRevision: 0 }) });
      expect(result).toMatchObject({ outcome: 'read', cursor: 'runner:1' });
      expect(result.events.map((event) => event.summary)).toEqual([{ model: 'model-b' }]);
    });

    it('reads a running lane for an attempt with no session id: the run is tied by its start time', async () => {
      writeFileSync(join(runDir, 'lock'), LOCK);
      for (const fields of [{ sessionId: null }, { sessionId: null, dispatchRevision: 0 }]) {
        const result = await read({ attempt: attempt(fields) });
        expect(result, JSON.stringify(fields)).toMatchObject({ outcome: 'read', cursor: 'runner:1' });
        expect(result.events.map((event) => event.summary)).toEqual([{ model: 'model-b' }]);
      }
      // The tie is the start time, not an unconditional yes: a run that began after the
      // attempt was created is the run of another attempt.
      const later = read({ attempt: attempt({ sessionId: null, createdAtIso: '2026-12-22T10:00:30.000Z' }) });
      expect(await reasonOf(later)).toBe('run of another attempt');
    });

    it('refuses a running lane for an attempt that holds the job id of another dispatch', async () => {
      writeFileSync(join(runDir, 'lock'), LOCK);
      const fields = { sessionId: 'agy-job-attempt-1-r1', dispatchRevision: 0 };
      expect(await reasonOf(read({ attempt: attempt(fields) }))).toBe('run of another attempt');
    });

    it('reads a finished run for an attempt that holds its own job id', async () => {
      writeFileSync(join(runDir, 'out'), JSON.stringify({ conversation_id: 'conversation-b', response: 'own' }));
      const result = await read({ attempt: attempt({ sessionId: 'agy-job-attempt-1-r0', dispatchRevision: 0 }) });
      expect(result).toMatchObject({ outcome: 'read', cursor: 'runner:3' });
      expect(result.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    });

    it('refuses a run for an attempt whose job id cannot be read: a typed result, never a named error', async () => {
      writeFileSync(join(runDir, 'lock'), LOCK);
      // A missing or null session id ties the run by its start time as today (read); a session id
      // that is text but names no valid job of this attempt refuses the run, a typed result.
      for (const fields of [
        { sessionId: 'agy-attempt-1', dispatchRevision: 0 },
        { sessionId: 'agy-job-attempt-1-r0' },
        { sessionId: 'agy-job-attempt-1-r0', dispatchRevision: null },
        { sessionId: 'agy-job-attempt-1-r0', dispatchRevision: '0' },
        { sessionId: 'agy-job-attempt-1-r0', dispatchRevision: 1.5 },
        { sessionId: 'agy-job-attempt-1-r1', dispatchRevision: 0 },
        { sessionId: ['agy-job-attempt-1-r0'], dispatchRevision: 0 },
        { sessionId: { 0: 'agy-job-attempt-1-r0', length: 1 }, dispatchRevision: 0 },
      ]) {
        expect(await reasonOf(read({ attempt: attempt(fields) }))).toBe('run of another attempt');
      }
    });

    it('reads a running lane for an attempt record with unknown or reserved keys: the same typed result', async () => {
      writeFileSync(join(runDir, 'lock'), LOCK);
      const reserved = JSON.parse('{"__proto__":null,"constructor":null,"prototype":null}');
      for (const extra of [{ more: 'x' }, reserved]) {
        const result = await read({ attempt: attempt({ ...extra, sessionId: 'agy-job-attempt-1-r0', dispatchRevision: 0 }) });
        expect(result).toMatchObject({ outcome: 'read', cursor: 'runner:1' });
      }
    });

    it('refuses a run with no readable start time', async () => {
      rmSync(join(runDir, 'last'));
      expect(await reasonOf(read())).toBe('run of another attempt');
      writeFileSync(join(runDir, 'lock'), '1\nunknown\nmodel-b\n');
      expect(await reasonOf(read())).toBe('run of another attempt');
    });

    it('refuses a read during which another run started', async () => {
      const lock = JSON.stringify(join(runDir, 'lock'));
      const racing = beforeOpening('err', `open(${lock}, 'w').close()`);
      expect(await reasonOf(read({}, { executorForAttempt: () => racing }))).toBe('run changed during read');
    });

    it('refuses a read during which the run record changed', async () => {
      const last = JSON.stringify(join(runDir, 'last'));
      const ending = beforeOpening('err', `open(${last}, 'a').write('more\\n')`);
      expect(await reasonOf(read({}, { executorForAttempt: () => ending }))).toBe('run changed during read');
    });

    it('reads nothing but the lock of a running lane', async () => {
      writeFileSync(join(runDir, 'lock'), LOCK);
      rmSync(join(runDir, 'out'));
      mkdirSync(join(runDir, 'out'));
      expect(await reasonOf(read())).toBe('read');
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
    const nested = join(root, 'home', '.local', 'state');
    mkdirSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree)), { recursive: true });
    for (const file of ['out', 'err']) writeFileSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree), file), '');
    writeFileSync(join(nested, 'agy-run', 'runs', shellRunHash(worktree), 'last'), LAST);
    const value = state === undefined || state === '' ? state : join(root, state);
    const host = hostWith(join(root, home), value);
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

  const encoded = { lock: null, last: null, out: null, err: null };

  it.each([
    ['no interpreter', { exitCode: 127 }],
    ['a failed script', { exitCode: 1, stdout: JSON.stringify({ reason: 'changed' }) }],
    ['text that does not parse', { stdout: '{' }],
    ['null', { stdout: 'null' }],
    ['an array-like', { stdout: JSON.stringify({ 0: null, length: 1 }) }],
    ['an array', { stdout: '[null,null,null,null]' }],
    ['a missing field', { stdout: JSON.stringify({ lock: null, last: null, out: null }) }],
    ['an extra field', { stdout: JSON.stringify({ ...encoded, more: null }) }],
    ['a reserved field', { stdout: '{"lock":null,"last":null,"out":null,"err":null,"__proto__":null}' }],
    ['a reserved field in place of one', { stdout: '{"lock":null,"last":null,"out":null,"constructor":null}' }],
    ['a wrong type', { stdout: JSON.stringify({ ...encoded, out: 1 }) }],
    ['invalid base64', { stdout: JSON.stringify({ ...encoded, out: 'a!==' }) }],
    ['a file over the read limit', { stdout: JSON.stringify({ ...encoded, lock: Buffer.alloc(64 * 1024 + 2).toString('base64') }) }],
    ['an unknown reason', { stdout: JSON.stringify({ reason: '__proto__' }) }],
    ['a reason beside files', { stdout: JSON.stringify({ ...encoded, reason: 'changed' }) }],
    ['output over the limit', { stdout: `${JSON.stringify(encoded)}${' '.repeat(AGY_RUN_FILES_OUTPUT_BYTES)}` }],
  ])('is unavailable when the host script gives no readable answer: %s', async (_name, result) => {
    expect(await reasonOf(read({}, { executorForAttempt: () => scripted(result) }))).toBe('executor error');
  });

  it('refuses a state home that is not normalised', async () => {
    const odd = [`${root}/./state`, `${root}/real-worktree/../state`, `${root}//state`, `${stateHome}//`];
    for (const path of odd) expect(await reasonOf(read({}, { stateHome: path }))).toBe('malformed');
    expect(calls).toEqual([]);
    for (const path of odd) {
      for (const host of [hostWith(root, path), hostWith(path, undefined)]) {
        expect(await reasonOf(read({}, { stateHome: undefined, executorForAttempt: () => host }))).toBe('malformed');
      }
    }
    expect(await reasonOf(read({}, { stateHome: `${stateHome}/` }))).toBe('read');
  });

  it('refuses a state home the host reports as a relative path', async () => {
    const host = hostWith(root, 'state');
    expect(await reasonOf(read({}, { stateHome: undefined, executorForAttempt: () => host }))).toBe('executor error');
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
