import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  it.each(['{ not json', '["2"]', '[-1]', '[1.5]'])('throws on the unreadable content %s and can overwrite it', async (content) => {
    writeFileSync(join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE), content);
    const counter = creditFloorUnusableCount(stateDir);
    await expect(counter.read()).rejects.toThrow('cannot be read');
    await counter.write(0);
    expect(await counter.read()).toBe(0);
  });

  it('keeps the count in memory without a state directory', async () => {
    const counter = creditFloorUnusableCount();
    await counter.write(1);
    expect(await counter.read()).toBe(1);
    expect(await creditFloorUnusableCount().read()).toBe(0);
  });
});
