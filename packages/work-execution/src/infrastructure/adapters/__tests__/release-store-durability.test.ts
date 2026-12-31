import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ReleaseStoreAdapter, type ReleaseStoreFs } from '../ReleaseStoreAdapter.adapter.js';

const sha = (digit: string): string => digit.repeat(40);
const A = sha('a');
const B = sha('b');
const at = (day: number): string => `2026-11-0${day}T09:00:00.000Z`;

describe('ReleaseStoreAdapter marker durability', () => {
  let tempDir: string;
  let root: string;
  let adapter: ReleaseStoreAdapter;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-release-store-durability-'));
    root = path.join(tempDir, 'releases');
    adapter = new ReleaseStoreAdapter();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function verified(store: ReleaseStoreAdapter, storeRoot: string, digit: string, day: number): Promise<string> {
    const id = sha(digit);
    const prepared = await store.prepare({ root: storeRoot, sha: id });
    if (prepared.outcome !== 'prepared') {
      throw new Error(`prepare refused for ${id}`);
    }
    const entry = path.join(prepared.buildDir, 'apps', 'cli', 'dist');
    await fs.mkdir(entry, { recursive: true });
    await fs.writeFile(path.join(entry, 'bin.js'), '// cli\n');
    expect(
      await store.markVerified({ root: storeRoot, sha: id, buildId: prepared.buildId, builtAtIso: at(day) }),
    ).toEqual({ outcome: 'ok' });
    return id;
  }

  /** A filesystem whose `open` wraps the handle's `sync` and which records writes, syncs and renames. */
  function recordingFs(
    events: Array<{ readonly op: string; readonly target: string; readonly from?: string; readonly to?: string }>,
  ): Partial<ReleaseStoreFs> {
    return {
      writeFile: async (file, data, options) => {
        events.push({ op: 'write', target: String(file) });
        return fs.writeFile(file, data, options);
      },
      open: async (target, flags, mode) => {
        const handle = await fs.open(target, flags, mode);
        return new Proxy(handle, {
          get(object, property) {
            if (property === 'sync') {
              return async () => {
                events.push({ op: 'sync', target: String(target) });
                await object.sync();
              };
            }
            const value: unknown = Reflect.get(object, property);
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
          },
        });
      },
      rename: async (from, to) => {
        events.push({ op: 'rename', target: String(to), from: String(from), to: String(to) });
        return fs.rename(from, to);
      },
    };
  }

  it('syncs a marker before renaming it and syncs its directory after', async () => {
    const id = sha('a');
    const prepared = await adapter.prepare({ root, sha: id });
    if (prepared.outcome !== 'prepared') {
      throw new Error(`prepare refused for ${id}`);
    }
    const entry = path.join(prepared.buildDir, 'apps', 'cli', 'dist');
    await fs.mkdir(entry, { recursive: true });
    await fs.writeFile(path.join(entry, 'bin.js'), '// cli\n');
    const events: Array<{ readonly op: string; readonly target: string; readonly from?: string; readonly to?: string }> = [];
    const recorder = new ReleaseStoreAdapter(recordingFs(events));
    const markerPath = path.join(prepared.buildDir, '.fleet-release-verified');
    expect(
      await recorder.markVerified({ root, sha: id, buildId: prepared.buildId, builtAtIso: at(1) }),
    ).toEqual({ outcome: 'ok' });
    expect(events.map((event) => event.op)).toEqual(['write', 'sync', 'rename', 'sync']);
    const temp = events[0].target;
    expect(path.dirname(temp)).toBe(prepared.buildDir);
    expect(path.basename(temp)).toMatch(/^\.\.fleet-release-verified\..+\.tmp$/);
    expect(events[1]).toEqual({ op: 'sync', target: temp });
    expect(events[2]).toEqual({ op: 'rename', target: markerPath, from: temp, to: markerPath });
    expect(events[3]).toEqual({ op: 'sync', target: prepared.buildDir });
  });

  it('writes markers owner-only', async () => {
    await verified(adapter, root, 'a', 1);
    const buildMarker = path.join(root, A, '.fleet-release-verified');
    expect((await fs.stat(buildMarker)).mode & 0o777).toBe(0o600);
    expect(await adapter.repoint({ root, sha: A })).toEqual({ outcome: 'ok' });
    const opMarker = path.join(root, '.release-ops', 'current-op.json');
    expect((await fs.stat(opMarker)).mode & 0o777).toBe(0o600);
  });

  /** A filesystem whose `open` wraps `sync`, failing once per matching `r+` temp sync. */
  function failingTempSyncFs(
    matches: (dir: string, base: string) => boolean,
  ): { readonly fs: Partial<ReleaseStoreFs>; readonly failures: { count: number } } {
    const failures = { count: 0 };
    return {
      fs: {
        open: async (target, flags, mode) => {
          const handle = await fs.open(target, flags, mode);
          return new Proxy(handle, {
            get(object, property) {
              if (property === 'sync') {
                return async () => {
                  if (String(flags) === 'r+' && matches(path.dirname(String(target)), path.basename(String(target)))) {
                    failures.count += 1;
                    throw new Error('forced temp sync failure');
                  }
                  await object.sync();
                };
              }
              const value: unknown = Reflect.get(object, property);
              return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
            },
          });
        },
      },
      failures,
    };
  }

  it('keeps the previous marker when the new one cannot be synced', async () => {
    await verified(adapter, root, 'a', 1);
    await verified(adapter, root, 'b', 2);
    const opId = 'a'.repeat(32);
    expect(await adapter.repoint({ root, sha: A, opId })).toEqual({ outcome: 'ok' });
    const markerPath = path.join(root, '.release-ops', 'current-op.json');
    const previous = await fs.readFile(markerPath, 'utf8');
    const opsDir = path.join(root, '.release-ops');
    const { fs: failingSync, failures } = failingTempSyncFs(
      (dir, base) => dir === opsDir && base.startsWith('.current-op.json.'),
    );
    const failing = new ReleaseStoreAdapter(failingSync);
    expect(await failing.repoint({ root, sha: B })).toEqual({ outcome: 'unreadable' });
    expect(failures.count).toBe(1);
    expect(await fs.readFile(markerPath, 'utf8')).toBe(previous);
    expect(await adapter.readLastCurrentOp({ root })).toEqual({ outcome: 'read', sha: A, opId });
    expect(await fs.readlink(path.join(root, 'current'))).toBe(A);
    expect((await fs.readdir(opsDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect((await fs.readdir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps previous bytes and removes temp files when markVerified, intent, or driver binding sync fails', async () => {
    const prepared = await adapter.prepare({ root, sha: A });
    if (prepared.outcome !== 'prepared') {
      throw new Error(`prepare refused for ${A}`);
    }
    const entry = path.join(prepared.buildDir, 'apps', 'cli', 'dist');
    await fs.mkdir(entry, { recursive: true });
    await fs.writeFile(path.join(entry, 'bin.js'), '// cli\n');
    const verifiedSync = failingTempSyncFs(
      (dir, base) => dir === prepared.buildDir && /^\.\.fleet-release-verified\..+\.tmp$/.test(base),
    );
    expect(
      await new ReleaseStoreAdapter(verifiedSync.fs).markVerified({
        root,
        sha: A,
        buildId: prepared.buildId,
        builtAtIso: at(1),
      }),
    ).toEqual({ outcome: 'unreadable' });
    expect(verifiedSync.failures.count).toBe(1);
    await expect(fs.lstat(path.join(root, A))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(prepared.buildDir, '.fleet-release-verified'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.readdir(prepared.buildDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const opsDir = path.join(root, '.release-ops');
    const intentPath = path.join(opsDir, `install-${A}.intent`);
    const isFreshIntentTemp = (dir: string, base: string): boolean =>
      dir === opsDir && base.startsWith(`install-${A}.intent.`) && base.endsWith('.tmp');
    const freshSync = failingTempSyncFs(isFreshIntentTemp);
    expect(
      await new ReleaseStoreAdapter(freshSync.fs).beginOperation({
        root,
        action: 'install',
        sha: A,
        opId: 'a'.repeat(32),
        nowIso: '2026-11-01T09:00:00.000Z',
      }),
    ).toEqual({ outcome: 'unreadable' });
    expect(freshSync.failures.count).toBe(1);
    await expect(fs.lstat(intentPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.readdir(opsDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const opId = 'b'.repeat(32);
    expect(
      await adapter.beginOperation({
        root,
        action: 'install',
        sha: A,
        opId,
        nowIso: '2026-11-01T09:00:00.000Z',
      }),
    ).toEqual({ outcome: 'started', opId });
    const previousIntent = await fs.readFile(intentPath, 'utf8');
    expect(previousIntent).toBe(
      `{"version":1,"opId":"${opId}","action":"install","sha":"${A}","createdAtIso":"2026-11-01T09:00:00.000Z","repointed":false}`,
    );
    const repointedSync = failingTempSyncFs(
      (dir, base) => dir === opsDir && base.startsWith(`.install-${A}.intent.`) && base.endsWith('.tmp'),
    );
    expect(
      await new ReleaseStoreAdapter(repointedSync.fs).markRepointed({ root, action: 'install', sha: A, opId }),
    ).toEqual({ outcome: 'unreadable' });
    expect(repointedSync.failures.count).toBe(1);
    expect(await fs.readFile(intentPath, 'utf8')).toBe(previousIntent);
    expect((await fs.readdir(opsDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const resumedSync = failingTempSyncFs(isFreshIntentTemp);
    expect(
      await new ReleaseStoreAdapter(resumedSync.fs).beginOperation({
        root,
        action: 'install',
        sha: A,
        opId,
        nowIso: '2026-11-01T09:00:00.000Z',
      }),
    ).toEqual({ outcome: 'unreadable' });
    expect(resumedSync.failures.count).toBe(1);
    expect(await fs.readFile(intentPath, 'utf8')).toBe(previousIntent);
    expect((await fs.readdir(opsDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const isDriverTemp = (dir: string, base: string): boolean =>
      dir === root && base.startsWith('.release-driver.') && base.endsWith('.tmp');
    const freshDriver = failingTempSyncFs(isDriverTemp);
    expect(
      await new ReleaseStoreAdapter(freshDriver.fs).bindDriver({ root, stateDir: '/var/state/first' }),
    ).toEqual({ outcome: 'unreadable' });
    expect(freshDriver.failures.count).toBe(1);
    expect(await adapter.readDriverBinding({ root })).toEqual({ outcome: 'unbound' });
    expect((await fs.readdir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    expect(await adapter.bindDriver({ root, stateDir: '/var/state/first' })).toEqual({
      outcome: 'bound',
      stateDir: '/var/state/first',
    });
    const existingDriver = failingTempSyncFs(isDriverTemp);
    expect(
      await new ReleaseStoreAdapter(existingDriver.fs).bindDriver({ root, stateDir: '/var/state/second' }),
    ).toEqual({ outcome: 'unreadable' });
    expect(existingDriver.failures.count).toBe(1);
    expect(await fs.readFile(path.join(root, '.release-driver'), 'utf8')).toBe('/var/state/first');
    expect(await adapter.readDriverBinding({ root })).toEqual({ outcome: 'bound', stateDir: '/var/state/first' });
    expect((await fs.readdir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('restores the previous marker when the directory sync fails', async () => {
    await verified(adapter, root, 'b', 2);
    const opIdA = 'a'.repeat(32);
    expect(await adapter.repoint({ root, sha: B, opId: opIdA })).toEqual({ outcome: 'ok' });
    const opsDir = path.join(root, '.release-ops');
    const markerPath = path.join(opsDir, 'current-op.json');
    const previous = await fs.readFile(markerPath, 'utf8');
    let directorySyncs = 0;
    const failingFirstDirSync: Partial<ReleaseStoreFs> = {
      open: async (target, flags, mode) => {
        const handle = await fs.open(target, flags, mode);
        return new Proxy(handle, {
          get(object, property) {
            if (property === 'sync') {
              return async () => {
                if (String(target) === opsDir && String(flags) === 'r') {
                  directorySyncs += 1;
                  if (directorySyncs === 1) {
                    throw new Error('forced directory sync failure');
                  }
                }
                await object.sync();
              };
            }
            const value: unknown = Reflect.get(object, property);
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
          },
        });
      },
    };
    const failing = new ReleaseStoreAdapter(failingFirstDirSync);
    await verified(adapter, root, 'a', 1);
    expect(await failing.repoint({ root, sha: A, opId: 'b'.repeat(32) })).toEqual({ outcome: 'unreadable' });
    expect(await fs.readFile(markerPath, 'utf8')).toBe(previous);
    expect(await adapter.readLastCurrentOp({ root })).toEqual({ outcome: 'read', sha: B, opId: opIdA });
    expect(await fs.readlink(path.join(root, 'current'))).toBe(B);
    expect((await fs.readdir(root)).filter((name) => name.startsWith('.current.'))).toEqual([]);
    // With no previous marker, the failed directory sync removes the new one.
    const root2 = path.join(tempDir, 'releases-2');
    await verified(adapter, root2, 'a', 1);
    const opsDir2 = path.join(root2, '.release-ops');
    const markerPath2 = path.join(opsDir2, 'current-op.json');
    let root2DirectorySyncs = 0;
    const failingFirstDirSync2: Partial<ReleaseStoreFs> = {
      open: async (target, flags, mode) => {
        const handle = await fs.open(target, flags, mode);
        return new Proxy(handle, {
          get(object, property) {
            if (property === 'sync') {
              return async () => {
                if (String(target) === opsDir2 && String(flags) === 'r') {
                  root2DirectorySyncs += 1;
                  if (root2DirectorySyncs === 1) {
                    throw new Error('forced directory sync failure');
                  }
                }
                await object.sync();
              };
            }
            const value: unknown = Reflect.get(object, property);
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
          },
        });
      },
    };
    const failing2 = new ReleaseStoreAdapter(failingFirstDirSync2);
    expect(await failing2.repoint({ root: root2, sha: A })).toEqual({ outcome: 'unreadable' });
    await expect(fs.lstat(markerPath2)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await adapter.readLastCurrentOp({ root: root2 })).toEqual({ outcome: 'none' });
    await expect(fs.lstat(path.join(root2, 'current'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('chmods staged intents and atomic temp files to 0600 even under a permissive umask', async () => {
    const previousUmask = process.umask(0o000);
    const chmodCalls: Array<{ readonly target: string; readonly mode: string | number }> = [];
    try {
      const recording: Partial<ReleaseStoreFs> = {
        chmod: async (target, mode) => {
          chmodCalls.push({ target: String(target), mode });
          return fs.chmod(target, mode);
        },
      };
      const store = new ReleaseStoreAdapter(recording);
      const prepared = await store.prepare({ root, sha: A });
      if (prepared.outcome !== 'prepared') {
        throw new Error(`prepare refused for ${A}`);
      }
      const entry = path.join(prepared.buildDir, 'apps', 'cli', 'dist');
      await fs.mkdir(entry, { recursive: true });
      await fs.writeFile(path.join(entry, 'bin.js'), '// cli\n');
      expect(
        await store.markVerified({ root, sha: A, buildId: prepared.buildId, builtAtIso: at(1) }),
      ).toEqual({ outcome: 'ok' });
      const opId = 'a'.repeat(32);
      expect(
        await store.beginOperation({ root, action: 'install', sha: A, opId, nowIso: at(1) }),
      ).toEqual({ outcome: 'started', opId });
      expect(await store.repoint({ root, sha: A, opId })).toEqual({ outcome: 'ok' });

      const opsDir = path.join(root, '.release-ops');
      const intentPath = path.join(opsDir, `install-${A}.intent`);
      expect((await fs.stat(intentPath)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.join(root, A, '.fleet-release-verified'))).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.join(opsDir, 'current-op.json'))).mode & 0o777).toBe(0o600);
      expect(chmodCalls.every((call) => call.mode === 0o600)).toBe(true);
      expect(
        chmodCalls.some((call) =>
          path.dirname(call.target) === opsDir &&
          path.basename(call.target).startsWith(`install-${A}.intent.`) &&
          call.target.endsWith('.tmp'),
        ),
      ).toBe(true);
      expect(
        chmodCalls.some((call) =>
          path.basename(call.target).startsWith('..fleet-release-verified.') &&
          call.target.endsWith('.tmp'),
        ),
      ).toBe(true);
      expect(
        chmodCalls.some((call) =>
          path.basename(call.target).startsWith('.current-op.json.') &&
          call.target.endsWith('.tmp'),
        ),
      ).toBe(true);

      const failingIntentChmod: Partial<ReleaseStoreFs> = {
        chmod: async (target, mode) => {
          if (String(target).includes(`swap-${A}.intent.`) && String(target).endsWith('.tmp')) {
            throw new Error('forced staged chmod failure');
          }
          return fs.chmod(target, mode);
        },
      };
      expect(
        await new ReleaseStoreAdapter(failingIntentChmod).beginOperation({
          root,
          action: 'swap',
          sha: A,
          opId: 'b'.repeat(32),
          nowIso: at(1),
        }),
      ).toEqual({ outcome: 'unreadable' });
      await expect(fs.lstat(path.join(opsDir, `swap-${A}.intent`))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await fs.readdir(opsDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

      const markerPath = path.join(opsDir, 'current-op.json');
      const previousMarker = await fs.readFile(markerPath, 'utf8');
      let failOnce = true;
      const failingAtomicChmod: Partial<ReleaseStoreFs> = {
        chmod: async (target, mode) => {
          if (
            failOnce &&
            String(target).includes('.current-op.json.') &&
            String(target).endsWith('.tmp')
          ) {
            failOnce = false;
            throw new Error('forced atomic chmod failure');
          }
          return fs.chmod(target, mode);
        },
      };
      expect(
        await new ReleaseStoreAdapter(failingAtomicChmod).repoint({ root, sha: A }),
      ).toEqual({ outcome: 'unreadable' });
      expect(await fs.readFile(markerPath, 'utf8')).toBe(previousMarker);
      expect((await fs.readdir(opsDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      process.umask(previousUmask);
    }
  });
});
