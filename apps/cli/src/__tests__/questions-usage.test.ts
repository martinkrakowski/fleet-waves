/**
 * VB09: usage validation for `questions answer` and `questions acknowledge`.
 * Every refusal path must exit 2 through `CliUsageError` before any use case
 * is invoked, and the valid paths must forward exactly the typed request.
 * Each check in `questions.ts` is an O(1) scalar or flag-count test on the
 * already-parsed payload, so no additional cost bound applies.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';

interface Invocation {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

type AnswerCall = Record<string, unknown>;
type AcknowledgeCall = Record<string, unknown>;

const runWith = async (
  runtime: FleetCliRuntime,
  argv: readonly string[],
): Promise<Invocation> => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  const code = await runCli([...argv], io, runtime);
  return { code, stdout: out.join(''), stderr: err.join('') };
};

describe('questions answer and acknowledge usage validation', () => {
  const harness = () => {
    const answerCalls: AnswerCall[] = [];
    const acknowledgeCalls: AcknowledgeCall[] = [];
    const base = createFleetCliRuntime({});
    const runtime = {
      ...base,
      coordination: {
        ...base.coordination,
        answerOwnerQuestion: {
          answerOwnerQuestion: async (request: AnswerCall) => {
            answerCalls.push({ ...request });
            return { outcome: 'answered' };
          },
        },
        acknowledgeOwnerAnswer: {
          acknowledgeOwnerAnswer: async (request: AcknowledgeCall) => {
            acknowledgeCalls.push({ ...request });
            return { outcome: 'acknowledged' };
          },
        },
      },
    } as unknown as FleetCliRuntime;
    return { runtime, answerCalls, acknowledgeCalls };
  };

  it('answer refuses missing, zero, fractional, and non-numeric --revision without calling the use case', async () => {
    const { runtime, answerCalls } = harness();
    for (const argv of [
      ['questions', 'answer', 'q-1', '--accept'],
      ['questions', 'answer', 'q-1', '--accept', '--revision', '0'],
      ['questions', 'answer', 'q-1', '--accept', '--revision', '1.5'],
      ['questions', 'answer', 'q-1', '--accept', '--revision', 'abc'],
    ]) {
      const invocation = await runWith(runtime, argv);
      expect(invocation.code, `exit code for ${argv.join(' ')}`).toBe(2);
      expect(invocation.stderr, `stderr for ${argv.join(' ')}`).toContain(
        "requires '--revision <n>'",
      );
    }
    expect(answerCalls).toHaveLength(0);
  });

  it('answer refuses zero or multiple shape flags without calling the use case', async () => {
    const { runtime, answerCalls } = harness();
    for (const argv of [
      ['questions', 'answer', 'q-1', '--revision', '1'],
      ['questions', 'answer', 'q-1', '--revision', '1', '--accept', '--reject'],
      ['questions', 'answer', 'q-1', '--revision', '1', '--accept', '--option', 'o1'],
      ['questions', 'answer', 'q-1', '--revision', '1', '--reject', '--option', 'o1'],
    ]) {
      const invocation = await runWith(runtime, argv);
      expect(invocation.code, `exit code for ${argv.join(' ')}`).toBe(2);
      expect(invocation.stderr, `stderr for ${argv.join(' ')}`).toContain(
        'requires exactly one of',
      );
    }
    expect(answerCalls).toHaveLength(0);
  });

  it('answer refuses incompatible modifier combinations without calling the use case', async () => {
    const { runtime, answerCalls } = harness();
    for (const [argv, message] of [
      [['questions', 'answer', 'q-1', '--revision', '1', '--accept', '--reason', 'x'], "takes no '--reason' or '--text'"],
      [['questions', 'answer', 'q-1', '--revision', '1', '--accept', '--text', 'x'], "takes no '--reason' or '--text'"],
      [['questions', 'answer', 'q-1', '--revision', '1', '--reject', '--option', 'o1'], 'requires exactly one of'],
      [['questions', 'answer', 'q-1', '--revision', '1', '--reject', '--text', 'x'], "'--reject' takes an optional '--reason' only"],
      [['questions', 'answer', 'q-1', '--revision', '1', '--text', 'x'], 'requires exactly one of'],
    ] as const) {
      const invocation = await runWith(runtime, [...argv]);
      expect(invocation.code, `exit code for ${argv.join(' ')}`).toBe(2);
      expect(invocation.stderr, `stderr for ${argv.join(' ')}`).toContain(message);
    }
    expect(answerCalls).toHaveLength(0);
  });

  it('answer forwards a --reject --reason answer with the revision and without option or text keys', async () => {
    const { runtime, answerCalls } = harness();
    const invocation = await runWith(runtime, [
      'questions',
      'answer',
      'q-1',
      '--reject',
      '--reason',
      'x',
      '--revision',
      '2',
    ]);
    expect(invocation.code).toBe(0);
    expect(answerCalls).toHaveLength(1);
    expect(answerCalls[0]).toEqual({
      questionId: 'q-1',
      questionRevision: 2,
      shape: 'reject',
      answeredVia: 'cli',
      reason: 'x',
    });
    expect('optionId' in answerCalls[0]).toBe(false);
    expect('text' in answerCalls[0]).toBe(false);
  });

  it('answer forwards a valid --option --text payload with only the answer-shape keys', async () => {
    const { runtime, answerCalls } = harness();
    const invocation = await runWith(runtime, [
      'questions',
      'answer',
      'q-1',
      '--revision',
      '3',
      '--option',
      'o1',
      '--text',
      't',
    ]);
    expect(invocation.code).toBe(0);
    expect(answerCalls).toHaveLength(1);
    expect(answerCalls[0]).toEqual({
      questionId: 'q-1',
      questionRevision: 3,
      shape: 'answer',
      answeredVia: 'cli',
      optionId: 'o1',
      text: 't',
    });
    expect('reason' in answerCalls[0]).toBe(false);
  });

  it('answer forwards a bare --accept payload with only the accept-shape keys', async () => {
    const { runtime, answerCalls } = harness();
    const invocation = await runWith(runtime, [
      'questions',
      'answer',
      'q-1',
      '--revision',
      '3',
      '--accept',
    ]);
    expect(invocation.code).toBe(0);
    expect(answerCalls).toHaveLength(1);
    expect(answerCalls[0]).toEqual({
      questionId: 'q-1',
      questionRevision: 3,
      shape: 'accept',
      answeredVia: 'cli',
    });
  });

  it('acknowledge refuses a missing question id without calling the use case', async () => {
    const { runtime, acknowledgeCalls } = harness();
    const invocation = await runWith(runtime, ['questions', 'acknowledge', '--by', 'alice']);
    expect(invocation.code).toBe(2);
    expect(invocation.stderr).toContain('questions acknowledge requires a question id');
    expect(acknowledgeCalls).toHaveLength(0);
  });

  it('acknowledge refuses missing or blank --by without calling the use case', async () => {
    const { runtime, acknowledgeCalls } = harness();
    for (const argv of [
      ['questions', 'acknowledge', 'q-1'],
      ['questions', 'acknowledge', 'q-1', '--by', '   '],
      ['questions', 'acknowledge', 'q-1', '--by', ''],
    ]) {
      const invocation = await runWith(runtime, argv);
      expect(invocation.code, `exit code for ${argv.join(' ')}`).toBe(2);
      expect(invocation.stderr, `stderr for ${argv.join(' ')}`).toContain(
        "requires '--by <name>'",
      );
    }
    expect(acknowledgeCalls).toHaveLength(0);
  });

  it('acknowledge forwards the question id and actor to the use case', async () => {
    const { runtime, acknowledgeCalls } = harness();
    const invocation = await runWith(runtime, [
      'questions',
      'acknowledge',
      'q-1',
      '--by',
      'alice',
    ]);
    expect(invocation.code).toBe(0);
    expect(acknowledgeCalls).toHaveLength(1);
    expect(acknowledgeCalls[0]).toEqual({ questionId: 'q-1', by: 'alice' });
  });
});

describe('questions list page flags', () => {
  const harness = () => {
    const listCalls: Record<string, unknown>[] = [];
    const base = createFleetCliRuntime({});
    const runtime = {
      ...base,
      coordination: {
        ...base.coordination,
        listOwnerQuestions: {
          listOwnerQuestions: async (request: Record<string, unknown>) => {
            listCalls.push({ ...request });
            return { questions: [] };
          },
        },
      },
    } as unknown as FleetCliRuntime;
    return { runtime, listCalls };
  };

  const list = (runtime: FleetCliRuntime, flags: readonly string[]): Promise<Invocation> =>
    runWith(runtime, ['questions', 'list', ...flags]);

  it('list refuses a --limit that is not a plain whole number from 1 to 500 without calling the use case', async () => {
    const { runtime, listCalls } = harness();
    for (const flags of [
      ['--limit'],
      ['--limit='],
      ['--limit', '0'],
      ['--limit', '-1'],
      ['--limit', '501'],
      ['--limit', '1.5'],
      ['--limit', 'two'],
      ['--limit', '1e2'],
      ['--limit', '0x10'],
      ['--limit', ' 2 '],
      ['--limit', '2', '--limit', '3'],
      ['--json', '{"limit":0}'],
      ['--json', '{"limit":1.5}'],
      ['--json', '{"limit":501}'],
      ['--json', '{"limit":null}'],
      ['--json', '{"limit":true}'],
      ['--json', '{"limit":[2]}'],
      ['--json', '{"limit":" 2"}'],
    ]) {
      const invocation = await list(runtime, flags);
      expect(invocation.code, `exit code for ${flags.join(' ')}`).toBe(2);
      expect(invocation.stderr, `stderr for ${flags.join(' ')}`).toContain("'--limit' must be a whole number");
    }
    expect(listCalls).toHaveLength(0);
  });

  it('list refuses a --before that is bare, blank, repeated or not a string without calling the use case', async () => {
    const { runtime, listCalls } = harness();
    for (const flags of [
      ['--limit', '2', '--before'],
      ['--before', '--limit', '2'],
      ['--limit', '2', '--before='],
      ['--limit', '2', '--before', '   '],
      ['--limit', '2', '--before', 'q-1', '--before'],
      ['--limit', '2', '--before', 'q-1', '--before', 'q-2'],
      ['--json', '{"limit":2,"before":7}'],
      ['--json', '{"limit":2,"before":null}'],
      ['--json', '{"limit":2,"before":["q-1"]}'],
    ]) {
      const invocation = await list(runtime, flags);
      expect(invocation.code, `exit code for ${flags.join(' ')}`).toBe(2);
      expect(invocation.stderr, `stderr for ${flags.join(' ')}`).toContain("'--before' must be a question id");
    }
    expect(listCalls).toHaveLength(0);
  });

  it('list reads the next page from --before alone, at the default page size', async () => {
    const { runtime, listCalls } = harness();
    const invocation = await list(runtime, ['--before', 'q-1']);
    expect(invocation.code).toBe(0);
    expect(listCalls).toStrictEqual([{ limit: 100, before: 'q-1' }]);
  });

  it('list forwards only state, since, limit and before, with the limit as a number', async () => {
    const { runtime, listCalls } = harness();
    for (const flags of [
      ['--limit', '500', '--before', 'q-1', '--state', 'open', '--since', '2026-01-01T00:00:00Z'],
      ['--json', '{"limit":1,"before":"q-2"}'],
    ]) {
      expect((await list(runtime, flags)).code).toBe(0);
    }
    expect(listCalls).toStrictEqual([
      { state: 'open', since: '2026-01-01T00:00:00Z', limit: 500, before: 'q-1' },
      { limit: 1, before: 'q-2' },
    ]);
  });

  const expectRefusedRepeat = async (cases: readonly (readonly [string, readonly string[]])[]): Promise<void> => {
    const { runtime, listCalls } = harness();
    for (const [key, flags] of cases) {
      const invocation = await list(runtime, flags);
      expect(invocation.code, `exit code for ${flags.join(' ')}`).toBe(2);
      expect(invocation.stderr, `stderr for ${flags.join(' ')}`).toBe(
        `Option ${key} must not be specified more than once.\n`,
      );
      expect(invocation.stdout, `stdout for ${flags.join(' ')}`).toBe('');
    }
    expect(listCalls).toHaveLength(0);
  };

  it('list refuses a page input given both as a flag and inside --json', async () => {
    await expectRefusedRepeat([
      ['limit', ['--limit', '2', '--json', '{"limit":3}']],
      ['limit', ['--json', '{"limit":3}', '--limit=2']],
      ['limit', ['--limit', '2', '--json', '{"limit":2}']],
      ['before', ['--limit', '2', '--before', 'q-1', '--json', '{"before":"q-2"}']],
      ['before', ['--json', '{"limit":2,"before":"q-2"}', '--before', 'q-1']],
    ]);
  });

  it('list refuses a --json text that repeats a page input', async () => {
    await expectRefusedRepeat([
      ['limit', ['--json', '{"limit":2,"limit":3}']],
      ['limit', ['--json', '{"limit":2,"li\\u006dit":3}']],
      ['before', ['--json', '{"limit":2,"before":"q-1","before":"q-2"}']],
      ['before', ['--json', '{"state":"open","state":"open","limit":2,"before":"q-1","before":"q-2"}']],
    ]);
  });

  it('list refuses a second --json payload, whatever keys the two carry', async () => {
    const { runtime, listCalls } = harness();
    for (const flags of [
      ['--json', '{"limit":2}', '--json', '{"limit":3}'],
      ['--json', '{"limit":2,"before":"q-1"}', '--json', '{"before":"q-2"}'],
      ['--json', '{"limit":2}', '--json', '{"state":"open"}'],
    ]) {
      expect(await list(runtime, flags), flags.join(' ')).toEqual({
        code: 2,
        stdout: '',
        stderr: 'Option --json must not be specified more than once.\n',
      });
    }
    expect(listCalls).toHaveLength(0);
  });

  it('list keeps the last value of an input other than limit and before', async () => {
    const { runtime, listCalls } = harness();
    for (const flags of [
      ['--state', 'open', '--json', '{"state":"answered"}'],
      ['--json', '{"state":"open","state":"answered"}'],
      ['--limit', '2', '--json', '{"state":"answered"}'],
    ]) {
      expect((await list(runtime, flags)).code, flags.join(' ')).toBe(0);
    }
    expect(listCalls).toStrictEqual([
      { state: 'answered', limit: 100 },
      { state: 'answered', limit: 100 },
      { state: 'answered', limit: 2 },
    ]);
  });

  it('list without the page flags forwards the default page size', async () => {
    const { runtime, listCalls } = harness();
    expect((await list(runtime, [])).code).toBe(0);
    expect(listCalls).toStrictEqual([{ limit: 100 }]);
  });
});

describe('questions options', () => {
  const askRecord = { questionId: 'q-file', title: 'zq' };
  let dir: string;
  let questionFile: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-questions-keys-'));
    questionFile = path.join(dir, 'question.json');
    writeFileSync(questionFile, JSON.stringify(askRecord));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A runtime that records every use-case and repository call of the group, in order. */
  const harness = () => {
    const calls: unknown[][] = [];
    const record =
      (name: string, result: unknown) =>
      async (...args: unknown[]) => {
        calls.push([name, ...args]);
        return result;
      };
    const base = createFleetCliRuntime({});
    const runtime = {
      ...base,
      coordination: {
        ...base.coordination,
        askOwnerQuestion: { askOwnerQuestion: record('ask', { outcome: 'asked' }) },
        listOwnerQuestions: { listOwnerQuestions: record('list', { questions: [] }) },
        readOwnerQuestion: {
          readOwnerQuestion: record('read', { outcome: 'found', question: { state: 'answered' } }),
        },
        answerOwnerQuestion: { answerOwnerQuestion: record('answer', { outcome: 'answered' }) },
        syncOneWayOwnerQuestions: { syncOneWayOwnerQuestions: record('sync', { outcome: 'synced' }) },
        expireOwnerQuestions: { expireOwnerQuestions: record('expire', { outcome: 'expired' }) },
        acknowledgeOwnerAnswer: {
          acknowledgeOwnerAnswer: record('acknowledge', { outcome: 'acknowledged' }),
        },
        ownerQuestionRepository: { list: record('digest', []) },
      },
    } as unknown as FleetCliRuntime;
    return { runtime, calls };
  };

  type Keys = Readonly<Record<string, unknown>>;

  /** One accepted call of one command, as flags and as `--json`, with the calls it must make. */
  interface Accepted {
    readonly command: string;
    readonly flags: readonly string[];
    readonly json: Keys;
    readonly calls: readonly (readonly unknown[])[];
  }

  const answered = (more: Keys): readonly unknown[] => [
    'answer',
    { questionId: 'q-1', questionRevision: 2, answeredVia: 'cli', ...more },
  ];
  const waited = [['sync'], ['read', { questionId: 'q-1' }]];
  const positional = ['q-1'];

  const accepted = (): readonly Accepted[] => [
    {
      command: 'ask',
      flags: ['--file', questionFile],
      json: { file: questionFile },
      calls: [['ask', askRecord]],
    },
    { command: 'list', flags: [], json: {}, calls: [['list', { limit: 100 }]] },
    {
      command: 'list',
      flags: ['--state', 'open', '--since', '2026-01-01T00:00:00Z', '--limit', '2', '--before', 'q-9'],
      json: { state: 'open', since: '2026-01-01T00:00:00Z', limit: 2, before: 'q-9' },
      calls: [['list', { state: 'open', since: '2026-01-01T00:00:00Z', limit: 2, before: 'q-9' }]],
    },
    { command: 'show', flags: ['q-1'], json: { positional }, calls: [['read', { questionId: 'q-1' }]] },
    {
      command: 'answer',
      flags: ['q-1', '--revision', '2', '--accept'],
      json: { positional, revision: 2, accept: true },
      calls: [answered({ shape: 'accept' })],
    },
    {
      command: 'answer',
      flags: ['q-1', '--revision', '2', '--reject', '--reason', 'why'],
      json: { positional, revision: 2, reject: true, reason: 'why' },
      calls: [answered({ shape: 'reject', reason: 'why' })],
    },
    {
      command: 'answer',
      flags: ['q-1', '--revision', '2', '--option', 'o1', '--text', 'more'],
      json: { positional, revision: 2, option: 'o1', text: 'more' },
      calls: [answered({ shape: 'answer', optionId: 'o1', text: 'more' })],
    },
    { command: 'sync', flags: [], json: {}, calls: [['sync']] },
    { command: 'expire', flags: [], json: {}, calls: [['expire']] },
    {
      command: 'acknowledge',
      flags: ['q-1', '--by', 'alice'],
      json: { positional, by: 'alice' },
      calls: [['acknowledge', { questionId: 'q-1', by: 'alice' }]],
    },
    {
      command: 'wait',
      flags: ['q-1', '--max', '1s', '--interval', '10ms'],
      json: { positional, max: '1s', interval: '10ms' },
      calls: waited,
    },
  ];

  it('every documented option of every command reaches its use case, as a flag and inside --json', async () => {
    for (const { command, flags, json, calls: expected } of accepted()) {
      for (const argv of [flags, ['--json', JSON.stringify(json)]]) {
        const { runtime, calls } = harness();
        const invocation = await runWith(runtime, ['questions', command, ...argv]);
        const label = `${command} ${argv.join(' ')}`;
        expect(invocation.stderr, label).toBe('');
        expect(invocation.code, label).toBe(0);
        expect(calls, label).toStrictEqual(expected);
      }
    }
  });

  const misspelt: Readonly<Record<string, string>> = {
    ask: '--fil',
    list: '--limt',
    show: '--postional',
    answer: '--reson',
    sync: '--state',
    expire: '--since',
    acknowledge: '--bye',
    wait: '--intervl',
  };

  it('refuses an unknown or misspelt option, as a flag and inside --json, and calls nothing', async () => {
    for (const { command, flags, json } of accepted()) {
      const refused = {
        code: 2,
        stdout: '',
        stderr: `questions ${command} was given an option it does not accept\n`,
      };
      const extraFlags = [misspelt[command], '--zq-other', '--constructor', '--prototype'];
      const raw = JSON.stringify(json);
      const head = raw === '{}' ? '{' : `${raw.slice(0, -1)},`;
      const extraKeys = ['zqOther', 'constructor', 'prototype', '__proto__'];
      for (const argv of [
        ...extraFlags.map((flag) => [...flags, flag, 'zq-value']),
        [...flags, '--json=zq-value'],
        ...extraKeys.map((key) => ['--json', `${head}"${key}":"zq-value"}`]),
      ]) {
        const { runtime, calls } = harness();
        const invocation = await runWith(runtime, ['questions', command, ...argv]);
        expect(invocation, `${command} ${argv.join(' ')}`).toEqual(refused);
        expect(calls, `${command} ${argv.join(' ')}`).toHaveLength(0);
      }
    }
  });

  it('refuses a --__proto__ flag as a reserved name and calls nothing', async () => {
    for (const { command, flags } of accepted()) {
      const { runtime, calls } = harness();
      const invocation = await runWith(runtime, ['questions', command, ...flags, '--__proto__', 'zq']);
      expect(invocation, command).toEqual({
        code: 2,
        stdout: '',
        stderr: 'A reserved option name is not accepted\n',
      });
      expect(calls).toHaveLength(0);
    }
  });

  it('ask without a file and answer without a shape keep their own messages', async () => {
    const { runtime, calls } = harness();
    expect(await runWith(runtime, ['questions', 'ask'])).toEqual({
      code: 2,
      stdout: '',
      stderr: "questions ask requires '--file <path>' pointing at one JSON question record\n",
    });
    expect(await runWith(runtime, ['questions', 'answer', 'q-1', '--revision', '1'])).toEqual({
      code: 2,
      stdout: '',
      stderr: "questions answer requires exactly one of '--accept', '--reject' or '--option <id>'\n",
    });
    expect(calls).toHaveLength(0);
  });

  it('digest keeps its own refusal, which names the flag', async () => {
    const { runtime, calls } = harness();
    expect(await runWith(runtime, ['questions', 'digest', '--limt', '5'])).toEqual({
      code: 2,
      stdout: '',
      stderr: "questions digest takes no flags: 'limt'\n",
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses a second --json for every command, digest included, and calls nothing', async () => {
    const commands = [...accepted(), { command: 'digest', json: {} }];
    for (const { command, json } of commands) {
      const { runtime, calls } = harness();
      const raw = JSON.stringify(json);
      const invocation = await runWith(runtime, ['questions', command, '--json', raw, '--json', '{}']);
      expect(invocation, command).toEqual({
        code: 2,
        stdout: '',
        stderr: 'Option --json must not be specified more than once.\n',
      });
      expect(calls).toHaveLength(0);
    }
  });

  it('another command group still takes the later of two --json payloads', async () => {
    const seen: unknown[] = [];
    const base = createFleetCliRuntime({});
    const runtime = {
      ...base,
      execution: {
        ...base.execution,
        inspectWorkOrder: {
          inspectWorkOrder: async (request: unknown) => {
            seen.push(request);
            return { outcome: 'found' };
          },
        },
      },
    } as unknown as FleetCliRuntime;
    const invocation = await runWith(runtime, [
      'work-order',
      'inspect',
      '--json',
      '{"workOrderId":"wo-first"}',
      '--json',
      '{"workOrderId":"wo-later"}',
    ]);
    expect(invocation.stderr).toBe('');
    expect(seen).toStrictEqual([{ workOrderId: 'wo-later' }]);
  });
});

describe('questions help', () => {
  const help = async (...argv: readonly string[]): Promise<Invocation> =>
    runWith(createFleetCliRuntime({}), argv);

  it('names digest in the group help and in the list of groups', async () => {
    expect((await help('questions', '--help')).stdout).toContain('\n  digest  ');
    expect((await help('--help')).stdout).toContain(
      'questions ask|list|show|digest|answer|sync|expire|acknowledge|wait',
    );
  });

  it('says what expire does with each kind of question', async () => {
    const text = (await help('questions', '--help')).stdout.replace(/\s+/g, ' ');
    expect(text).toContain('expire settle two-way questions past their expiry');
    expect(text).toContain('a default that applies is answered with it');
    expect(text).toContain('default waits for the owner stays open and is listed as overdue');
    expect(text).toContain('without a default moves to expired');
    expect(text).toContain('A one-way question is never expired');
  });
});
