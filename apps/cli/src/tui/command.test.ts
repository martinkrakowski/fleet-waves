// TUI command boundary tests — P9.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { isValidElement } from 'react';
import type { ReactElement } from 'react';

import { WATCH_BUFFER_LIMITS, type OwnerTodoList } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import type { CliIo } from '../index.js';
import { tuiCommand, type TuiRendered } from './command.js';
import type { TuiWatchRun } from './data.js';

const NOW = '2026-11-03T10:04:00.000Z';

interface CapturedIo extends CliIo {
  readonly outLines: string[];
  readonly errLines: string[];
}

function captureIo(): CapturedIo {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text) => {
      outLines.push(text);
    },
    stderr: (text) => {
      errLines.push(text);
    },
  };
}

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'fleet-v2-tui-command-test-'));
}

function makeRuntime(): FleetCliRuntime {
  return createFleetCliRuntime({ stateDir: tempStateDir() });
}

function fakeRender(): { fn: (tree: ReactElement) => TuiRendered; calls: ReactElement[] } {
  const calls: ReactElement[] = [];
  const fn = (tree: ReactElement): TuiRendered => {
    calls.push(tree);
    return {
      waitUntilExit: async () => undefined,
      rerender: () => {},
      unmount: () => {},
    };
  };
  return { fn, calls };
}

describe('tuiCommand', () => {
  it('--help prints the help text and exits 0', async () => {
    const io = captureIo();
    const code = await tuiCommand(['--help'], io, makeRuntime());
    expect(code).toBe(0);
    expect(io.outLines.join('')).toContain('Usage: fleet-v2 tui');
  });

  it('an unknown option is a usage error', async () => {
    const io = captureIo();
    const code = await tuiCommand(['--nope'], io, makeRuntime());
    expect(code).toBe(2);
    expect(io.errLines.join('')).toContain('unknown tui option: --nope');
  });

  it('refuses without an interactive terminal', async () => {
    const io = captureIo();
    const code = await tuiCommand([], io, makeRuntime(), { interactive: false });
    expect(code).toBe(1);
    expect(io.errLines.join('')).toContain('interactive terminal');
  });

  it('renders once via the injected render and exits 0', async () => {
    const io = captureIo();
    const runtime = createFleetCliRuntime({ stateDir: tempStateDir() });
    const { fn, calls } = fakeRender();
    const code = await tuiCommand([], io, runtime, {
      interactive: true,
      render: fn,
      nowIso: () => NOW,
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(isValidElement(calls[0])).toBe(true);
  });

  it('--help documents the interactive HTTP writes and no longer claims the shell never writes', async () => {
    const io = captureIo();
    await tuiCommand(['--help'], io, makeRuntime());
    const text = io.outLines.join('');
    expect(text).toContain('--thread-id <id>');
    expect(text).toContain('FLEET_API_URL');
    expect(text).toContain('explicit');
    expect(text).not.toContain('never over HTTP');
    expect(text).not.toContain('the shell never writes');
  });

  it('refuses missing --thread-id value with exit 2', async () => {
    for (const argv of [['--thread-id'], ['--thread-id='], ['--thread-id', ''], ['--thread-id', '--x']]) {
      const io = captureIo();
      const code = await tuiCommand(argv, io, makeRuntime(), { interactive: true });
      expect(code).toBe(2);
      expect(io.errLines.join('')).toContain('--thread-id needs a value');
    }
  });

  it('refuses missing --run-id value with exit 2', async () => {
    for (const argv of [
      ['--run-id'], ['--run-id='], ['--run-id', ''], ['--run-id', '   '], ['--run-id', '--x'],
      ['--thread-id', 'th-1', '--run-id'], ['--run-id', '--thread-id=th-1'],
    ]) {
      const io = captureIo();
      const code = await tuiCommand(argv, io, makeRuntime(), { interactive: true });
      expect(code).toBe(2);
      expect(io.errLines.join('')).toContain('--run-id needs a value');
    }
  });
});

interface Harness {
  readonly render: (tree: ReactElement) => TuiRendered;
  readonly latest: () => Record<string, unknown>;
  readonly finish: () => void;
}

function recordingRender(): Harness {
  let tree: ReactElement | null = null;
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const render = (first: ReactElement): TuiRendered => {
    tree = first;
    return {
      waitUntilExit: () => done,
      rerender: (next) => {
        tree = next;
      },
      unmount: () => finish(),
    };
  };
  return { render, latest: () => (tree?.props ?? {}) as Record<string, unknown>, finish: () => finish() };
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

type Props = {
  onAction: (action: string) => void;
  onRawInput?: (key: { input: string; return?: boolean; escape?: boolean }) => void;
  inputLines?: string[];
  rows: string[];
  capturing?: boolean;
};

function fetchScript(calls: Array<{ url: string; method: string; body: unknown }>): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), method: String(init.method), body: init.body === undefined ? null : JSON.parse(String(init.body)) });
    const u = String(url);
    let body: unknown = { code: 'OK', result: {} };
    if (u.endsWith('/v1/questions?state=open')) {
      body = {
        code: 'OK',
        result: {
          questions: [
            {
              questionId: 'q-1', revision: 2, title: 'Pick one', body: 'Body', doorKind: 'two-way',
              options: [{ id: 'o-1', label: 'One', consequence: 'c' }],
              recommendation: { optionId: 'o-1', because: 'simplest' },
            },
          ],
        },
      };
    } else if (u.endsWith('/answers')) {
      body = { code: 'OK', result: { outcome: 'answered', replayed: false } };
    } else if (u.includes('/permissions?state=pending')) {
      body = { code: 'OK', result: { requests: [{ requestId: 'r-1', toolCode: 'edit', deadlineAt: '2026-11-03T11:00:00.000Z' }] } };
    } else if (u.endsWith('/verdict')) {
      body = { code: 'OK', result: { decision: 'allow' } };
    } else if (u.endsWith('/sessions/exchange')) {
      body = { token: 'minted-token', scopes: ['read', 'message', 'verdict'] };
    }
    return { status: 200, text: async () => JSON.stringify(body) } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe('tuiCommand interactive screens', () => {
  it('shows not-configured message on questions screen when FLEET_API_URL is absent', async () => {
    const saved = process.env.FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    try {
      const h = recordingRender();
      const run = tuiCommand([], captureIo(), makeRuntime(), { interactive: true, render: h.render, nowIso: () => NOW });
      await flush();
      (h.latest() as unknown as Props).onAction('next');
      await flush();
      expect((h.latest() as unknown as Props).rows.join('\n')).toContain('API not configured (set FLEET_API_URL)');
      expect((h.latest() as unknown as Props).onRawInput).toBeUndefined();
      h.finish();
      await run;
    } finally {
      if (saved !== undefined) {
        process.env.FLEET_API_URL = saved;
      }
    }
  });

  it('shows missing thread id when threadId is omitted', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const h = recordingRender();
    const run = tuiCommand([], captureIo(), makeRuntime(), {
      interactive: true, render: h.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', token: 'tok', fetchImpl: fetchScript(calls),
    });
    await flush();
    (h.latest() as unknown as Props).onAction('next');
    await flush();
    (h.latest() as unknown as Props).onAction('next');
    await flush();
    expect((h.latest() as unknown as Props).rows.join('\n')).toContain('thread id not set');
    expect(calls.some((c) => c.url.includes('/permissions'))).toBe(false);
    h.finish();
    await run;
  });

  it('answers a question only after explicit confirmation', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const h = recordingRender();
    const run = tuiCommand([], captureIo(), makeRuntime(), {
      interactive: true, render: h.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', token: 'tok', fetchImpl: fetchScript(calls),
    });
    await flush();
    (h.latest() as unknown as Props).onAction('next');
    await flush();
    const key = async (k: { input: string; return?: boolean; escape?: boolean }) => {
      (h.latest() as unknown as Props).onRawInput?.(k);
      await flush();
    };
    expect((h.latest() as unknown as Props).inputLines?.join('\n')).toContain('q-1');
    await key({ input: '', return: true });
    await key({ input: 'a' });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect((h.latest() as unknown as Props).capturing).toBe(true);
    await key({ input: 'n' });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    await key({ input: 'a' });
    await key({ input: 'y' });
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('http://api.test/v1/questions/q-1/answers');
    expect(posts[0].body).toEqual({ questionRevision: 2, shape: 'accept' });
    expect((h.latest() as unknown as Props).inputLines?.join('\n')).toContain('answer recorded');
    h.finish();
    await run;
  });

  it('gives a verdict for the active thread after confirmation, exchanging a session secret once in memory', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const h = recordingRender();
    const run = tuiCommand(['--thread-id', 'th-1'], captureIo(), makeRuntime(), {
      interactive: true, render: h.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', sessionSecret: 'session-secret', threadId: 'ignored', fetchImpl: fetchScript(calls),
    });
    await flush();
    (h.latest() as unknown as Props).onAction('prev');
    await flush();
    (h.latest() as unknown as Props).onAction('prev');
    await flush();
    (h.latest() as unknown as Props).onAction('prev');
    await flush();
    const key = async (k: { input: string; return?: boolean }) => {
      (h.latest() as unknown as Props).onRawInput?.(k);
      await flush();
    };
    await key({ input: '', return: true });
    await key({ input: 'd' });
    await key({ input: 'y' });
    const verdict = calls.find((c) => c.url.endsWith('/verdict'));
    expect(verdict?.url).toBe('http://api.test/v1/threads/th-1/permissions/r-1/verdict');
    expect(verdict?.body).toEqual({ decision: 'deny' });
    expect(calls.filter((c) => c.url.endsWith('/sessions/exchange'))).toHaveLength(1);
    h.finish();
    await run;
  });

  it('sends a refused session secret only once, however often the screen reloads', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), method: String(init.method) });
      return { status: 403, text: async () => JSON.stringify({ error: 'Forbidden' }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const h = recordingRender();
    const run = tuiCommand([], captureIo(), makeRuntime(), {
      interactive: true, render: h.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', sessionSecret: 'session-secret', fetchImpl,
    });
    await flush();
    (h.latest() as unknown as Props).onAction('next');
    await flush();
    (h.latest() as unknown as Props).onAction('reload');
    await flush();
    (h.latest() as unknown as Props).onAction('reload');
    await flush();
    expect(calls.filter((c) => c.url.endsWith('/sessions/exchange'))).toHaveLength(1);
    expect((h.latest() as unknown as Props).rows.join('\n')).toContain('questions not read');
    h.finish();
    await run;
  });
});


