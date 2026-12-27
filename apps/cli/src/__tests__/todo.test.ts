// `fleet-v2 todo`, over invented data. The command line arrives as strings, so a
// `null` value cannot reach the parser and has no test here.

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OwnerItem } from '@fleet/operator-coordination';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import { TODO_HELP, todoCommand } from '../todo.js';

const NOW = new Date('2026-05-20T12:00:00.000Z');
const DAY_MS = 86_400_000;
const WINDOW_MS = 14 * DAY_MS;

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    stdout: (text: string) => void out.push(text),
    stderr: (text: string) => void err.push(text),
    out: () => out.join(''),
    err: () => err.join(''),
  };
}

type Row = Record<string, unknown>;

function entry(id: string, over: Row = {}): Row {
  return {
    origin: 'owner-item',
    id,
    projectId: 'alpha',
    kind: 'other',
    subject: `subject of ${id}`,
    sinceIso: '2026-05-18T12:00:00.000Z',
    ageDays: 2,
    gating: false,
    gatesLanes: [],
    namesLanes: [],
    questionIds: [],
    closedBy: 'owner',
    commands: [`fleet-v2 owner-items resolve ${id} --as done`],
    ...over,
  };
}

const ENTRIES: readonly Row[] = [
  entry('gate-1', { kind: 'secret', gating: true, gatesLanes: ['plan-a:lane-1'] }),
  entry('gate-2', { projectId: 'beta', kind: 'merge', gating: true, closedBy: 'merge-observed', commands: [] }),
  entry('mine-1', { kind: 'backup' }),
  entry('mine-2', { projectId: 'beta' }),
  entry('wait-1', { kind: 'decision', closedBy: 'recorded-choice', commands: [] }),
  entry('wait-2', { origin: 'question', projectId: null, kind: 'decision', closedBy: 'answer', commands: [] }),
];

const SOURCES = [
  { source: 'owner-items', repository: null, readAtIso: NOW.toISOString(), status: 'read' },
  { source: 'questions', repository: null, readAtIso: NOW.toISOString(), status: 'read' },
  { source: 'runs', repository: null, readAtIso: null, status: 'not-read' },
];

function list(over: Row = {}): Row {
  return {
    schemaVersion: 1,
    readAtIso: NOW.toISOString(),
    sources: SOURCES,
    complete: true,
    counts: { total: 6, gating: 2, yours: 3, clearsItself: 3 },
    parksWithoutItem: null,
    entries: ENTRIES,
    ...over,
  };
}

function fakes(todo: unknown = list(), listed: (request: Row) => unknown = () => listedItems([])) {
  const read = vi.fn(async () => ({ outcome: 'read', todo }));
  const listItems = vi.fn(async (request: Row) => listed(request));
  const runtime = {
    execution: { readOwnerTodo: { readOwnerTodo: read } },
    coordination: { listOwnerItemsReadOnly: { listOwnerItems: listItems } },
  } as unknown as FleetCliRuntime;
  return { runtime, read, listItems };
}

async function run(
  argv: readonly string[],
  runtime: FleetCliRuntime,
): Promise<{ code: number; out: string; err: string }> {
  const io = captureIo();
  const code = await todoCommand(argv, io, () => runtime, { now: () => NOW });
  return { code, out: io.out(), err: io.err() };
}

type Printed = Row & { entries: Row[]; recentClosed?: Row[] | null };

function json(out: string): Printed {
  expect(out.endsWith('\n')).toBe(true);
  expect(out.trimEnd().split('\n')).toHaveLength(1);
  return JSON.parse(out) as Printed;
}

const ids = (rows: readonly Row[]): unknown[] => rows.map((row) => row['id']);

function record(itemId: string, over: Row = {}): Row {
  return {
    item: {
      itemId,
      projectId: 'alpha',
      kind: 'other',
      subject: `subject of ${itemId}`,
      createdAtIso: '2026-01-01T00:00:00.000Z',
      state: 'closed',
      resolution: null,
      withdrawal: null,
      ...over,
    },
  };
}

const listedItems = (items: unknown, truncated = false): Row => ({ outcome: 'listed', items, truncated });

const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

/** The age limit both list calls carry. */
const SINCE = ago(WINDOW_MS);

