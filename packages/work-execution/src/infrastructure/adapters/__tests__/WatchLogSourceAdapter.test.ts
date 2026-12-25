import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { WatchLogReadRequest } from '../../../application/ports/out/WatchLogSourcePort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WatchLogSourceAdapter } from '../WatchLogSourceAdapter.adapter.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SESSION = 'ses_abc-123_X';
const HOST = 'lane-host';
const READ_SCRIPT =
  'dd if="$1" iflag=nofollow,nonblock,skip_bytes,count_bytes skip="$2" count="$3" status=none | base64 -w 0';
const created: string[] = [];

interface Call {
  readonly argv: readonly string[];
  readonly options: CommandRunOptions | undefined;
}

interface Fixture {
  readonly root: string;
  readonly worktree: string;
  readonly log: string;
  readonly calls: Call[];
  readonly adapter: WatchLogSourceAdapter;
  request(overrides?: Partial<Record<keyof WatchLogReadRequest, unknown>>): WatchLogReadRequest;
}

function adapterOver(executor: CommandExecutorPort, root: string): WatchLogSourceAdapter {
  return new WatchLogSourceAdapter({
    executorForHost: (host) => (host === HOST ? executor : null),
    worktreeRootForHost: () => root,
  });
}

/** A real worktree on disk, read through a recording local executor. */
async function fixture(content?: string | Buffer): Promise<Fixture> {
  const root = await fs.mkdtemp(join(tmpdir(), 'watch-source-'));
  created.push(root);
  const worktree = join(root, 'wt');
  await fs.mkdir(join(worktree, '.lane'), { recursive: true });
  const log = join(worktree, '.lane', `ocm-run.${SESSION}.log`);
  if (content !== undefined) await fs.writeFile(log, content);
  const calls: Call[] = [];
  const local = new LocalExecutor();
  const executor: CommandExecutorPort = {
    run: (argv, options) => {
      calls.push({ argv, options });
      return local.run(argv, options);
    },
  };
  return {
    root,
    worktree,
    log,
    calls,
    adapter: adapterOver(executor, root),
    request: (overrides = {}) =>
      ({
        runId: RUN_ID,
        host: HOST,
        worktreePath: worktree,
        sessionId: SESSION,
        offset: 0,
        maxBytes: 64,
        ...overrides,
      }) as WatchLogReadRequest,
  };
}

function ok(fields: {
  text?: string;
  skipped?: string;
  nextOffset: number;
  reset?: boolean;
  misaligned?: boolean;
  overlong?: boolean;
}) {
  return {
    outcome: 'ok',
    text: '',
    skipped: '',
    reset: false,
    misaligned: false,
    overlong: false,
    ...fields,
  };
}

function unavailable(reason: string) {
  return { outcome: 'unavailable', reason };
}

