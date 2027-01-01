// What is in a watch log after an append that did not end well, on the real file
// system. `prlimit` sets the file size limit of this test process, so the kernel
// itself cuts a write short and refuses the next one, as a full disk does.
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  WatchLogReadRequest,
  WatchLogSourcePort,
} from '../../../application/ports/out/WatchLogSourcePort.out-port.js';
import { SyncWatchLogsUseCase } from '../../../application/use-cases/SyncWatchLogsUseCase.use-case.js';
import { WatchLogWriterAdapter, type WatchLogOpen } from '../WatchLogWriterAdapter.adapter.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CAP_BYTES = 2_097_152;
const CUT_SIGN = '[watch log cut: size limit]\n';
const BEFORE = 'before\n';
/** Characters of two, three and four bytes. */
const PIECE = 'é€😀 end\n';
const PIECE_BYTES = Buffer.byteLength(PIECE);
const onLinux = process.platform === 'linux';

function prlimit(...args: readonly string[]): string {
  return execFileSync('prlimit', ['--pid', String(process.pid), ...args], { encoding: 'utf8' }).trim();
}

/** No file of this process grows past `bytes` while `work` runs. */
async function withFileLimit<T>(bytes: number, work: () => Promise<T>): Promise<T> {
  const soft = prlimit('--fsize', '--output', 'SOFT', '--noheadings', '--raw');
  prlimit(`--fsize=${bytes}:`);
  try {
    return await work();
  } finally {
    prlimit(`--fsize=${soft}:`);
  }
}

/** A lane log that only grows, read in windows of whole lines. */
class LaneLog implements WatchLogSourcePort {
  text = Buffer.alloc(0);

  add(text: string): void {
    this.text = Buffer.concat([this.text, Buffer.from(text)]);
  }

  async readNew({ offset, maxBytes }: WatchLogReadRequest) {
    const window = this.text.subarray(offset, offset + maxBytes);
    const lines = window.subarray(0, window.lastIndexOf(10) + 1);
    return {
      outcome: 'ok' as const,
      text: lines.toString('utf8'),
      skipped: '',
      nextOffset: offset + lines.length,
      reset: false,
      misaligned: false,
      overlong: false,
    };
  }

  async sizeOf() {
    return { outcome: 'none' as const };
  }
}