const doneAt = (atIso: string): Row => ({ resolution: { kind: 'done', via: 'cli', by: 'cli', atIso } });

function byState(closed: unknown, withdrawn: unknown): (request: Row) => unknown {
  return (request) => (request['state'] === 'closed' ? closed : withdrawn);
}

const boom = (): never => {
  throw new Error('boom');
};

describe('todo --json', () => {
  it('prints the list fields on one line and reads once at the given instant', async () => {
    const { runtime, read, listItems } = fakes();
    const result = await run(['--json'], runtime);
    expect(result.code).toBe(0);
    expect(json(result.out)).toEqual(list());
    expect(read.mock.calls).toEqual([[{ nowIso: NOW.toISOString() }]]);
    expect(listItems).not.toHaveBeenCalled();
  });

  it.each([
    [['--project', 'beta'], ['gate-2', 'mine-2'], { total: 2, gating: 1, yours: 1, clearsItself: 1 }],
    [['--project=beta'], ['gate-2', 'mine-2'], { total: 2, gating: 1, yours: 1, clearsItself: 1 }],
    [['--kind', 'decision'], ['wait-1', 'wait-2'], { total: 2, gating: 0, yours: 0, clearsItself: 2 }],
    [['--kind=secret'], ['gate-1'], { total: 1, gating: 1, yours: 1, clearsItself: 0 }],
    [['--project', 'alpha', '--kind', 'decision'], ['wait-1'], { total: 1, gating: 0, yours: 0, clearsItself: 1 }],
  ])('filters with %j and recounts the rows that are left', async (flags, expected, counts) => {
    const todo = list();
    const before = structuredClone(todo);
    const result = await run([...flags, '--json'], fakes(todo).runtime);
    expect(result.code).toBe(0);
    const printed = json(result.out);
    expect(ids(printed.entries)).toEqual(expected);
    expect(printed['counts']).toEqual(counts);
    expect(todo).toEqual(before);
  });

  it('prints null for a subject that is null or not plain text', async () => {
    const todo = list({
      entries: [entry('a', { subject: null }), entry('b', { subject: 'red\u001b[31m' }), entry('c')],
    });
    const result = await run(['--json'], fakes(todo).runtime);
    expect(json(result.out).entries.map((row) => row['subject'])).toEqual([null, null, 'subject of c']);
    expect(result.out).not.toContain('[31m');
  });
});

describe('todo text view', () => {
  it('groups rows as blocking, yours and clearing on their own', async () => {
    const result = await run([], fakes().runtime);
    expect(result.code).toBe(0);
    const headings = ['Blocking lanes (2)', 'Yours to do (2)', 'Clears on its own (2)'];
    const at = headings.map((heading) => result.out.indexOf(heading));
    expect(at[0]).toBe(0);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    const [blocking, yours, clears] = at.map((start, index) => result.out.slice(start, at[index + 1]));
    for (const [section, members] of [
      [blocking, ['gate-1', 'gate-2']],
      [yours, ['mine-1', 'mine-2']],
      [clears, ['wait-1', 'wait-2']],
    ] as const) {
      const found = ENTRIES.map((row) => row['id'] as string).filter((id) => section!.includes(`subject of ${id}`));
      expect(found).toEqual(members);
    }
    expect(result.out).not.toContain('Closed and withdrawn');
    expect(result.out).not.toContain('Incomplete');
  });

  it('shows kind, project, age, what clears a row, its lanes and its commands', async () => {
    const result = await run(['--project', 'alpha', '--kind', 'secret'], fakes().runtime);
    expect(result.out).toContain('  gate-1  secret  alpha  2d  subject of gate-1\n');
    expect(result.out).toContain('    yours to mark done; gates plan-a:lane-1\n');
    expect(result.out).toContain('    fleet-v2 owner-items resolve gate-1 --as done\n');
    expect(result.out).toContain('Yours to do (0)\n  (none)\n');
    const merge = await run(['--kind', 'merge'], fakes().runtime);
    expect(merge.out).toContain('  gate-2  merge  beta  2d  subject of gate-2\n    clears when the merge is observed\n');
  });

});

