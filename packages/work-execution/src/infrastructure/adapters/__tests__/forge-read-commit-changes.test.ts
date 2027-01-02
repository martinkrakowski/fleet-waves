// ForgeReadAdapter's read-only reads for merge rules: commit changes and a file's
// first line. A partial or unreadable answer is unavailable with a fixed code;
// forge text never appears in a refusal.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import { ForgeReadAdapter, type ForgeReadAdapterOptions } from '../ForgeReadAdapter.adapter.js';

const FROM = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TO = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MERGE_BASE = 'cccccccccccccccccccccccccccccccccccccccc';

const CHANGES_JQ =
  '{mergeBaseSha: .merge_base_commit.sha, files: [.files[] | {path: .filename, status: .status, previousPath: .previous_filename}]}';
const FILE_QUERY =
  'query($owner:String!,$repo:String!,$oid:GitObjectID!,$path:String!){repository(owner:$owner,name:$repo){object(oid:$oid){... on Commit{file(path:$path){mode object{... on Blob{text}}}}}}}';

function fileCall(path: string): string[] {
  return ['api', 'graphql', '-f', `query=${FILE_QUERY}`, '-f', 'owner=fleet', '-f', 'repo=fleet-v2', '-f', `oid=${TO}`, '-f', `path=${path}`];
}

function ok(stdout: string): GhInvocationResult {
  return { exitCode: 0, stdout, stderr: '' };
}

function makeAdapter(options: Partial<ForgeReadAdapterOptions> = {}): ForgeReadAdapter {
  return new ForgeReadAdapter({
    owner: 'fleet',
    repo: 'fleet-v2',
    runGh: async () => ok(''),
    ...options,
  });
}

function comparePayload(files: unknown[]): string {
  return JSON.stringify({ mergeBaseSha: MERGE_BASE, files });
}

function entryPayload(file: unknown): string {
  return JSON.stringify({ data: { repository: { object: { file } } } });
}

function filePayload(text: unknown, mode: unknown = 0o100644): string {
  return entryPayload({ mode, object: { text } });
}

