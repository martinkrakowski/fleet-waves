import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatShellStopMark } from '../../domain/merge-owner.js';
import { ShellTrainStopAdapter } from './ShellTrainStopAdapter.adapter.js';
import { withFileLock } from './file-store.js';

/** Runs once right before the next bounded read of a path: changes real files there, or fails the read. */
const beforeRead = vi.hoisted(() => new Map<string, () => Promise<void>>());

vi.mock('./file-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-store.js')>();
  return {
    ...actual,
    readBoundedStoreBytes: async (filePath: string, maxBytes?: number) => {
      const step = beforeRead.get(filePath);
      beforeRead.delete(filePath);
      await step?.();
      return actual.readBoundedStoreBytes(filePath, maxBytes);
    },
  };
});

const MARK = 'merge-owner';
const ACK = 'merge-owner.ack';
const LOCK = 'merge-owner.lock';
const AT = '2027-01-01T00:00:00.000Z';
const AT2 = '2027-01-01T00:00:01.000Z';

const CHANGED = { outcome: 'changed' };
const UNCHANGED = { outcome: 'unchanged' };
const refused = (reason: string) => ({ outcome: 'refused', reason });

function markText(side: 'platform' | 'shell', revision: number, atIso: string = AT): string {
  const text = formatShellStopMark({ side, revision, atIso });
  if (text === null) {
    throw new Error('test mark must be valid');
  }
  return text;
}

async function bytesOf(target: string): Promise<string | null> {
  return readFile(target, 'latin1').catch(() => null);
}

/** The names in the folder, without the lock, and the bytes of the mark and the answer. */
async function snapshot(dir: string) {
  const entries = new Set(await readdir(dir));
  entries.delete(LOCK);
  return { entries, mark: await bytesOf(join(dir, MARK)), ack: await bytesOf(join(dir, ACK)) };
}

/** Everything that is not a mark, by name; each entry puts it at the given path. */
const DAMAGED: ReadonlyArray<readonly [string, (target: string) => Promise<unknown>]> = [
  ...(
    [
      ['empty', ''],
      ['other text', 'hello\n'],
      ['a missing field', 'platform 5\n'],
      ['the word null', 'null\n'],
      ['null as the side', `null 5 ${AT}\n`],
      ['a revision that is not a number', `platform five ${AT}\n`],
      ['a fourth word', `platform 5 ${AT} extra\n`],
      ['no line feed', `platform 5 ${AT}`],
      ['__proto__', `__proto__ 5 ${AT}\n`],
      ['constructor', `constructor 5 ${AT}\n`],
      ['prototype', `prototype 5 ${AT}\n`],
      ['an array', '[]'],
      ['over 128 bytes', `platform 5 ${AT}\n${'x'.repeat(200)}`],
    ] as const
  ).map(([name, text]) => [name, (target: string) => writeFile(target, text)] as const),
  ['bytes that are not text', (target) => writeFile(target, Buffer.from([0xff, 0xfe, 0x00, 0x0a]))],
  [
    'a link to a valid mark',
    async (target) => {
      await writeFile(`${target}.elsewhere`, markText('platform', 5));
      await symlink(`${target}.elsewhere`, target);
    },
  ],
];