interface Timer {
  readonly run: () => void;
  readonly delayMs: number;
  cleared: boolean;
}

/** What one read route answers: a good list, a refusal, or a reply the test releases later. */
type Reply = 'good' | 'fail' | 'held';
/**
 * How a held request ends; `lost` is a connection that drops with no answer and
 * `control-reason` a 422 whose reason text carries control characters.
 */
type Release = 'good' | 'fail' | 'lost' | 'control-reason';

interface OfflineShell {
  readonly calls: Array<{ url: string; method: string }>;
  readonly timers: Timer[];
  readonly held: Array<(reply: Release) => void>;
  readonly route: {
    questions: Reply;
    permissions: Reply;
    runs: 'good' | 'fail';
    todo: 'good' | 'refused' | 'thrown' | 'rejected';
    write: 'good' | 'held';
  };
  readonly clock: { now: string };
  readonly props: () => Props & { title: string; stale?: boolean; readAtIso: string };
  readonly screen: () => string;
  readonly draws: () => number;
  readonly todoReads: () => number;
  readonly act: (action: string) => Promise<void>;
  readonly key: (input: string, pressed?: { return?: boolean }) => Promise<void>;
  readonly fire: (index: number) => Promise<void>;
  readonly finish: () => Promise<number>;
}

/** An invented to-do list: one gating entry with a plain subject. */
const TODO_LIST: OwnerTodoList = {
  schemaVersion: 1,
  readAtIso: NOW,
  sources: [
    { source: 'owner-items', repository: null, readAtIso: NOW, status: 'read' },
    { source: 'questions', repository: null, readAtIso: NOW, status: 'read' },
  ],
  complete: true,
  counts: { total: 1, gating: 1, yours: 1, clearsItself: 0 },
  parksWithoutItem: null,
  entries: [
    {
      origin: 'owner-item',
      id: 'item-1',
      projectId: 'proj-1',
      kind: 'decision',
      subject: 'Review the pending change',
      sinceIso: '2026-11-01T10:04:00.000Z',
      ageDays: 2,
      gating: true,
      gatesLanes: [],
      namesLanes: [],
      questionIds: [],
      closedBy: 'owner',
      commands: [],
    },
  ],
};

