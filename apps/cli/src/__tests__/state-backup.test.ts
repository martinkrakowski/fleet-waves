/** `fleet-v2 state backup`: one line and an exit code by outcome. */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openStateConnection } from '@fleet/work-execution';

import { runCli, type CliIo } from '../index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-state-backup-'));
  dirs.push(dir);
  return dir;
}

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t) };
  const code = await runCli(argv, io);
  return { code, out: out.join(''), err: err.join('') };
}

describe('state backup command', () => {
  it('state backup prints one line with the count and exits 0, 1 or 2 by the outcome', async () => {
    const dir = makeDir();
    expect(await run(['--state-dir', dir, 'state', 'backup'])).toEqual({
      code: 0,
      out: 'state backup: no-database\n',
      err: '',
    });

    const connection = openStateConnection({ filePath: path.join(dir, 'work-execution.db'), create: true });
    connection.exec(
      'CREATE TABLE attempt (id TEXT PRIMARY KEY, work_order_id TEXT); INSERT INTO attempt VALUES (\'a\', \'w\'), (\'b\', \'w\')',
    );
    connection.close();
    const done = await run(['--state-dir', dir, 'state', 'backup']);
    expect(done.code).toBe(0);
    expect(done.err).toBe('');
    expect(done.out).toMatch(
      /^state backup: backed-up work-execution-\d{8}T\d{6}Z\.db, 2 records, 0 old copies removed\n$/,
    );

    const bad = makeDir();
    writeFileSync(path.join(bad, 'work-execution.db'), 'x', { mode: 0o600 });
    symlinkSync(makeDir(), path.join(bad, 'backups'));
    expect(await run(['--state-dir', bad, 'state', 'backup'])).toEqual({
      code: 1,
      out: '',
      err: 'state backup: refused (backup-folder-invalid)\n',
    });

    expect((await run(['--state-dir', dir, 'state', 'backup', 'extra'])).code).toBe(2);
    expect((await run(['state', 'backup'])).code).toBe(2);
  });

  it('state backup also reports unfinished copies it left in place', async () => {
    const dir = makeDir();
    const connection = openStateConnection({ filePath: path.join(dir, 'work-execution.db'), create: true });
    connection.exec('CREATE TABLE attempt (id TEXT PRIMARY KEY)');
    connection.close();
    mkdirSync(path.join(dir, 'backups'), { mode: 0o700 });
    writeFileSync(path.join(dir, 'backups', 'work-execution-20250101T000000Z.db.partial'), 'x');

    const done = await run(['--state-dir', dir, 'state', 'backup']);
    expect(done.out).toContain(', 0 records, 0 old copies removed, 1 unfinished copy left\n');
  });
});
