// Tests for the root `vitest.workers.ts` cap and its use by the root vitest config.
// Loaded through a variable specifier for the same rootDir reason as vitest-global-tmp.test.ts.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

interface WorkersModule {
  DEFAULT_TEST_WORKERS: number;
  resolveTestWorkers: (env: Record<string, string | undefined>) => number;
}

const rootUrl = (name: string): string => pathToFileURL(join(import.meta.dirname, '../../../../', name)).href;
const loadWorkers = (): Promise<WorkersModule> => import(/* @vite-ignore */ rootUrl('vitest.workers.ts')) as Promise<WorkersModule>;

describe('resolveTestWorkers', () => {
  it('defaults to 4 when unset or empty', async () => {
    const { resolveTestWorkers, DEFAULT_TEST_WORKERS } = await loadWorkers();
    expect(DEFAULT_TEST_WORKERS).toBe(4);
    expect(resolveTestWorkers({})).toBe(4);
    expect(resolveTestWorkers({ FLEET_V2_TEST_WORKERS: '  ' })).toBe(4);
  });

  it('reads a positive integer', async () => {
    const { resolveTestWorkers } = await loadWorkers();
    expect(resolveTestWorkers({ FLEET_V2_TEST_WORKERS: '2' })).toBe(2);
    expect(resolveTestWorkers({ FLEET_V2_TEST_WORKERS: ' 16 ' })).toBe(16);
  });

  it.each(['0', '-1', '1.5', 'abc', '4x', '0x10', '1e2', '99999'])('rejects %s', async (value) => {
    const { resolveTestWorkers } = await loadWorkers();
    expect(() => resolveTestWorkers({ FLEET_V2_TEST_WORKERS: value })).toThrow(/positive integer/);
  });
});

describe('root vitest config', () => {
  it('sets maxWorkers from the helper (default 4 when the variable is unset)', async () => {
    const saved = process.env.FLEET_V2_TEST_WORKERS;
    delete process.env.FLEET_V2_TEST_WORKERS;
    try {
      const mod = (await import(/* @vite-ignore */ rootUrl('vitest.config.ts') + '?fresh=' + String(Date.now()))) as {
        default: { test?: { maxWorkers?: number } };
      };
      expect(mod.default.test?.maxWorkers).toBe(4);
    } finally {
      if (saved !== undefined) process.env.FLEET_V2_TEST_WORKERS = saved;
    }
  });
});
