import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LaneStreamTailRequest } from '../../../application/ports/out/LaneStreamTailPort.out-port.js';
import { WATCH_BUFFER_LIMITS } from '../../../domain/watch-stream.js';
import {
  LaneStreamTailAdapter,
  LOOKBACK_BYTES,
  readBoundedTailBytes,
} from '../LaneStreamTailAdapter.adapter.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const LOG_NAME = `${RUN_ID}.log`;
const created: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'lane-tail-'));
  created.push(root);
  return root;
}

async function writeLog(root: string, content: string): Promise<void> {
  await fs.writeFile(join(root, LOG_NAME), content);
}

function numberedLines(count: number): string {
  let text = '';
  for (let index = 0; index < count; index += 1) {
    text += `line-${String(index).padStart(4, '0')}\n`;
  }
  return text;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('LaneStreamTailAdapter', () => {
  it('returns all lines from offset 0 with nextCursor equal to fileSize for a small log file', async () => {
    const root = await makeRoot();
    const content = 'one\ntwo\nthree\n';
    await writeLog(root, content);
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: ['one', 'two', 'three'],
      nextCursor: Buffer.byteLength(content),
      eof: true,
    });
  });

  it('handles an empty log file and returns empty lines with nextCursor 0', async () => {
    const root = await makeRoot();
    await writeLog(root, '');
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({ outcome: 'ok', lines: [], nextCursor: 0, eof: true });
  });

  it('reads only the last maxBytes from an oversized file, drops the partial first line, and caps at maxLines', async () => {
    const root = await makeRoot();
    await writeLog(root, numberedLines(50));
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 105, maxLines: 3 });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: ['line-0047', 'line-0048', 'line-0049'],
      nextCursor: 500,
      eof: true,
    });
  });

  it('pages forward from a cursor returning the first maxLines lines, nextCursor after the last returned line, and eof', async () => {
    const root = await makeRoot();
    await writeLog(root, numberedLines(4));
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxLines: 3 });

    const first = await adapter.tailLaneStream({ runId: RUN_ID, cursor: 0 });

    expect(first).toEqual({
      outcome: 'ok',
      lines: ['line-0000', 'line-0001', 'line-0002'],
      nextCursor: 30,
      eof: false,
    });
    if (first.outcome !== 'ok') {
      return;
    }
    expect(first.nextCursor).toBeLessThan(40);

    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: first.nextCursor })).toEqual({
      outcome: 'ok',
      lines: ['line-0003'],
      nextCursor: 40,
      eof: true,
    });
  });

  it('returns cursor-expired with earliestCursor when cursor predates the retained window, exceeds fileSize, or is not on a line boundary', async () => {
    const root = await makeRoot();
    await writeLog(root, numberedLines(50));
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 105, maxLines: 3 });

    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: 399 })).toEqual({
      outcome: 'cursor-expired',
      earliestCursor: 400,
    });
    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: 501 })).toEqual({
      outcome: 'cursor-expired',
      earliestCursor: 400,
    });
    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: 405 })).toEqual({
      outcome: 'cursor-expired',
      earliestCursor: 400,
    });
  });

  it('redacts a private-key body inside an untruncated window and keeps the END line', async () => {
    const root = await makeRoot();
    const begin = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
    const end = '-----END ' + 'RSA PRIVATE KEY-----';
    const body = 'QUJD'.repeat(16);
    await writeLog(root, `start\n${begin}\n${body}\n${body}\n${end}\nafter\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result.outcome).toBe('ok');
    if (result.outcome !== 'ok') {
      return;
    }
    expect(result.lines.slice(2)).toEqual([
      '[REDACTED:private-key-body]',
      '[REDACTED:private-key-body]',
      '-----END PRIVATE KEY-----',
      'after',
    ]);
    expect(JSON.stringify(result)).not.toContain(body);
    expect(result.eof).toBe(true);
  });

  it('redacts secret-shaped spans in tailed lines via sanitizeWatchLines without echoing secrets', async () => {
    const root = await makeRoot();
    const secret = 'gh' + 'p_' + 'x'.repeat(36);
    await writeLog(root, `before ${secret} after\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result.outcome).toBe('ok');
    if (result.outcome !== 'ok') {
      return;
    }
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toContain('[REDACTED:');
    expect(result.lines[0]).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('returns not-found when the run log file does not exist', async () => {
    const root = await makeRoot();
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    expect(await adapter.tailLaneStream({ runId: RUN_ID })).toEqual({ outcome: 'not-found' });
  });

  it('refuses symlinks via O_NOFOLLOW and realpath root confinement as unavailable unreadable', async () => {
    const root = await makeRoot();
    await fs.writeFile(join(root, 'real.log'), 'one\n');
    await fs.symlink('real.log', join(root, LOG_NAME));
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    expect(await adapter.tailLaneStream({ runId: RUN_ID })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable',
    });

    const otherRoot = await makeRoot();
    const confined = await readBoundedTailBytes(join(root, 'real.log'), {
      rootDir: otherRoot,
      maxBytes: 100,
    });
    expect(confined).toEqual({ kind: 'unreadable' });
  });

  it('refuses non-regular files such as directories or FIFOs as unavailable unreadable', async () => {
    const dirRoot = await makeRoot();
    await fs.mkdir(join(dirRoot, LOG_NAME));
    const dirAdapter = new LaneStreamTailAdapter({ rootDir: dirRoot });
    expect(await dirAdapter.tailLaneStream({ runId: RUN_ID })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable',
    });

    const fifoRoot = await makeRoot();
    execFileSync('mkfifo', [join(fifoRoot, LOG_NAME)]);
    const fifoAdapter = new LaneStreamTailAdapter({ rootDir: fifoRoot });
    expect(await fifoAdapter.tailLaneStream({ runId: RUN_ID })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable',
    });
  });

  it('returns unavailable timeout when the reader exceeds readTimeoutMs via Promise.race', async () => {
    const root = await makeRoot();
    await writeLog(root, 'one\n');
    const adapter = new LaneStreamTailAdapter({
      rootDir: root,
      readTimeoutMs: 1,
      reader: () => new Promise<never>(() => undefined),
    });

    expect(await adapter.tailLaneStream({ runId: RUN_ID })).toEqual({
      outcome: 'unavailable',
      reason: 'timeout',
    });
  });

  it('returns unavailable transport-error when the injected reader rejects', async () => {
    const root = await makeRoot();
    const adapter = new LaneStreamTailAdapter({
      rootDir: root,
      reader: async () => {
        throw new Error('reader failed');
      },
    });

    expect(await adapter.tailLaneStream({ runId: RUN_ID })).toEqual({
      outcome: 'unavailable',
      reason: 'transport-error',
    });
  });

  it('refuses null, throwing-getter, Proxy, and malformed requests as unavailable unreadable', async () => {
    const root = await makeRoot();
    await writeLog(root, 'one\n');
    const adapter = new LaneStreamTailAdapter({ rootDir: root });
    const hostile: unknown[] = [
      null,
      undefined,
      {
        get runId(): string {
          throw new Error('getter failed');
        },
      },
      new Proxy({ runId: RUN_ID }, {}),
      { runId: 'not-a-run' },
      { runId: RUN_ID, cursor: -1 },
      { runId: RUN_ID, cursor: 1.5 },
      { runId: RUN_ID, extra: true },
    ];
    for (const request of hostile) {
      expect(await adapter.tailLaneStream(request as LaneStreamTailRequest)).toEqual({
        outcome: 'unavailable',
        reason: 'unreadable',
      });
    }

    const traversal = new LaneStreamTailAdapter({
      rootDir: root,
      fileForRunId: () => '../escape.log',
    });
    expect(await traversal.tailLaneStream({ runId: RUN_ID })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable',
    });
  });

  it('throws on invalid adapter options such as empty rootDir or non-positive bounds', async () => {
    const root = await makeRoot();
    const invalid: unknown[] = [
      { rootDir: '' },
      { rootDir: '   ' },
      { rootDir: root, maxBytes: 0 },
      { rootDir: root, maxBytes: 1.5 },
      { rootDir: root, maxBytes: WATCH_BUFFER_LIMITS.maxBytes + 1 },
      { rootDir: root, maxLines: -1 },
      { rootDir: root, maxLines: WATCH_BUFFER_LIMITS.maxLines + 1 },
      { rootDir: root, readTimeoutMs: 0 },
      { rootDir: root, fileForRunId: 'not-a-function' },
    ];
    for (const options of invalid) {
      expect(
        () => new LaneStreamTailAdapter(options as ConstructorParameters<typeof LaneStreamTailAdapter>[0]),
      ).toThrow(Error);
    }
  });

  it('redacts a body that starts a cursor page inside a private-key block', async () => {
    const root = await makeRoot();
    const begin = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
    const body = 'QUJD'.repeat(16);
    const head = `${begin}\n${body}\n`;
    await writeLog(root, `${head}${body}\nQUJDREVG\nafter\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    const result = await adapter.tailLaneStream({ runId: RUN_ID, cursor: Buffer.byteLength(head) });

    expect(result).toMatchObject({
      outcome: 'ok',
      lines: ['[REDACTED:private-key-body]', '[REDACTED:private-key-body]', '[REDACTED:private-key-body]'],
    });
    expect(JSON.stringify(result)).not.toContain(body);
  });

  it('redacts block lines after a BEGIN line that carries a prefix', async () => {
    const root = await makeRoot();
    const begin = 'x ' + '-----BEGIN ' + 'EC PRIVATE KEY----- ';
    const body = 'QUJD'.repeat(16);
    await writeLog(root, `${begin}\n${body}\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(JSON.stringify(result)).not.toContain(body);
  });
});