describe('todo rows and sources', () => {
  it('prints each age and screens every stored name, of open and closed rows', async () => {
    const todo = list({
      complete: false,
      entries: [
        entry('young', { ageDays: 1, subject: null }),
        entry('a', { projectId: 'pro\u001b', ageDays: 9, gating: true, gatesLanes: ['lane\u001b'] }),
        entry('b\u001b', { subject: 'red\u001b[31m', commands: ['x\u001b'] }),
      ],
      sources: [{ source: 'src\u001b', status: 'not-read', reason: 'unavailable' }],
    });
    const rows = listedItems([record('id\u001b', { projectId: 'pro\u001b', ...doneAt(ago(DAY_MS)) })]);
    const result = await run(['--all'], fakes(todo, byState(rows, listedItems([]))).runtime);
    expect(result.out.startsWith('Incomplete: not read: (unprintable)\n')).toBe(true);
    expect(result.out).toContain('  young  other  alpha  1d  ');
    expect(result.out).toContain('  a  other  (unprintable)  9d  ');
    expect(result.out).toContain('gates (unprintable)\n');
    expect(result.out.match(/\(no subject\)/g)).toHaveLength(3);
    expect(result.out).toContain('  (unprintable)  other  alpha  2d  (no subject)\n');
    expect(result.out).toContain('    (unprintable)\n');
    expect(result.out).toContain(`  (unprintable)  other  (unprintable)  closed ${ago(DAY_MS)}  `);
    expect(result.out).not.toContain('\u001b');
  });

  it.each([
    ['owner-items', ['(not read)', '(not read)', '(not read)']],
    ['questions', ['(not read)', '(none)', '(not read)']],
    ['runs', ['(none)', '(none)', '(none)']],
  ])('marks the empty groups that need the unread source %s', async (failed, marks) => {
    const sources = [{ source: failed, status: 'not-read', reason: 'unavailable' }];
    const result = await run([], fakes(list({ complete: false, entries: [], sources })).runtime);
    expect(result.out.split('\n').filter((line) => line.startsWith('  ('))).toEqual(marks.map((mark) => `  ${mark}`));
  });

  const questions = [
    entry('q-1', { origin: 'question', projectId: null, kind: 'decision', closedBy: 'answer' }),
    entry('q-2', { origin: 'question', projectId: null, kind: 'decision', closedBy: 'answer' }),
    entry('mine'),
    entry('unplaced', { projectId: null }),
  ];

  it.each<[readonly string[], readonly Row[], number, string | null]>([
    [['--project', 'alpha'], questions, 2, '2 open questions are not shown: a question has no project\n'],
    [['--project', 'alpha'], questions.slice(1), 1, '1 open question is not shown: a question has no project\n'],
    [['--project', 'alpha', '--kind', 'other'], questions, 0, null],
  ])('names the questions hidden by %j', async (flags, entries, hidden, line) => {
    const todo = list({ entries });
    expect(json((await run([...flags, '--json'], fakes(todo).runtime)).out)['questionsHiddenByProject']).toBe(hidden);
    const text = (await run(flags, fakes(todo).runtime)).out;
    if (line === null) expect(text).not.toContain('not shown');
    else expect(text).toContain(line);
    expect(json((await run(['--json'], fakes(todo).runtime)).out)).not.toHaveProperty('questionsHiddenByProject');
  });
});

