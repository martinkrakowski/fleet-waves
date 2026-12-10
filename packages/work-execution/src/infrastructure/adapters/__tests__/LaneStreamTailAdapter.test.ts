import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { LaneStreamTailRequest } from '../../../application/ports/out/LaneStreamTailPort.out-port.js';
import { WATCH_BUFFER_LIMITS } from '../../../domain/watch-stream.js';
import {
  LaneStreamTailAdapter,
  readBoundedTailBytes,
} from '../LaneStreamTailAdapter.adapter.js';

const TMP_BASE = '/tmp/opencode';
const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const LOG_NAME = `${RUN_ID}.log`;
const created: string[] = [];

async function makeRoot(): Promise<string> {
  await fs.mkdir(TMP_BASE, { recursive: true });
  const root = await fs.mkdtemp(join(TMP_BASE, 'lane-tail-'));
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

  it('replaces leading base64-shaped lines with [REDACTED:private-key-body] when the window is truncated', async () => {
    const root = await makeRoot();
    const body = 'QUJD'.repeat(16);
    await writeLog(root, `drop-me-partial\n${body}\n${body}\n${body}\nend\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 204, maxLines: 4 });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: [
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
      ],
      nextCursor: 215,
      eof: true,
    });
  });

  it('redacts base64-shaped lines following PEM headers when a truncated window starts at Proc-Type', async () => {
    const root = await makeRoot();
    const body = 'QUJD'.repeat(16);
    const tail = `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${body}\n${body}\nafter\n`;
    await writeLog(root, `drop-me-partial\n${tail}`);
    const adapter = new LaneStreamTailAdapter({
      rootDir: root,
      maxBytes: Buffer.byteLength(tail) + 1,
      maxLines: 10,
    });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: [
        'Proc-Type: 4,ENCRYPTED',
        'DEK-Info: AES-128-CBC,0123456789ABCDEF',
        '',
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        'after',
      ],
      nextCursor: Buffer.byteLength(`drop-me-partial\n${tail}`),
      eof: true,
    });
    expect(JSON.stringify(result)).not.toContain(body);
  });

  it('redacts a short leading base64-shaped line when the truncated window has no full-width body line or END marker', async () => {
    const root = await makeRoot();
    const finalLine = 'QUJDREVG';
    await writeLog(root, `drop-me-partial\n${finalLine}\nafter\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 20, maxLines: 5 });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: ['[REDACTED:private-key-body]', 'after'],
      nextCursor: 31,
      eof: true,
    });
    expect(JSON.stringify(result)).not.toContain(finalLine);
  });

  it('redacts a leading base64-shaped line shorter than four characters in a truncated window', async () => {
    const root = await makeRoot();
    await writeLog(root, 'drop-me-partial\nabc\nafter\n');
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 11, maxLines: 5 });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: ['[REDACTED:private-key-body]', 'after'],
      nextCursor: 26,
      eof: true,
    });
    expect(JSON.stringify(result)).not.toContain('abc');
  });

  it('redacts a PEM body whose short final base64 line starts a truncated window', async () => {
    const root = await makeRoot();
    const body = 'QUJD'.repeat(16);
    const finalLine = 'QUJDREVG';
    await writeLog(root, `drop-me-partial\n${body}\n${body}\n${finalLine}\nafter\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 150, maxLines: 5 });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: [
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        'after',
      ],
      nextCursor: 161,
      eof: true,
    });
    expect(JSON.stringify(result)).not.toContain(finalLine);
  });

  it('redacts a lone short base64 line closed by the END marker in a truncated window', async () => {
    const root = await makeRoot();
    const finalLine = 'QUJDREVG';
    const end = '-----END ' + 'RSA PRIVATE KEY-----';
    await writeLog(root, `drop-me-partial\n${finalLine}\n${end}\nafter\n`);
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 50, maxLines: 5 });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: ['[REDACTED:private-key-body]', end, 'after'],
      nextCursor: 61,
      eof: true,
    });
    expect(JSON.stringify(result)).not.toContain(finalLine);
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
      end,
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

  it('redacts a run of short base64-shaped lines and a trailing-space line in a truncated window', async () => {
    const root = await makeRoot();
    await writeLog(root, 'drop-me-partial\nQUJD\nREVG\nR0hJ  \nSktM\nafter words\n');
    const adapter = new LaneStreamTailAdapter({ rootDir: root, maxBytes: 40, maxLines: 10 });

    const result = await adapter.tailLaneStream({ runId: RUN_ID });

    expect(result).toEqual({
      outcome: 'ok',
      lines: [
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        '[REDACTED:private-key-body]',
        'after words',
      ],
      nextCursor: 50,
      eof: true,
    });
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
      lines: ['[REDACTED:private-key-body]', '[REDACTED:private-key-body]', 'after'],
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
    for (const rootDir of ['/', '//', 'relative/dir', './here', '/tmp/opencode/../etc']) {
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
