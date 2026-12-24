import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../index.js';

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

async function cli(argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe('fleet-v2 spend', () => {
  it('lists a pending marker and clears it', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'spend-cli-'));
    dirs.push(stateDir);
    const pending = join(stateDir, 'telemetry', 'spend-ledger-2026-11.pending');
    const marker = createHash('sha256').update('attempt-1').digest('hex');
    await mkdir(pending, { recursive: true });
    await writeFile(join(pending, marker), '');
    const base = ['--state-dir', stateDir, 'spend'];

    const listed = await cli([...base, 'markers', '--month', '2026-11']);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual({
      outcome: 'listed',
      entries: [{ marker, recorded: false }],
      otherEntries: 0,
      truncated: false,
    });

    const clear = [...base, 'clear-marker', '--month', '2026-11', '--marker', marker, '--allow-unrecorded'];
    const early = await cli(clear);
    expect(early.code).toBe(1);
    expect(JSON.parse(early.stdout)).toEqual({ outcome: 'refused', reason: 'recent-marker' });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(join(pending, marker), old, old);
    const unrecorded = await cli([...base, 'clear-marker', '--month', '2026-11', '--marker', marker]);
    expect(unrecorded.code).toBe(1);
    expect(JSON.parse(unrecorded.stdout)).toEqual({ outcome: 'refused', reason: 'unrecorded-row' });

    const cleared = await cli(clear);
    expect(cleared.code).toBe(0);
    expect(JSON.parse(cleared.stdout)).toEqual({ outcome: 'cleared' });
    expect(await readdir(pending)).toEqual([]);

    const again = await cli(clear);
    expect(again.code).toBe(1);
    expect(JSON.parse(again.stdout)).toEqual({ outcome: 'not-found' });
  });

  it('refuses a missing or unknown option', async () => {
    for (const argv of [['spend', 'markers'], ['spend', 'clear-marker', '--month', '2026-11'], ['spend', 'markers', '--month', '2026-11', '--all']]) {
      expect((await cli(argv)).code).toBe(2);
    }
  });
});