const TODO_ROWS = [
  'total 1 · gating 1 · yours 1 · clears on its own 0',
  'Blocking lanes (1)',
  '  [decision] Review the pending change · proj-1 · 2d · owner',
  'Yours to do (0)',
  '  (none)',
  'Clears on its own (0)',
  '  (none)',
] as const;

async function offlineShell(
  runsAtStart: 'good' | 'fail' = 'good',
  argv: readonly string[] = ['--thread-id', 'th-1'],
): Promise<OfflineShell> {
  const calls: OfflineShell['calls'] = [];
  const timers: Timer[] = [];
  const held: OfflineShell['held'] = [];
  let todoReads = 0;
  const route: OfflineShell['route'] = {
    questions: 'good', permissions: 'good', runs: runsAtStart, todo: 'good', write: 'good',
  };
  const clock = { now: NOW };
  let draws = 0;
  const good = fetchScript([]);
  const refused = { status: 503, text: async () => JSON.stringify({ error: 'Unavailable' }) } as unknown as Response;
  const controlReason = {
    status: 422,
    text: async () => JSON.stringify({ code: 'REFUSED', result: { reason: 'bad\u001b[31m\u0007\nvalue\u009b' } }),
  } as unknown as Response;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), method: String(init.method) });
    const isWrite = init.method === 'POST';
    const chosen = isWrite ? route.write : route[String(url).includes('/permissions') ? 'permissions' : 'questions'];
    const settle = (reply: Release) => {
      if (reply === 'lost') {
        return Promise.reject(new Error('connection lost'));
      }
      if (reply === 'control-reason') {
        return Promise.resolve(controlReason);
      }
      return reply === 'good' ? good(url, init) : Promise.resolve(refused);
    };
    if (chosen !== 'held') {
      return settle(chosen);
    }
    return new Promise<Response>((resolve, reject) => {
      held.push((reply) => {
        void settle(reply).then(resolve, reject);
      });
    });
  }) as unknown as typeof fetch;
  const base = makeRuntime();
  const listReal = base.conductor.listLaneRuns;
  const runtime: FleetCliRuntime = {
    ...base,
    execution: {
      ...base.execution,
      readOwnerTodo: {
        readOwnerTodo: async () => {
          todoReads += 1;
          if (route.todo === 'refused') {
            return { outcome: 'refused', reason: 'invalid-request' };
          }
          if (route.todo === 'thrown') {
            throw new Error('unreadable');
          }
          if (route.todo === 'rejected') {
            return Promise.reject(new Error('unreadable'));
          }
          return { outcome: 'read', todo: TODO_LIST };
        },
      } as FleetCliRuntime['execution']['readOwnerTodo'],
    },
    conductor: {
      ...base.conductor,
      listLaneRuns: {
        listLaneRuns: async (input: { nowIso: string }) => {
          if (route.runs === 'fail') {
            throw new Error('unreadable');
          }
          return listReal.listLaneRuns(input);
        },
      } as FleetCliRuntime['conductor']['listLaneRuns'],
    },
  };
  const h = recordingRender();
  const run = tuiCommand(argv, captureIo(), runtime, {
    interactive: true,
    render: (tree) => {
      const rendered = h.render(tree);
      return {
        ...rendered,
        rerender: (next) => {
          draws += 1;
          rendered.rerender(next);
        },
      };
    },
    nowIso: () => clock.now,
    apiUrl: 'http://api.test',
    token: 'tok',
    fetchImpl,
    retryTimers: {
      setTimer: (callback, delayMs) => {
        const timer = { run: callback, delayMs, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        (timer as Timer).cleared = true;
      },
    },
  });
  await flush();
  const props = () => h.latest() as unknown as Props & { title: string; stale?: boolean; readAtIso: string };
  return {
    calls,
    timers,
    held,
    route,
    clock,
    props,
    screen: () => (props().inputLines ?? props().rows).join('\n'),
    draws: () => draws,
    todoReads: () => todoReads,
    act: async (action) => {
      props().onAction(action);
      await flush();
    },
    key: async (input, pressed) => {
      props().onRawInput?.({ input, ...pressed });
      await flush();
    },
    fire: async (index) => {
      timers[index].run();
      await flush();
    },
    finish: async () => {
      h.finish();
      return run;
    },
  };
}

const LATER = '2026-11-03T10:09:00.000Z';
const KEPT_QUESTION = '  q-1  Pick one';
const KEPT_PERMISSION = '  r-1  edit  until 2026-11-03T11:00:00.000Z';

/** A shell on the questions screen with one good read behind it. */
async function onQuestions(): Promise<OfflineShell> {
  const shell = await offlineShell();
  await shell.act('next');
  return shell;
}

/** The same shell after the questions read stopped answering. */
async function questionsOffline(): Promise<OfflineShell> {
  const shell = await onQuestions();
  shell.route.questions = 'fail';
  shell.clock.now = LATER;
  await shell.act('reload');
  return shell;
}

async function confirmAnswer(shell: OfflineShell): Promise<void> {
  await shell.key('', { return: true });
  await shell.key('a');
  await shell.key('y');
}

