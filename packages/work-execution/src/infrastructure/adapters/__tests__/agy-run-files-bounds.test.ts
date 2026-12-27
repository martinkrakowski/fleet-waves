// The read bounds and the state home handling of the agy run files.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AGY_RUN_FILES_SCRIPT, decodeAgyRunFiles } from '../AgyRunFiles.helper.js';

const answerWithLock = (bytes: number): string =>
  JSON.stringify({ lock: Buffer.alloc(bytes, 'l').toString('base64'), last: null, out: null, err: null });

describe('decodeAgyRunFiles lock bound', () => {
  it('holds the lock text to a read bound lower than the file limit', () => {
    expect(decodeAgyRunFiles(answerWithLock(10), 10)).toMatchObject({ ok: true });
    expect(decodeAgyRunFiles(answerWithLock(11), 10)).toEqual({ ok: false, reason: 'oversized-lock' });
  });
});

describe('the run files script state home', () => {
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'agy-state-home-'));
    mkdirSync(join(root, 'worktree'));
    mkdirSync(join(root, 'state'));
    symlinkSync(join(root, 'state'), join(root, 'linked'));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each(['', '/'])('refuses a linked state home written with "%s" at its end', (suffix) => {
    const stdout = execFileSync(
      'python3',
      ['-I', '-c', AGY_RUN_FILES_SCRIPT, join(root, 'worktree'), join(root, 'linked') + suffix],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(stdout)).toEqual({ reason: 'link-directory' });
  });
});
