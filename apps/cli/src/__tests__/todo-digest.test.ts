// `fleet-v2 todo --digest`, over invented data. The command line arrives as
// strings, so a `null` value or a wrong typed value cannot reach the parser
// and has no test here.

import { describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import { TODO_HELP, todoCommand } from '../todo.js';
import { formatTodoDigest, resolveDigestSinceIso } from '../todo-digest.js';

const NOW = new Date('2026-05-20T12:00:00.000Z');
const DEFAULT_SINCE = '2026-05-19T12:00:00.000Z';
/** A parsable ISO timestamp of 81 characters: only the 64-character bound refuses it. */
const LONG_ISO = `${'2026-05-20T12:00:00.'}${'0'.repeat(60)}Z`;
/** A parsable ISO timestamp of exactly 64 characters, inside the bound. */
const MAX_LENGTH_ISO = `${'2026-05-20T12:00:00.'}${'0'.repeat(43)}Z`;

type Row = Record<string, unknown>;

function entry(id: string, over: Row = {}): Row {
  return {
    origin: 'owner-item',
    id,
    projectId: 'alpha',
    kind: 'other',
    subject: `subject of ${id}`,
    sinceIso: '2026-05-10T00:00:00.000Z',
    ageDays: 10,
    gating: false,
    gatesLanes: [],
    namesLanes: [],
    questionIds: [],
    closedBy: 'owner',
    commands: [],
    ...over,
  };
}

const SOURCES = [
  { source: 'owner-items', repository: null, readAtIso: NOW.toISOString(), status: 'read' },
  { source: 'questions', repository: null, readAtIso: NOW.toISOString(), status: 'read' },
  { source: 'runs', repository: null, readAtIso: NOW.toISOString(), status: 'read' },
] as const;

const ROWS: readonly Row[] = [
  entry('gate-old', {
    kind: 'secret',
    subject: 'rotate the example deploy token',
    sinceIso: '2026-04-20T00:00:00.000Z',
    ageDays: 30,
    gating: true,
    gatesLanes: ['plan-a:lane-1'],
  }),
  entry('gate-new', {
    kind: 'merge',
    projectId: null,
    subject: 'merge the example branch',
    sinceIso: '2026-05-20T01:00:00.000Z',
    ageDays: 0,
    gating: true,
    closedBy: 'merge-observed',
  }),
  entry('o-oldest', {
    kind: 'backup',
    subject: 'back up the example database',
    sinceIso: '2026-05-01T00:00:00.000Z',
    ageDays: 19,
  }),
  entry('o-tie-b', { projectId: 'beta', sinceIso: '2026-05-02T00:00:00.000Z', ageDays: 18 }),
  entry('o-tie-a', { sinceIso: '2026-05-02T00:00:00.000Z', ageDays: 18 }),
  entry('o-3', { sinceIso: '2026-05-03T00:00:00.000Z', ageDays: 17 }),
  entry('o-4', { projectId: 'beta', sinceIso: '2026-05-04T00:00:00.000Z', ageDays: 16 }),
  entry('o-5', { sinceIso: '2026-05-05T00:00:00.000Z', ageDays: 15 }),
  entry('o-new', { sinceIso: '2026-05-19T12:00:00.000Z', ageDays: 1 }),
  entry('o-newer', { projectId: 'beta', sinceIso: '2026-05-20T00:00:00.000Z', ageDays: 0 }),
  entry('wait-old', {
    origin: 'question',
    projectId: null,
    kind: 'decision',
    subject: 'which example branch should ship?',
    sinceIso: '2026-05-10T00:00:00.000Z',
    ageDays: 10,
    closedBy: 'recorded-choice',
  }),
  entry('wait-null', {
    origin: 'question',
    projectId: null,
    kind: 'decision',
    subject: null,
    sinceIso: '2026-05-18T00:00:00.000Z',
    ageDays: 2,
    closedBy: 'answer',
  }),
  entry('wait-new', {
    origin: 'question',
    projectId: null,
    kind: 'decision',
    sinceIso: '2026-05-19T18:00:00.000Z',
    ageDays: 1,
    closedBy: 'answer',
  }),
  entry('wait-bad', {
    origin: 'question',
    projectId: null,
    kind: 'decision',
    sinceIso: 'yesterday',
    ageDays: 0,
    closedBy: 'answer',
  }),
];

function list(over: Row = {}): Row {
  return {
    schemaVersion: 1,
    readAtIso: NOW.toISOString(),
    sources: SOURCES,
    complete: true,
    counts: { total: 14, gating: 2, yours: 9, clearsItself: 5 },
    parksWithoutItem: 2,
    entries: ROWS,
    ...over,
  };
}

function fakes(todo: unknown = list()) {
  const read = vi.fn(async () => ({ outcome: 'read', todo }));
  const runtime = {
    execution: { readOwnerTodo: { readOwnerTodo: read } },
  } as unknown as FleetCliRuntime;
  return { runtime, read };
}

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

async function run(
  argv: readonly string[],
  runtime: FleetCliRuntime,
  now: Date = NOW,
): Promise<{ code: number; out: string; err: string }> {
  const io = captureIo();
  const code = await todoCommand(argv, io, () => runtime, { now: () => now });
  return { code, out: io.out(), err: io.err() };
}

const GOLDEN = [
  'To-do list at 2026-05-20T12:00:00.000Z: total 14, gating 2, yours 9, clears on its own 5',
  'Parks without an owner item: 2',
  'Gating (2)',
  '  gate-old  secret  alpha  30d  rotate the example deploy token  yours to mark done; gates plan-a:lane-1',
  '  gate-new  merge  -  0d  merge the example branch  clears when the merge is observed',
  'Yours to do (showing 5 of 8)',
  '  o-oldest  backup  alpha  19d  back up the example database  yours to mark done',
  '  o-tie-a  other  alpha  18d  subject of o-tie-a  yours to mark done',
  '  o-tie-b  other  beta  18d  subject of o-tie-b  yours to mark done',
  '  o-3  other  alpha  17d  subject of o-3  yours to mark done',
  '  o-4  other  beta  16d  subject of o-4  yours to mark done',
  'Clears on its own (4)',
  '  wait-old  decision  -  10d  which example branch should ship?  clears when the choice is recorded',
  '  wait-null  decision  -  2d  (no subject)  clears when the question is answered',
  '  wait-new  decision  -  1d  subject of wait-new  clears when the question is answered',
  '  wait-bad  decision  -  0d  subject of wait-bad  clears when the question is answered',
  'New since 2026-05-19T12:00:00.000Z',
  '  o-new  other  alpha  1d  subject of o-new  yours to mark done',
  '  wait-new  decision  -  1d  subject of wait-new  clears when the question is answered',
  '  o-newer  other  beta  0d  subject of o-newer  yours to mark done',
  '  gate-new  merge  -  0d  merge the example branch  clears when the merge is observed',
].join('\n');

describe('todo digest formatting', () => {
  it('names the digest flags in the todo help text', () => {
    expect(TODO_HELP).toContain('[--digest [--since <iso>]]');
    expect(TODO_HELP).toContain('  --digest        print a short plain-text morning summary instead of the table;');
    expect(TODO_HELP).toContain('  --since <iso>   with --digest, the cutoff for \'New since\'');
  });

  it('parses the --since cutoff, defaulting to 24 hours before now', () => {
    const now = new Date('2026-05-20T12:00:00.000Z');
    expect(resolveDigestSinceIso(undefined, now)).toBe('2026-05-19T12:00:00.000Z');
    expect(resolveDigestSinceIso('2026-01-02T03:04:05+02:00', now)).toBe('2026-01-02T03:04:05+02:00');
    expect(resolveDigestSinceIso('2026-01-02T03:04Z', now)).toBe('2026-01-02T03:04Z');
    expect(MAX_LENGTH_ISO).toHaveLength(64);
    expect(resolveDigestSinceIso(MAX_LENGTH_ISO, now)).toBe(MAX_LENGTH_ISO);
  });

  it('refuses every invalid --since value with null', () => {
    for (const flag of [
      '',
      'not-a-time',
      '2026-05-20T12:00:00',
      '2026-13-40T99:99:99Z',
      '__proto__',
      'constructor',
      'prototype',
      LONG_ISO,
      'a'.repeat(65),
      '--all',
    ]) {
      expect(resolveDigestSinceIso(flag, NOW), flag).toBeNull();
    }
  });

  it('prints the golden digest with default --since at a fixed clock', async () => {
    const { runtime, read } = fakes();
    const result = await run(['--digest'], runtime);
    expect(result).toEqual({ code: 0, out: `${GOLDEN}\n`, err: '' });
    expect(read.mock.calls).toEqual([[{ nowIso: NOW.toISOString() }]]);
  });

  it('prints (none) for each empty section and omits parks without an owner item when zero or null', () => {
    for (const parksWithoutItem of [0, null]) {
      const text = formatTodoDigest(
        {
          schemaVersion: 1,
          readAtIso: NOW.toISOString(),
          sources: SOURCES,
          complete: true,
          counts: { total: 0, gating: 0, yours: 0, clearsItself: 0 },
          parksWithoutItem,
          entries: [],
        },
        DEFAULT_SINCE,
      );
      expect(text).not.toContain('Parks without an owner item');
      expect(text).toContain('Gating (0)\n  (none)\n');
      expect(text).toContain('Yours to do (0)\n  (none)\n');
      expect(text).toContain('Clears on its own (0)\n  (none)\n');
      expect(text.endsWith(`New since ${DEFAULT_SINCE}\n  (none)`)).toBe(true);
    }
  });

  it('prints the digest through runCli with --since=<iso>, filters, and reads once', async () => {
    const { runtime, read } = fakes();
    const io = captureIo();
    const code = await (runCli as (...args: unknown[]) => Promise<number>)(
      ['todo', '--digest', '--since=2026-05-19T12:00:00.000Z', '--project', 'beta'],
      io,
      runtime,
    );
    expect(code).toBe(0);
    expect(io.err()).toBe('');
    const text = io.out();
    expect(text).toContain('To-do list at 2026-05-20T12:00:00.000Z: total 3, gating 0, yours 3, clears on its own 0\n');
    expect(text).toContain('New since 2026-05-19T12:00:00.000Z\n');
    expect(text).toContain('  o-newer  other  beta  0d  subject of o-newer  yours to mark done\n');
    expect(text).not.toContain('o-oldest');
    expect(text).not.toContain('gate-old');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({ nowIso: expect.any(String) });
  });

  it('honours --kind on the digest as the table does and reads once', async () => {
    const { runtime, read } = fakes();
    const result = await run(['--digest', '--kind', 'decision'], runtime);
    expect(result.code).toBe(0);
    expect(result.out).toContain('total 4, gating 0, yours 0, clears on its own 4\n');
    expect(result.out).toContain('  wait-old  decision  -  ');
    expect(result.out).not.toContain('gate-old');
    expect(result.out).not.toContain('o-oldest');
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('todo digest refusals', () => {
  it('refuses --since without --digest', async () => {
    const { runtime, read } = fakes();
    for (const argv of [
      ['--since', '2026-05-19T12:00:00Z'],
      ['--since=2026-05-19T12:00:00Z'],
    ]) {
      expect(await run(argv, runtime)).toEqual({
        code: 2,
        out: '',
        err: `todo: usage error\n${TODO_HELP}\n`,
      });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['--json'],
    ['--all'],
  ])('refuses --digest with %s', async (conflict) => {
    const { runtime, read } = fakes();
    const result = await run(['--digest', conflict], runtime);
    expect(result).toEqual({ code: 2, out: '', err: `todo: usage error\n${TODO_HELP}\n` });
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a --since value over 64 characters before reading', async () => {
    const { runtime, read } = fakes();
    expect(LONG_ISO).toHaveLength(81);
    expect(Number.isNaN(Date.parse(LONG_ISO))).toBe(false);
    for (const argv of [
      ['--digest', '--since', LONG_ISO],
      ['--digest', `--since=${LONG_ISO}`],
    ]) {
      const result = await run(argv, runtime);
      expect(result).toEqual({ code: 2, out: '', err: `todo: usage error\n${TODO_HELP}\n` });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['text that does not parse', ['--digest', '--since', 'not-a-time']],
    ['a timestamp with no zone', ['--digest', '--since', '2026-05-20T12:00:00']],
    ['an empty value', ['--digest', '--since', '']],
    ['an empty equals value', ['--digest', '--since=']],
    ['a missing value', ['--digest', '--since']],
    ['another flag as the value', ['--digest', '--since', '--all']],
    ['a short flag as the value', ['--digest', '--since', '-h']],
    ['an impossible instant', ['--digest', '--since', '2026-13-40T99:99:99Z']],
  ])('refuses --since %s', async (_name, argv) => {
    const { runtime, read } = fakes();
    const result = await run(argv, runtime);
    expect(result).toEqual({ code: 2, out: '', err: `todo: usage error\n${TODO_HELP}\n` });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown flag', ['--digest', '--bogus']],
    ['a repeated --digest', ['--digest', '--digest']],
    ['a repeated --since', ['--digest', '--since', '2026-05-19T12:00:00Z', '--since', '2026-05-19T12:00:00Z']],
    ['--digest with an equals value', ['--digest=yes']],
  ])('refuses %s', async (_name, argv) => {
    const { runtime, read } = fakes();
    const result = await run(argv, runtime);
    expect(result).toEqual({ code: 2, out: '', err: `todo: usage error\n${TODO_HELP}\n` });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['__proto__'],
    ['constructor'],
    ['prototype'],
  ])('refuses the reserved --since value %s', async (value) => {
    const { runtime, read } = fakes();
    for (const argv of [
      ['--digest', '--since', value],
      ['--digest', `--since=${value}`],
    ]) {
      expect(await run(argv, runtime)).toEqual({
        code: 2,
        out: '',
        err: `todo: usage error\n${TODO_HELP}\n`,
      });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown]>([
    ['refused', () => Promise.resolve({ outcome: 'refused', reason: 'invalid-request', todo: list() })],
    ['thrown', () => Promise.reject(new Error('boom'))],
    ['no list', () => Promise.resolve({ outcome: 'read' })],
    ['entries not an array', () => Promise.resolve({ outcome: 'read', todo: list({ entries: { length: 0 } }) })],
    ['sources not an array', () => Promise.resolve({ outcome: 'read', todo: list({ sources: 'none' }) })],
  ])('exits 1 with a stderr message and no digest when the read is %s', async (_name, readOwnerTodo) => {
    const runtime = { execution: { readOwnerTodo: { readOwnerTodo } } } as unknown as FleetCliRuntime;
    const result = await run(['--digest'], runtime);
    expect(result).toEqual({
      code: 1,
      out: '',
      err: 'todo: the to-do list could not be read\n',
    });
    expect(result.out).not.toContain('To-do list');
  });

  it.each<[string, unknown]>([
    ['missing counts', list({ counts: undefined })],
    ['a non-numeric count', list({ counts: { total: '14', gating: 2, yours: 9, clearsItself: 5 } })],
    ['a negative count', list({ counts: { total: -1, gating: 0, yours: 0, clearsItself: 0 } })],
    ['a missing read time', list({ readAtIso: undefined })],
    ['a non-numeric parks count', list({ parksWithoutItem: '2' })],
    ['a non-integer parks count', list({ parksWithoutItem: 1.5 })],
    ['a missing schema version', list({ schemaVersion: undefined })],
    ['a malformed source', list({ sources: [{ source: 'runs', status: 'maybe' }] })],
    ['an entry missing its subject', list({ entries: [entry('a', { subject: undefined })] })],
    ['an entry missing its since time', list({ entries: [entry('a', { sinceIso: undefined })] })],
    ['an entry missing its names lanes', list({ entries: [entry('a', { namesLanes: undefined })] })],
    ['an entry missing its question ids', list({ entries: [entry('a', { questionIds: undefined })] })],
    ['an entry with a non-integer age', list({ entries: [entry('a', { ageDays: 1.5 })] })],
  ])('exits 1 with a stderr message and no digest when the read returns %s', async (_name, todo) => {
    const result = await run(['--digest'], fakes(todo).runtime);
    expect(result).toEqual({
      code: 1,
      out: '',
      err: 'todo: the to-do list could not be read\n',
    });
  });

  it('prints the INCOMPLETE line first and exits 1 when complete is true but a source is not-read', async () => {
    const todo = list({
      complete: true,
      sources: [
        ...SOURCES.slice(0, 2),
        { source: 'runs', repository: null, readAtIso: null, status: 'not-read' },
      ],
    });
    const result = await run(['--digest'], fakes(todo).runtime);
    expect(result.code).toBe(1);
    expect(result.err).toBe('');
    const lines = result.out.split('\n');
    expect(lines[0]).toBe('INCOMPLETE: unread sources: runs');
    expect(lines[1]).toContain('To-do list at 2026-05-20T12:00:00.000Z');
  });

  it('prints the INCOMPLETE line first and exits 1 when the list is incomplete', async () => {
    const todo = list({
      complete: false,
      sources: [
        { source: 'owner-items', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
        ...SOURCES.slice(1),
      ],
    });
    const result = await run(['--digest'], fakes(todo).runtime);
    expect(result.code).toBe(1);
    expect(result.out.split('\n')[0]).toBe('INCOMPLETE: unread sources: owner-items');
  });

  it('leaves a row with an unparsable sinceIso out of New since and prints (no subject) for a null subject', async () => {
    const todo = list({
      entries: [
        entry('bad-row', { sinceIso: 'not-a-time', subject: 'subject of bad-row' }),
        entry('null-row', {
          sinceIso: '2026-05-19T18:00:00.000Z',
          subject: null,
        }),
      ],
      counts: { total: 2, gating: 0, yours: 2, clearsItself: 0 },
      parksWithoutItem: null,
    });
    const result = await run(['--digest'], fakes(todo).runtime);
    expect(result.code).toBe(0);
    const lines = result.out.trimEnd().split('\n');
    const newAt = lines.indexOf(`New since ${DEFAULT_SINCE}`);
    expect(newAt).toBeGreaterThan(0);
    const newSection = lines.slice(newAt + 1).join('\n');
    expect(newSection).not.toContain('bad-row');
    expect(newSection).toContain('null-row');
    expect(newSection).toContain('(no subject)');
    expect(lines.join('\n')).toContain('  bad-row  other  alpha  10d  subject of bad-row  yours to mark done');
    expect(lines.join('\n')).toContain('  null-row  other  alpha  10d  (no subject)  yours to mark done');
  });
});
