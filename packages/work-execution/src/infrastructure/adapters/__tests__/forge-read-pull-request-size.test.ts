import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import { ForgeReadAdapter } from '../ForgeReadAdapter.adapter.js';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const SIZE_REQUEST = { pullRequestNumber: 42 };
const LIST_REQUEST = { ...SIZE_REQUEST, expectedHeadSha: HEAD };
const SIZE_CALL = [
  'api',
  'repos/fleet/fleet-v2/pulls/42',
  '--jq',
  '{headSha: .head.sha, changedFiles: .changed_files, additions: .additions, deletions: .deletions}',
];
const LIST_CALL = [
  'api',
  '--paginate',
  'repos/fleet/fleet-v2/pulls/42/files?per_page=100',
  '--jq',
  '.[] | {path: .filename, status: .status, changedLines: .changes}',
];
const FAILED: GhInvocationResult = { exitCode: 1, stdout: '', stderr: 'boom' };

const SIZE = { headSha: HEAD, changedFiles: 3, additions: 7, deletions: 4 };
const SIZE_FOUND = { outcome: 'found', headSha: HEAD, changedFiles: 3, changedLines: 11 };
const FILE_A = { path: 'a.ts', status: 'modified', changedLines: 1 };
const FILE_B = { path: 'b.ts', status: 'added', changedLines: 2 };

interface RecordedCall {
  readonly args: readonly string[];
  readonly timeoutMs: number | undefined;
}

/** An adapter whose forge gives these answers in turn, and the calls it was asked for. */
function forgeWith(answers: readonly (string | GhInvocationResult)[], onCall: () => void = () => undefined) {
  const calls: RecordedCall[] = [];
  const adapter = new ForgeReadAdapter({
    owner: 'fleet',
    repo: 'fleet-v2',
    runGh: async (args, timeoutMs) => {
      const answer = answers[calls.length] ?? FAILED;
      calls.push({ args, timeoutMs });
      onCall();
      return typeof answer === 'string' ? { exitCode: 0, stdout: answer, stderr: '' } : answer;
    },
  });
  return { adapter, calls };
}

function sizeText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...SIZE, ...overrides });
}

function linesText(files: readonly unknown[]): string {
  return files.map((file) => `${JSON.stringify(file)}\n`).join('');
}

function unavailable(reason: string) {
  return { outcome: 'unavailable', reason };
}

function listFound(files: readonly unknown[]) {
  return { outcome: 'found', headSha: HEAD, files };
}

async function readSize(stdout: string) {
  return forgeWith([stdout]).adapter.readPullRequestSize(SIZE_REQUEST);
}

/** The answer for a list text between two equal sizes that name `changedFiles`. */
async function readList(changedFiles: number, listText: string) {
  const size = sizeText({ changedFiles });
  return forgeWith([size, listText, size]).adapter.listPullRequestFileSizes(LIST_REQUEST);
}

/** Each text is refused, while the sound answer that it was made from is read. */
async function expectSizesRefused(defects: readonly string[]): Promise<void> {
  expect(await readSize(sizeText())).toEqual(SIZE_FOUND);
  for (const stdout of defects) {
    expect(await readSize(stdout), stdout).toEqual(unavailable('unreadable-answer'));
  }
}

/** Each second line spoils the list, while the same list with a sound second line is read. */
async function expectLinesRefused(defects: readonly string[]): Promise<void> {
  const good = linesText([FILE_A]);
  expect(await readList(2, good + linesText([FILE_B]))).toEqual(listFound([FILE_A, FILE_B]));
  for (const line of defects) {
    expect(await readList(2, `${good}${line}\n`), line).toEqual(unavailable('unreadable-answer'));
  }
}

