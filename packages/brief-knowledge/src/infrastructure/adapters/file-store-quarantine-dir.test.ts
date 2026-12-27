import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  keepQuarantineCopy,
  quarantineUnreadable,
  restoreRecordListStore,
  StateFileUnreadableError,
  type QuarantineFs,
  type StateFileInspection,
} from './file-store.js';

const tempDirs: string[] = [];

async function makeTempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'brief-knowledge-quarantine-dir-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('quarantine directory must be a real directory', () => {
  const storePath = (stateDir: string) => join(stateDir, 'store.json');
  const quarantinePath = (stateDir: string) => join(stateDir, 'quarantine');
  const garbage = '{ not valid json';

  it('refuses to quarantine through a linked directory', async () => {
    const stateDir = await makeTempStateDir();
    const targetDir = await mkdtemp(join(tmpdir(), 'brief-knowledge-quarantine-target-'));
    tempDirs.push(targetDir);
    const store = storePath(stateDir);
    await writeFile(store, garbage, 'utf8');
    await symlink(targetDir, quarantinePath(stateDir));

    const error = await quarantineUnreadable(store, 'detail', Buffer.from(garbage)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StateFileUnreadableError);
    expect((error as StateFileUnreadableError).quarantinePath).toBeNull();
    // Nothing was written through the link, and the store bytes are unchanged.
    expect(await readdir(targetDir)).toEqual([]);
    expect(await readFile(store, 'utf8')).toBe(garbage);
  });

  it('refuses to quarantine when the name is a file', async () => {
    const stateDir = await makeTempStateDir();
    const store = storePath(stateDir);
    await writeFile(store, garbage, 'utf8');
    await writeFile(quarantinePath(stateDir), 'not a directory', 'utf8');

    const error = await quarantineUnreadable(store, 'detail', Buffer.from(garbage)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StateFileUnreadableError);
    expect((error as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((error as Error).message).toContain('quarantine directory is not a real directory');
    expect(await readFile(store, 'utf8')).toBe(garbage);
  });

  it('refuses a restore rather than copy through a link', async () => {
    const stateDir = await makeTempStateDir();
    const targetDir = await mkdtemp(join(tmpdir(), 'brief-knowledge-restore-target-'));
    tempDirs.push(targetDir);
    const store = storePath(stateDir);
    await writeFile(store, garbage, 'utf8');
    await symlink(targetDir, quarantinePath(stateDir));
    const candidate = Buffer.from('{"records":[]}', 'utf8');
    const expectedCurrentSha256 = createHash('sha256').update(garbage).digest('hex');
    const inspect = (bytes: Buffer): StateFileInspection =>
      bytes.equals(candidate)
        ? { status: 'ok', recordCount: 0 }
        : { status: 'unreadable', detail: 'unparseable', recordIndex: null };

    const outcome = await restoreRecordListStore('store.json', inspect, {
      stateDir,
      candidate,
      expectedCurrentSha256,
    });
    expect(outcome.status).toBe('refused');
    if (outcome.status === 'refused') {
      expect(outcome.reason).toContain('quarantine directory is not a real directory');
    }
    expect(await readFile(store, 'utf8')).toBe(garbage);
    expect(await readdir(targetDir)).toEqual([]);
  });

  it('refuses when the injected filesystem reports a non-directory', async () => {
    const stateDir = await makeTempStateDir();
    const store = storePath(stateDir);
    await writeFile(store, garbage, 'utf8');
    const injectedFs: QuarantineFs = {
      mkdir,
      chmod,
      readFile,
      writeFile,
      readdir,
      rm,
      lstat: async () => ({ isFile: () => false, isDirectory: () => false }),
    };

    const error = await quarantineUnreadable(
      store,
      'detail',
      Buffer.from(garbage),
      injectedFs,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFileUnreadableError);
    expect((error as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((error as Error).message).toContain('quarantine directory is not a real directory');
    expect(await readdir(stateDir)).not.toContain('quarantine');
    expect(await readFile(store, 'utf8')).toBe(garbage);
  });

  it('still quarantines into a missing or real directory', async () => {
    // Missing: the copy creates the directory itself.
    const missingDir = await makeTempStateDir();
    const missingStore = storePath(missingDir);
    const missingBytes = Buffer.from(garbage);
    const missingCopy = await keepQuarantineCopy(missingStore, missingBytes);
    expect(missingCopy.quarantinePath).not.toBeNull();
    expect(await readFile(missingCopy.quarantinePath!)).toEqual(missingBytes);
    expect((await readdir(quarantinePath(missingDir))).length).toBeGreaterThan(0);

    // Real directory: the copy lands inside it.
    const realDir = await makeTempStateDir();
    const realStore = storePath(realDir);
    const realBytes = Buffer.from('also unreadable');
    await mkdir(quarantinePath(realDir));
    const realCopy = await keepQuarantineCopy(realStore, realBytes);
    expect(realCopy.quarantinePath).not.toBeNull();
    expect(await readFile(realCopy.quarantinePath!)).toEqual(realBytes);
    expect((await readdir(quarantinePath(realDir))).length).toBeGreaterThan(0);
  });
});