describe('tuiCommand offline display', () => {
  it('keeps the last questions with their age and takes no action', async () => {
    const shell = await onQuestions();
    await shell.key('', { return: true });
    shell.route.questions = 'fail';
    shell.clock.now = LATER;
    await shell.act('reload');
    const lines = shell.props().rows;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^offline, last known 5m ago: .+ \(actions disabled\)$/);
    expect(lines[1]).toBe(KEPT_QUESTION);
    expect(shell.props().stale).toBe(true);
    expect(shell.props().inputLines).toBeUndefined();
    expect(shell.props().onRawInput).toBeUndefined();
    await shell.finish();
  });

  it('never writes on a retry', async () => {
    const shell = await questionsOffline();
    const before = shell.calls.length;
    await shell.fire(0);
    await shell.fire(1);
    expect(shell.calls.slice(before).map((call) => call.method)).toEqual(['GET', 'GET']);
    await shell.finish();
  });

  it('backs off between retries and caps the delay', async () => {
    const shell = await questionsOffline();
    for (let i = 0; i < 9; i += 1) {
      await shell.fire(i);
    }
    expect(shell.timers.map((timer) => timer.delayMs)).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 120_000, 120_000, 120_000,
    ]);
    await shell.finish();
  });

  it('clears the stale state after a good read', async () => {
    const shell = await questionsOffline();
    await shell.fire(0);
    shell.route.questions = 'good';
    await shell.act('reload');
    expect(shell.props().stale).toBeUndefined();
    expect(shell.screen()).toContain('> q-1');
    expect(shell.props().onRawInput).toBeDefined();
    expect(shell.timers[1].cleared).toBe(true);
    shell.route.questions = 'fail';
    await shell.act('reload');
    expect(shell.timers.map((timer) => timer.delayMs)).toEqual([1000, 2000, 1000]);
    await shell.finish();
  });

  it('cancels the pending retry on quit and screen change', async () => {
    const shell = await questionsOffline();
    shell.route.permissions = 'held';
    await shell.act('next');
    expect(shell.timers[0].cleared).toBe(true);
    shell.held[0]('fail');
    await flush();
    expect(shell.timers[1].cleared).toBe(false);
    await shell.act('quit');
    expect(shell.timers[1].cleared).toBe(true);
    await shell.finish();
  });

  it('cancels the pending retry when the shell exits without the quit key', async () => {
    const shell = await questionsOffline();
    await shell.finish();
    expect(shell.timers[0].cleared).toBe(true);
  });

  it('ignores a read that ends after a screen change or quit', async () => {
    const shell = await onQuestions();
    shell.route.questions = 'held';
    await shell.act('reload');
    await shell.act('reload');
    shell.held[1]('good');
    await flush();
    let drawn = shell.draws();
    shell.held[0]('fail');
    await flush();
    expect(shell.draws()).toBe(drawn);
    expect(shell.screen()).toContain('> q-1');
    await shell.act('reload');
    await shell.act('next');
    drawn = shell.draws();
    shell.held[2]('fail');
    await flush();
    expect(shell.draws()).toBe(drawn);
    expect(shell.screen()).toContain('> r-1');
    await shell.act('prev');
    await shell.act('quit');
    drawn = shell.draws();
    shell.held[3]('fail');
    await flush();
    expect(shell.draws()).toBe(drawn);
    expect(shell.timers).toHaveLength(0);
    await shell.finish();
  });

  it('starts no retry while a write is running', async () => {
    const shell = await onQuestions();
    shell.route.write = 'held';
    await confirmAnswer(shell);
    shell.route.permissions = 'fail';
    await shell.act('next');
    const before = shell.calls.length;
    await shell.fire(0);
    expect(shell.calls).toHaveLength(before);
    expect(shell.timers).toHaveLength(1);
    shell.held[0]('good');
    await flush();
    expect(shell.props().rows[0]).toBe('answer recorded');
    expect(shell.props().rows[1]).toMatch(/^permissions not read: /);
    expect(shell.timers).toHaveLength(2);
    await shell.finish();
  });

  it('keeps the write status above the offline line when the read after a write fails', async () => {
    const shell = await onQuestions();
    await shell.key('', { return: true });
    await shell.key('a');
    shell.route.questions = 'fail';
    await shell.key('y');
    expect(shell.props().rows[0]).toBe('answer recorded');
    expect(shell.props().rows[1]).toMatch(/^offline, last known just now: /);
    expect(shell.props().rows[2]).toBe(KEPT_QUESTION);
    await shell.finish();
  });

  it('keeps the write status when a re-read replaces the read after a write', async () => {
    const shell = await onQuestions();
    await shell.key('', { return: true });
    await shell.key('a');
    shell.route.questions = 'held';
    await shell.key('y');
    await shell.act('reload');
    shell.held[1]('good');
    await flush();
    expect(shell.screen()).toContain('answer recorded');
    shell.held[0]('good');
    await flush();
    expect(shell.screen()).toContain('answer recorded');
    await shell.finish();
  });

  it('shows the write status above the runs when the screen moved to Runs during the write', async () => {
    const shell = await offlineShell();
    const runs = [...shell.props().rows];
    await shell.act('next');
    shell.route.write = 'held';
    await confirmAnswer(shell);
    await shell.act('prev');
    expect(shell.props().rows).toEqual(runs);
    shell.held[0]('good');
    await flush();
    expect(runs.length).toBeGreaterThan(0);
    expect(shell.props().rows).toEqual(['answer recorded', ...runs]);
    await shell.act('reload');
    expect(shell.props().rows).toEqual(runs);
    await shell.finish();
  });

  it('shows an unknown outcome above the runs when the screen moved to Runs during the write', async () => {
    const shell = await offlineShell();
    const runs = [...shell.props().rows];
    await shell.act('next');
    shell.route.write = 'held';
    await confirmAnswer(shell);
    await shell.act('prev');
    shell.held[0]('lost');
    await flush();
    expect(shell.props().rows).toHaveLength(runs.length + 1);
    expect(shell.props().rows[0]).toMatch(/^outcome unknown: .+; check the list before you try again$/);
    expect(shell.props().rows.slice(1)).toEqual(runs);
    await shell.finish();
  });

  it('shows a write status without control characters', async () => {
    const shell = await offlineShell();
    const runs = [...shell.props().rows];
    await shell.act('next');
    shell.route.write = 'held';
    await confirmAnswer(shell);
    await shell.act('prev');
    shell.held[0]('control-reason');
    await flush();
    expect(shell.props().rows).toEqual(['refused: bad [31m  value ', ...runs]);
    await shell.finish();
  });

  it('shows the write status above a notice screen reached during the write', async () => {
    const shell = await offlineShell('good', []);
    await shell.act('next');
    shell.route.write = 'held';
    await confirmAnswer(shell);
    await shell.act('next');
    const notice = [...shell.props().rows];
    expect(notice).toEqual(['thread id not set (pass --thread-id <id>)']);
    shell.held[0]('good');
    await flush();
    expect(shell.props().rows).toEqual(['answer recorded', ...notice]);
    await shell.act('reload');
    expect(shell.props().rows).toEqual(notice);
    await shell.finish();
  });

  it('leaves the write status out of the offline copy of Runs', async () => {
    const shell = await offlineShell();
    const runs = [...shell.props().rows];
    await shell.act('next');
    shell.route.write = 'held';
    await confirmAnswer(shell);
    await shell.act('prev');
    shell.held[0]('good');
    await flush();
    expect(shell.props().rows[0]).toBe('answer recorded');
    shell.route.runs = 'fail';
    await shell.act('reload');
    expect(shell.props().rows).toEqual([
      'offline, last known just now: lane runs not read (actions disabled)',
      ...runs,
    ]);
    await shell.finish();
  });

  it('keeps the last runs and the last permissions when their read fails', async () => {
    const shell = await offlineShell();
    const runs = [...shell.props().rows];
    shell.route.runs = 'fail';
    await shell.act('reload');
    expect(shell.props().rows.slice(1)).toEqual(runs);
    expect(shell.props().rows[0]).toBe('offline, last known just now: lane runs not read (actions disabled)');
    expect(shell.props().stale).toBe(true);
    expect(shell.props().onRawInput).toBeUndefined();
    await shell.act('prev');
    await shell.act('prev');
    await shell.act('prev');
    shell.route.permissions = 'fail';
    await shell.act('reload');
    expect(shell.props().rows[0]).toMatch(/^offline, last known just now: .+ \(actions disabled\)$/);
    expect(shell.props().rows.slice(1)).toEqual([KEPT_PERMISSION]);
    expect(shell.props().stale).toBe(true);
    expect(shell.props().onRawInput).toBeUndefined();
    await shell.finish();
  });

  it('says that the age is unknown when the read time cannot be read', async () => {
    const shell = await offlineShell();
    shell.clock.now = 'no clock';
    await shell.act('next');
    shell.route.questions = 'fail';
    shell.clock.now = LATER;
    await shell.act('reload');
    expect(shell.props().rows[0]).toMatch(/^offline, last known at an unknown time: /);
    expect(shell.screen()).not.toMatch(/null|NaN/);
    await shell.finish();
  });

  it('shows not read when nothing was ever read', async () => {
    const shell = await offlineShell('fail');
    expect(shell.props().rows).toEqual(['lane runs not read']);
    shell.route.questions = 'fail';
    await shell.act('next');
    expect(shell.props().rows).toHaveLength(1);
    expect(shell.props().rows[0]).toMatch(/^questions not read: /);
    expect(shell.props().stale).toBeUndefined();
    expect(shell.props().onRawInput).toBeUndefined();
    expect(shell.timers.map((timer) => timer.cleared)).toEqual([true, false]);
    await shell.finish();
  });
});