describe('ForgeReadAdapter pull request size reads', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads the head, the files and the lines of a pull request', async () => {
    const { adapter, calls } = forgeWith([sizeText()]);

    expect(await adapter.readPullRequestSize(SIZE_REQUEST)).toEqual(SIZE_FOUND);
    expect(calls.map((call) => call.args)).toEqual([SIZE_CALL]);
  });

  it('lists every file with its state and lines over two pages', async () => {
    const files = [
      { path: 'z-last.ts', status: 'modified', changedLines: 5 },
      ...Array.from({ length: 99 }, (_, index) => ({ path: `m/${99 - index}.ts`, status: 'added', changedLines: index })),
      { path: 'a-first.ts', status: 'renamed', changedLines: 2 },
    ];
    const size = sizeText({ changedFiles: 101 });
    const { adapter, calls } = forgeWith([size, linesText(files), size]);

    expect(await adapter.listPullRequestFileSizes(LIST_REQUEST)).toEqual(listFound(files));
    expect(calls.map((call) => call.args)).toEqual([SIZE_CALL, LIST_CALL, SIZE_CALL]);
  });

  it('answers head-moved when the head changes before or during the list', async () => {
    const size = sizeText({ changedFiles: 1 });
    const list = linesText([FILE_A]);
    const moved = unavailable('head-moved');
    const cases = [
      { answers: [size, list, size], result: listFound([FILE_A]), callCount: 3 },
      { answers: [sizeText({ changedFiles: 1, headSha: OTHER_HEAD }), list, size], result: moved, callCount: 1 },
      { answers: [size, list, sizeText({ changedFiles: 1, headSha: OTHER_HEAD })], result: moved, callCount: 3 },
      { answers: [size, list, sizeText({ changedFiles: 2 })], result: moved, callCount: 3 },
    ];

    for (const { answers, result, callCount } of cases) {
      const { adapter, calls } = forgeWith(answers);
      expect(await adapter.listPullRequestFileSizes(LIST_REQUEST)).toEqual(result);
      expect(calls).toHaveLength(callCount);
    }
  });

  it('spends one deadline over all calls', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const size = sizeText({ changedFiles: 1 });
    const { adapter, calls } = forgeWith([size, linesText([FILE_A]), size], () => {
      now += 60;
    });

    expect(await adapter.listPullRequestFileSizes({ ...LIST_REQUEST, timeoutMs: 100 })).toEqual(unavailable('timed-out'));
    expect(calls.map((call) => call.timeoutMs)).toEqual([100, 40]);
  });

  it('answers forge-failed when any of the calls fails', async () => {
    const size = sizeText({ changedFiles: 1 });
    const answers = [size, linesText([FILE_A]), size];
    expect(await forgeWith(answers).adapter.listPullRequestFileSizes(LIST_REQUEST)).toEqual(listFound([FILE_A]));

    for (const failing of [0, 1, 2]) {
      const { adapter, calls } = forgeWith(answers.map((answer, index) => (index === failing ? FAILED : answer)));
      expect(await adapter.listPullRequestFileSizes(LIST_REQUEST)).toEqual(unavailable('forge-failed'));
      expect(calls).toHaveLength(failing + 1);
    }
    expect(await forgeWith([FAILED]).adapter.readPullRequestSize(SIZE_REQUEST)).toEqual(unavailable('forge-failed'));
  });

  it('makes no call without a forge or with a refused request', async () => {
    const refused: readonly (readonly [Record<string, unknown>, string])[] = [
      [{ pullRequestNumber: undefined }, 'unreadable-answer'],
      [{ pullRequestNumber: null }, 'unreadable-answer'],
      [{ pullRequestNumber: 0 }, 'unreadable-answer'],
      [{ pullRequestNumber: 1.5 }, 'unreadable-answer'],
      [{ pullRequestNumber: '1' }, 'unreadable-answer'],
      [{ extra: true }, 'invalid-request'],
      [{ timeoutMs: 'fast' }, 'invalid-request'],
      [{ repository: { owner: 'a b', repo: 'fleet-v2' } }, 'invalid-repository'],
    ];
    const { adapter, calls } = forgeWith([]);

    for (const [change, reason] of refused) {
      expect(await adapter.readPullRequestSize({ ...SIZE_REQUEST, ...change } as never)).toEqual(unavailable(reason));
      expect(await adapter.listPullRequestFileSizes({ ...LIST_REQUEST, ...change } as never)).toEqual(unavailable(reason));
    }
    for (const request of [null, {}]) {
      expect(await adapter.readPullRequestSize(request as never)).toEqual(unavailable('invalid-request'));
    }
    for (const request of [null, { expectedHeadSha: HEAD }, SIZE_REQUEST, { ...LIST_REQUEST, expectedHeadSha: 'main' }]) {
      expect(await adapter.listPullRequestFileSizes(request as never)).toEqual(unavailable('invalid-request'));
    }
    expect(calls).toEqual([]);

    const withoutForge = new ForgeReadAdapter({ owner: 'fleet', repo: 'fleet-v2' });
    expect(await withoutForge.readPullRequestSize(SIZE_REQUEST)).toEqual(unavailable('forge-not-configured'));
    expect(await withoutForge.listPullRequestFileSizes(LIST_REQUEST)).toEqual(unavailable('forge-not-configured'));
  });

  it('refuses a list that is shorter than the number of files', async () => {
    const one = linesText([FILE_A]);
    const two = linesText([FILE_A, FILE_B]);

    expect(await readList(2, one)).toEqual(unavailable('unreadable-answer'));
    expect(await readList(2, two)).toEqual(listFound([FILE_A, FILE_B]));
    expect(await readList(1, two)).toEqual(unavailable('unreadable-answer'));
    expect(await readList(1, one)).toEqual(listFound([FILE_A]));
  });

  it('refuses the whole list for one file it cannot read', async () => {
    await expectLinesRefused([
      JSON.stringify({ ...FILE_B, status: 'unknown-state' }),
      JSON.stringify({ ...FILE_B, path: '../b' }),
      JSON.stringify({ ...FILE_B, path: FILE_A.path }),
      JSON.stringify({ ...FILE_B, changedLines: -1 }),
      JSON.stringify({ ...FILE_B, extra: true }),
      JSON.stringify(FILE_B).slice(0, -1),
      'null',
    ]);
  });

  it('does not list a pull request at the file limit of the forge', async () => {
    const files = Array.from({ length: 3_000 }, (_, index) => ({ ...FILE_A, path: `f/${index}.ts` }));
    for (const { count, result, callCount } of [
      { count: 3_000, result: unavailable('too-many-files'), callCount: 1 },
      { count: 2_999, result: listFound(files.slice(0, 2_999)), callCount: 3 },
    ]) {
      const size = sizeText({ changedFiles: count });
      const { adapter, calls } = forgeWith([size, linesText(files.slice(0, count)), size]);
      expect(await adapter.listPullRequestFileSizes(LIST_REQUEST)).toEqual(result);
      expect(calls).toHaveLength(callCount);
    }
  });

  it('refuses numbers that are not whole or are negative', async () => {
    await expectSizesRefused([
      sizeText({ changedFiles: -1 }),
      sizeText({ changedFiles: 1.5 }),
      sizeText({ changedFiles: '1' }),
      sizeText({ changedFiles: null }),
      sizeText({ headSha: 'short' }),
      sizeText({ additions: -1 }),
      sizeText({ deletions: 0.5 }),
      sizeText({ extra: 1 }),
    ]);
  });

  it('refuses unparseable text and a missing field in the size answer', async () => {
    // JSON.stringify leaves out a key whose value is undefined.
    const withoutOneField = Object.keys(SIZE).map((field) => sizeText({ [field]: undefined }));
    await expectSizesRefused(['not json', '', sizeText().slice(0, -1), ...withoutOneField]);
  });

  it('refuses reserved keys and array-like answers in the serialised JSON', async () => {
    const defectsOf = (sound: string): readonly string[] => [
      ...['__proto__', 'constructor', 'prototype'].map((key) => `${sound.slice(0, -1)},"${key}":{"polluted":true}}`),
      `[${sound}]`,
      `{"0":${sound},"length":1}`,
    ];
    await expectSizesRefused(defectsOf(sizeText()));
    await expectLinesRefused(defectsOf(JSON.stringify(FILE_B)));
  });

  it('refuses an answer above its byte limit', async () => {
    expect(await readSize(sizeText().padEnd(1_048_576))).toEqual(SIZE_FOUND);
    expect(await readSize(sizeText().padEnd(1_048_577))).toEqual(unavailable('too-large'));

    const list = linesText([FILE_A]);
    expect(await readList(1, list.padEnd(1_048_577))).toEqual(listFound([FILE_A]));
    expect(await readList(1, list.padEnd(4_194_304))).toEqual(listFound([FILE_A]));
    expect(await readList(1, list.padEnd(4_194_305))).toEqual(unavailable('too-large'));
  });
});
