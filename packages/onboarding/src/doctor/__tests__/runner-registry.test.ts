import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MAX_HEARTBEAT_AGE_MS,
  MAX_RUNNER_REGISTRY_BYTES,
  MAX_RUNNERS,
  parseRunnerRegistry,
  readRunnerRegistryFile,
} from '../runner-registry.js';

const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  runnerId: 'runner-a',
  host: 'box1',
  leaseScope: 'gates',
  credentialFile: '/etc/fleet/runner-a.digest',
  ...over,
});
const registry = (runners: unknown, over: Record<string, unknown> = {}): unknown => ({
  schemaVersion: 1,
  runners,
  ...over,
});
const reason = (raw: unknown): unknown => {
  const r = parseRunnerRegistry(raw);
  return r.ok ? 'ok' : r.reason;
};

describe('parseRunnerRegistry', () => {
  it('accepts a valid registry and defaults the heartbeat age', () => {
    const r = parseRunnerRegistry(registry([entry(), entry({ runnerId: 'runner-b', maxHeartbeatAgeMs: 5000 })]));
    expect(r).toEqual({
      ok: true,
      registry: {
        schemaVersion: 1,
        runners: [
          { ...entry(), maxHeartbeatAgeMs: DEFAULT_MAX_HEARTBEAT_AGE_MS },
          { ...entry({ runnerId: 'runner-b' }), maxHeartbeatAgeMs: 5000 },
        ],
      },
    });
  });

  it('refuses null, undefined, and primitive roots', () => {
    for (const raw of [null, undefined, 1, 'x', true, []]) expect(reason(raw)).toBe('invalid-shape');
  });

  it('refuses unknown schema versions', () => {
    expect(reason(registry([], { schemaVersion: 2 }))).toBe('unknown-version');
    expect(reason(registry([], { schemaVersion: '1' }))).toBe('invalid-shape');
  });

  it('refuses non-array, sparse array, and array-like runners', () => {
    expect(reason(registry({ length: 1, 0: entry() }))).toBe('invalid-shape');
    expect(reason(registry('x'))).toBe('invalid-shape');
    // eslint-disable-next-line no-sparse-arrays
    expect(reason(registry([entry(), , entry({ runnerId: 'b' })]))).toBe('invalid-shape');
    const lying = Object.assign([entry()], { length: 2 ** 31 });
    expect(['hostile-input', 'invalid-shape', 'too-many-runners']).toContain(reason(registry(lying)));
  });

  it('refuses throwing getters and Proxy wrappers without invoking traps', () => {
    const getter = {
      schemaVersion: 1,
      get runners(): unknown {
        throw new Error('boom');
      },
    };
    expect(reason(getter)).toBe('hostile-input');
    const trap = vi.fn();
    const proxy = new Proxy(registry([entry()]) as object, { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
    expect(reason(proxy)).toBe('hostile-input');
    expect(trap).not.toHaveBeenCalled();
    expect(reason(registry([new Proxy(entry(), { get: trap })]))).toBe('hostile-input');
    expect(trap).not.toHaveBeenCalled();
  });

  it('refuses prototype-polluting keys and unexpected fields', () => {
    for (const key of ['__proto__', 'constructor', 'prototype', 'extra']) {
      const root = JSON.parse(`{"schemaVersion":1,"runners":[],"${key}":{}}`);
      expect(reason(root)).toBe('invalid-shape');
      const nested = JSON.parse(
        `{"schemaVersion":1,"runners":[{"runnerId":"a","host":"h","leaseScope":"s","credentialFile":"/x","${key}":1}]}`,
      );
      expect(reason(nested)).toBe('invalid-entry');
    }
    expect(reason({ schemaVersion: 1 })).toBe('invalid-shape');
  });

  it('refuses registries with more than 256 runners', () => {
    const many = Array.from({ length: MAX_RUNNERS + 1 }, (_, i) => entry({ runnerId: `r${i}` }));
    expect(reason(registry(many))).toBe('too-many-runners');
    const manyMore = Array.from({ length: MAX_RUNNERS + 50 }, (_, i) => entry({ runnerId: `r${i}` }));
    expect(reason(registry(manyMore))).toBe('too-many-runners');
    const max = Array.from({ length: MAX_RUNNERS }, (_, i) => entry({ runnerId: `r${i}` }));
    expect(reason(registry(max))).toBe('ok');
  });

  it('refuses duplicate runner ids', () => {
    expect(reason(registry([entry(), entry()]))).toBe('duplicate-runner');
  });

  it('refuses invalid runner entries', () => {
    const bad: Record<string, unknown>[] = [
      { runnerId: 5 },
      { runnerId: '-bad' },
      { runnerId: 'has space' },
      { host: 'a/b' },
      { host: '' },
      { leaseScope: '' },
      { leaseScope: 'a\nb' },
      { leaseScope: 'x'.repeat(129) },
      { credentialFile: 'relative/path' },
      { credentialFile: '/a\0b' },
      { credentialFile: '/a\nb' },
      { credentialFile: '' },
      { maxHeartbeatAgeMs: 0 },
      { maxHeartbeatAgeMs: -1 },
      { maxHeartbeatAgeMs: 1.5 },
      { maxHeartbeatAgeMs: 86_400_001 },
      { maxHeartbeatAgeMs: '5' },
    ];
    for (const over of bad) expect(reason(registry([entry(over)]))).toBe('invalid-entry');
    expect(reason(registry([null]))).toBe('invalid-entry');
    expect(reason(registry([[]]))).toBe('invalid-entry');
  });
});

describe('readRunnerRegistryFile', () => {
  const stat = (size: number, isFile = true) => async () => ({ size, isFile: () => isFile });
  const GOOD = JSON.stringify(registry([entry()]));

  it('reads a valid file', async () => {
    const r = await readRunnerRegistryFile('/etc/fleet/runners.json', { stat: stat(GOOD.length), readFile: async () => GOOD });
    expect(r.ok).toBe(true);
  });

  it('returns missing when the registry file does not exist', async () => {
    const enoent = Object.assign(new Error('x'), { code: 'ENOENT' });
    const r = await readRunnerRegistryFile('/nope.json', {
      stat: async () => {
        throw enoent;
      },
    });
    expect(r).toEqual({ ok: false, reason: 'missing' });
  });

  it('returns unreadable when stat or readFile throws or path is not a file', async () => {
    const boom = async (): Promise<never> => {
      throw new Error('EACCES');
    };
    expect(await readRunnerRegistryFile('/a.json', { stat: boom })).toEqual({ ok: false, reason: 'unreadable' });
    expect(await readRunnerRegistryFile('/a.json', { stat: stat(10), readFile: boom })).toEqual({ ok: false, reason: 'unreadable' });
    expect(await readRunnerRegistryFile('/a.json', { stat: stat(10, false) })).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('returns too-large when file exceeds MAX_RUNNER_REGISTRY_BYTES', async () => {
    const readFile = vi.fn(async () => GOOD);
    expect(await readRunnerRegistryFile('/a.json', { stat: stat(MAX_RUNNER_REGISTRY_BYTES + 1), readFile })).toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(readFile).not.toHaveBeenCalled();
    const big = 'x'.repeat(MAX_RUNNER_REGISTRY_BYTES + 1);
    expect(await readRunnerRegistryFile('/a.json', { stat: stat(10), readFile: async () => big })).toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  it('returns invalid-json on malformed JSON', async () => {
    expect(await readRunnerRegistryFile('/a.json', { stat: stat(5), readFile: async () => '{nope' })).toEqual({
      ok: false,
      reason: 'invalid-json',
    });
  });

  it('refuses blank, non-string, relative, and NUL-bearing paths', async () => {
    for (const p of [undefined, null, 5, '', '  ', 'rel.json', '/a\0b']) {
      expect(await readRunnerRegistryFile(p)).toEqual({ ok: false, reason: 'invalid-entry' });
    }
  });

  it('never echoes file contents in a refusal', async () => {
    const secret = 'SECRET-TOKEN-VALUE';
    const r = await readRunnerRegistryFile('/a.json', { stat: stat(30), readFile: async () => `{"${secret}":` });
    expect(JSON.stringify(r)).not.toContain(secret);
  });
});