describe('tuiCommand to-do screen', () => {
  it('reaches To-do with p, reloads it in process, and wraps to Runs with n', async () => {
    const shell = await offlineShell();
    const runs = [...shell.props().rows];
    expect(shell.props().title).toBe('Runs');
    expect(shell.todoReads()).toBe(0);
    await shell.act('prev');
    expect(shell.props().title).toBe('Watch');
    await shell.act('prev');
    expect(shell.props().title).toBe('To-do');
    expect(shell.props().rows).toEqual(TODO_ROWS);
    expect(shell.props().inputLines).toBeUndefined();
    expect(shell.props().onRawInput).toBeUndefined();
    expect(shell.todoReads()).toBe(1);
    expect(shell.calls).toEqual([]);
    await shell.act('reload');
    expect(shell.props().rows).toEqual(TODO_ROWS);
    expect(shell.todoReads()).toBe(2);
    expect(shell.calls).toEqual([]);
    await shell.act('next');
    expect(shell.props().title).toBe('Watch');
    await shell.act('next');
    expect(shell.props().title).toBe('Runs');
    expect(shell.props().rows).toEqual(runs);
    await shell.act('reload');
    expect(shell.props().rows).toEqual(runs);
    expect(shell.todoReads()).toBe(2);
    await shell.finish();
  });

  it('reads To-do in process when no API URL is configured', async () => {
    const saved = process.env.FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    try {
      const h = recordingRender();
      const fetchImpl = (() => {
        throw new Error('unexpected HTTP');
      }) as unknown as typeof fetch;
      const run = tuiCommand([], captureIo(), makeRuntime(), {
        interactive: true, render: h.render, nowIso: () => NOW, fetchImpl,
      });
      await flush();
      (h.latest() as unknown as Props).onAction('prev');
      await flush();
      (h.latest() as unknown as Props).onAction('prev');
      await flush();
      const screen = (h.latest() as unknown as Props).rows.join('\n');
      expect(screen).toContain('total 0');
      expect(screen).not.toContain('API not configured');
      expect(screen).not.toContain('to-do not read');
      h.finish();
      await run;
    } finally {
      if (saved !== undefined) {
        process.env.FLEET_API_URL = saved;
      }
    }
  });

  it.each(['refused', 'thrown', 'rejected'] as const)(
    'shows to-do not read and keeps the shell open after a %s read',
    async (mode) => {
      const shell = await offlineShell();
      shell.route.todo = mode;
      await shell.act('prev');
      await shell.act('prev');
      expect(shell.props().title).toBe('To-do');
      expect(shell.props().rows).toEqual(['to-do not read']);
      expect(shell.props().stale).toBeUndefined();
      expect(shell.props().onRawInput).toBeUndefined();
      expect(shell.timers.length).toBeGreaterThan(0);
      expect(shell.calls).toEqual([]);
      await shell.act('next');
      expect(shell.props().title).toBe('Watch');
      await shell.act('next');
      expect(shell.props().title).toBe('Runs');
      await shell.finish();
    },
  );

  it('keeps the last to-do rows with an offline line when a later read fails', async () => {
    const shell = await offlineShell();
    await shell.act('prev');
    await shell.act('prev');
    expect(shell.props().rows).toEqual(TODO_ROWS);
    shell.clock.now = LATER;
    shell.route.todo = 'refused';
    await shell.act('reload');
    expect(shell.props().rows).toEqual([
      'offline, last known 5m ago: to-do not read (actions disabled)',
      ...TODO_ROWS,
    ]);
    expect(shell.props().stale).toBe(true);
    expect(shell.props().onRawInput).toBeUndefined();
    expect(shell.timers.length).toBeGreaterThan(0);
    shell.route.todo = 'good';
    await shell.fire(0);
    expect(shell.props().rows).toEqual(TODO_ROWS);
    expect(shell.props().stale).toBeUndefined();
    await shell.finish();
  });
});