describe('LaneStreamTailAdapter path confinement', () => {
  it('refuses a filesystem-root, relative or parent-segment rootDir by throwing', () => {
    for (const rootDir of ['/', '//', 'relative/dir', './here', '/var/../etc']) {
      expect(() => new LaneStreamTailAdapter({ rootDir })).toThrow(Error);
    }
  });

  it('refuses a relative file path, a parent segment and a file outside the root', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await fs.writeFile(join(outside, 'x.log'), 'secret-line\n');
    await fs.writeFile(join(root, 'a.log'), 'one\n');
    const options = { rootDir: root, maxBytes: 100 };

    expect(await readBoundedTailBytes('a.log', options)).toEqual({ kind: 'unreadable' });
    expect(await readBoundedTailBytes(`${root}/../${outside.split('/').pop()}/x.log`, options)).toEqual({
      kind: 'unreadable',
    });
    expect(await readBoundedTailBytes(join(outside, 'x.log'), options)).toEqual({ kind: 'unreadable' });
    expect(await readBoundedTailBytes(join(root, 'a.log'), { ...options, rootDir: 'relative' })).toEqual({
      kind: 'unreadable',
    });
    expect(await readBoundedTailBytes(join(root, 'a.log'), { ...options, rootDir: '/' })).toEqual({
      kind: 'unreadable',
    });
  });

  it('refuses a log reached through a directory symlink that leaves the root', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await fs.writeFile(join(outside, 'x.log'), 'secret-line\n');
    await fs.symlink(outside, join(root, 'linkdir'));

    expect(await readBoundedTailBytes(join(root, 'linkdir', 'x.log'), { rootDir: root, maxBytes: 100 })).toEqual({
      kind: 'unreadable',
    });
  });

  it('refuses a root that is a symlink to the filesystem root', async () => {
    const base = await makeRoot();
    await fs.symlink('/', join(base, 'rootlink'));
    await fs.writeFile(join(base, 'a.log'), 'one\n');

    expect(
      await readBoundedTailBytes(join(base, 'rootlink', base, 'a.log'), {
        rootDir: join(base, 'rootlink'),
        maxBytes: 100,
      }),
    ).toEqual({ kind: 'unreadable' });
  });
});

