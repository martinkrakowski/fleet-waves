import { promises as fs, type Dirent } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { releasesOfDay } from '../../domain/release-day.js';
import { ReleaseStoreAdapter, type ReleaseStoreFs } from './ReleaseStoreAdapter.adapter.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const OP = '2'.repeat(32);
const OTHER_OP = '5'.repeat(32);
const STARTED = '2026-01-02T00:00:00.123Z';
const UNREADABLE = { outcome: 'unreadable' };

type Json = Record<string, unknown>;

describe('ReleaseStoreAdapter.listCurrentChanges', () => {
  let tempDir: string;
  let root: string;
  let opsDir: string;
  let adapter: ReleaseStoreAdapter;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-release-changes-test-'));
    root = path.join(tempDir, 'releases');
    opsDir = path.join(root, '.release-ops');
    adapter = new ReleaseStoreAdapter();
    await fs.mkdir(root, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const record = (sha: string, opId: string, over: Json = {}): Json => ({
    version: 1, opId, action: 'swap', sha, createdAtIso: STARTED, repointed: true, ...over,
  });
  const finishOf = async (name: string): Promise<string> =>
    new Date((await fs.lstat(path.join(opsDir, name))).ctimeMs).toISOString();
  const point = async (sha: string): Promise<void> => {
    await fs.rm(path.join(root, 'current'), { force: true });
    await fs.symlink(sha, path.join(root, 'current'));
  };
  /** One finished swap to B, written as a file, and `current` on B. */
  const writeGood = async () => {
    await fs.mkdir(opsDir, { recursive: true });
    const name = `swap-${B}.${OP}.done`;
    await fs.writeFile(path.join(opsDir, name), JSON.stringify(record(B, OP)));
    await point(B);
    return { sha: B, startedAtIso: STARTED, finishedAtIso: await finishOf(name) };
  };
  /** An adapter that runs `after(call)` behind each call of one function on a path with this ending. */
  const hooked = (method: 'readdir' | 'readlink', ending: string, after: (call: number) => Promise<void>) => {
    let calls = 0;
    const real = fs[method] as (...args: unknown[]) => Promise<unknown>;
    const wrapped = async (...args: unknown[]): Promise<unknown> => {
      const result = await real(...args);
      if (String(args[0]).endsWith(ending)) {
        calls += 1;
        await after(calls);
      }
      return result;
    };
    return new ReleaseStoreAdapter({ [method]: wrapped } as Partial<ReleaseStoreFs>);
  };

  it('reads finished and open changes and leaves installs out', async () => {
    const begin = async (action: 'install' | 'swap' | 'rollback', sha: string, opId: string, nowIso: string) =>
      expect(await adapter.beginOperation({ root, action, sha, opId, nowIso })).toEqual({ outcome: 'started', opId });
    const finish = async (action: 'install' | 'swap' | 'rollback', sha: string, opId: string) => {
      expect(await adapter.markRepointed({ root, action, sha, opId })).toEqual({ outcome: 'ok' });
      expect(await adapter.completeOperation({ root, action, sha, opId })).toEqual({ outcome: 'ok' });
    };
    await begin('install', A, '1'.repeat(32), '2026-01-01T00:00:00.123Z');
    await finish('install', A, '1'.repeat(32));
    await begin('install', C, '4'.repeat(32), '2026-01-01T00:00:00.123Z');
    await begin('swap', B, OP, STARTED);
    await finish('swap', B, OP);
    await begin('rollback', A, OTHER_OP, '2026-01-03T00:00:00.123Z');
    await point(B);

    const swapName = `swap-${B}.${OP}.done`;
    const swap = { sha: B, startedAtIso: STARTED, finishedAtIso: await finishOf(swapName) };
    const rollback = { sha: A, startedAtIso: '2026-01-03T00:00:00.123Z', finishedAtIso: null };
    expect(await adapter.listCurrentChanges({ root })).toEqual({ outcome: 'read', current: B, changes: [rollback, swap] });

    // The change time is the finish, whatever the write time says.
    await fs.utimes(path.join(opsDir, swapName), 1, 1);
    swap.finishedAtIso = await finishOf(swapName);
    await finish('rollback', A, OTHER_OP);
    await point(A);
    const finishedAtIso = await finishOf(`rollback-${A}.${OTHER_OP}.done`);
    expect(await adapter.listCurrentChanges({ root })).toEqual({
      outcome: 'read', current: A, changes: [{ ...rollback, finishedAtIso }, swap],
    });
  });

  it('reads unreadable for one damaged file', async () => {
    const good = await writeGood();
    const control = { outcome: 'read', current: B, changes: [good] };
    const damagedName = `swap-${A}.${OTHER_OP}.done`;
    const valid = record(A, OTHER_OP);
    const withKey = (key: string): string => JSON.stringify(valid).replace(/\}$/, `,"${key}":{"a":1}}`);
    const cases: ReadonlyArray<readonly [label: string, text: string, name?: string]> = [
      ['no JSON', '{nope'],
      ['null', 'null'],
      ['an array', '[1,2,3]'],
      ['an array-like object', JSON.stringify({ 0: 1, 1: 2, length: 2 })],
      ['a missing field', JSON.stringify({ ...valid, createdAtIso: undefined })],
      ['a wrong type', JSON.stringify({ ...valid, opId: 7 })],
      ['a time without a zone', JSON.stringify({ ...valid, createdAtIso: '2026-01-02T00:00:00' })],
      ['a finish before the start', JSON.stringify({ ...valid, createdAtIso: '2099-01-05T00:00:10Z' })],
      ['action __proto__', JSON.stringify({ ...valid, action: '__proto__' })],
      ['action constructor', JSON.stringify({ ...valid, action: 'constructor' })],
      ['action prototype', JSON.stringify({ ...valid, action: 'prototype' })],
      ['key __proto__', withKey('__proto__')],
      ['key constructor', withKey('constructor')],
      ['key prototype', withKey('prototype')],
      ['too many bytes', JSON.stringify(valid).padEnd(4097)],
      ['a name with another sha', JSON.stringify({ ...valid, sha: C })],
      ['a name with another operation', JSON.stringify({ ...valid, opId: OP })],
      ['a name with another action', JSON.stringify({ ...valid, action: 'rollback' })],
      ['an open name with another sha', JSON.stringify({ ...valid, sha: C }), `swap-${A}.intent`],
    ];
    for (const [label, text, name = damagedName] of cases) {
      await fs.writeFile(path.join(opsDir, name), text);
      expect(await adapter.listCurrentChanges({ root }), label).toEqual(UNREADABLE);
      await fs.rm(path.join(opsDir, name));
      expect(await adapter.listCurrentChanges({ root }), label).toEqual(control);
    }

    // The same name with a whole record, filled up to the byte limit, is read.
    await fs.writeFile(path.join(opsDir, damagedName), JSON.stringify(valid).padEnd(4096));
    const second = { sha: A, startedAtIso: STARTED, finishedAtIso: await finishOf(damagedName) };
    expect(await adapter.listCurrentChanges({ root })).toEqual({ ...control, changes: [second, good] });

    // A link to that whole record is not, and it is refused before anything opens it.
    const opened: string[] = [];
    const open = async (...args: Parameters<typeof fs.open>) => {
      opened.push(path.basename(String(args[0])));
      return fs.open(...args);
    };
    await fs.rename(path.join(opsDir, damagedName), path.join(tempDir, 'elsewhere'));
    await fs.symlink(path.join(tempDir, 'elsewhere'), path.join(opsDir, damagedName));
    expect(await new ReleaseStoreAdapter({ open } as unknown as Partial<ReleaseStoreFs>).listCurrentChanges({ root })).toEqual(UNREADABLE);
    expect(opened).not.toContain(damagedName);
  });

  it('gives the same known day when an operation file has an unknown key', async () => {
    const good = await writeGood();
    const dayOf = async (finishedAtIso: string) => {
      const read = await adapter.listCurrentChanges({ root });
      expect(read).toEqual({ outcome: 'read', current: B, changes: [{ ...good, finishedAtIso }] });
      if (read.outcome !== 'read') throw new Error('not read');
      const dayStartMs = Date.parse(finishedAtIso) + 1_000;
      return releasesOfDay({
        current: read.current,
        changes: read.changes,
        dayStartIso: new Date(dayStartMs).toISOString(),
        dayEndIso: new Date(dayStartMs + 86_400_000).toISOString(),
      });
    };
    expect(await dayOf(good.finishedAtIso)).toEqual({ outcome: 'known', releases: [B] });
    const name = `swap-${B}.${OP}.done`;
    await fs.writeFile(path.join(opsDir, name), JSON.stringify(record(B, OP, { extra: { a: 1 } })));
    expect(await dayOf(await finishOf(name))).toEqual({ outcome: 'known', releases: [B] });
  });

  it('reads unreadable when current is not a link into the store', async () => {
    const good = await writeGood();
    expect(await adapter.listCurrentChanges({ root })).toEqual({ outcome: 'read', current: B, changes: [good] });
    await point(path.join(tempDir, B));
    expect(await adapter.listCurrentChanges({ root })).toEqual(UNREADABLE);
  });

  it('reads unreadable for more than 20,000 names in the folder', async () => {
    const good = await writeGood();
    const withInstalls = (count: number) => {
      const readdir = async (): Promise<Dirent[]> => {
        const real = await fs.readdir(opsDir, { withFileTypes: true });
        const installs = Array.from({ length: count }, (_, index) => ({ name: `install-${index}.done` }) as Dirent);
        return [...real, ...installs];
      };
      return new ReleaseStoreAdapter({ readdir: readdir as unknown as ReleaseStoreFs['readdir'] });
    };
    expect(await withInstalls(19_999).listCurrentChanges({ root })).toEqual({ outcome: 'read', current: B, changes: [good] });
    expect(await withInstalls(20_000).listCurrentChanges({ root })).toEqual(UNREADABLE);
  });

  it('reads again when a release moves during the read', async () => {
    const good = await writeGood();
    const addRollback = (opId: string) =>
      fs.writeFile(path.join(opsDir, `rollback-${A}.${opId}.done`), JSON.stringify(record(A, opId, { action: 'rollback' })));

    const newOnce = hooked('readdir', '.release-ops', async (call) => {
      if (call === 1) await addRollback(OTHER_OP);
    });
    const afterNew = await newOnce.listCurrentChanges({ root });
    const rollbackName = `rollback-${A}.${OTHER_OP}.done`;
    const rollback = { sha: A, startedAtIso: STARTED, finishedAtIso: await finishOf(rollbackName) };
    expect(afterNew).toEqual({ outcome: 'read', current: B, changes: [rollback, good] });

    const newEachTime = hooked('readdir', '.release-ops', (call) => addRollback(String(call).padStart(32, '0')));
    expect(await newEachTime.listCurrentChanges({ root })).toEqual(UNREADABLE);

    await fs.rm(opsDir, { recursive: true });
    const again = await writeGood();
    const movedOnce = hooked('readlink', 'current', async (call) => {
      if (call === 1) await point(A);
    });
    expect(await movedOnce.listCurrentChanges({ root })).toEqual({ outcome: 'read', current: A, changes: [again] });
    const movedEachTime = hooked('readlink', 'current', (call) => point(call % 2 === 1 ? B : A));
    expect(await movedEachTime.listCurrentChanges({ root })).toEqual(UNREADABLE);

    // An open change that is finished after the list and before its file is read.
    await point(B);
    const intent = path.join(opsDir, `rollback-${A}.intent`);
    await fs.writeFile(intent, JSON.stringify(record(A, OTHER_OP, { action: 'rollback' })));
    const finishedOnce = hooked('readdir', '.release-ops', async (call) => {
      if (call === 1) await fs.rename(intent, path.join(opsDir, rollbackName));
    });
    const afterFinish = await finishedOnce.listCurrentChanges({ root });
    expect(afterFinish).toEqual({
      outcome: 'read', current: B, changes: [{ ...rollback, finishedAtIso: await finishOf(rollbackName) }, again],
    });
  });

  it('reads no changes without a folder', async () => {
    await point(A);
    expect(await adapter.listCurrentChanges({ root })).toEqual({ outcome: 'read', current: A, changes: [] });
  });

  it('reads unreadable when the operations folder is a link', async () => {
    const good = await writeGood();
    expect(await adapter.listCurrentChanges({ root })).toEqual({ outcome: 'read', current: B, changes: [good] });
    await fs.rename(opsDir, path.join(tempDir, 'elsewhere'));
    await fs.symlink(path.join(tempDir, 'elsewhere'), opsDir);
    expect(await adapter.listCurrentChanges({ root })).toEqual(UNREADABLE);
  });

  it('never loads an oversized operation file whole', async () => {
    await writeGood();
    const file = path.join(opsDir, `swap-${B}.${OP}.done`);
    await fs.writeFile(file, JSON.stringify(record(B, OP)).padEnd(1024 * 1024));
    let bytes = 0;
    const open = async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const read = handle.read.bind(handle) as (...input: unknown[]) => Promise<{ bytesRead: number }>;
      const counted = async (...input: unknown[]) => {
        const result = await read(...input);
        bytes += result.bytesRead;
        return result;
      };
      return Object.assign(handle, { read: counted });
    };
    const readFile = async () => {
      throw new Error('a whole file was asked for');
    };
    const counting = new ReleaseStoreAdapter({ open, readFile } as unknown as Partial<ReleaseStoreFs>);
    expect(await counting.listCurrentChanges({ root })).toEqual(UNREADABLE);
    expect(bytes).toBe(4097);
  });
});