/** A shell that holds only a session secret, with an exchange the test controls. */
async function signInShell() {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const timers: Array<() => void> = [];
  const held: Array<() => void> = [];
  const exchange: { mode: 'good' | 'down' | 'held' | 'cut'; status: number } = { mode: 'down', status: 0 };
  const good = fetchScript(calls);
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (!String(url).endsWith('/sessions/exchange') || exchange.mode === 'good') {
      return good(url, init);
    }
    calls.push({ url: String(url), method: String(init.method), body: null });
    if (exchange.mode === 'down') {
      throw new Error('down');
    }
    if (exchange.mode === 'cut') {
      const body = new ReadableStream({ pull: (stream) => stream.error(new Error('cut')) });
      return new Response(body, { status: exchange.status });
    }
    return new Promise<Response>((resolve) => {
      held.push(() => {
        // Answered without a second record: the call is already in `calls`.
        void fetchScript([])(url, init).then(resolve);
      });
    });
  }) as unknown as typeof fetch;
  const h = recordingRender();
  const run = tuiCommand(['--thread-id', 'th-1'], captureIo(), makeRuntime(), {
    interactive: true, render: h.render, nowIso: () => NOW,
    apiUrl: 'http://api.test', sessionSecret: 'session-secret', fetchImpl,
    retryTimers: { setTimer: (callback) => timers.push(callback), clearTimer: () => {} },
  });
  await flush();
  const props = () => h.latest() as unknown as Props;
  return {
    calls,
    timers,
    held,
    exchange,
    props,
    exchanges: () => calls.filter((c) => c.url.endsWith('/sessions/exchange')).length,
    act: async (action: string) => {
      props().onAction(action);
      await flush();
    },
    finish: async () => {
      h.finish();
      await run;
    },
  };
}

describe('tuiCommand sign-in after an offline start', () => {
  it('exchanges the secret again after the API was not reachable and then reads the screen', async () => {
    const shell = await signInShell();
    await shell.act('next');
    expect(shell.exchanges()).toBe(1);
    shell.exchange.mode = 'good';
    shell.timers[0]?.();
    await flush();
    expect(shell.exchanges()).toBe(2);
    expect(shell.props().inputLines?.join('\n')).toContain('q-1');
    await shell.act('reload');
    expect(shell.exchanges()).toBe(2);
    await shell.finish();
  });

  it('shows why there is no token while the exchange cannot be reached', async () => {
    const shell = await signInShell();
    await shell.act('next');
    expect(shell.props().rows).toEqual(['questions not read: network-error']);
    await shell.act('next');
    expect(shell.props().rows).toEqual(['permissions not read: network-error']);
    await shell.finish();
  });

  it('sends no write while the exchange cannot be reached', async () => {
    const shell = await signInShell();
    const pressWriteKeys = async () => {
      for (const key of [{ input: '', return: true }, { input: 'a' }, { input: 'y' }]) {
        shell.props().onRawInput?.(key);
        await flush();
      }
    };
    await shell.act('next');
    await pressWriteKeys();
    shell.timers[0]?.();
    await flush();
    await pressWriteKeys();
    expect(shell.props().onRawInput).toBeUndefined();
    expect(shell.props().rows).toEqual(['questions not read: network-error']);
    expect(shell.calls.map((c) => c.url)).toEqual(Array(2).fill('http://api.test/sessions/exchange'));
    await shell.finish();
  });

  it('names no unknown outcome when only the exchange request failed', async () => {
    const shell = await signInShell();
    await shell.act('next');
    for (const key of [{ input: '', return: true }, { input: 'a' }, { input: 'y' }]) {
      shell.props().onRawInput?.(key);
      await flush();
    }
    expect(shell.props().rows.join('\n')).not.toContain('outcome unknown');
    expect(shell.calls.filter((c) => !c.url.endsWith('/sessions/exchange'))).toEqual([]);
    await shell.finish();
  });

  it('sends the secret once when the body of a 403 answer is cut off', async () => {
    const shell = await signInShell();
    shell.exchange.mode = 'cut';
    shell.exchange.status = 403;
    await shell.act('next');
    expect(shell.exchanges()).toBe(1);
    expect(shell.timers.length).toBeGreaterThan(0);
    shell.timers.at(-1)?.();
    await flush();
    await shell.act('reload');
    expect(shell.exchanges()).toBe(1);
    await shell.finish();
  });

  it('sends the secret again when the body of a 502 answer is cut off', async () => {
    const shell = await signInShell();
    shell.exchange.mode = 'cut';
    shell.exchange.status = 502;
    await shell.act('next');
    expect(shell.exchanges()).toBe(1);
    shell.timers.at(-1)?.();
    await flush();
    expect(shell.exchanges()).toBe(2);
    await shell.finish();
  });

  it('two reads at the same time share one exchange', async () => {
    const shell = await signInShell();
    shell.exchange.mode = 'held';
    await shell.act('next');
    await shell.act('reload');
    expect(shell.exchanges()).toBe(1);
    shell.held[0]?.();
    await flush();
    expect(shell.exchanges()).toBe(1);
    expect(shell.props().inputLines?.join('\n')).toContain('q-1');
    await shell.finish();
  });
});

/** A shell whose reads succeed and whose writes get the given status. */
async function writeShell(status: number, actions: readonly string[]) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const good = fetchScript(calls);
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (init.method !== 'POST') {
      return good(url, init);
    }
    calls.push({ url: String(url), method: 'POST', body: null });
    return new Response(JSON.stringify({ code: 'REFUSED', result: null }), { status });
  }) as unknown as typeof fetch;
  const h = recordingRender();
  const run = tuiCommand(['--thread-id', 'th-1'], captureIo(), makeRuntime(), {
    interactive: true, render: h.render, nowIso: () => NOW, apiUrl: 'http://api.test', token: 'tok', fetchImpl,
  });
  await flush();
  const props = () => h.latest() as unknown as Props;
  for (const action of actions) {
    props().onAction(action);
    await flush();
  }
  const press = async (keys: ReadonlyArray<{ input: string; return?: boolean }>) => {
    for (const key of keys) {
      props().onRawInput?.(key);
      await flush();
    }
  };
  return {
    calls,
    press,
    text: () => (props().inputLines ?? props().rows).join('\n'),
    finish: async () => {
      h.finish();
      await run;
    },
  };
}

