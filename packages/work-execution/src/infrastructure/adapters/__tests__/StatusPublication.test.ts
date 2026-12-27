import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createStagedStatusPath,
  publishStatusPair,
  settleStatusPublication,
  statusPublicationPending,
} from '../StatusPublication.helper.js';

const EVENTS = 'status-events.jsonl';
const INDEX = 'status-index.json';
const MARKER = `${INDEX}.publish.json`;
const OLD = { [EVENTS]: 'old events\n', [INDEX]: 'old index\n' };
const NEW = { [EVENTS]: 'new events\n', [INDEX]: 'new index\n' };
const STAGED_EVENTS = `${EVENTS}.1-0123456789abcdef.tmp`;
const STAGED_INDEX = `${INDEX}.1-fedcba9876543210.tmp`;

let dir: string;
const at = (name: string): string => path.join(dir, name);
const paths = () => ({ eventsPath: at(EVENTS), indexPath: at(INDEX) });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-status-publication-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

function identity(text: string): { size: number; digest: string } {
  return { size: Buffer.byteLength(text), digest: createHash('sha256').update(text).digest('hex') };
}

async function write(files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await fs.writeFile(at(name), text);
  }
}

/** Every entry of the directory with its content, a link or a directory by its kind. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await fs.readdir(dir)).sort()) {
    const stat = await fs.lstat(at(name));
    if (stat.isSymbolicLink()) {
      out[name] = `link:${await fs.readlink(at(name))}`;
    } else {
      out[name] = stat.isDirectory() ? 'directory' : await fs.readFile(at(name), 'utf8');
    }
  }
  return out;
}

async function publish() {
  const eventsTemp = await createStagedStatusPath(at(EVENTS));
  await fs.writeFile(eventsTemp, NEW[EVENTS]);
  return publishStatusPair(paths(), {
    eventsTemp,
    eventsIdentity: identity(NEW[EVENTS]),
    indexText: NEW[INDEX],
  });
}

function marker(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    generation: 1,
    eventsTemp: STAGED_EVENTS,
    indexTemp: STAGED_INDEX,
    events: identity(NEW[EVENTS]),
    index: identity(NEW[INDEX]),
    ...overrides,
  };
}

const writeMarker = (value: unknown): Promise<void> => fs.writeFile(at(MARKER), JSON.stringify(value));

/** Fails the n-th rename onto a name, for each listed n; `before` runs first. */
function failRename(name: string, failing: readonly number[], before?: (from: string) => Promise<void>): void {
  const rename = fs.rename.bind(fs);
  let calls = 0;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to) === at(name)) {
      calls += 1;
      if (failing.includes(calls)) {
        if (before === undefined) {
          throw new Error(`rename onto ${name} failed`);
        }
        await before(String(from));
      }
    }
    await rename(from, to);
  });
}

/** Records renames, directory syncs and the marker's removal; may fail the first directory sync after both renames. */
function watch(options: { failDirectorySync?: boolean; failMarkerRemoval?: boolean } = {}): string[] {
  const calls: string[] = [];
  const rename = fs.rename.bind(fs);
  const open = fs.open.bind(fs);
  const rm = fs.rm.bind(fs);
  let failed = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    calls.push(`rename ${path.basename(String(to))}`);
  });
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]) === dir) {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        if (options.failDirectorySync === true && !failed && calls.includes(`rename ${INDEX}`)) {
          failed = true;
          throw new Error('directory sync failed');
        }
        await sync();
        calls.push('sync directory');
      });
    }
    return handle;
  });
  vi.spyOn(fs, 'rm').mockImplementation(async (target, rmOptions) => {
    if (String(target) === at(MARKER)) {
      if (options.failMarkerRemoval === true) {
        throw new Error('marker removal failed');
      }
      calls.push('remove marker');
    }
    await rm(target, rmOptions);
  });
  return calls;
}

