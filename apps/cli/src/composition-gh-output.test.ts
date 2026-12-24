import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runGhSubprocess } from './composition.js';

describe('runGhSubprocess output', () => {
  it('returns a listing larger than the default process buffer', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'gh-output-'));
    const fake = join(folder, 'gh');
    writeFileSync(fake, '#!/bin/sh\nhead -c 4194304 /dev/zero | tr "\\0" x\n');
    chmodSync(fake, 0o755);
    try {
      const result = await runGhSubprocess(['api', 'repos/acme/shop/pulls'], [fake]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toHaveLength(4_194_304);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