// Every write of the mark is synced to the disk, which can take seconds on a busy host.
describe('ShellTrainStopAdapter', { timeout: 60_000 }, () => {
  let dir: string;
  let adapter: ShellTrainStopAdapter;
  let mark: string;
  let ack: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shell-train-stop-'));
    adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });
    mark = join(dir, MARK);
    ack = join(dir, ACK);
  });

  afterEach(async () => {
    beforeRead.clear();
    await rm(dir, { recursive: true, force: true });
  });

  it('reads stopped only with the exact answer to the stored mark', async () => {
    await writeFile(mark, markText('platform', 3));
    for (const other of [markText('platform', 3, AT2), markText('platform', 4), markText('shell', 3)]) {
      await writeFile(ack, other);
      expect(await adapter.read(), other).toEqual({ status: 'stopping', revision: 3 });
    }
    await writeFile(ack, markText('platform', 3));
    expect(await adapter.read()).toEqual({ status: 'stopped', revision: 3, atIso: AT });

    // A lifted mark is never a stop, whatever the answer says.
    await writeFile(mark, markText('shell', 3));
    await writeFile(ack, markText('shell', 3));
    expect(await adapter.read()).toEqual({ status: 'running', revision: 3 });
  });

  it('reads stopping until the answer arrives', async () => {
    expect(await adapter.requestStop({ revision: 7, nowIso: AT })).toEqual(CHANGED);
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 7 });
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 7 });

    await writeFile(ack, await readFile(mark));
    expect(await adapter.read()).toEqual({ status: 'stopped', revision: 7, atIso: AT });

    // The same request again keeps the mark and its answer.
    const before = await snapshot(dir);
    expect(await adapter.requestStop({ revision: 7, nowIso: AT2 })).toEqual(UNCHANGED);
    expect(await snapshot(dir)).toEqual(before);
  });

  it('an old answer never counts for a new stop', async () => {
    await writeFile(mark, markText('platform', 2));
    await writeFile(ack, markText('platform', 2));
    expect(await adapter.read()).toEqual({ status: 'stopped', revision: 2, atIso: AT });

    expect(await adapter.requestStop({ revision: 3, nowIso: AT2 })).toEqual(CHANGED);
    expect(await snapshot(dir)).toEqual({ entries: new Set([MARK]), mark: markText('platform', 3, AT2), ack: null });
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 3 });

    // It comes back late.
    await writeFile(ack, markText('platform', 2));
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 3 });
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 3 });
  });

  it('removes the old answer before it writes the new mark', async () => {
    await writeFile(mark, markText('platform', 2));
    // An answer that cannot be removed ends the request at that step.
    await mkdir(ack);
    const before = await snapshot(dir);

    expect(await adapter.requestStop({ revision: 3, nowIso: AT2 })).toEqual(refused('write-failed'));
    expect(await snapshot(dir)).toEqual(before);
  });

  it('a stop cut short before the mark is written is asked for again', async () => {
    await writeFile(mark, markText('platform', 2));
    await writeFile(ack, markText('platform', 2));
    expect(await adapter.read()).toEqual({ status: 'stopped', revision: 2, atIso: AT });

    // The state after the crash: the answer is gone, the old mark is still there.
    await rm(ack);
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 2 });

    expect(await adapter.requestStop({ revision: 3, nowIso: AT2 })).toEqual(CHANGED);
    expect(await readFile(mark, 'utf8')).toBe(markText('platform', 3, AT2));
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 3 });
  });

  it('a lift before any stop keeps its revision', async () => {
    // No mark reads as running, also beside a damaged answer that was left behind.
    expect(await adapter.read()).toEqual({ status: 'running', revision: null });
    await writeFile(ack, 'left behind');
    expect(await adapter.read()).toEqual({ status: 'running', revision: null });

    expect(await adapter.lift({ revision: 4, nowIso: AT })).toEqual(CHANGED);
    expect(await adapter.read()).toEqual({ status: 'running', revision: 4 });
    expect(await adapter.requestStop({ revision: 4, nowIso: AT2 })).toEqual(refused('newer-stop'));

    expect(await adapter.lift({ revision: 6, nowIso: AT2 })).toEqual(CHANGED);
    expect(await adapter.read()).toEqual({ status: 'running', revision: 6 });

    const before = await snapshot(dir);
    expect(before).toMatchObject({ mark: markText('shell', 6, AT2), ack: 'left behind' });
    expect(await adapter.lift({ revision: 6, nowIso: AT })).toEqual(UNCHANGED);
    expect(await adapter.lift({ revision: 5, nowIso: AT })).toEqual(UNCHANGED);
    expect(await snapshot(dir)).toEqual(before);
  });

  it('a lift replaces a damaged mark', async () => {
    for (const [name, damage] of DAMAGED) {
      await rm(mark, { force: true });
      await damage(mark);
      const before = await snapshot(dir);
      expect(await adapter.requestStop({ revision: 9, nowIso: AT }), name).toEqual(refused('unreadable'));
      expect(await snapshot(dir), name).toEqual(before);

      // The revision is lower than the one in some of these texts: what is no mark holds no revision.
      expect(await adapter.lift({ revision: 1, nowIso: AT }), name).toEqual(CHANGED);
      expect(await readFile(mark, 'utf8'), name).toBe(markText('shell', 1));
      expect(await adapter.read(), name).toEqual({ status: 'running', revision: 1 });
    }
    // The link was replaced, not followed.
    expect(await readFile(`${mark}.elsewhere`, 'utf8')).toBe(markText('platform', 5));
  });

  it('refuses a stop without a configured folder and lifts nothing', async () => {
    const unbound = new ShellTrainStopAdapter();
    expect(await unbound.read()).toEqual({ status: 'running', revision: null });
    expect(await unbound.requestStop({ revision: 1, nowIso: AT })).toEqual(refused('not-configured'));
    expect(await unbound.lift({ revision: 1, nowIso: AT })).toEqual(UNCHANGED);
  });

  it('an older move never lifts or replaces a newer stop', async () => {
    await writeFile(mark, markText('platform', 5));
    await writeFile(ack, markText('platform', 5));
    const before = await snapshot(dir);

    expect(await adapter.lift({ revision: 4, nowIso: AT2 })).toEqual(refused('newer-stop'));
    expect(await adapter.requestStop({ revision: 4, nowIso: AT2 })).toEqual(refused('newer-stop'));
    expect(await snapshot(dir)).toEqual(before);

    // A lift of the same revision does; the answer stays for the shell to remove.
    expect(await adapter.lift({ revision: 5, nowIso: AT2 })).toEqual(CHANGED);
    expect(await snapshot(dir)).toEqual({ ...before, mark: markText('shell', 5, AT2) });
  });

  it('a mark that cannot be read is never replaced', async () => {
    await writeFile(mark, markText('platform', 9));
    await writeFile(ack, markText('platform', 9));
    const before = await snapshot(dir);
    const failNextRead = (target: string): void => {
      beforeRead.set(target, () => Promise.reject(new Error('input/output error')));
    };

    failNextRead(mark);
    expect(await adapter.lift({ revision: 10, nowIso: AT2 })).toEqual(refused('unreadable'));
    failNextRead(mark);
    expect(await adapter.requestStop({ revision: 10, nowIso: AT2 })).toEqual(refused('unreadable'));
    expect(await snapshot(dir)).toEqual(before);

    failNextRead(ack);
    expect(await adapter.read()).toEqual({ status: 'unreadable' });
    expect(await adapter.read()).toEqual({ status: 'stopped', revision: 9, atIso: AT });
  });

  it('a mark that changes during a read decides alone', async () => {
    const stored = markText('platform', 5);
    const replace = (text: string) => (): Promise<void> => writeFile(mark, text);
    const changes = [
      ['lifted', replace(markText('shell', 5, AT2)), { status: 'running', revision: 5 }],
      ['replaced', replace(markText('platform', 6)), { status: 'stopping', revision: 6 }],
      ['removed', () => rm(mark), { status: 'running', revision: null }],
      ['damaged', replace('garbage'), { status: 'unreadable' }],
    ] as const;

    for (const answer of [stored, 'damaged']) {
      for (const [name, change, expected] of changes) {
        await writeFile(mark, stored);
        await writeFile(ack, answer);
        beforeRead.set(ack, change);
        expect(await adapter.read(), `${name}, answer ${answer}`).toEqual(expected);
      }
    }
  });

  it('a read takes no lock and leaves the folder as it was', async () => {
    await writeFile(mark, markText('platform', 5));
    await writeFile(ack, markText('platform', 5));
    await writeFile(join(dir, LOCK), 'held by somebody else');
    expect(await adapter.read()).toEqual({ status: 'stopped', revision: 5, atIso: AT });
    expect(await readFile(join(dir, LOCK), 'utf8')).toBe('held by somebody else');
    expect(new Set(await readdir(dir))).toEqual(new Set([MARK, ACK, LOCK]));
  });

  it('creates no folder and follows no link', async () => {
    const real = join(dir, 'real');
    const link = join(dir, 'link');
    await mkdir(real);
    await writeFile(join(real, MARK), markText('platform', 1));
    await symlink(real, link);
    await writeFile(join(dir, 'file'), '');
    const before = [await readdir(dir), await snapshot(real)];

    for (const folder of [join(dir, 'missing'), link, `${link}/`, join(dir, 'file'), '']) {
      const other = new ShellTrainStopAdapter({ legacyStateDir: folder });
      expect(await other.read(), folder).toEqual({ status: 'unreadable' });
      expect(await other.requestStop({ revision: 2, nowIso: AT }), folder).toEqual(refused('unreadable'));
      expect(await other.lift({ revision: 2, nowIso: AT }), folder).toEqual(refused('unreadable'));
    }
    expect([await readdir(dir), await snapshot(real)]).toEqual(before);
  });

  it('a switch that was given up cannot stop the shell again', async () => {
    expect(await adapter.requestStop({ revision: 4, nowIso: AT })).toEqual(CHANGED);
    expect(await adapter.lift({ revision: 4, nowIso: AT })).toEqual(CHANGED);
    const before = await snapshot(dir);

    expect(await adapter.requestStop({ revision: 4, nowIso: AT2 })).toEqual(refused('newer-stop'));
    expect(await adapter.requestStop({ revision: 3, nowIso: AT2 })).toEqual(refused('newer-stop'));
    expect(await snapshot(dir)).toEqual(before);
    expect(await adapter.read()).toEqual({ status: 'running', revision: 4 });

    // The next switch can.
    expect(await adapter.requestStop({ revision: 5, nowIso: AT2 })).toEqual(CHANGED);
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 5 });
  });

  it('answers write-failed when the mark cannot be replaced, and refuses an invalid request', async () => {
    await writeFile(mark, markText('platform', 5));
    await writeFile(ack, markText('platform', 5));
    const before = await snapshot(dir);
    const invalid = [
      { revision: 0, nowIso: AT },
      { revision: -1, nowIso: AT },
      { revision: 6.5, nowIso: AT },
      { revision: 1_000_000_001, nowIso: AT },
      { revision: 6, nowIso: 'not-a-time' },
      { revision: 6, nowIso: '2027-02-30T00:00:00.000Z' },
    ];
    for (const request of invalid) {
      expect(await adapter.requestStop(request)).toEqual(refused('invalid-request'));
      expect(await adapter.lift(request)).toEqual(refused('invalid-request'));
    }

    // Somebody else holds the lock.
    await withFileLock(join(dir, LOCK), async () => {
      expect(await adapter.requestStop({ revision: 6, nowIso: AT2 })).toEqual(refused('write-failed'));
      expect(await adapter.lift({ revision: 6, nowIso: AT2 })).toEqual(refused('write-failed'));
    });
    expect(await snapshot(dir)).toEqual(before);

    // A folder has the name of the mark.
    await rm(mark);
    await mkdir(mark);
    const beside = await snapshot(dir);
    expect(await adapter.lift({ revision: 6, nowIso: AT2 })).toEqual(refused('write-failed'));
    expect(await adapter.requestStop({ revision: 6, nowIso: AT2 })).toEqual(refused('unreadable'));
    expect(await snapshot(dir)).toEqual(beside);
    expect(await readdir(mark)).toEqual([]);
  });

  it('reads unreadable for a damaged mark or answer', async () => {
    const cases = [...DAMAGED, ['a folder', (target: string) => mkdir(target)] as const];
    for (const [name, damage] of cases) {
      await rm(mark, { force: true });
      await writeFile(ack, markText('platform', 5));
      await damage(mark);
      expect(await adapter.read(), `mark: ${name}`).toEqual({ status: 'unreadable' });
      expect(await adapter.read(), `mark again: ${name}`).toEqual({ status: 'unreadable' });
    }
    await rm(mark, { recursive: true });
    await writeFile(mark, markText('platform', 5));
    for (const [name, damage] of cases) {
      await rm(ack, { force: true });
      await damage(ack);
      expect(await adapter.read(), `answer: ${name}`).toEqual({ status: 'unreadable' });
    }
  });
});