describe('publishStatusPair', () => {
  it('replaces both files and leaves no marker, staged or backup file', async () => {
    await write(OLD);
    expect(await publish()).toEqual({ ok: true, markerRemoved: true });
    expect(await snapshot()).toEqual(NEW);
  });

  it('syncs the directory after both replacements and before the marker is removed', async () => {
    await write(OLD);
    const calls = watch();
    await publish();
    expect(calls.slice(calls.indexOf(`rename ${EVENTS}`))).toEqual([
      `rename ${EVENTS}`,
      `rename ${INDEX}`,
      'sync directory',
      'remove marker',
    ]);
  });

  it('answers markerRemoved false when the marker stays after a good publication, and settles it later', async () => {
    await write(OLD);
    watch({ failMarkerRemoval: true });
    expect(await publish()).toEqual({ ok: true, markerRemoved: false });
    vi.restoreAllMocks();
    expect(await statusPublicationPending(paths())).toBe(true);
    expect(await settleStatusPublication(paths())).toBe('completed');
    expect(await snapshot()).toEqual(NEW);
  });

  it('puts the old pair back when the directory sync fails', async () => {
    await write(OLD);
    const calls = watch({ failDirectorySync: true });
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual(OLD);
    expect(calls.lastIndexOf('sync directory')).toBeGreaterThan(calls.lastIndexOf(`rename ${EVENTS}`));
    expect(calls.lastIndexOf('sync directory')).toBeGreaterThan(calls.lastIndexOf(`rename ${INDEX}`));
  });

  it('removes the leftovers of a crashed publication and no other file', async () => {
    const others = {
      'lane-runs.json': '[]',
      'lane-runs.json.prior': 'other',
      'lane-runs.json.1-0123456789abcdef.tmp': 'other',
      [`${EVENTS}.crash.tmp`]: 'other',
      [`${INDEX}.1-0123456789abcdef.tmp.bak`]: 'other',
    };
    const leftovers = {
      [`${EVENTS}.prior`]: 'left',
      [`${INDEX}.prior`]: 'left',
      [`${MARKER}.prior`]: 'left',
      [STAGED_EVENTS]: 'left',
      [STAGED_INDEX]: 'left',
    };
    await write({ ...OLD, ...others, ...leftovers });
    expect(await settleStatusPublication(paths())).toBe('none');
    expect(await snapshot()).toEqual({ ...OLD, ...others });
    await write(leftovers);
    expect(await publish()).toEqual({ ok: true, markerRemoved: true });
    expect(await snapshot()).toEqual({ ...NEW, ...others });
  });

  it('supersedes a blocked marker, and puts it back when the publication fails', async () => {
    const blocked = 'not a marker';
    await write({ ...OLD, [MARKER]: blocked });
    failRename(INDEX, [1]);
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual({ ...OLD, [MARKER]: blocked });
    vi.restoreAllMocks();
    expect(await publish()).toEqual({ ok: true, markerRemoved: true });
    expect(await snapshot()).toEqual(NEW);
  });

  it('publishes the first pair when neither file exists yet and removes both again on failure', async () => {
    watch({ failDirectorySync: true });
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual({});
    vi.restoreAllMocks();
    expect(await publish()).toEqual({ ok: true, markerRemoved: true });
    expect(await snapshot()).toEqual(NEW);
  });

  it('answers write-failed and leaves the old pair when a step before the marker fails', async () => {
    await write(OLD);
    vi.spyOn(fs, 'link').mockRejectedValueOnce(new Error('link failed'));
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual(OLD);

    await fs.mkdir(at(MARKER));
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual({ ...OLD, [MARKER]: 'directory' });

    await fs.rmdir(at(MARKER));
    await fs.rm(at(INDEX));
    await fs.symlink('elsewhere', at(INDEX));
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual({ [EVENTS]: OLD[EVENTS], [INDEX]: 'link:elsewhere' });
  });

  it('puts the old pair back when the index replacement fails', async () => {
    await write(OLD);
    failRename(INDEX, [1]);
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual(OLD);
  });

  it('refuses to publish when the staged index is gone and the old index is still in place', async () => {
    await write(OLD);
    failRename(INDEX, [1], (from) => fs.rm(from));
    expect(await publish()).toEqual({ ok: false, reason: 'write-failed' });
    expect(await snapshot()).toEqual(OLD);
  });

  it('throws and keeps the marker when the old event log cannot be put back, and settles the pair later', async () => {
    await write(OLD);
    // The second rename onto the event log is its restore.
    const rename = fs.rename.bind(fs);
    let eventRenames = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === at(INDEX)) {
        throw new Error('first failure');
      }
      if (String(to) === at(EVENTS)) {
        eventRenames += 1;
        if (eventRenames === 2) {
          throw new Error('restore failed');
        }
      }
      await rename(from, to);
    });
    await expect(publish()).rejects.toThrow('first failure');
    vi.restoreAllMocks();
    expect(await statusPublicationPending(paths())).toBe(true);
    expect(await settleStatusPublication(paths())).toBe('completed');
    expect(await snapshot()).toEqual(NEW);
  });
});