describe('ForgeReadAdapter merge-rule reads', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads the merge base and every changed file with its state and former name', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(
          comparePayload([
            { path: 'src/new file.ts', status: 'added', previousPath: null },
            { path: 'src/renamed.ts', status: 'renamed', previousPath: 'src/old name.ts' },
          ]),
        );
      },
    });

    expect(await adapter.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
      outcome: 'found',
      mergeBaseSha: MERGE_BASE,
      files: [
        { path: 'src/new file.ts', status: 'added', previousPath: null },
        { path: 'src/renamed.ts', status: 'renamed', previousPath: 'src/old name.ts' },
      ],
      listMayBeCut: false,
    });
    expect(calls).toEqual([
      ['api', `repos/fleet/fleet-v2/compare/${FROM}...${TO}?per_page=1`, '--jq', CHANGES_JQ],
    ]);

    const repoCalls: (readonly string[])[] = [];
    const withRepo = makeAdapter({
      runGh: async (args) => {
        repoCalls.push(args);
        return ok(comparePayload([]));
      },
    });
    expect(
      await withRepo.readCommitChanges({
        fromSha: FROM,
        toSha: TO,
        repository: { owner: 'other', repo: 'place' },
      }),
    ).toEqual({
      outcome: 'found',
      mergeBaseSha: MERGE_BASE,
      files: [],
      listMayBeCut: false,
    });
    expect(repoCalls).toEqual([
      ['api', `repos/other/place/compare/${FROM}...${TO}?per_page=1`, '--jq', CHANGES_JQ],
    ]);
  });

  it('says that a list of 300 files may be cut and one of 299 is whole', async () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        path: `f${index}.ts`,
        status: 'modified',
        previousPath: null,
      }));

    const adapter300 = makeAdapter({ runGh: async () => ok(comparePayload(files(300))) });
    const result300 = await adapter300.readCommitChanges({ fromSha: FROM, toSha: TO });
    expect(result300).toEqual({
      outcome: 'found',
      mergeBaseSha: MERGE_BASE,
      files: files(300),
      listMayBeCut: true,
    });

    const adapter299 = makeAdapter({ runGh: async () => ok(comparePayload(files(299))) });
    const result299 = await adapter299.readCommitChanges({ fromSha: FROM, toSha: TO });
    expect(result299).toEqual({
      outcome: 'found',
      mergeBaseSha: MERGE_BASE,
      files: files(299),
      listMayBeCut: false,
    });

    const adapter301 = makeAdapter({ runGh: async () => ok(comparePayload(files(301))) });
    expect(await adapter301.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-answer',
    });
  });

  it('reads the first line of a file at a commit', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(filePayload('// first\r\nsecond\n'));
      },
    });

    for (const path of ['a b/c#d.ts', 'a\u{1f600}.ts']) {
      expect(await adapter.readFileFirstLine({ path, atSha: TO })).toEqual({ outcome: 'found', firstLine: '// first\r' });
    }
    expect(calls).toEqual([fileCall('a b/c#d.ts'), fileCall('a\u{1f600}.ts')]);

    const thousand = 'x'.repeat(1000);
    const readable: [string, string][] = [
      ['', ''],
      ['only line', 'only line'],
      ['only line\r', 'only line\r'],
      [`${thousand}\nrest`, thousand],
      ['ok\n\uFFFD', 'ok'],
    ];
    for (const [text, firstLine] of readable) {
      const other = makeAdapter({ runGh: async () => ok(filePayload(text)) });
      expect(await other.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({ outcome: 'found', firstLine });
    }

    const program = makeAdapter({ runGh: async () => ok(filePayload('#!/bin/sh\n', 0o100755)) });
    expect(await program.readFileFirstLine({ path: 'run', atSha: TO })).toEqual({ outcome: 'found', firstLine: '#!/bin/sh' });
  });

  it('answers timed-out when the forge is late and ignores the late answer', async () => {
    vi.useFakeTimers();
    const adapter = makeAdapter({
      runGh: (_args, timeoutMs) =>
        new Promise<GhInvocationResult>((resolve) => {
          setTimeout(() => resolve(ok(comparePayload([]))), (timeoutMs ?? 0) + 50);
        }),
    });

    const changesPromise = adapter.readCommitChanges({ fromSha: FROM, toSha: TO, timeoutMs: 10 });
    const linePromise = adapter.readFileFirstLine({ path: 'a.ts', atSha: TO, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);

    expect(await changesPromise).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
    expect(await linePromise).toEqual({ outcome: 'unavailable', reason: 'timed-out' });

    await vi.advanceTimersByTimeAsync(100);
  });

  it('answers timed-out when the call fails after the deadline', async () => {
    const unhandled: unknown[] = [];
    const lateFailures: (() => void)[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const adapter = makeAdapter({
        runGh: () =>
          new Promise<GhInvocationResult>((_resolve, reject) => {
            lateFailures.push(() => reject(new Error('late boom')));
          }),
      });

      const changesPromise = adapter.readCommitChanges({ fromSha: FROM, toSha: TO, timeoutMs: 10 });
      const linePromise = adapter.readFileFirstLine({ path: 'a.ts', atSha: TO, timeoutMs: 10 });
      expect(await changesPromise).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
      expect(await linePromise).toEqual({ outcome: 'unavailable', reason: 'timed-out' });

      expect(lateFailures).toHaveLength(2);
      for (const fail of lateFailures) fail();
      // Node reports an unhandled rejection before the next turn of the event loop.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // Recorded answers of the forge for a public repository: a file, a link to it, a folder, a submodule, a binary file.
  it('reads a file but not a link, a folder, a submodule or a binary file', async () => {
    const reading = (stdout: string) => makeAdapter({ runGh: async () => ok(stdout) }).readFileFirstLine({ path: 'a', atSha: TO });

    expect(
      await reading('{"data":{"repository":{"object":{"file":{"mode":33188,"object":{"text":"hello from input.txt\\n"}}}}}}'),
    ).toEqual({ outcome: 'found', firstLine: 'hello from input.txt' });

    const others = [
      '{"data":{"repository":{"object":{"file":{"mode":40960,"object":{"text":"../input.txt"}}}}}}',
      '{"data":{"repository":{"object":{"file":{"mode":16384,"object":{}}}}}}',
      '{"data":{"repository":{"object":{"file":{"mode":57344,"object":null}}}}}',
      '{"data":{"repository":{"object":{"file":{"mode":33188,"object":{"text":null}}}}}}',
    ];
    for (const stdout of others) {
      expect(await reading(stdout)).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    }
  });

  // Recorded answers too.
  it('tells a missing file and a missing commit from a missing repository', async () => {
    const reading = (exitCode: number, stdout: string) =>
      makeAdapter({ runGh: async () => ({ exitCode, stdout, stderr: '' }) }).readFileFirstLine({ path: 'nope/x.txt', atSha: TO });
    const noFile =
      '{"data":{"repository":{"object":{"file":null}}},"errors":[{"type":"NOT_FOUND","path":["repository","object","file"],"locations":[{"line":1,"column":136}],"message":"Could not resolve file for path \'nope/x.txt\'."}]}';
    const noRepository =
      '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","path":["repository"],"locations":[{"line":1,"column":69}],"message":"Could not resolve to a Repository with the name \'nodejs/node-nope-xyz\'."}]}';

    expect(await reading(1, noFile)).toEqual({ outcome: 'not-found' });
    expect(await reading(0, '{"data":{"repository":{"object":null}}}')).toEqual({ outcome: 'not-found' });

    const withErrors = (errors: unknown, object: unknown = { file: null }) => JSON.stringify({ data: { repository: { object } }, errors });
    const notFound = { type: 'NOT_FOUND', path: ['repository', 'object', 'file'] };
    const unproven = [
      noRepository,
      '',
      '{"message":"Not Found","status":"404"}',
      withErrors([{ ...notFound, type: 'FORBIDDEN' }]),
      withErrors([{ ...notFound, path: ['repository', 'object'] }], null),
      withErrors([{ ...notFound, path: ['repository', 'object'] }]),
      withErrors([notFound, { type: 'FORBIDDEN', path: ['repository'] }]),
      withErrors([]),
      withErrors([notFound], { file: { mode: 33188, object: null } }),
    ];
    for (const stdout of unproven) {
      expect(await reading(1, stdout)).toEqual({ outcome: 'unavailable', reason: 'forge-failed' });
    }
    expect(await reading(0, noRepository)).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    expect(await reading(0, '{"data":{"repository":null}}')).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
  });

  it('answers forge-failed for a call that fails', async () => {
    const missing = makeAdapter({
      runGh: async () => ({ exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }),
    });
    expect(await missing.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-failed',
    });

    const failed = makeAdapter({
      runGh: async () => ({ exitCode: 1, stdout: '', stderr: 'HTTP 500' }),
    });
    expect(await failed.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-failed',
    });
    expect(await failed.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-failed',
    });
  });

  it('makes no call without a forge or with a refused request', async () => {
    const calls: (readonly string[])[] = [];
    const adapter = makeAdapter({
      runGh: async (args) => {
        calls.push(args);
        return ok(comparePayload([]));
      },
    });

    const badChanges: unknown[] = [
      null,
      {},
      { fromSha: FROM },
      { fromSha: 'abc', toSha: TO },
      { fromSha: FROM.toUpperCase(), toSha: TO },
      { fromSha: FROM, toSha: 'abc' },
      { fromSha: FROM, toSha: TO.toUpperCase() },
      { fromSha: FROM, toSha: TO, extra: true },
      { fromSha: FROM, toSha: TO, timeoutMs: '10' },
    ];
    for (const request of badChanges) {
      expect(await adapter.readCommitChanges(request as never)).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    }

    let getterRuns = 0;
    const withGetter = (key: string, value: string, rest: object) =>
      Object.defineProperty({ ...rest }, key, {
        get() {
          getterRuns += 1;
          return value;
        },
        enumerable: true,
      });
    expect(await adapter.readCommitChanges(withGetter('fromSha', FROM, { toSha: TO }) as never)).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(await adapter.readFileFirstLine(withGetter('path', 'a.ts', { atSha: TO }) as never)).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(getterRuns).toBe(0);

    const badLines: unknown[] = [
      { path: '../a', atSha: TO },
      { path: '/a', atSha: TO },
      { path: ' a', atSha: TO },
      { path: 'a\ud800.ts', atSha: TO },
      { path: '\udc00/a.ts', atSha: TO },
      null,
      { atSha: TO },
      { path: 'a.ts' },
      { path: 'a.ts', atSha: 'abc' },
      { path: 'a.ts', atSha: TO.toUpperCase() },
      { path: 'a.ts', atSha: TO, extra: true },
      { path: 'a.ts', atSha: TO, timeoutMs: '10' },
    ];
    for (const request of badLines) {
      expect(await adapter.readFileFirstLine(request as never)).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    }

    expect(
      await adapter.readCommitChanges({
        fromSha: FROM,
        toSha: TO,
        repository: { owner: 'a b', repo: 'fleet-v2' },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });
    expect(
      await adapter.readFileFirstLine({ path: 'a.ts', atSha: TO, repository: { owner: 'a b', repo: 'fleet-v2' } }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });

    expect(await adapter.readCommitChanges({ fromSha: FROM, toSha: TO, timeoutMs: 0 })).toEqual({
      outcome: 'unavailable',
      reason: 'timed-out',
    });
    expect(await adapter.readFileFirstLine({ path: 'a.ts', atSha: TO, timeoutMs: 0 })).toEqual({
      outcome: 'unavailable',
      reason: 'timed-out',
    });

    expect(calls).toEqual([]);

    const noRunner = new ForgeReadAdapter({ owner: 'fleet', repo: 'fleet-v2' });
    expect(await noRunner.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-not-configured',
    });
    expect(await noRunner.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-not-configured',
    });

    const noRepo = new ForgeReadAdapter({ runGh: async () => ok(comparePayload([])) });
    expect(await noRepo.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-not-configured',
    });
    expect(await noRepo.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-not-configured',
    });
  });

  it('refuses a cut answer and a file answer of another form', async () => {
    const badStdouts = ['', 'null', '[]', '{"mergeBaseSha":"'];
    for (const stdout of badStdouts) {
      const adapter = makeAdapter({ runGh: async () => ok(stdout) });
      expect(await adapter.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable-answer',
      });
      expect(await adapter.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable-answer',
      });
    }

    const badFiles = [
      entryPayload(null),
      entryPayload({ object: { text: 'x' } }),
      entryPayload({ mode: 0o100644, object: { text: 'x' }, extra: true }),
      filePayload('x', '33188'),
      filePayload(1),
      filePayload('x'.repeat(1001) + '\n'),
      filePayload('\u00e9'.repeat(501)),
      filePayload('a\uFFFD'),
      JSON.stringify({ data: { repository: { object: {} } } }),
    ];
    for (const stdout of badFiles) {
      const adapter = makeAdapter({ runGh: async () => ok(stdout) });
      expect(await adapter.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable-answer',
      });
    }
  });

  it('refuses the whole answer for one file it cannot read', async () => {
    const good = { path: 'good.ts', status: 'modified', previousPath: null };
    const badFiles: unknown[] = [
      { path: 'bad.ts', status: 'unknown', previousPath: null },
      { path: '../b', status: 'modified', previousPath: null },
      { path: 'b\ud800.ts', status: 'modified', previousPath: null },
      { path: 'b.ts', status: 'renamed', previousPath: '/x' },
      { path: 'good.ts', status: 'modified', previousPath: null },
      { path: 'bad.ts', previousPath: null },
      { path: 'bad.ts', status: 'modified', previousPath: null, extra: true },
      null,
      'bad',
      { path: 1, status: 'modified', previousPath: null },
    ];
    for (const bad of badFiles) {
      const adapter = makeAdapter({ runGh: async () => ok(comparePayload([good, bad])) });
      expect(await adapter.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable-answer',
      });
    }

    const wholeBad: string[] = [
      JSON.stringify({ mergeBaseSha: null, files: [] }),
      JSON.stringify({ mergeBaseSha: 'abc', files: [] }),
      JSON.stringify({ mergeBaseSha: MERGE_BASE, files: null }),
      JSON.stringify({ mergeBaseSha: MERGE_BASE, files: { length: 0 } }),
      JSON.stringify({ mergeBaseSha: MERGE_BASE, files: [], extra: true }),
      '{"mergeBaseSha":"' + MERGE_BASE + '","files":[],"__proto__":{"polluted":true}}',
    ];
    for (const stdout of wholeBad) {
      const adapter = makeAdapter({ runGh: async () => ok(stdout) });
      expect(await adapter.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable-answer',
      });
    }
  });

  it('refuses an answer above the byte limit before it is parsed', async () => {
    const huge = ' '.repeat(1_048_577);
    const adapter = makeAdapter({ runGh: async () => ok(huge) });
    expect(await adapter.readCommitChanges({ fromSha: FROM, toSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'too-large',
    });
    expect(await adapter.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'too-large',
    });
  });
});