describe('todo --all', () => {
  const closed = listedItems([
    record('edge', doneAt(ago(WINDOW_MS))),
    record('too-old', doneAt(ago(WINDOW_MS + 1))),
    record('future', doneAt(ago(-1))),
    record('merged', { kind: 'merge', resolution: { kind: 'merged', observedAtIso: ago(DAY_MS) } }),
    record('answered', {
      kind: 'decision',
      resolution: { kind: 'answered', questionId: 'q-1', answeredAtIso: ago(2 * DAY_MS) },
    }),
    record('created-only', { createdAtIso: ago(3 * DAY_MS) }),
    record('hidden', { subject: 'red\u001b[31m', ...doneAt(ago(DAY_MS)) }),
    record('long', { subject: 'a'.repeat(121), ...doneAt(ago(DAY_MS)) }),
    record('untimed-old', { createdAtIso: ago(WINDOW_MS + 1) }),
  ]);
  const withdrawn = listedItems([
    record('gone', {
      state: 'withdrawn',
      withdrawal: { reason: 'duplicate', by: 'cli', atIso: ago(4 * DAY_MS) },
    }),
  ]);

  it('keeps items up to exactly 14 days old, each timed by its own record, and lists them last', async () => {
    const { runtime, listItems } = fakes(list(), byState(closed, withdrawn));
    const result = await run(['--all', '--json'], runtime);
    expect(result.code).toBe(0);
    const printed = json(result.out);
    expect(printed['complete']).toBe(true);
    expect(printed['recentClosedLeftOut']).toBe(2);
    expect(printed['counts']).toEqual(list()['counts']);
    expect(ids(printed.entries)).toEqual(ids(ENTRIES));
    expect(printed.recentClosed!.map((row) => [row['id'], row['kind'], row['atIso']])).toEqual([
      ['edge', 'other', ago(WINDOW_MS)],
      ['merged', 'merge', ago(DAY_MS)],
      ['answered', 'decision', ago(2 * DAY_MS)],
      ['created-only', 'other', ago(3 * DAY_MS)],
      ['hidden', 'other', ago(DAY_MS)],
      ['long', 'other', ago(DAY_MS)],
      ['gone', 'other', ago(4 * DAY_MS)],
    ]);
    const subjects = new Map(printed.recentClosed!.map((row) => [row['id'], row['subject']]));
    expect([subjects.get('hidden'), subjects.get('long'), subjects.get('edge')]).toEqual([
      null,
      null,
      'subject of edge',
    ]);
    expect(listItems.mock.calls).toEqual([
      [{ state: 'closed', leftSinceIso: SINCE }],
      [{ state: 'withdrawn', leftSinceIso: SINCE }],
    ]);
    const text = (await run(['--all'], runtime)).out;
    const start = text.indexOf('Closed and withdrawn (last 14 days) (7)');
    expect(start).toBeGreaterThan(text.indexOf('Clears on its own'));
    expect(text.slice(start)).toContain(`  gone  other  alpha  withdrawn ${ago(4 * DAY_MS)}  subject of gone\n`);
    expect(text.slice(start)).toContain(`  hidden  other  alpha  closed ${ago(DAY_MS)}  (no subject)\n`);
    expect(text.endsWith('2 closed or withdrawn items are not shown: the closing time is missing or in the future\n')).toBe(true);
  });

  it.each<[string, Row, number]>([
    ['a future time', doneAt(ago(-1)), 1],
    ['no closing time, created before the window', { createdAtIso: ago(WINDOW_MS + 1) }, 1],
    ['a closing time before the window', doneAt(ago(WINDOW_MS + 1)), 0],
  ])('counts a closed row with %s only when its age cannot be told', async (_name, over, leftOut) => {
    const rows = byState(listedItems([record('x', over)]), listedItems([]));
    const asJson = json((await run(['--all', '--json'], fakes(list(), rows).runtime)).out);
    expect([asJson.recentClosed, asJson['recentClosedLeftOut'], asJson['complete']]).toEqual([[], leftOut, true]);
    const text = (await run(['--all'], fakes(list(), rows).runtime)).out;
    expect(text.includes('1 closed or withdrawn item is not shown: ')).toBe(leftOut === 1);
  });

  it('passes both filters into both list calls and says (none) when they find nothing', async () => {
    const { runtime, listItems } = fakes();
    const result = await run(['--all', '--project', 'beta', '--kind', 'backup'], runtime);
    expect(result.out.endsWith('Closed and withdrawn (last 14 days) (0)\n  (none)\n')).toBe(true);
    expect(listItems.mock.calls).toEqual([
      [{ state: 'closed', leftSinceIso: SINCE, projectId: 'beta', kind: 'backup' }],
      [{ state: 'withdrawn', leftSinceIso: SINCE, projectId: 'beta', kind: 'backup' }],
    ]);
  });

  it.each<[string, () => unknown]>([
    ['refused', () => ({ ...listedItems([]), outcome: 'refused' })],
    ['unknown', () => ({ ...listedItems([]), outcome: 'unknown' })],
    ['truncated', () => listedItems([], true)],
    ['not an array', () => listedItems({ length: 0 })],
    ['a record with no item', () => listedItems([{}])],
    ['an unreadable time', () => listedItems([record('x', doneAt('yesterday'))])],
    ['a numeric time', () => listedItems([record('x', { createdAtIso: 1 })])],
    ['a numeric item id', () => listedItems([record('x', { itemId: 7 })])],
    ['a numeric project', () => listedItems([record('x', { projectId: 7 })])],
    ['an unknown kind', () => listedItems([record('x', { kind: 'chore' })])],
    ['thrown', boom],
    ['rejected', () => Promise.reject(new Error('boom'))],
  ])('prints the open list when a closed or withdrawn read fails: %s', async (_name, failing) => {
    for (const failed of ['closed', 'withdrawn']) {
      const listed = (request: Row): unknown => (request['state'] === failed ? failing() : listedItems([]));
      const asJson = await run(['--all', '--json'], fakes(list(), listed).runtime);
      expect(asJson.code).toBe(1);
      const printed = json(asJson.out);
      expect(printed['complete']).toBe(false);
      expect(printed.recentClosed).toBeNull();
      expect(ids(printed.entries)).toEqual(ids(ENTRIES));
      expect(asJson.err).toBe('todo: the closed and withdrawn items could not be read\n');

      const asText = await run(['--all'], fakes(list(), listed).runtime);
      expect(asText.code).toBe(1);
      expect(asText.out.startsWith('Incomplete: not read: closed and withdrawn items\n')).toBe(true);
      expect(asText.out).toContain('subject of gate-1');
      expect(asText.out).toContain('Closed and withdrawn (last 14 days)\n  (not read)\n');
    }
  });
});