describe('settleStatusPublication', () => {
  const staged = { [STAGED_EVENTS]: NEW[EVENTS], [STAGED_INDEX]: NEW[INDEX] };

  it('settles a publication that was interrupted before the first and between the two replacements', async () => {
    for (const before of [
      { ...OLD, ...staged },
      { [EVENTS]: NEW[EVENTS], [INDEX]: OLD[INDEX], [STAGED_INDEX]: NEW[INDEX] },
    ]) {
      await write(before);
      await writeMarker(marker());
      const calls = watch();
      expect(await settleStatusPublication(paths())).toBe('completed');
      expect(calls.indexOf('sync directory')).toBeGreaterThan(calls.indexOf(`rename ${INDEX}`));
      expect(calls.indexOf('remove marker')).toBeGreaterThan(calls.indexOf('sync directory'));
      expect(await snapshot()).toEqual(NEW);
      vi.restoreAllMocks();
    }
  });

  it('settles a publication whose files are both replaced by removing the marker', async () => {
    await write(NEW);
    await writeMarker(marker());
    expect(await settleStatusPublication(paths())).toBe('completed');
    expect(await snapshot()).toEqual(NEW);
  });

  it('answers blocked when a staged file is gone or changed and replaces neither file', async () => {
    const cases: Record<string, string>[] = [
      { [STAGED_EVENTS]: NEW[EVENTS] },
      { [STAGED_INDEX]: NEW[INDEX] },
      { ...staged, [STAGED_EVENTS]: 'other bytes' },
      { ...staged, [STAGED_INDEX]: 'new inde_\n' },
    ];
    for (const present of cases) {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir);
      await write({ ...OLD, ...present });
      await writeMarker(marker());
      const before = await snapshot();
      expect(await settleStatusPublication(paths())).toBe('blocked');
      expect(await snapshot()).toEqual(before);
    }
  });

  it("answers blocked for a marker that names another store's file and leaves that file in place", async () => {
    const other = 'lane-runs.json';
    for (const name of [other, `${other}.1-0123456789abcdef.tmp`, STAGED_INDEX, `../${STAGED_EVENTS}`]) {
      await write({ ...OLD, ...staged, [other]: NEW[EVENTS] });
      if (name.startsWith(other)) {
        await write({ [name]: NEW[EVENTS] });
      }
      await writeMarker(marker({ eventsTemp: name }));
      const before = await snapshot();
      expect(await settleStatusPublication(paths())).toBe('blocked');
      expect(await snapshot()).toEqual(before);
    }
    await writeMarker(marker({ indexTemp: STAGED_EVENTS, index: identity(NEW[EVENTS]) }));
    expect(await settleStatusPublication(paths())).toBe('blocked');
  });

  it('answers blocked for every invalid marker and changes no file', async () => {
    const good = identity(NEW[EVENTS]);
    const missing = marker();
    delete missing['events'];
    const reserved = ['__proto__', 'constructor', 'prototype'].flatMap((key) => [
      `{${JSON.stringify(key)}:1,${JSON.stringify(marker()).slice(1)}`,
      JSON.stringify(marker()).replace('"events":{', `"events":{${JSON.stringify(key)}:1,`),
    ]);
    const invalid = [
      `${JSON.stringify(marker())}${' '.repeat(64 * 1024)}`,
      'not json',
      'null',
      '[]',
      '{"0":2,"length":1}',
      ...reserved,
      ...[
        missing,
        marker({ extra: 1 }),
        marker({ version: 1 }),
        marker({ generation: null }),
        marker({ eventsTemp: 7 }),
        marker({ events: null }),
        marker({ events: [good.size, good.digest] }),
        marker({ events: { ...good, extra: 1 } }),
        marker({ events: { size: good.size } }),
        marker({ events: { ...good, size: -1 } }),
        marker({ events: { ...good, size: 1.5 } }),
        marker({ events: { ...good, size: String(good.size) } }),
        marker({ index: { ...identity(NEW[INDEX]), digest: identity(NEW[INDEX]).digest.toUpperCase() } }),
        marker({ index: { ...identity(NEW[INDEX]), digest: 'ab' } }),
      ].map((value) => JSON.stringify(value)),
    ];
    await write({ ...OLD, ...staged });
    for (const text of invalid) {
      await fs.writeFile(at(MARKER), text);
      const before = await snapshot();
      expect([text.slice(0, 200), await settleStatusPublication(paths())]).toEqual([text.slice(0, 200), 'blocked']);
      expect(await snapshot()).toEqual(before);
    }
    await write({ 'good-marker': JSON.stringify(marker()) });
    for (const plant of [() => fs.symlink('good-marker', at(MARKER)), () => fs.mkdir(at(MARKER))]) {
      await fs.rm(at(MARKER), { recursive: true, force: true });
      await plant();
      const before = await snapshot();
      expect(await settleStatusPublication(paths())).toBe('blocked');
      expect(await snapshot()).toEqual(before);
    }
  });

  it('answers blocked for a marker it has no permission to read and changes no file', async () => {
    await write({ ...OLD, ...staged });
    await writeMarker(marker());
    const before = await snapshot();
    await fs.chmod(at(MARKER), 0o000);
    expect(await settleStatusPublication(paths())).toBe('blocked');
    await fs.chmod(at(MARKER), 0o600);
    expect(await snapshot()).toEqual(before);
  });

  it('answers blocked when the marker cannot be removed', async () => {
    await write({ ...OLD, ...staged });
    await writeMarker(marker());
    watch({ failMarkerRemoval: true });
    expect(await settleStatusPublication(paths())).toBe('blocked');
    expect(await statusPublicationPending(paths())).toBe(true);
    expect(await snapshot()).toEqual({ ...NEW, [MARKER]: JSON.stringify(marker()) });
  });

  it('answers none and pending correctly without writing anything', async () => {
    await write(OLD);
    expect(await statusPublicationPending(paths())).toBe(false);
    expect(await settleStatusPublication(paths())).toBe('none');
    expect(await snapshot()).toEqual(OLD);
    await fs.symlink('nowhere', at(MARKER));
    expect(await statusPublicationPending(paths())).toBe(true);
    expect(await snapshot()).toEqual({ ...OLD, [MARKER]: 'link:nowhere' });
  });
});