describe('tuiCommand after a write that failed', () => {
  const writes = [
    { name: 'answer', actions: ['next'], key: 'a', suffix: '/answers', read: '/v1/questions?state=open' },
    { name: 'verdict', actions: ['prev', 'prev', 'prev'], key: 'd', suffix: '/verdict', read: '/permissions?state=pending' },
  ] as const;

  describe.each(writes)('for one $name', ({ actions, key, suffix, read }) => {
    it.each([
      [500, 'outcome unknown: server-error; check the list before you try again'],
      [403, 'refused: forbidden'],
    ])('shows the text for status %i, posts once and reads the list again', async (status, text) => {
      const shell = await writeShell(status, actions);
      await shell.press([{ input: '', return: true }, { input: key }, { input: 'y' }]);
      expect(shell.text().split('\n')).toContain(text);
      const writesSent = shell.calls.filter((c) => c.method === 'POST');
      expect(writesSent).toHaveLength(1);
      expect(writesSent[0].url.endsWith(suffix)).toBe(true);
      const after = shell.calls.slice(shell.calls.indexOf(writesSent[0]) + 1);
      expect(after.map((c) => c.method)).toEqual(['GET']);
      expect(after[0].url.endsWith(read)).toBe(true);
      await shell.finish();
    });
  });
});

const WATCH_RUN_ID = 'run-01JB0000000000000000000000';

interface WatchCall {
  readonly url: string;
  readonly method: string;
}

function watchFetch(
  reply: (url: string) => { readonly status: number; readonly body: unknown },
  calls: WatchCall[],
): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), method: String(init.method) });
    const answer = reply(String(url));
    return { status: answer.status, text: async () => JSON.stringify(answer.body) } as unknown as Response;
  }) as unknown as typeof fetch;
}

function watchOk(lines: readonly string[], nextCursor: number, eof: boolean): object {
  return {
    operationId: 'op-1',
    code: 'OK',
    result: { outcome: 'ok', exitCode: 0, lines, nextCursor, eof, redactedCount: 0 },
  };
}