describe('todo exit codes', () => {
  it('marks an incomplete read and exits 1', async () => {
    const todo = list({
      complete: false,
      sources: [
        { source: 'owner-items', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
        ...SOURCES.slice(1),
      ],
    });
    const asText = await run([], fakes(todo).runtime);
    expect(asText.code).toBe(1);
    expect(asText.out.startsWith('Incomplete: not read: owner-items\n')).toBe(true);
    expect(asText.out).toContain('subject of gate-1');
    const asJson = await run(['--json'], fakes(todo).runtime);
    expect(asJson.code).toBe(1);
    expect(json(asJson.out)['complete']).toBe(false);
  });

  const answered = (todo: unknown) => () => Promise.resolve({ outcome: 'read', todo });
  const badRow = (over: Row) => answered(list({ entries: [entry('a', over)] }));

  it.each<[string, () => unknown]>([
    ['refused', () => Promise.resolve({ outcome: 'refused', reason: 'invalid-request', todo: list() })],
    ['thrown', boom],
    ['rejected', () => Promise.reject(new Error('boom'))],
    ['no result', () => Promise.resolve(undefined)],
    ['no use case', undefined as unknown as () => unknown],
    ['no list', answered(undefined)],
    ['entries not an array', answered(list({ entries: { length: 0 } }))],
    ['sources not an array', answered(list({ sources: 'none' }))],
    ['complete not a boolean', answered(list({ complete: 'yes' }))],
    ['a null source', answered(list({ sources: [null] }))],
    ['a null entry', answered(list({ entries: [null] }))],
    ['an entry with an unknown origin', badRow({ origin: 'mail' })],
    ['an entry with a numeric id', badRow({ id: 7 })],
    ['an entry with a numeric project', badRow({ projectId: 7 })],
    ['an entry with an unknown kind', badRow({ kind: 'chore' })],
    ['an entry with an unknown closer', badRow({ closedBy: 'magic' })],
    ['an entry without a gating flag', badRow({ gating: undefined })],
    ['an entry without an age', badRow({ ageDays: undefined })],
    ['an entry without commands', badRow({ commands: undefined })],
    ['an entry without lanes', badRow({ gatesLanes: undefined })],
  ])('exits 1 when the open list cannot be read: %s', async (_name, readOwnerTodo) => {
    const runtime = { execution: { readOwnerTodo: { readOwnerTodo } } } as unknown as FleetCliRuntime;
    for (const flags of [[], ['--json'], ['--all']]) {
      expect(await run(flags, runtime)).toEqual({
        code: 1,
        out: '',
        err: 'todo: the to-do list could not be read\n',
      });
    }
  });

  it('exits 1 when the open list cannot be read: the runtime has no readOwnerTodo', async () => {
    const runtime = { execution: {} } as unknown as FleetCliRuntime;
    expect(await run([], runtime)).toEqual({ code: 1, out: '', err: 'todo: the to-do list could not be read\n' });
  });
});

describe('todo usage', () => {
  const MARKER = 'zz-marker-zz';

  it.each(
    [
      [`--${MARKER}`],
      ['--kind', MARKER],
      [MARKER],
      ['--project', `${MARKER}${'a'.repeat(129 - MARKER.length)}`],
      ['--project'],
      ['--project='],
      ['--project', ''],
      ['--project', `--${MARKER}`],
      [`--project=--${MARKER}`],
      ['--project', '__proto__'],
      ['--project', 'constructor'],
      ['--project=prototype'],
      ['--kind'],
      ['--kind='],
      ['--kind', '--all'],
      ['--all', '--all'],
      ['--json', '--json'],
      ['--help', '--help'],
      ['--project', 'a', `--project=${MARKER}`],
      ['--kind', 'other', '--kind', 'other'],
      [`--all=${MARKER}`],
      ['--help', `--${MARKER}`],
    ].map((argv) => ({ argv })),
  )('refuses bad usage without echoing the argument: $argv', async ({ argv }) => {
    const { runtime, read, listItems } = fakes();
    const result = await run(argv, runtime);
    expect(result).toEqual({ code: 2, out: '', err: `todo: usage error\n${TODO_HELP}\n` });
    expect(result.err).not.toContain(MARKER);
    expect(read).not.toHaveBeenCalled();
    expect(listItems).not.toHaveBeenCalled();
  });

  it('accepts a project id of exactly 128 characters', async () => {
    const { runtime, read } = fakes();
    const result = await run(['--project', 'a'.repeat(128)], runtime);
    expect(result.code).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['--help', '-h'])('prints the help for %s and reads nothing', async (flag) => {
    const { runtime, read } = fakes();
    expect(await run([flag], runtime)).toEqual({ code: 0, out: `${TODO_HELP}\n`, err: '' });
    expect(read).not.toHaveBeenCalled();
  });
});

function snapshot(dir: string): string[] {
  return ['.', ...(readdirSync(dir, { recursive: true }) as string[]).sort()].map((name) => {
    const path = join(dir, name);
    const { mode, mtimeMs, ino } = statSync(path);
    const content = statSync(path).isFile() ? readFileSync(path, 'utf8') : '';
    return `${name}:${mode}:${mtimeMs}:${ino}:${content}`;
  });
}

const tempStateDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'fleet-v2-todo-')));

