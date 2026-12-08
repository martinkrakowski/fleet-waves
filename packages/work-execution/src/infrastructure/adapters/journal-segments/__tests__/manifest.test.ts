/**
 * JAO2 tests for the journal manifest model: strict validation that never throws or invokes a
 * getter, fail-closed reads, and a durable write (temp fsync, rename, directory fsync) that
 * cleans up and preserves the existing manifest on failure.
 */

import { constants as fsConstants, promises as fsPromises, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { JournalSegmentError } from '../jsonl-segment.js';
import {
  DurableWriteNotRestoredError,
  InvalidManifestError,
  MANIFEST_SCHEMA_VERSION,
  readManifest,
  validateManifest,
  writeManifest,
  type DurableFileFs,
  type JournalManifest,
} from '../manifest.js';

let dir: string;
let manifestPath: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'journal-manifest-')));
  manifestPath = join(dir, 'MANIFEST.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const GOOD: JournalManifest = {
  schemaVersion: 1,
  generation: 3,
  active: 'active-3.jsonl',
  sealed: [
    { file: 'sealed-1.jsonl', idxFile: 'sealed-1.idx.json', entryCount: 4, byteLength: 400 },
    { file: 'sealed-2.jsonl', idxFile: 'sealed-2.idx.json', entryCount: 2, byteLength: 150 },
  ],
};

function clone(overrides: Record<string, unknown>): unknown {
  return { ...GOOD, ...overrides };
}

function reason(raw: unknown): string | undefined {
  const result = validateManifest(raw);
  return result.ok ? undefined : result.reason;
}

interface Recorder {
  readonly events: string[];
  readonly fs: Partial<DurableFileFs>;
}