const BEGIN = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const END = '-----END ' + 'RSA PRIVATE KEY-----';
const BODY = 'QUJD'.repeat(16);
const MARK = '[REDACTED:private-key-body]';
const END_OUT = '-----END PRIVATE KEY-----';
const BEGIN_OUT = '-----[REDACTED:private-key-block]-----';

/**
 * Writes `prefix` then `windowText` and tails with a byte bound that cuts the
 * read inside the prefix's last line, so the window is exactly `windowText`.
 */
async function tailWindow(prefix: string, windowText: string): Promise<string[]> {
  const root = await makeRoot();
  await writeLog(root, prefix + windowText);
  const adapter = new LaneStreamTailAdapter({
    rootDir: root,
    maxBytes: Buffer.byteLength(windowText) + 2,
    maxLines: 500,
  });
  const result = await adapter.tailLaneStream({ runId: RUN_ID });
  if (result.outcome !== 'ok') {
    throw new Error('expected ok');
  }
  return [...result.lines];
}

function expectNoBody(lines: readonly string[]): void {
  expect(JSON.stringify(lines)).not.toContain(BODY);
}

describe('LaneStreamTailAdapter key-block state', () => {
  it('replaces indented body lines of a window cut inside a block, closed by END', async () => {
    const lines = await tailWindow('drop\n', `  ${BODY}\n  ${BODY}\n${END}\nafter\n`);
    expect(lines).toEqual([MARK, MARK, END_OUT, 'after']);
  });

  it('replaces log-prefixed body lines of a window cut inside a block, closed by END', async () => {
    const lines = await tailWindow(
      'drop\n',
      `2026-12-10T00:00Z ${BODY}\n2026-12-10T00:00Z ${BODY}\n2026-12-10T00:00Z ${END}\nafter\n`,
    );
    expect(lines.slice(0, 2)).toEqual([MARK, MARK]);
    expectNoBody(lines);
    expect(lines[3]).toBe('after');
  });

  it('replaces every line after a space-only separator following headers', async () => {
    const prefix = `${BEGIN}\nstart-of-block-line\n`;
    const lines = await tailWindow(
      prefix,
      `Proc-Type: 4,ENCRYPTED\nDEK-Info: X\n \n${BODY}\n${BODY}\n${END}\nafter\n`,
    );
    expect(lines).toEqual([MARK, MARK, MARK, MARK, MARK, END_OUT, 'after']);
  });

  it('replaces every line after a separator ending in a doubled carriage return', async () => {
    const prefix = `${BEGIN}\nstart-of-block-line\n`;
    const lines = await tailWindow(
      prefix,
      `Proc-Type: 4,ENCRYPTED\nDEK-Info: X\n\r\r\n${BODY}\n${BODY}\n${END}\nafter\n`,
    );
    expect(lines).toEqual([MARK, MARK, MARK, MARK, MARK, END_OUT, 'after']);
  });

  it('replaces indented and prefixed header lines and the body after them', async () => {
    const prefix = `${BEGIN}\nstart-of-block-line\n`;
    const lines = await tailWindow(
      prefix,
      `  Proc-Type: 4,ENCRYPTED\nts DEK-Info: X\n\n${BODY}\n${END}\nafter\n`,
    );
    expect(lines).toEqual([MARK, MARK, MARK, MARK, END_OUT, 'after']);
  });

  it('opens a block on a BEGIN marker that is not the first token, in an untruncated window', async () => {
    const root = await makeRoot();
    const begin = '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----';
    const end = '---- END SSH2 ENCRYPTED PRIVATE KEY ----';
    await writeLog(root, `start\n${begin}\n${BODY}\n${BODY}\n${end}\nafter\n`);
    const result = await new LaneStreamTailAdapter({ rootDir: root }).tailLaneStream({ runId: RUN_ID });
    expect(result).toMatchObject({ outcome: 'ok', lines: ['start', BEGIN_OUT, MARK, MARK, END_OUT, 'after'] });
  });

  it('replaces every line up to END when the block begins before the window but inside the lookback', async () => {
    const prefix = `${BEGIN}\n${BODY}\nplain-partial-line\n`;
    const lines = await tailWindow(
      prefix,
      `    ${BODY}\nts: ${BODY}\n \n${BODY}\r\nabc\nQQ\n${END}\nafter\n`,
    );
    expect(lines).toEqual([MARK, MARK, MARK, MARK, MARK, MARK, END_OUT, 'after']);
  });

  it('replaces nothing in a window after a block that closed before it, even base64-looking lines', async () => {
    const prefix = `${BEGIN}\n${BODY}\n${END}\nplain-partial-line\n`;
    const lines = await tailWindow(prefix, `${BODY}\n${BODY}\nplain\n`);
    expect(lines).toEqual([BODY, BODY, 'plain']);
  });

  it('replaces every earlier line of the window when END is met and its BEGIN lies beyond the lookback', async () => {
    const filler = `${'x'.repeat(100)}\n`.repeat(Math.ceil(LOOKBACK_BYTES / 101) + 50);
    const prefix = `${BEGIN}\n${BODY}\n${filler}`;
    const lines = await tailWindow(prefix, `${BODY}\nplain-looking\n  ${BODY}\n${END}\nafter\n`);
    expect(lines).toEqual([MARK, MARK, MARK, END_OUT, 'after']);
  });

  it('handles two blocks in one window and keeps the text between them', async () => {
    const root = await makeRoot();
    await writeLog(
      root,
      `a\n${BEGIN}\n${BODY}\n${END}\nbetween\n${BEGIN}\n  ${BODY}\n${END}\nz\n`,
    );
    const result = await new LaneStreamTailAdapter({ rootDir: root }).tailLaneStream({ runId: RUN_ID });
    expect(result).toMatchObject({
      outcome: 'ok',
      lines: ['a', BEGIN_OUT, MARK, END_OUT, 'between', BEGIN_OUT, MARK, END_OUT, 'z'],
    });
  });

  it('replaces the body of a cursor page that starts inside a block', async () => {
    const root = await makeRoot();
    const head = `${BEGIN}\n${BODY}\n`;
    await writeLog(root, `${head}  ${BODY}\nshort\n${END}\nafter\n`);
    const result = await new LaneStreamTailAdapter({ rootDir: root }).tailLaneStream({
      runId: RUN_ID,
      cursor: Buffer.byteLength(head),
    });
    expect(result).toMatchObject({ outcome: 'ok', lines: [MARK, MARK, END_OUT, 'after'] });
  });

  it('replaces everything after a BEGIN with no END to the end of the window', async () => {
    const root = await makeRoot();
    await writeLog(root, `a\n${BEGIN}\n${BODY}\nprose line\n\n  x\n`);
    const result = await new LaneStreamTailAdapter({ rootDir: root }).tailLaneStream({ runId: RUN_ID });
    expect(result).toMatchObject({ outcome: 'ok', lines: ['a', BEGIN_OUT, MARK, MARK, MARK, MARK] });
  });
});

