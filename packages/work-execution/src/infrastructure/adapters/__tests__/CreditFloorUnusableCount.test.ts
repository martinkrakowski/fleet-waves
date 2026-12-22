import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CREDIT_FLOOR_UNUSABLE_FILE, creditFloorUnusableCount } from '../CreditFloorUnusableCount.helper.js';

describe('creditFloorUnusableCount', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'credit-floor-count-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('starts at 0 and gives a new instance over the same state directory the stored count', async () => {
    expect(await creditFloorUnusableCount(stateDir).read()).toBe(0);
    await creditFloorUnusableCount(stateDir).write(2);
    expect(await creditFloorUnusableCount(stateDir).read()).toBe(2);
  });

  it.each(['{ not json', '["2"]', '[-1]', '[1.5]', '[]', '[0, 0]'])('throws on the unreadable content %s and can overwrite it', async (content) => {
    writeFileSync(join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE), content);
    const counter = creditFloorUnusableCount(stateDir);
    await expect(counter.read()).rejects.toThrow('cannot be read');
    await counter.write(0);
    expect(await counter.read()).toBe(0);
  });

  it('reads a missing file as 0, also after a stored count was deleted', async () => {
    const counter = creditFloorUnusableCount(stateDir);
    await counter.write(2);
    rmSync(join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE));
    expect(await counter.read()).toBe(0);
  });

  it('refuses a symlink to a valid count and replaces the link, not its target, on write', async () => {
    const elsewhere = join(stateDir, 'elsewhere.json');
    writeFileSync(elsewhere, '[0]');
    symlinkSync(elsewhere, join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE));
    const counter = creditFloorUnusableCount(stateDir);
    await expect(counter.read()).rejects.toThrow('cannot be read');
    await counter.write(3);
    expect(await counter.read()).toBe(3);
    expect(readFileSync(elsewhere, 'utf8')).toBe('[0]');
  });

  it('refuses a directory and a file above the size cap', async () => {
    const target = join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE);
    mkdirSync(target);
    await expect(creditFloorUnusableCount(stateDir).read()).rejects.toThrow('cannot be read');
    rmSync(target, { recursive: true });
    writeFileSync(target, `[0]${' '.repeat(1024)}`);
    await expect(creditFloorUnusableCount(stateDir).read()).rejects.toThrow('cannot be read');
  });

  it('reads a count in a file of exactly the size cap', async () => {
    writeFileSync(join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE), `[2]${' '.repeat(1021)}`);
    expect(await creditFloorUnusableCount(stateDir).read()).toBe(2);
  });

  it('refuses a named pipe that holds a valid count, without waiting on it', async () => {
    const target = join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE);
    execFileSync('mkfifo', [target]);
    const pipe = openSync(target, 'r+');
    try {
      writeSync(pipe, '[0]');
      await expect(creditFloorUnusableCount(stateDir).read()).rejects.toThrow('cannot be read');
    } finally {
      closeSync(pipe);
    }
  });

  it('keeps the count in memory without a state directory', async () => {
    const counter = creditFloorUnusableCount();
    await counter.write(1);
    expect(await counter.read()).toBe(1);
    expect(await creditFloorUnusableCount().read()).toBe(0);
    const blank = creditFloorUnusableCount('  ');
    await blank.write(1);
    expect(await blank.read()).toBe(1);
    expect(await creditFloorUnusableCount('  ').read()).toBe(0);
  });
});