function runCliWith(argv: readonly string[], io: CliIo, runtime: unknown, skipped: number, last: unknown): Promise<number> {
  const gap = Array.from({ length: skipped }, () => undefined);
  return (runCli as (...args: unknown[]) => Promise<number>)(argv, io, runtime, ...gap, last);
}

describe('todo through the composed runtime', () => {
  it('shows a recorded open item and question, then the item as closed, and writes nothing', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const recorded = await runtime.coordination.recordOwnerItem.recordOwnerItem(
      { projectId: 'alpha', kind: 'other', subject: 'back up the example database', refs: [], blocks: [] },
      'cli',
    );
    expect(recorded.outcome).toBe('recorded');
    const itemId = recorded.outcome === 'recorded' ? recorded.item.itemId : '';
    const asked = await runtime.coordination.askOwnerQuestion.askOwnerQuestion({
      questionId: 'q-1',
      askedBy: 'orchestrator',
      title: 'which example branch should ship?',
      body: 'Choose one.',
      options: [
        { id: 'keep', label: 'Keep it', consequence: 'Nothing changes' },
        { id: 'drop', label: 'Drop it', consequence: 'The branch is removed' },
      ],
      recommendation: { optionId: 'keep', because: 'It is the safe option' },
      doorKind: 'two-way',
    });
    expect(asked.outcome).toBe('asked');
    const before = snapshot(stateDir);

    const open = captureIo();
    expect(await runCli(['todo', '--state-dir', stateDir], open, runtime)).toBe(0);
    expect(open.out()).toContain('Yours to do (1)\n');
    expect(open.out()).toContain('back up the example database');
    expect(open.out()).toContain(`fleet-v2 owner-items resolve ${itemId} --as done`);
    expect(open.out()).toContain('which example branch should ship?');
    const narrowed = captureIo();
    expect(await runCli(['todo', '--project', 'alpha', '--state-dir', stateDir], narrowed, runtime)).toBe(0);
    expect(narrowed.out()).toContain('1 open question is not shown');
    expect(snapshot(stateDir)).toEqual(before);

    await runtime.coordination.resolveOwnerItem.resolveOwnerItem({ action: 'done', itemId, via: 'cli' }, 'cli');
    const resolved = snapshot(stateDir);
    const all = captureIo();
    expect(await runCli(['todo', '--all', '--json'], all, runtime)).toBe(0);
    const printed = json(all.out());
    expect(snapshot(stateDir)).toEqual(resolved);
    expect(ids(printed.entries)).toEqual(['q-1']);
    expect(printed.recentClosed!.map((row) => [row['id'], row['state']])).toEqual([[itemId, 'closed']]);
  });

  it('still shows an item closed today when more than 200 were closed long before', async () => {
    const closedRecord = (itemId: string, createdMs: number, closedMs: number): unknown => {
      const open = OwnerItem.open(
        { itemId, projectId: 'alpha', kind: 'other', subject: itemId, refs: [], blocks: [], createdBy: 'cli' },
        ago(createdMs),
      );
      if (!open.success) throw open.error;
      const done = open.value.markDone({ via: 'cli', by: 'cli', atIso: ago(closedMs) });
      if (!done.success) throw done.error;
      return { revision: 1, item: done.value.toRecord() };
    };
    const old = Array.from({ length: 201 }, (_, i) => closedRecord(`old-${i}`, 30 * DAY_MS, 20 * DAY_MS));
    const stateDir = tempStateDir();
    writeFileSync(join(stateDir, 'owner-items.json'), JSON.stringify([...old, closedRecord('today', DAY_MS, 1000)]));

    const result = await run(['--all', '--json'], createFleetCliRuntime({ stateDir }));

    expect([result.code, result.err]).toEqual([0, '']);
    expect(ids(json(result.out).recentClosed!)).toEqual(['today']);
  });

  it('is listed in the command help, and runCli passes its clock option to the command', async () => {
    const { runtime, read } = fakes();
    const io = captureIo();
    expect(await runCli(['--help'], io, runtime)).toBe(0);
    expect(io.out()).toContain('  todo [--project <id>] [--kind <kind>] [--all] [--json] [--digest [--since <iso>]]\n');
    const code = await runCliWith(['todo'], captureIo(), runtime, 20, { now: () => NOW });
    expect(code).toBe(0);
    expect(read.mock.calls).toEqual([[{ nowIso: NOW.toISOString() }]]);
  });
});