function recordingFs(
  options: { failSync?: 'temp' | 'dir'; failDirNth?: number; failRename?: boolean; dirPath?: string } = {},
): Recorder {
  const events: string[] = [];
  let dirSyncs = 0;
  const label = (path: string): string => (path === (options.dirPath ?? dir) ? 'dir' : 'temp');
  const fs: Partial<DurableFileFs> = {
    open: async (path, flags, mode) => {
      const real = await fsPromises.open(path, flags, mode);
      const kind = label(path);
      return new Proxy(real, {
        get(target, property) {
          if (property === 'sync') {
            return async () => {
              events.push(`fsync:${kind}`);
              if (kind === 'dir') {
                dirSyncs += 1;
              }
              if (options.failSync === kind && (kind !== 'dir' || options.failDirNth === undefined || options.failDirNth === dirSyncs)) {
                throw new Error(`injected ${kind} fsync failure`);
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as FileHandle;
    },
    rename: async (from, to) => {
      events.push('rename');
      if (options.failRename === true) {
        throw new Error('injected rename failure');
      }
      return fsPromises.rename(from, to);
    },
  };
  return { events, fs };
}

describe('manifest', () => {
  it('round-trips a manifest through writeManifest and readManifest', async () => {
    await writeManifest(manifestPath, GOOD);
    expect(await readManifest(manifestPath)).toEqual({ ok: true, manifest: GOOD });
    expect(readFileSync(manifestPath, 'utf8')).toBe(`${JSON.stringify(GOOD)}\n`);
    expect(MANIFEST_SCHEMA_VERSION).toBe(1);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);
  });

  it('creates the parent directory when it does not exist', async () => {
    const nested = join(dir, 'journal', 'MANIFEST.json');
    await writeManifest(nested, GOOD);
    expect(await readManifest(nested)).toEqual({ ok: true, manifest: GOOD });
  });

  it('returns missing when MANIFEST.json does not exist', async () => {
    expect(await readManifest(manifestPath)).toEqual({ ok: false, reason: 'missing' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('returns unreadable on non-ENOENT I/O error', async () => {
    mkdirSync(manifestPath);
    const directory = await readManifest(manifestPath);
    expect(directory.ok).toBe(false);
    expect(!directory.ok && directory.reason).toBe('unreadable');

    const failing = await readManifest(manifestPath, {
      open: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    expect(failing).toMatchObject({ ok: false, reason: 'unreadable' });
  });

  it('refuses a symlinked MANIFEST.json as unreadable', async () => {
    writeFileSync(join(dir, 'real.json'), JSON.stringify(GOOD));
    await fsPromises.symlink(join(dir, 'real.json'), manifestPath);
    expect(await readManifest(manifestPath)).toMatchObject({ ok: false, reason: 'unreadable' });
  });

  it('refuses corrupt JSON, unknown schemaVersion, and malformed manifest fields', async () => {
    writeFileSync(manifestPath, '{"schemaVersion":1,');
    expect(await readManifest(manifestPath)).toMatchObject({ ok: false, reason: 'invalid' });

    writeFileSync(manifestPath, JSON.stringify({ ...GOOD, schemaVersion: 2 }));
    expect(await readManifest(manifestPath)).toMatchObject({ ok: false, reason: 'unknown-version' });

    expect(reason(clone({ schemaVersion: '1' }))).toBe('invalid');
    expect(reason(clone({ schemaVersion: 2 }))).toBe('unknown-version');
    expect(reason(clone({ generation: -1 }))).toBe('invalid');
    expect(reason(clone({ generation: 1.5 }))).toBe('invalid');
    expect(reason(clone({ active: 'MANIFEST.json' }))).toBe('invalid');
    expect(
      reason(
        clone({
          sealed: [
            { file: 'sealed-2.jsonl', idxFile: 'sealed-2.idx.json', entryCount: 1, byteLength: 1 },
            { file: 'sealed-1.jsonl', idxFile: 'sealed-1.idx.json', entryCount: 1, byteLength: 1 },
          ],
        }),
      ),
    ).toBe('invalid');
    expect(reason(clone({ active: 'active-9.jsonl' }))).toBe('invalid');
    expect(reason(clone({ sealed: [{ file: 'MANIFEST.json', idxFile: 'sealed-1.idx.json', entryCount: 1, byteLength: 1 }] }))).toBe('invalid');
    expect(reason(clone({ generation: '3' }))).toBe('invalid');
    expect(reason(clone({ active: '' }))).toBe('invalid');
    expect(reason(clone({ active: '../active-3.jsonl' }))).toBe('invalid');
    expect(reason(clone({ active: 7 }))).toBe('invalid');
    expect(reason(clone({ extra: true }))).toBe('invalid');
    expect(reason(clone({ sealed: [{ ...GOOD.sealed[0], entryCount: -1 }] }))).toBe('invalid');
    expect(reason(clone({ sealed: [{ ...GOOD.sealed[0], byteLength: 1.5 }] }))).toBe('invalid');
    expect(reason(clone({ sealed: [{ ...GOOD.sealed[0], idxFile: 'a/b.json' }] }))).toBe('invalid');
    expect(reason(clone({ sealed: [{ file: 'sealed-1.jsonl' }] }))).toBe('invalid');
    expect(reason(clone({ sealed: [GOOD.sealed[0], GOOD.sealed[0]] }))).toBe('invalid');
    expect(reason(clone({ sealed: [{ ...GOOD.sealed[0], file: 'active-3.jsonl' }] }))).toBe('invalid');
    expect(validateManifest(GOOD)).toEqual({ ok: true, manifest: GOOD });
  });

  it('refuses non-array and sparse sealed lists', () => {
    expect(reason(clone({ sealed: {} }))).toBe('invalid');
    expect(reason(clone({ sealed: 'sealed-1.jsonl' }))).toBe('invalid');
    expect(reason(clone({ sealed: null }))).toBe('invalid');
    const sparse: unknown[] = [GOOD.sealed[0]];
    sparse.length = 3;
    sparse[2] = GOOD.sealed[1];
    expect(reason(clone({ sealed: sparse }))).toBe('invalid');
    const extra = [GOOD.sealed[0]] as unknown[] & { note?: string };
    extra.note = 'x';
    expect(reason(clone({ sealed: extra }))).toBe('invalid');
  });

  it('refuses null, undefined, Proxy, throwing getter, and prototype-polluting keys', () => {
    expect(reason(null)).toBe('invalid');
    expect(reason(undefined)).toBe('invalid');
    expect(reason('manifest')).toBe('invalid');
    expect(reason(1)).toBe('invalid');
    expect(reason([])).toBe('invalid');
    expect(reason(new Proxy({ ...GOOD }, {}))).toBe('invalid');
    expect(reason(clone({ sealed: new Proxy([], {}) }))).toBe('invalid');
    expect(reason(clone({ sealed: [new Proxy({ ...GOOD.sealed[0] }, {})] }))).toBe('invalid');
    expect(reason(Object.create({ ...GOOD }))).toBe('invalid');

    let getterCalls = 0;
    const throwing = { ...GOOD };
    Object.defineProperty(throwing, 'generation', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter must not run');
      },
    });
    expect(validateManifest(throwing)).toMatchObject({ ok: false, reason: 'invalid' });
    const nestedGetter = [GOOD.sealed[0]];
    Object.defineProperty(nestedGetter, 0, {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter must not run');
      },
    });
    expect(reason(clone({ sealed: nestedGetter }))).toBe('invalid');
    expect(getterCalls).toBe(0);

    const polluted = JSON.parse(`{"__proto__":{"polluted":true},"schemaVersion":1,"generation":0,"active":"a.jsonl","sealed":[]}`) as unknown;
    expect(reason(polluted)).toBe('invalid');
    expect(reason(clone({ constructor: 'x' }))).toBe('invalid');
    expect(reason(clone({ prototype: {} }))).toBe('invalid');
    expect(reason(clone({ sealed: [{ ...GOOD.sealed[0], constructor: 'x' }] }))).toBe('invalid');
    expect(reason({ ...GOOD, [Symbol('s')]: 1 })).toBe('invalid');
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('calls temp fsync, rename, then directory fsync in exact order', async () => {
    const recorder = recordingFs();
    await writeManifest(manifestPath, GOOD, recorder.fs);
    expect(recorder.events).toEqual(['fsync:temp', 'rename', 'fsync:dir']);
    expect(await readManifest(manifestPath)).toEqual({ ok: true, manifest: GOOD });
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);
  });

  it('refuses an invalid manifest before touching the disk', async () => {
    const recorder = recordingFs();
    const missingDir = join(dir, 'never', 'MANIFEST.json');
    await expect(writeManifest(missingDir, { ...GOOD, generation: -1 } as JournalManifest, recorder.fs)).rejects.toBeInstanceOf(InvalidManifestError);
    await expect(writeManifest(missingDir, { ...GOOD, schemaVersion: 2 } as unknown as JournalManifest, recorder.fs)).rejects.toMatchObject({
      reason: 'unknown-version',
    });
    expect(recorder.events).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('cleans up temp file and preserves existing manifest when fsync or rename fails', async () => {
    await writeManifest(manifestPath, GOOD);
    const before = readFileSync(manifestPath, 'utf8');
    const next: JournalManifest = { ...GOOD, generation: 4, active: 'active-4.jsonl' };

    const tempSync = recordingFs({ failSync: 'temp' });
    await expect(writeManifest(manifestPath, next, tempSync.fs)).rejects.toThrow('injected temp fsync failure');
    expect(tempSync.events).toEqual(['fsync:temp']);

    const renaming = recordingFs({ failRename: true });
    await expect(writeManifest(manifestPath, next, renaming.fs)).rejects.toThrow('injected rename failure');
    expect(renaming.events).toEqual(['fsync:temp', 'fsync:dir', 'rename']);

    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);

    const dirSync = recordingFs({ failSync: 'dir', failDirNth: 2 });
    const dirFailure = await writeManifest(manifestPath, next, dirSync.fs).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(dirFailure).toBeInstanceOf(JournalSegmentError);
    expect(((dirFailure as JournalSegmentError).cause as Error).message).toBe('injected dir fsync failure');
    // The rename already replaced the manifest, so the pinned prior file is renamed back before rejecting.
    expect(dirSync.events).toEqual(['fsync:temp', 'fsync:dir', 'rename', 'fsync:dir', 'rename', 'fsync:dir']);
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);

    // The same restoration applies when the manifest did not exist before the failed write.
    const freshDir = join(dir, 'fresh');
    const freshPath = join(freshDir, 'MANIFEST.json');
    const freshSync = recordingFs({ failSync: 'dir', failDirNth: 1, dirPath: freshDir });
    await expect(writeManifest(freshPath, next, freshSync.fs)).rejects.toBeInstanceOf(JournalSegmentError);
    expect(await readManifest(freshPath)).toEqual({ ok: false, reason: 'missing' });
    expect(readdirSync(freshDir)).toEqual([]);
  });

  it('restores an unreadable prior manifest after a directory fsync failure', async () => {
    await writeManifest(manifestPath, GOOD);
    const before = readFileSync(manifestPath, 'utf8');
    const next: JournalManifest = { ...GOOD, generation: 4, active: 'active-4.jsonl' };
    const recorder = recordingFs({ failSync: 'dir', failDirNth: 2 });
    const unreadable: Partial<DurableFileFs> = {
      ...recorder.fs,
      open: async (path, flags, mode) => {
        if (path === manifestPath && (flags & (fsConstants.O_WRONLY | fsConstants.O_RDWR)) === 0) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return recorder.fs.open!(path, flags, mode);
      },
    };
    await expect(writeManifest(manifestPath, next, unreadable)).rejects.toBeInstanceOf(JournalSegmentError);
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);
  });

  it('refuses before the rename when the prior manifest cannot be pinned', async () => {
    await writeManifest(manifestPath, GOOD);
    const before = readFileSync(manifestPath, 'utf8');
    const recorder = recordingFs();
    const failing: Partial<DurableFileFs> = {
      ...recorder.fs,
      link: async () => {
        throw Object.assign(new Error('links not supported'), { code: 'EPERM' });
      },
    };
    await expect(writeManifest(manifestPath, { ...GOOD, generation: 4, active: 'active-4.jsonl' }, failing)).rejects.toThrow('links not supported');
    expect(recorder.events).toEqual(['fsync:temp']);
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);
  });

  it('reports a distinct error and keeps the prior file when restoration fails', async () => {
    await writeManifest(manifestPath, GOOD);
    const before = readFileSync(manifestPath, 'utf8');
    const recorder = recordingFs({ failSync: 'dir', failDirNth: 2 });
    let renames = 0;
    const failing: Partial<DurableFileFs> = {
      ...recorder.fs,
      rename: async (from, to) => {
        renames += 1;
        if (renames === 2) {
          throw new Error('injected restore failure');
        }
        return recorder.fs.rename!(from, to);
      },
    };
    const failure = await writeManifest(manifestPath, { ...GOOD, generation: 4, active: 'active-4.jsonl' }, failing).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(failure).toBeInstanceOf(DurableWriteNotRestoredError);
    const notRestored = failure as DurableWriteNotRestoredError;
    expect(notRestored.backupPath).toBeDefined();
    expect(readFileSync(notRestored.backupPath!, 'utf8')).toBe(before);
  });

  it('refuses before the rename when the backup link cannot be made durable', async () => {
    await writeManifest(manifestPath, GOOD);
    const before = readFileSync(manifestPath, 'utf8');
    const recorder = recordingFs({ failSync: 'dir', failDirNth: 1 });
    await expect(writeManifest(manifestPath, { ...GOOD, generation: 4, active: 'active-4.jsonl' }, recorder.fs)).rejects.toBeDefined();
    expect(recorder.events).toEqual(['fsync:temp', 'fsync:dir']);
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);
  });

  it('reports a distinct error when the directory fsync after restoring fails', async () => {
    await writeManifest(manifestPath, GOOD);
    const recorder = recordingFs({ failSync: 'dir', failDirNth: 2 });
    const failing: Partial<DurableFileFs> = {
      ...recorder.fs,
      open: async (path, flags, mode) => {
        const handle = await recorder.fs.open!(path, flags, mode);
        return handle;
      },
    };
    // Fail the 3rd directory fsync (the one after restoring) as well as the 2nd.
    let dirSyncs = 0;
    const both: Partial<DurableFileFs> = {
      ...failing,
      open: async (path, flags, mode) => {
        const handle = await failing.open!(path, flags, mode);
        if (path !== dir) {
          return handle;
        }
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'sync') {
              return async () => {
                dirSyncs += 1;
                if (dirSyncs >= 2) {
                  throw new Error(`injected dir fsync failure ${dirSyncs}`);
                }
                return target.sync();
              };
            }
            const value = Reflect.get(target, property) as unknown;
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        }) as FileHandle;
      },
    };
    const failure = await writeManifest(manifestPath, { ...GOOD, generation: 4, active: 'active-4.jsonl' }, both).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(failure).toBeInstanceOf(DurableWriteNotRestoredError);
    // The prior manifest was already renamed back, so no backup link remains to be named.
    expect((failure as DurableWriteNotRestoredError).backupPath).toBeUndefined();
    expect(readFileSync(manifestPath, 'utf8')).toBe(`${JSON.stringify(GOOD)}\n`);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);
  });

  it('syncs the parent of every newly created directory before the temp file, rename and directory', async () => {
    const nested = join(dir, 'a', 'b', 'MANIFEST.json');
    const events: string[] = [];
    const label = (path: string): string => (path.startsWith(dir) ? `dir:${path.slice(dir.length) || '/'}` : path);
    const recording: Partial<DurableFileFs> = {
      open: async (path, flags, mode) => {
        const real = await fsPromises.open(path, flags, mode);
        const kind = path.startsWith(dir) && !path.endsWith('.tmp') ? label(path) : 'temp';
        return new Proxy(real, {
          get(target, property) {
            if (property === 'sync') {
              return async () => {
                events.push(`fsync:${kind}`);
                return target.sync();
              };
            }
            const value = Reflect.get(target, property) as unknown;
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        }) as FileHandle;
      },
      rename: async (from, to) => {
        events.push('rename');
        return fsPromises.rename(from, to);
      },
    };
    await writeManifest(nested, GOOD, recording);
    expect(events).toEqual(['fsync:dir:/a', 'fsync:dir:/', 'fsync:temp', 'rename', 'fsync:dir:/a/b']);
    expect(await readManifest(nested)).toEqual({ ok: true, manifest: GOOD });
  });

  it('sweeps a stale .prior link of an earlier crash and keeps the manifest and unrelated files', async () => {
    await writeManifest(manifestPath, GOOD);
    const stale = join(dir, '.MANIFEST.json.4242.0b9f6f1c-1d3e-4c7a-9a55-2f0a1f1c7e11.prior');
    const unrelated = [join(dir, '.OTHER.json.4242.0b9f6f1c.prior'), join(dir, '.MANIFEST.json.notes.prior'), join(dir, 'MANIFEST.json.prior'), join(dir, 'MANIFEST.json.bak')];
    writeFileSync(stale, 'stale prior');
    for (const path of unrelated) {
      writeFileSync(path, 'keep');
    }
    const next: JournalManifest = { ...GOOD, generation: 4, active: 'active-4.jsonl' };
    await writeManifest(manifestPath, next);
    expect(readdirSync(dir).sort()).toEqual(['.MANIFEST.json.notes.prior', '.OTHER.json.4242.0b9f6f1c.prior', 'MANIFEST.json', 'MANIFEST.json.bak', 'MANIFEST.json.prior']);
    expect(await readManifest(manifestPath)).toEqual({ ok: true, manifest: next });
  });

  it('never rejects a durable write for a sweep failure, and leaves the new manifest on disk', async () => {
    await writeManifest(manifestPath, GOOD);
    const next: JournalManifest = { ...GOOD, generation: 4, active: 'active-4.jsonl' };
    const vanished = '.MANIFEST.json.1.aaaa.prior';
    const denied = '.MANIFEST.json.2.bbbb.prior';
    const unlinked: string[] = [];
    const sweeping: Partial<DurableFileFs> = {
      readdir: async () => [vanished, denied, 'MANIFEST.json', '.OTHER.json.3.cccc.prior'],
      unlink: async (path) => {
        if (path.endsWith(vanished) || path.endsWith(denied)) {
          unlinked.push(path);
          const code = path.endsWith(vanished) ? 'ENOENT' : 'EACCES';
          throw Object.assign(new Error(`injected ${code}`), { code });
        }
        return fsPromises.unlink(path);
      },
    };
    await writeManifest(manifestPath, next, sweeping);
    expect(unlinked).toEqual([join(dir, vanished), join(dir, denied)]);
    expect(await readManifest(manifestPath)).toEqual({ ok: true, manifest: next });
    expect(readFileSync(manifestPath, 'utf8')).toBe(`${JSON.stringify(next)}\n`);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);

    const listing: Partial<DurableFileFs> = {
      readdir: async () => {
        throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
      },
    };
    const last: JournalManifest = { ...GOOD, generation: 5, active: 'active-5.jsonl' };
    await writeManifest(manifestPath, last, listing);
    expect(await readManifest(manifestPath)).toEqual({ ok: true, manifest: last });
  });

  it('never replaces the manifest when the temp file cannot be opened', async () => {
    await writeManifest(manifestPath, GOOD);
    const before = readFileSync(manifestPath, 'utf8');
    const failing: Partial<DurableFileFs> = {
      constants: { ...fsConstants },
      open: async () => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      },
    };
    await expect(writeManifest(manifestPath, { ...GOOD, generation: 9, active: 'active-9.jsonl' }, failing)).rejects.toThrow('no space');
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['MANIFEST.json']);
  });
});
