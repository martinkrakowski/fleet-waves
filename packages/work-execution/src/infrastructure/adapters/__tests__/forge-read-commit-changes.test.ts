// ForgeReadAdapter's read-only reads for merge rules: commit changes and a file's
// first line. A partial or unreadable answer is unavailable with a fixed code;
// forge text never appears in a refusal.

import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import { ForgeReadAdapter, type ForgeReadAdapterOptions } from '../ForgeReadAdapter.adapter.js';

const FROM = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TO = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MERGE_BASE = 'cccccccccccccccccccccccccccccccccccccccc';

const CHANGES_JQ =
  '{mergeBaseSha: .merge_base_commit.sha, files: [.files[] | {path: .filename, status: .status, previousPath: .previous_filename}]}';
const FILE_JQ = '{type: .type, sha: .sha, encoding: .encoding, content: .content}';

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

function blobId(content: string): string {
  const bytes = Buffer.from(content, 'base64');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function filePayload(content: string): string {
  return JSON.stringify({ type: 'file', sha: blobId(content), encoding: 'base64', content });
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
        const encoded = Buffer.from(`// first\r\n${'second '.repeat(20)}`, 'utf8').toString('base64');
        // The forge wraps the text and ends it with a line feed.
        return ok(filePayload(encoded.replace(/.{1,60}/g, '$&\n')));
      },
    });

    expect(await adapter.readFileFirstLine({ path: 'a b/c#d.ts', atSha: TO })).toEqual({
      outcome: 'found',
      firstLine: '// first',
    });
    expect(calls).toEqual([['api', `repos/fleet/fleet-v2/contents/a%20b/c%23d.ts?ref=${TO}`, '--jq', FILE_JQ]]);

    expect(await adapter.readFileFirstLine({ path: 'a\u{1f600}.ts', atSha: TO })).toEqual({ outcome: 'found', firstLine: '// first' });
    expect(calls[1]?.[1]).toBe(`repos/fleet/fleet-v2/contents/a%F0%9F%98%80.ts?ref=${TO}`);

    const empty = makeAdapter({ runGh: async () => ok(filePayload(Buffer.from('', 'utf8').toString('base64'))) });
    expect(await empty.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({ outcome: 'found', firstLine: '' });

    const noNewline = makeAdapter({ runGh: async () => ok(filePayload(Buffer.from('only line', 'utf8').toString('base64'))) });
    expect(await noNewline.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
      outcome: 'found',
      firstLine: 'only line',
    });

    const thousand = 'x'.repeat(1000);
    const atLimit = makeAdapter({ runGh: async () => ok(filePayload(Buffer.from(thousand + '\nrest', 'utf8').toString('base64'))) });
    expect(await atLimit.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({ outcome: 'found', firstLine: thousand });

    const brokenAfter = makeAdapter({
      runGh: async () => ok(filePayload(Buffer.concat([Buffer.from('ok\n', 'utf8'), Buffer.from([0xff, 0xfe])]).toString('base64'))),
    });
    expect(await brokenAfter.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({ outcome: 'found', firstLine: 'ok' });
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

  // Two recorded answers of the forge for one public file and for a link to it. The link is a blob with the
  // text `../input.txt`; the forge gives the content of the target and the id of the link.
  it('refuses the content of another file that the forge gives for a link', async () => {
    const content = 'aGVsbG8gZnJvbSBpbnB1dC50eHQK\n';
    const answer = (sha: string) => JSON.stringify({ type: 'file', sha, encoding: 'base64', content });

    const file = makeAdapter({ runGh: async () => ok(answer('4c380537647f19dc7f5c679c23e31db5c34a51eb')) });
    expect(await file.readFileFirstLine({ path: 'test/fixtures/wasi/input.txt', atSha: TO })).toEqual({
      outcome: 'found',
      firstLine: 'hello from input.txt',
    });

    const link = makeAdapter({ runGh: async () => ok(answer('4a6d09bf82379f2369f664ac2ab83ff703c586ab')) });
    expect(await link.readFileFirstLine({ path: 'test/fixtures/wasi/subdir/input_link.txt', atSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-answer',
    });
  });

  it('tells a missing commit from a 404 that may be a missing repository', async () => {
    const answering = (stderr: string) => makeAdapter({ runGh: async () => ({ exitCode: 1, stdout: '', stderr }) });

    const noCommit = answering(`gh: No commit found for the ref ${TO} (HTTP 404)\n`);
    expect(await noCommit.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({ outcome: 'not-found' });

    const otherCommit = answering(`gh: No commit found for the ref ${FROM} (HTTP 404)\n`);
    expect(await otherCommit.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-failed',
    });

    // The same text for a missing file and for a missing repository.
    const missing = answering('gh: Not Found (HTTP 404)\n');
    expect(await missing.readFileFirstLine({ path: 'a.ts', atSha: TO })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-failed',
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

  it('refuses a cut answer and a file without base64 content', async () => {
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
      filePayload('not base64!!!'),
      JSON.stringify({ type: 'symlink', sha: blobId('eA=='), encoding: 'base64', content: 'eA==' }),
      JSON.stringify({ type: 'file', sha: blobId('eA=='), encoding: 'none', content: 'eA==' }),
      JSON.stringify({ type: 'file', sha: blobId('eA=='), encoding: 'base64', content: null }),
      JSON.stringify({ type: 'file', sha: blobId('eA=='), encoding: 'base64', content: 'eA==', extra: true }),
      JSON.stringify({ type: 'file', sha: null, encoding: 'base64', content: 'eA==' }),
      JSON.stringify({ type: 'file', encoding: 'base64', content: 'eA==' }),
      filePayload(Buffer.from('x'.repeat(1001) + '\n', 'utf8').toString('base64')),
      filePayload(Buffer.from([0xff, 0xfe]).toString('base64')),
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