describe('tuiCommand watch screen', () => {
  it('tui Watch screen requires --run-id and stays strictly read-only with zero writes or onRawInput', async () => {
    const calls: WatchCall[] = [];
    const watchRuns: Array<{ runId: string; cursor?: number }> = [];
    const fetchImpl = watchFetch(() => {
      throw new Error('unexpected HTTP');
    }, calls);
    const watchRun: TuiWatchRun = async (runId, cursor) => {
      watchRuns.push({ runId, cursor });
      return { ok: true, lines: ['should not appear'], nextCursor: 1, eof: true, redactedCount: 0 };
    };
    const h = recordingRender();
    const run = tuiCommand([], captureIo(), makeRuntime(), {
      interactive: true, render: h.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', token: 'tok', fetchImpl, watchRun,
    });
    await flush();
    const props = () => h.latest() as unknown as Props & { title: string };
    expect(props().title).toBe('Runs');
    props().onAction('prev');
    await flush();
    expect(props().title).toBe('Watch');
    expect(props().rows).toEqual(['run id not set (pass --run-id <id>)']);
    expect(props().onRawInput).toBeUndefined();
    expect(props().capturing).toBeUndefined();
    expect(props().inputLines).toBeUndefined();
    props().onAction('reload');
    await flush();
    expect(props().rows).toEqual(['run id not set (pass --run-id <id>)']);
    expect(calls).toEqual([]);
    expect(watchRuns).toEqual([]);
    h.finish();
    await run;

    const apiCalls: WatchCall[] = [];
    const h2 = recordingRender();
    const run2 = tuiCommand(['--run-id', WATCH_RUN_ID], captureIo(), makeRuntime(), {
      interactive: true, render: h2.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', token: 'tok',
      fetchImpl: watchFetch(() => ({ status: 200, body: watchOk(['line one'], 1, true) }), apiCalls),
    });
    await flush();
    const props2 = () => h2.latest() as unknown as Props & { title: string };
    props2().onAction('prev');
    await flush();
    expect(props2().title).toBe('Watch');
    expect(props2().rows).toEqual(['line one', '[eof]']);
    expect(props2().onRawInput).toBeUndefined();
    expect(props2().capturing).toBeUndefined();
    expect(props2().inputLines).toBeUndefined();
    props2().onAction('reload');
    await flush();
    expect(apiCalls.map((call) => call.method)).toEqual(['GET', 'GET']);
    expect(apiCalls.map((call) => call.url)).toEqual([
      `http://api.test/v1/runs/${WATCH_RUN_ID}/watch`,
      `http://api.test/v1/runs/${WATCH_RUN_ID}/watch?cursor=1`,
    ]);
    h2.finish();
    await run2;

    // Even with only a session secret configured, Watch sends no POST to exchange it.
    const secretCalls: WatchCall[] = [];
    const h3 = recordingRender();
    const run3 = tuiCommand(['--run-id', WATCH_RUN_ID], captureIo(), makeRuntime(), {
      interactive: true, render: h3.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', sessionSecret: 'session-secret',
      fetchImpl: watchFetch(() => {
        throw new Error('unexpected HTTP');
      }, secretCalls),
    });
    await flush();
    (h3.latest() as unknown as Props).onAction('prev');
    await flush();
    expect((h3.latest() as unknown as Props).rows).toEqual(['watch unavailable: missing-token']);
    expect(secretCalls).toEqual([]);
    h3.finish();
    await run3;
  });

  it('tui Watch screen renders incremental lines on reload via API or in-process and handles cursor-expired and unavailable', async () => {
    const calls: WatchCall[] = [];
    const fetchImpl = watchFetch((url) => {
      if (url.endsWith('/watch')) {
        return { status: 200, body: watchOk(['first \u001b[31mred\u0007'], 2, false) };
      }
      if (url.includes('?cursor=2')) {
        return { status: 200, body: watchOk(['second line'], 5, true) };
      }
      if (url.includes('?cursor=5')) {
        return {
          status: 410,
          body: { operationId: 'op-1', code: 'EXPIRED', result: { outcome: 'cursor-expired', exitCode: 1, earliestCursor: 3 } },
        };
      }
      if (url.includes('?cursor=3')) {
        return { status: 503, body: { operationId: 'op-1', code: 'UNAVAILABLE', result: {} } };
      }
      throw new Error(`unexpected url ${url}`);
    }, calls);
    const h = recordingRender();
    const run = tuiCommand([`--run-id=${WATCH_RUN_ID}`], captureIo(), makeRuntime(), {
      interactive: true, render: h.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', token: 'tok', fetchImpl,
    });
    await flush();
    const props = () => h.latest() as unknown as Props & { title: string };
    props().onAction('prev');
    await flush();
    expect(props().rows).toEqual(['first  [31mred ', '[cursor 2]']);
    props().onAction('reload');
    await flush();
    expect(props().rows).toEqual(['first  [31mred ', 'second line', '[eof]']);
    props().onAction('reload');
    await flush();
    expect(props().rows.join('\n')).toContain('cursor expired');
    expect(props().rows.join('\n')).toContain('3');
    props().onAction('reload');
    await flush();
    expect(props().rows).toEqual(['first  [31mred ', 'second line', 'watch unavailable: unavailable']);
    expect(calls.map((call) => call.url)).toEqual([
      `http://api.test/v1/runs/${WATCH_RUN_ID}/watch`,
      `http://api.test/v1/runs/${WATCH_RUN_ID}/watch?cursor=2`,
      `http://api.test/v1/runs/${WATCH_RUN_ID}/watch?cursor=5`,
      `http://api.test/v1/runs/${WATCH_RUN_ID}/watch?cursor=3`,
    ]);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
    h.finish();
    await run;

    const hostileCalls: WatchCall[] = [];
    const hHostile = recordingRender();
    const runHostile = tuiCommand(['--run-id=__proto__'], captureIo(), makeRuntime(), {
      interactive: true, render: hHostile.render, nowIso: () => NOW,
      apiUrl: 'http://api.test', token: 'tok',
      fetchImpl: watchFetch(() => {
        throw new Error('unexpected HTTP');
      }, hostileCalls),
    });
    await flush();
    (hHostile.latest() as unknown as Props).onAction('prev');
    await flush();
    expect((hHostile.latest() as unknown as Props).rows).toEqual(['watch unavailable: invalid-run-id']);
    expect(hostileCalls).toEqual([]);
    hHostile.finish();
    await runHostile;

    const saved = process.env.FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    try {
      const hEmpty = recordingRender();
      const runEmpty = tuiCommand(['--run-id', WATCH_RUN_ID], captureIo(), makeRuntime(), {
        interactive: true, render: hEmpty.render, nowIso: () => NOW,
        watchRun: async () => ({ ok: true, lines: [], nextCursor: 0, eof: false, redactedCount: 0 }),
      });
      await flush();
      (hEmpty.latest() as unknown as Props).onAction('prev');
      await flush();
      expect((hEmpty.latest() as unknown as Props).rows).toEqual(['[no output yet]']);
      hEmpty.finish();
      await runEmpty;

      const seen: Array<{ runId: string; cursor?: number }> = [];
      const watchRun: TuiWatchRun = async (runId, cursor) => {
        seen.push({ runId, cursor });
        if (cursor === undefined) {
          return { ok: true, lines: ['in \u001b[32mgreen\u0007'], nextCursor: 4, eof: false, redactedCount: 0 };
        }
        if (cursor === 4) {
          return { ok: false, reason: 'cursor-expired', earliestCursor: 1 };
        }
        return { ok: false, reason: 'not-found' };
      };
      const h2 = recordingRender();
      const run2 = tuiCommand(['--run-id', WATCH_RUN_ID], captureIo(), makeRuntime(), {
        interactive: true, render: h2.render, nowIso: () => NOW, watchRun,
      });
      await flush();
      const props2 = () => h2.latest() as unknown as Props & { title: string };
      props2().onAction('prev');
      await flush();
      expect(props2().rows).toEqual(['in  [32mgreen ', '[cursor 4]']);
      props2().onAction('reload');
      await flush();
      expect(props2().rows.join('\n')).toContain('cursor expired');
      expect(seen[1]).toEqual({ runId: WATCH_RUN_ID, cursor: 4 });
      props2().onAction('reload');
      await flush();
      expect(props2().rows).toEqual(['in  [32mgreen ', 'watch unavailable: not-found']);
      expect(seen[2]).toEqual({ runId: WATCH_RUN_ID, cursor: 1 });
      h2.finish();
      await run2;

      const base = makeRuntime();
      const unwired: FleetCliRuntime = {
        ...base,
        conductor: {
          ...base.conductor,
          watchLaneRun: undefined as unknown as FleetCliRuntime['conductor']['watchLaneRun'],
        },
      };
      const h3 = recordingRender();
      const run3 = tuiCommand(['--run-id', WATCH_RUN_ID], captureIo(), unwired, {
        interactive: true, render: h3.render, nowIso: () => NOW,
      });
      await flush();
      (h3.latest() as unknown as Props).onAction('prev');
      await flush();
      expect((h3.latest() as unknown as Props).rows).toEqual(['watch unavailable: source-not-wired']);
      h3.finish();
      await run3;
    } finally {
      if (saved !== undefined) {
        process.env.FLEET_API_URL = saved;
      }
    }
  });

  it('bounds the Watch display buffer to WATCH_BUFFER_LIMITS.maxLines rows', async () => {
    const saved = process.env.FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    try {
      const lines = Array.from({ length: WATCH_BUFFER_LIMITS.maxLines + 5 }, (_, index) => `line-${index}`);
      const watchRun: TuiWatchRun = async () => ({
        ok: true, lines, nextCursor: lines.length, eof: true, redactedCount: 0,
      });
      const h = recordingRender();
      const run = tuiCommand(['--run-id', WATCH_RUN_ID], captureIo(), makeRuntime(), {
        interactive: true, render: h.render, nowIso: () => NOW, watchRun,
      });
      await flush();
      (h.latest() as unknown as Props).onAction('prev');
      await flush();
      const rows = (h.latest() as unknown as Props).rows;
      expect(rows).toHaveLength(WATCH_BUFFER_LIMITS.maxLines + 1);
      expect(rows[0]).toBe('line-5');
      expect(rows.at(-1)).toBe('[eof]');
      h.finish();
      await run;
    } finally {
      if (saved !== undefined) {
        process.env.FLEET_API_URL = saved;
      }
    }
  });
});