describe('LaneStreamTailAdapter unterminated tail', () => {
  it('leaves an unterminated final fragment for a later read', async () => {
    const root = await makeRoot();
    await writeLog(root, 'a\nb');
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    expect(await adapter.tailLaneStream({ runId: RUN_ID })).toEqual({
      outcome: 'ok',
      lines: ['a'],
      nextCursor: 2,
      eof: false,
    });
    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: 0 })).toEqual({
      outcome: 'ok',
      lines: ['a'],
      nextCursor: 2,
      eof: false,
    });

    await fs.appendFile(join(root, LOG_NAME), 'c\n');

    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: 2 })).toEqual({
      outcome: 'ok',
      lines: ['bc'],
      nextCursor: 5,
      eof: true,
    });
  });
});

describe('LaneStreamTailAdapter handle identity', () => {
  it('refuses a file whose opened handle differs from the checked path', async () => {
    const root = await makeRoot();
    await writeLog(root, 'one\n');
    const real = await fs.lstat(join(root, LOG_NAME));
    vi.spyOn(fs, 'lstat').mockResolvedValue({
      ...real,
      isSymbolicLink: () => false,
      isFile: () => true,
      dev: real.dev,
      ino: real.ino + 1,
    } as unknown as Awaited<ReturnType<typeof fs.lstat>>);

    expect(await readBoundedTailBytes(join(root, LOG_NAME), { rootDir: root, maxBytes: 100 })).toEqual({
      kind: 'unreadable',
    });
  });

  it('checks confinement before opening the file', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await fs.writeFile(join(outside, 'x.log'), 'secret-line\n');
    const open = vi.spyOn(fs, 'open');

    expect(await readBoundedTailBytes(join(outside, 'x.log'), { rootDir: root, maxBytes: 100 })).toEqual({
      kind: 'unreadable',
    });
    expect(open).not.toHaveBeenCalled();
  });
});

