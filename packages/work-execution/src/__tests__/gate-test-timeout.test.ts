// GTT1: the shared vitest timeout resolver and the gate command's timeout setting.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

interface TimeoutModule {
  resolveTestTimeoutMs: (env: Record<string, string | undefined>) => number | undefined;
}

const rootPath = (name: string): string => join(import.meta.dirname, '../../../../', name);
const loadTimeout = (): Promise<TimeoutModule> =>
  import(/* @vite-ignore */ pathToFileURL(rootPath('vitest.timeout.ts')).href) as Promise<TimeoutModule>;

describe('resolveTestTimeoutMs', () => {
  it('keeps the Vitest default when unset or blank', async () => {
    const { resolveTestTimeoutMs } = await loadTimeout();
    expect(resolveTestTimeoutMs({})).toBeUndefined();
    expect(resolveTestTimeoutMs({ FLEET_V2_TEST_TIMEOUT_MS: '   ' })).toBeUndefined();
  });

  it('reads a positive integer', async () => {
    const { resolveTestTimeoutMs } = await loadTimeout();
    expect(resolveTestTimeoutMs({ FLEET_V2_TEST_TIMEOUT_MS: '30000' })).toBe(30000);
    expect(resolveTestTimeoutMs({ FLEET_V2_TEST_TIMEOUT_MS: ' 30000 ' })).toBe(30000);
  });

  it('gives an e2e run 30 seconds by default, and a set value still wins', async () => {
    const { resolveTestTimeoutMs } = await loadTimeout();
    expect(resolveTestTimeoutMs({ FLEET_E2E_SSH: '1' })).toBe(30000);
    expect(resolveTestTimeoutMs({ FLEET_E2E_SSH: '1', FLEET_V2_TEST_TIMEOUT_MS: ' ' })).toBe(30000);
    expect(resolveTestTimeoutMs({ FLEET_E2E_SSH: '1', FLEET_V2_TEST_TIMEOUT_MS: '9000' })).toBe(9000);
    expect(resolveTestTimeoutMs({ FLEET_E2E_SSH: '0' })).toBeUndefined();
  });

  it('refuses null and undefined env', async () => {
    const { resolveTestTimeoutMs } = await loadTimeout();
    expect(() => resolveTestTimeoutMs(null as never)).toThrow('FLEET_V2_TEST_TIMEOUT_MS environment record must be an object');
    expect(() => resolveTestTimeoutMs(undefined as never)).toThrow('FLEET_V2_TEST_TIMEOUT_MS environment record must be an object');
  });

  it('refuses a throwing getter without invoking it', async () => {
    const { resolveTestTimeoutMs } = await loadTimeout();
    let ran = false;
    const env = {};
    Object.defineProperty(env, 'FLEET_V2_TEST_TIMEOUT_MS', {
      enumerable: true,
      get: () => {
        ran = true;
        throw new Error('getter ran');
      },
    });
    expect(() => resolveTestTimeoutMs(env)).toThrow('FLEET_V2_TEST_TIMEOUT_MS must be a string');
    expect(ran).toBe(false);
  });

  it('refuses non-string and malformed timeout values', async () => {
    const { resolveTestTimeoutMs } = await loadTimeout();
    expect(() => resolveTestTimeoutMs({ FLEET_V2_TEST_TIMEOUT_MS: 30000 as never })).toThrow('must be a string');
    for (const value of ['0', '-1', 'abc', '1.5', '10000000']) {
      expect(() => resolveTestTimeoutMs({ FLEET_V2_TEST_TIMEOUT_MS: value })).toThrow(
        'FLEET_V2_TEST_TIMEOUT_MS must be a positive integer (1 to 9999999)',
      );
    }
  });
});

describe('shared timeout wiring', () => {
  it('has the root vitest config apply the setting in every branch: the root run, the command-line app, any other workspace', () => {
    const config = readFileSync(rootPath('vitest.config.ts'), 'utf8');
    expect(config).toContain('resolveTestTimeoutMs(process.env)');
    expect(config.match(/\.\.\.timeoutConfig/g)).toHaveLength(3);
    expect(config).toContain('nativePackageProjects(process.cwd(), workspaceExclude, { ...timeoutConfig, ...e2eProjectConfig })');
  });

  it('declares the variable to turbo test tasks', () => {
    const turbo = JSON.parse(readFileSync(rootPath('turbo.json'), 'utf8')) as { tasks: { test: { env: string[] } } };
    expect(turbo.tasks.test.env).toContain('FLEET_V2_TEST_TIMEOUT_MS');
  });
});