describe('todo from the command line', () => {
  beforeEach(() => {
    vi.stubEnv('FLEET_STATE_DIR', undefined);
    vi.stubEnv('FLEET_INSTALLATION_FILE', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function cli(argv: readonly string[]): Promise<{ code: number; out: string; err: string }> {
    const io = captureIo();
    const code = await runCli(argv, io);
    return { code, out: io.out(), err: io.err() };
  }

  it('prints commands that all run and exit 0', async () => {
    const stateDir = tempStateDir();
    const state = ['--state-dir', stateDir];
    let ran = 0;
    for (const kind of ['secret', 'backup', 'other']) {
      for (const position of [0, 1]) {
        const item = ['--project-id', 'alpha', '--kind', kind, '--subject', `${kind} ${position}`];
        const added = await cli(['owner-items', 'add', ...item, ...state]);
        const { itemId } = JSON.parse(added.out) as { itemId: string };
        const listed = json((await cli(['todo', '--json', ...state])).out);
        const row = listed.entries.find((candidate) => candidate['id'] === itemId)!;
        const commands = row['commands'] as string[];
        expect(commands).toHaveLength(2);
        const [program, ...argv] = commands[position]!.split(' ');
        expect(program).toBe('fleet-v2');
        const io = captureIo();
        const code = await runCliWith([...argv, ...state], io, undefined, 14, { confirm: async () => true });
        expect([commands[position], code, io.err()]).toEqual([commands[position], 0, '']);
        expect((JSON.parse(io.out()) as Row)['outcome']).toBe('resolved');
        ran += 1;
      }
    }
    expect(ran).toBe(6);
  });

  it('refuses a state directory that does not exist or is a file, and creates or changes nothing', async () => {
    const dir = tempStateDir();
    const missing = join(dir, 'absent');
    const file = join(dir, 'plain-file');
    writeFileSync(file, 'kept');
    for (const path of [missing, file]) {
      for (const argv of [['todo'], ['todo', '--all', '--json']]) {
        expect(await cli([...argv, '--state-dir', path])).toEqual({
          code: 2,
          out: '',
          err: '--state-dir must name an existing directory\n',
        });
      }
    }
    expect(existsSync(missing)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('kept');
  });

  it('answers help and usage errors without an installation or a state directory', async () => {
    const dir = tempStateDir();
    const installation = join(dir, 'fleet.json');
    writeFileSync(installation, 'not json', { mode: 0o600 });
    vi.stubEnv('FLEET_INSTALLATION_FILE', installation);
    const missing = join(dir, 'absent');
    const help = await cli(['todo', '--help', '--state-dir', missing]);
    expect(help).toEqual({ code: 0, out: `${TODO_HELP}\n`, err: '' });
    const usage = await cli(['todo', '--bogus', '--state-dir', missing]);
    expect(usage).toEqual({ code: 2, out: '', err: `todo: usage error\n${TODO_HELP}\n` });
    expect(existsSync(missing)).toBe(false);
    const read = await cli(['todo', '--state-dir', dir]);
    expect([read.code, read.out]).toEqual([2, '']);
    expect(read.err).toContain('installation invalid');
  });

  it('says that the list is in memory when there is no state directory', async () => {
    const result = await cli(['todo']);
    expect(result.code).toBe(0);
    expect(result.err).toBe('todo: no state directory is set: the list is held in memory and is therefore empty\n');
    expect(result.out.startsWith('Blocking lanes (0)\n  (none)\n')).toBe(true);
  });

  it.each([
    ['owner-items.json', 'owner-items'],
    ['owner-questions.json', 'questions'],
  ])('reports a damaged %s as not read, exits 1 and writes nothing', async (file, source) => {
    const stateDir = tempStateDir();
    writeFileSync(join(stateDir, file), '{ not json', { mode: 0o640 });
    const before = snapshot(stateDir);
    for (const flags of [[], ['--all']]) {
      const result = await cli(['todo', ...flags, '--state-dir', stateDir]);
      expect(result.code).toBe(1);
      expect(result.out.startsWith(`Incomplete: not read: ${source}`)).toBe(true);
      expect(result.out).toContain('(not read)');
      const closedFailed = flags.length > 0 && source === 'owner-items';
      expect(result.err).toBe(closedFailed ? 'todo: the closed and withdrawn items could not be read\n' : '');
      expect(json((await cli(['todo', ...flags, '--json', '--state-dir', stateDir])).out)['complete']).toBe(false);
    }
    expect(snapshot(stateDir)).toEqual(before);
  });

  it.each(['healthy', 'empty'])('writes nothing to a %s state directory', async (kind) => {
    const stateDir = tempStateDir();
    if (kind === 'healthy') {
      const item = ['--project-id', 'alpha', '--kind', 'other', '--subject', 'owed'];
      expect((await cli(['owner-items', 'add', ...item, '--state-dir', stateDir])).code).toBe(0);
    }
    const before = snapshot(stateDir);
    for (const flags of [[], ['--all'], ['--json']]) {
      expect((await cli(['todo', ...flags, '--state-dir', stateDir])).code).toBe(0);
    }
    expect(snapshot(stateDir)).toEqual(before);
  });

  it('reads the items recorded in a runtime that has no state directory', async () => {
    const runtime = createFleetCliRuntime({});
    await runtime.coordination.recordOwnerItem.recordOwnerItem(
      { projectId: 'alpha', kind: 'other', subject: 'held in memory', refs: [], blocks: [] },
      'cli',
    );
    const io = captureIo();
    expect(await todoCommand([], io, () => runtime)).toBe(0);
    expect(io.out()).toContain('held in memory');
  });
});