describe('a watch log after an interrupted append', () => {
  let state: string;
  let log: string;
  let lane: LaneLog;
  let sync: (session?: string) => ReturnType<SyncWatchLogsUseCase['syncWatchLogs']>;

  /** A new process: nothing is remembered but what is on the disk. */
  function start(open?: WatchLogOpen): void {
    const writer = new WatchLogWriterAdapter({ rootDir: join(state, 'watch-logs'), ...(open && { open }) });
    const useCase = new SyncWatchLogsUseCase({ writer, source: lane, nowMs: () => 0 });
    sync = (sessionId = 'ses_1') =>
      useCase.syncWatchLogs({ runs: [{ runId: RUN_ID, host: 'h', worktreePath: '/w', sessionId }] });
  }

  beforeEach(async () => {
    state = await fs.mkdtemp(join(tmpdir(), 'watch-interrupted-'));
    log = join(state, 'watch-logs', `${RUN_ID}.log`);
    lane = new LaneLog();
    lane.add(BEFORE);
    start();
  });

  afterEach(async () => {
    await fs.rm(state, { recursive: true, force: true });
  });

  it('holds every line once after full writes', async () => {
    expect((await sync()).synced).toBe(1);
    lane.add(PIECE);
    expect((await sync()).synced).toBe(1);
    expect((await sync()).synced).toBe(0);
    expect(await fs.readFile(log, 'utf8')).toBe(BEFORE + PIECE);
  });

  it.runIf(onLinux).each(Array.from({ length: PIECE_BYTES }, (_unused, index) => index))(
    'holds every byte once after the file system took only %i bytes of a piece',
    async (taken) => {
      await sync();
      lane.add(PIECE);
      const limit = BEFORE.length + taken;
      const stopped = Buffer.from(BEFORE + PIECE).subarray(0, limit);

      // The second call finds the disk still full and changes nothing.
      for (let call = 0; call < 2; call += 1) {
        const result = await withFileLimit(limit, () => sync());
        expect(result).toMatchObject({ errors: 1, synced: 0 });
        expect(await fs.readFile(log)).toEqual(stopped);
      }

      lane.add('later\n');
      expect(await sync()).toMatchObject({ errors: 0, synced: 1, restarted: 0 });
      expect(await sync()).toMatchObject({ errors: 0, restarted: 0 });
      expect(await fs.readFile(log, 'utf8')).toBe(`${BEFORE}${PIECE}later\n`);
    },
  );

  it.runIf(onLinux)('goes on after a second stop inside the rest of a piece', async () => {
    await sync();
    lane.add(PIECE);
    for (const taken of [1, 4, 8]) {
      await withFileLimit(BEFORE.length + taken, () => sync());
      expect((await fs.stat(log)).size).toBe(BEFORE.length + taken);
    }
    await sync();
    expect(await fs.readFile(log, 'utf8')).toBe(BEFORE + PIECE);
  });

  it.each([0, 4, PIECE_BYTES])('holds every byte once after a write that failed behind %i bytes', async (taken) => {
    let failing = false;
    start(async (path, flags, mode) => {
      const handle = await fs.open(path, flags, mode);
      const real = handle.write.bind(handle);
      handle.write = (async (bytes: Uint8Array) => {
        if (!failing) return real(bytes);
        if (taken > 0) await real(bytes.subarray(0, taken));
        throw Object.assign(new Error('no answer'), { code: 'EIO' });
      }) as FileHandle['write'];
      return handle;
    });
    await sync();
    lane.add(PIECE);

    failing = true;
    expect(await sync()).toMatchObject({ errors: 1, synced: 0 });
    expect((await fs.stat(log)).size).toBe(BEFORE.length + taken);
    failing = false;

    lane.add('later\n');
    expect(await sync()).toMatchObject({ errors: 0, synced: 1, restarted: 0 });
    expect(await sync()).toMatchObject({ errors: 0, restarted: 0 });
    expect(await fs.readFile(log, 'utf8')).toBe(`${BEFORE}${PIECE}later\n`);
  });

  it.runIf(onLinux)('finishes the piece of the old session before it reads a new one', async () => {
    await sync();
    lane.add(PIECE);
    await withFileLimit(BEFORE.length + 3, () => sync());

    lane.text = Buffer.from('new session\n');
    await sync('ses_2');
    await sync('ses_2');
    expect(await fs.readFile(log, 'utf8')).toBe(`${BEFORE}${PIECE}new session\n`);
  });

  it.each([
    ['removed', null],
    ['replaced by a shorter one', 'x\n'],
    ['replaced by a longer one', 'another file\n'],
  ])('copies the log again from zero after it was %s', async (_label, content) => {
    await sync();
    await fs.rm(log);
    if (content !== null) await fs.writeFile(log, content, { mode: 0o600 });

    lane.add(PIECE);
    await sync();
    expect(await fs.readFile(log, 'utf8')).toBe(BEFORE + PIECE);
  });

  it.runIf(onLinux)('copies the log again from zero when the process restarts behind a part of a piece', async () => {
    await sync();
    lane.add(PIECE);
    await withFileLimit(BEFORE.length + 3, () => sync());

    start();
    expect((await sync()).restarted).toBe(1);
    expect(await fs.readFile(log, 'utf8')).toBe(BEFORE + PIECE);
  });

  it.runIf(onLinux)('keeps the cap of the log when its pieces stop halfway', async () => {
    const line = `${'lane é '.repeat(100)}\n`;
    lane.add(line.repeat(Math.ceil((CAP_BYTES * 1.1) / Buffer.byteLength(line))));
    // Every fourth call stops 1001 bytes behind the end of the log.
    for (let call = 0; call < 60; call += 1) {
      const size = call === 0 ? 0 : (await fs.stat(log)).size;
      await (call % 4 === 3 ? withFileLimit(size + 1001, () => sync()) : sync());
    }

    const text = await fs.readFile(log);
    expect(text.length).toBeLessThanOrEqual(CAP_BYTES);
    const body = text.subarray(0, text.length - CUT_SIGN.length);
    expect(text.subarray(body.length).toString()).toBe(CUT_SIGN);
    expect(body.equals(lane.text.subarray(0, body.length))).toBe(true);
    expect(CAP_BYTES - text.length).toBeLessThan(Buffer.byteLength(line));
  });
});