function answer(fields: Partial<CommandRunResult>): CommandRunResult {
  return { exitCode: 0, signal: null, stdout: '', stderr: '', ...fields };
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('WatchLogSourceAdapter', () => {
  it('reads the new bytes of the lane output file through the host executor', async () => {
    const f = await fixture('one\ntwo\n');

    expect(await f.adapter.readNew(f.request())).toEqual(ok({ text: 'one\ntwo\n', nextOffset: 8 }));
    await fs.appendFile(f.log, 'three\n');
    expect(await f.adapter.readNew(f.request({ offset: 8 }))).toEqual(
      ok({ text: 'three\n', nextOffset: 14 }),
    );
    expect(f.calls.at(-1)?.argv).toEqual(['sh', '-c', READ_SCRIPT, 'fleet-watch-read', f.log, '7', '7']);
    expect(f.calls.every((call) => call.options?.timeoutMs === 2000)).toBe(true);
  });

  it("answers none when the log is missing or the worktree is not on the executor's host", async () => {
    const f = await fixture();
    expect(await f.adapter.readNew(f.request())).toEqual({ outcome: 'none' });
    expect(await f.adapter.sizeOf(f.request())).toEqual({ outcome: 'none' });
    const elsewhere = f.request({ worktreePath: join(f.root, 'gone') });
    expect(await f.adapter.readNew(elsewhere)).toEqual({ outcome: 'none' });
  });

  it('refuses a linked, non-regular or foreign-owned file or folder without reading it', async () => {
    const f = await fixture();
    const target = join(f.root, 'target');
    await fs.writeFile(target, 'keep\n');
    const unsafe = unavailable('unsafe-source');

    for (const make of [
      () => fs.symlink(target, f.log),
      () => fs.mkdir(f.log),
      async () => void execFileSync('mkfifo', [f.log]),
    ]) {
      await make();
      expect(await f.adapter.readNew(f.request())).toEqual(unsafe);
      await fs.rm(f.log, { recursive: true });
    }

    await fs.rm(join(f.worktree, '.lane'), { recursive: true });
    await fs.mkdir(join(f.root, 'other'));
    await fs.writeFile(join(f.root, 'other', `ocm-run.${SESSION}.log`), 'keep\n');
    await fs.symlink(join(f.root, 'other'), join(f.worktree, '.lane'));
    expect(await f.adapter.readNew(f.request())).toEqual(unsafe);
    expect(f.calls.some((call) => call.argv[0] === 'sh')).toBe(false);

    const foreign = adapterOver(
      {
        run: async (argv) =>
          answer({ stdout: argv[0] === 'id' ? '1000\n' : '1000 41c0 1\n1000 41c0 1\n1001 8180 1\n' }),
      },
      f.root,
    );
    expect(await foreign.readNew(f.request())).toEqual(unsafe);
  });

  it('refuses a worktree or lane folder that is foreign-owned or not a folder', async () => {
    const f = await fixture();
    const folder = '1000 41c0 1';
    const log = '1000 8180 1';
    const cases = [
      ['1001 41c0 1', folder, log],
      [folder, '1001 41c0 1', log],
      ['1000 8180 1', folder, log],
      [folder, '1000 8180 1', log],
    ];
    for (const lines of cases) {
      const ran: string[] = [];
      const adapter = adapterOver(
        {
          run: async (argv) => {
            ran.push(argv[0] ?? '');
            return answer({ stdout: argv[0] === 'id' ? '1000\n' : `${lines.join('\n')}\n` });
          },
        },
        f.root,
      );
      expect(await adapter.readNew(f.request())).toEqual(unavailable('unsafe-source'));
      expect(ran).toEqual(['id', 'stat']);
    }
  });

  it('answers unavailable, not none, when the lane folder cannot be searched', async () => {
    const f = await fixture('x\n');
    const laneDir = join(f.worktree, '.lane');
    await fs.chmod(laneDir, 0o000);
    try {
      expect(await f.adapter.readNew(f.request())).toEqual(unavailable('command-failed'));
      expect(await f.adapter.sizeOf(f.request())).toEqual(unavailable('command-failed'));
    } finally {
      await fs.chmod(laneDir, 0o700);
    }
  });

  it('refuses a command that reports an error even with a zero exit code', async () => {
    const f = await fixture('x\n');
    const real = new LocalExecutor();
    for (const failing of ['id', 'stat', 'sh']) {
      const adapter = adapterOver(
        {
          run: async (argv, options) => {
            const run = await real.run(argv, options);
            return argv[0] === failing ? { ...run, error: 'spawn trouble' } : run;
          },
        },
        f.root,
      );
      expect(await adapter.readNew(f.request())).toEqual(unavailable('command-failed'));
    }
    const sized = adapterOver(
      { run: async () => answer({ stdout: '2\n', error: 'spawn trouble' }) },
      f.root,
    );
    expect(await sized.sizeOf(f.request())).toEqual(unavailable('command-failed'));
  });

  it('never moves nextOffset past the file end after an invalid byte', async () => {
    const f = await fixture(Buffer.from([0x61, 0xff, 0x0a]));
    expect(await f.adapter.readNew(f.request())).toEqual(ok({ text: 'a\uFFFD\n', nextOffset: 3 }));
    expect(await f.adapter.readNew(f.request({ offset: 3 }))).toEqual(ok({ nextOffset: 3 }));
  });

  it('waits on a character cut at the file end instead of calling the window full', async () => {
    // Seven bytes, eight once the two bytes of the cut character are decoded.
    const f = await fixture(Buffer.from([0x61, 0x62, 0x63, 0x64, 0x65, 0xe2, 0x82]));
    expect(await f.adapter.readNew(f.request({ maxBytes: 12 }))).toEqual(ok({ nextOffset: 0 }));
    await fs.appendFile(f.log, Buffer.from([0xac, 0x0a]));
    expect(await f.adapter.readNew(f.request({ maxBytes: 12 }))).toEqual(
      ok({ text: 'abcde\u20AC\n', nextOffset: 9 }),
    );
  });

  it('reads no further than the size it checked when the file grows during the read', async () => {
    const f = await fixture('one\n');
    const real = new LocalExecutor();
    const growing = adapterOver(
      {
        run: async (argv, options) => {
          if (argv[0] === 'sh') await fs.appendFile(f.log, 'two\n');
          return real.run(argv, options);
        },
      },
      f.root,
    );
    expect(await growing.readNew(f.request())).toEqual(ok({ text: 'one\n', nextOffset: 4 }));
  });

  it('loses and repeats no line at any window size', async () => {
    const lines = [
      [0x61, 0x62, 0x63, 0x64, 0x65, 0xff],
      [0x78],
      [0x6c, 0x61, 0x73, 0x74],
      [0xff, 0xfe, 0xfd, 0xfc, 0xfb, 0xfa],
      [],
      [0xe2, 0x82],
      [...Buffer.from('é€\uFFFD and a much longer line than the rest of them')],
      [0x80, 0x80, 0x79],
      [...Buffer.from('tail')],
    ].map((bytes) => Buffer.from([...bytes, 0x0a]));
    const content = Buffer.concat(lines);
    const f = await fixture(content);

    for (let maxBytes = 8; maxBytes <= content.length + 1; maxBytes += 1) {
      let offset = 0;
      let text = '';
      for (let reads = 0; offset < content.length && reads < content.length; reads += 1) {
        const read = await f.adapter.readNew(f.request({ offset, maxBytes }));
        if (read.outcome !== 'ok' || read.reset) throw new Error(`bad read at ${String(offset)}`);
        text += read.text;
        offset = read.nextOffset;
      }
      const fitting = lines.filter((line) => line.length <= maxBytes);
      expect({ maxBytes, offset, text }).toEqual({
        maxBytes,
        offset: content.length,
        text: fitting.map((line) => line.toString('utf8')).join(''),
      });
    }
  }, 120_000);

  it('answers unavailable when the file is swapped for a link after the check', async () => {
    const f = await fixture('x\n');
    const target = join(f.root, 'target');
    await fs.writeFile(target, 'y\n');
    const real = new LocalExecutor();
    const swapped = adapterOver(
      {
        run: async (argv, options) => {
          if (argv[0] === 'sh') {
            await fs.rm(f.log);
            await fs.symlink(target, f.log);
          }
          return real.run(argv, options);
        },
      },
      f.root,
    );
    expect(await swapped.readNew(f.request())).toEqual(unavailable('command-failed'));
  });

  it('refuses a session id or worktree path that does not match its pattern before running anything', async () => {
    const f = await fixture('x\n');
    const bad = [
      { sessionId: 'ses_' },
      { sessionId: 'ses_a/b' },
      { sessionId: '../ses_a' },
      { sessionId: `ses_${'a'.repeat(125)}` },
      { sessionId: 7 },
      { worktreePath: 'relative/wt' },
      { worktreePath: `${f.worktree}/../wt` },
      { worktreePath: `${f.worktree}//` },
      { worktreePath: `${f.worktree}\n` },
      { worktreePath: f.root },
      { worktreePath: `${f.root}-sibling/wt` },
      { host: '' },
      { runId: 'run-x' },
    ];
    for (const overrides of bad) {
      expect(await f.adapter.readNew(f.request(overrides))).toEqual(unavailable('invalid-request'));
    }
    expect(await f.adapter.sizeOf({ host: HOST, worktreePath: f.worktree, sessionId: 'x' })).toEqual(
      unavailable('invalid-request'),
    );
    expect(f.calls).toEqual([]);
  });

  it('refuses a hostile request, offset or window size before running anything', async () => {
    const f = await fixture('x\n');
    let ran = 0;
    const getter = Object.defineProperty({ ...f.request() }, 'sessionId', {
      enumerable: true,
      get: () => {
        ran += 1;
        return SESSION;
      },
    });
    const proxy = new Proxy(f.request(), {
      get: () => {
        ran += 1;
        return undefined;
      },
    });
    const sparse = new Array(3);
    const polluted = JSON.parse(
      JSON.stringify(f.request()).replace('{', '{"__proto__":{},'),
    ) as unknown;
    const badRecords: unknown[] = [
      null,
      undefined,
      7,
      'x',
      [],
      sparse,
      { length: 1e12 },
      getter,
      proxy,
      polluted,
      { ...f.request(), extra: 1 },
    ];
    const badBounds = [
      f.request({ offset: -1 }),
      f.request({ offset: 1.5 }),
      f.request({ offset: '0' }),
      f.request({ offset: Number.MAX_SAFE_INTEGER }),
      f.request({ maxBytes: 7 }),
      f.request({ maxBytes: 262_145 }),
      f.request({ maxBytes: null }),
    ];
    for (const request of [...badRecords, ...badBounds]) {
      expect(await f.adapter.readNew(request as WatchLogReadRequest)).toEqual(
        unavailable('invalid-request'),
      );
    }
    for (const ref of badRecords) {
      expect(await f.adapter.sizeOf(ref as WatchLogReadRequest)).toEqual(
        unavailable('invalid-request'),
      );
    }
    expect(f.calls).toEqual([]);
    expect(ran).toBe(0);
  });

  it('refuses a host with no executor or no recorded worktree root', async () => {
    const f = await fixture('x\n');
    expect(await f.adapter.readNew(f.request({ host: 'unknown' }))).toEqual(
      unavailable('host-unresolved'),
    );
    const rootless = new WatchLogSourceAdapter({
      executorForHost: () => new LocalExecutor(),
      worktreeRootForHost: () => null,
    });
    expect(await rootless.readNew(f.request())).toEqual(unavailable('host-unresolved'));
  });

  it('passes the offset and the bound as arguments and never through a shell string', async () => {
    const f = await fixture('a\n'.repeat(20));
    await f.adapter.readNew(f.request({ offset: 2, maxBytes: 16 }));
    await f.adapter.sizeOf(f.request());
    expect(f.calls.map((call) => call.argv[0])).toEqual(['id', 'stat', 'sh', 'stat']);
    expect(f.calls[2]?.argv).toEqual(['sh', '-c', READ_SCRIPT, 'fleet-watch-read', f.log, '1', '17']);
    expect(f.calls[2]?.options?.maxBufferBytes).toBeGreaterThan(24);
  });

  it('restarts at zero and says reset when the file is shorter than the offset', async () => {
    const f = await fixture('ab\n');
    expect(await f.adapter.readNew(f.request({ offset: 20 }))).toEqual(
      ok({ nextOffset: 0, reset: true }),
    );
  });

  it('keeps only the text through the last line feed and counts nextOffset in bytes', async () => {
    const f = await fixture('é€\npart');
    expect(await f.adapter.readNew(f.request())).toEqual(ok({ text: 'é€\n', nextOffset: 6 }));
    expect(await f.adapter.readNew(f.request({ offset: 6 }))).toEqual(ok({ nextOffset: 6 }));
  });

  it('never returns a fragment after the offset drifted', async () => {
    const f = await fixture('abcdef\nghi\n');
    expect(await f.adapter.readNew(f.request({ offset: 3 }))).toEqual(
      ok({ text: 'ghi\n', skipped: 'def\n', nextOffset: 11, misaligned: true }),
    );
    await fs.writeFile(f.log, 'abcdefgh');
    expect(await f.adapter.readNew(f.request({ offset: 3 }))).toEqual(
      ok({ nextOffset: 3, misaligned: true }),
    );
  });

  it('advances over a window without a line feed', async () => {
    const long = 'abcdefghijklmnopqrstuvwxyz';
    const f = await fixture(`${long}\nnext\n`);

    expect(await f.adapter.readNew(f.request({ maxBytes: 12 }))).toEqual(
      ok({ skipped: 'abcdefgh', nextOffset: 8, overlong: true }),
    );
    expect(await f.adapter.readNew(f.request({ offset: 8, maxBytes: 12 }))).toEqual(
      ok({ skipped: 'ijklmnop', nextOffset: 16, overlong: true, misaligned: true }),
    );
    expect(await f.adapter.readNew(f.request({ offset: 16, maxBytes: 12 }))).toEqual(
      ok({ skipped: 'qrstuvwxyz\n', nextOffset: 27, misaligned: true }),
    );
    expect(await f.adapter.readNew(f.request({ offset: 27, maxBytes: 12 }))).toEqual(
      ok({ text: 'next\n', nextOffset: 32 }),
    );
  });

  it('keeps a real replacement character', async () => {
    const f = await fixture('a\n\uFFFDb\n');
    expect(await f.adapter.readNew(f.request({ offset: 2 }))).toEqual(
      ok({ text: '\uFFFDb\n', nextOffset: 7 }),
    );
  });

  it('treats the alignment character as outside the window and counts a window as full only at maxBytes', async () => {
    const f = await fixture('z\nabcdefghijk');
    expect(await f.adapter.readNew(f.request({ offset: 2, maxBytes: 12 }))).toEqual(
      ok({ nextOffset: 2 }),
    );
    await fs.appendFile(f.log, 'l');
    expect(await f.adapter.readNew(f.request({ offset: 2, maxBytes: 12 }))).toEqual(
      ok({ skipped: 'abcdefgh', nextOffset: 10, overlong: true }),
    );
  });

  it('waits for the rest of a line that still fits the window', async () => {
    const f = await fixture('abcd');
    expect(await f.adapter.readNew(f.request({ maxBytes: 8 }))).toEqual(ok({ nextOffset: 0 }));
    await fs.appendFile(f.log, 'efg\n');
    expect(await f.adapter.readNew(f.request({ maxBytes: 8 }))).toEqual(
      ok({ text: 'abcdefg\n', nextOffset: 8 }),
    );
  });

  it('gets past an over-long line that is still being written and then waits at its end', async () => {
    const f = await fixture('abcdefghijklmnopqrst');
    const offsets: number[] = [];
    let offset = 0;
    for (let reads = 0; reads < 6; reads += 1) {
      const read = await f.adapter.readNew(f.request({ offset, maxBytes: 8 }));
      if (read.outcome !== 'ok' || read.reset) throw new Error('bad read');
      offset = read.nextOffset;
      offsets.push(offset);
    }
    expect(offsets).toEqual([4, 8, 12, 16, 16, 16]);
    await fs.appendFile(f.log, '\nok\n');
    expect(await f.adapter.readNew(f.request({ offset, maxBytes: 8 }))).toEqual(
      ok({ text: 'ok\n', skipped: 'qrst\n', nextOffset: 24, misaligned: true }),
    );
  });

  it('advances nextOffset after a misaligned window counting a leading replacement character as one byte', async () => {
    const f = await fixture('€x\nrest\n');
    // Offset 2 starts one byte earlier, inside the three bytes of the first character.
    expect(await f.adapter.readNew(f.request({ offset: 2 }))).toEqual(
      ok({ text: 'rest\n', skipped: '\uFFFDx\n', nextOffset: 10, misaligned: true }),
    );
  });

  it('answers an empty window above zero as reset and an empty file at zero as no text', async () => {
    const f = await fixture('');
    expect(await f.adapter.readNew(f.request())).toEqual(ok({ nextOffset: 0 }));
    expect(await f.adapter.readNew(f.request({ offset: 1 }))).toEqual(
      ok({ nextOffset: 0, reset: true }),
    );
  });

  it('reads the current size with one stat argv', async () => {
    const f = await fixture('12345\n');
    expect(await f.adapter.sizeOf(f.request())).toEqual({ outcome: 'ok', size: 6 });
    expect(f.calls.map((call) => call.argv)).toEqual([['stat', '-c', '%s', '--', f.log]]);
  });

  it('returns a fixed reason and no output text on an executor failure', async () => {
    const f = await fixture('x\n');
    const secretive = `failed at ${f.log}`;
    const failures: CommandExecutorPort['run'][] = [
      async () => {
        throw new Error(secretive);
      },
      async () => answer({ exitCode: null, error: secretive, errorCode: 'timeout' }),
      async () => answer({ exitCode: 255, stderr: secretive, stdout: secretive }),
    ];
    for (const run of failures) {
      const adapter = adapterOver({ run }, f.root);
      expect(await adapter.readNew(f.request())).toStrictEqual(unavailable('command-failed'));
      expect(await adapter.sizeOf(f.request())).toStrictEqual(unavailable('command-failed'));
    }

    const real = new LocalExecutor();
    const ddFails = adapterOver(
      {
        run: async (argv, options) =>
          argv[0] === 'sh' ? answer({ exitCode: 1, stderr: secretive }) : real.run(argv, options),
      },
      f.root,
    );
    expect(await ddFails.readNew(f.request())).toStrictEqual(unavailable('command-failed'));

    const garbled = adapterOver({ run: async () => answer({ stdout: secretive }) }, f.root);
    expect(await garbled.readNew(f.request())).toStrictEqual(unavailable('invalid-output'));
    expect(await garbled.sizeOf(f.request())).toStrictEqual(unavailable('invalid-output'));
  });
});