describe('LaneStreamTailAdapter marker scan', () => {
  it('handles a 256 KiB line of repeated BEGIN words in the window without a long scan', async () => {
    const root = await makeRoot();
    await writeLog(root, `${'BEGIN '.repeat(Math.ceil(LOOKBACK_BYTES / 6))}\nafter\n`);
    const started = Date.now();
    const result = await new LaneStreamTailAdapter({ rootDir: root }).tailLaneStream({ runId: RUN_ID });
    expect(result).toMatchObject({ outcome: 'ok' });
    // Takes milliseconds; a scan that starts again at each BEGIN takes about half a minute.
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('handles a 256 KiB line of repeated BEGIN words in the lookback region without a long scan', async () => {
    const root = await makeRoot();
    // Just short of the region, so that the whole line lies in it: the first line of a region that is cut is dropped.
    const huge = `${'BEGIN '.repeat(Math.floor(LOOKBACK_BYTES / 6) - 10)}\n`;
    await writeLog(root, `${huge}tail-one\ntail-two\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 30, maxLines: 5 });
    const started = Date.now();
    const result = await adapter.tailLaneStream({ runId: RUN_ID });
    expect(result).toMatchObject({ outcome: 'ok', lines: ['tail-one', 'tail-two'] });
    // Takes milliseconds; a scan that starts again at each BEGIN takes about half a minute.
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('bounds the marker reach to 64 characters and accepts the known forms', async () => {
    const root = await makeRoot();
    const far = `BEGIN ${'1'.repeat(100)} PRIVATE KEY`;
    const forms = [
      'BEGIN OPENSSH PRIVATE KEY',
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----',
      `2026-12-10T00:00Z ${BEGIN}`,
    ];
    await writeLog(root, `${far}\n${BODY}\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root });
    expect(await adapter.tailLaneStream({ runId: RUN_ID })).toMatchObject({ lines: [far, BODY] });
    for (const form of forms) {
      await writeLog(root, `${form}\n${BODY}\n`);
      const result = await adapter.tailLaneStream({ runId: RUN_ID });
      expect(result).toMatchObject({ outcome: 'ok' });
      expect(JSON.stringify(result)).not.toContain(BODY);
    }
  });

  it('replaces the whole window when the block began in the lookback and has no END in the window', async () => {
    const lines = await tailWindow(`${BEGIN}\nplain-partial-line\n`, `  ${BODY}\nshort\n\n${BODY}\n`);
    expect(lines).toEqual([MARK, MARK, MARK, MARK]);
  });
});

describe('LaneStreamTailAdapter canonical marker lines', () => {
  const SECRET = 'MIIE' + 'QUJD'.repeat(40);

  async function tailText(text: string): Promise<string[]> {
    const root = await makeRoot();
    await writeLog(root, text);
    const result = await new LaneStreamTailAdapter({ rootDir: root }).tailLaneStream({ runId: RUN_ID });
    if (result.outcome !== 'ok') {
      throw new Error('expected ok');
    }
    expect(JSON.stringify(result.lines)).not.toContain(SECRET);
    return [...result.lines];
  }

  it('removes the body of a key printed on one line and leaves the neighbours alone', async () => {
    const json = `{"k":"-----BEGIN PRIVATE KEY-----\\n${SECRET}\\n-----END PRIVATE KEY-----\\n"}`;
    const lines = await tailText(`${BODY}\n${json}\nafter ${BODY}\n`);
    expect(lines).toEqual([BODY, END_OUT, `after ${BODY}`]);
  });

  it('replaces a header-plus-body line without END and every following line up to END', async () => {
    const lines = await tailText(`before\n${BEGIN} ${SECRET}\nnext\n${SECRET}\n${END}\nafter\n`);
    expect(lines).toEqual(['before', BEGIN_OUT, MARK, MARK, END_OUT, 'after']);
  });

  it('replaces a body-plus-END line inside a block and returns the lines after it', async () => {
    const lines = await tailText(`${BEGIN}\nx\n${SECRET} ${END}\nafter\n`);
    expect(lines).toEqual([BEGIN_OUT, MARK, END_OUT, 'after']);
  });

  it('stays inside after a line with END then BEGIN', async () => {
    const lines = await tailText(`${BEGIN}\nx\n${END} ${BEGIN}\n${SECRET}\nmore\n`);
    expect(lines).toEqual([BEGIN_OUT, MARK, BEGIN_OUT, MARK, MARK]);
  });

  it('renders log-prefixed header and footer as canonical lines', async () => {
    const lines = await tailText(`ts ${BEGIN}\n${SECRET}\nts2 ${END} trailing\n`);
    expect(lines).toEqual([BEGIN_OUT, MARK, END_OUT]);
  });

  it('renders an ordinary multi-line block as header marker, body placeholders and footer', async () => {
    const lines = await tailText(`${BEGIN}\n${SECRET}\n${SECRET}\n${END}\n`);
    expect(lines).toEqual([BEGIN_OUT, MARK, MARK, END_OUT]);
  });
});

describe('LaneStreamTailAdapter lookback and cursor contracts', () => {
  it('treats a block whose BEGIN lies further back than the lookback as closed', async () => {
    const root = await makeRoot();
    const filler = `${'f'.repeat(100)}\n`.repeat(Math.ceil(LOOKBACK_BYTES / 101) + 50);
    await writeLog(root, `${BEGIN}\n${filler}${BODY}\nplain\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 200, maxLines: 2 });

    expect(await adapter.tailLaneStream({ runId: RUN_ID })).toMatchObject({
      outcome: 'ok',
      lines: [BODY, 'plain'],
    });
  });

  it('returns cursor-expired when the file is shorter than the cursor', async () => {
    const root = await makeRoot();
    await writeLog(root, 'one\ntwo\nthree\n');
    const adapter = new LaneStreamTailAdapter({ rootDir: root });
    await writeLog(root, 'one\n');

    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: 8 })).toEqual({
      outcome: 'cursor-expired',
      earliestCursor: 0,
    });
  });

  it('returns cursor-expired when the cursor is not on a line boundary after the content changed', async () => {
    const root = await makeRoot();
    await writeLog(root, 'abcdefgh\nijkl\n');
    const adapter = new LaneStreamTailAdapter({ rootDir: root });

    expect(await adapter.tailLaneStream({ runId: RUN_ID, cursor: 4 })).toEqual({
      outcome: 'cursor-expired',
      earliestCursor: 0,
    });
  });
});
