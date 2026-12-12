import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
    expect(reason(registry(lying))).toBe('too-many-runners');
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
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'runner-registry-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const GOOD = JSON.stringify(registry([entry()]));
  const place = async (name: string, content: string): Promise<string> => {
    const file = path.join(dir, name);
    await writeFile(file, content);
    return file;
  };

  it('reads a valid file', async () => {
    const r = await readRunnerRegistryFile(await place('good.json', GOOD));
    expect(r.ok).toBe(true);
  });

  it('returns missing when the registry file does not exist', async () => {
    expect(await readRunnerRegistryFile(path.join(dir, 'nope.json'))).toEqual({ ok: false, reason: 'missing' });
  });

  it('returns unreadable for a directory, a failing open, and a failing read', async () => {
    expect(await readRunnerRegistryFile(dir)).toEqual({ ok: false, reason: 'unreadable' });
    const boom = async (): Promise<never> => {
      throw new Error('EACCES');
    };
    expect(await readRunnerRegistryFile('/a.json', { open: boom })).toEqual({ ok: false, reason: 'unreadable' });
    const closed = vi.fn(async () => undefined);
    const handle = { stat: async () => ({ size: 10, isFile: () => true }), read: boom, close: closed };
    expect(await readRunnerRegistryFile('/a.json', { open: async () => handle })).toEqual({ ok: false, reason: 'unreadable' });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('returns too-large when file exceeds MAX_RUNNER_REGISTRY_BYTES', async () => {
    const big = await place('big.json', 'x'.repeat(MAX_RUNNER_REGISTRY_BYTES + 1));
    expect(await readRunnerRegistryFile(big)).toEqual({ ok: false, reason: 'too-large' });
  });

  it('reads at most the bound when the handle reports a small size but yields more bytes', async () => {
    let served = 0;
    const handle = {
      stat: async () => ({ size: 10, isFile: () => true }),
      read: async (buffer: Uint8Array, offset: number, length: number) => {
        buffer.fill(0x20, offset, offset + length);
        served += length;
        return { bytesRead: length };
      },
      close: async () => undefined,
    };
    expect(await readRunnerRegistryFile('/a.json', { open: async () => handle })).toEqual({ ok: false, reason: 'too-large' });
    expect(served).toBe(MAX_RUNNER_REGISTRY_BYTES + 1);
  });

  it('stays bounded when a real file grows after it is opened', async () => {
    const file = await place('grow.json', GOOD);
    const real = await import('node:fs/promises');
    const open = async (p: string) => {
      const handle = await real.open(p, 'r');
      const inner = handle.stat.bind(handle);
      return {
        stat: async () => {
          const info = await inner();
          await real.appendFile(p, ' '.repeat(MAX_RUNNER_REGISTRY_BYTES + 10));
          return info;
        },
        read: (b: Uint8Array, o: number, l: number, pos: number) => handle.read(b, o, l, pos),
        close: () => handle.close(),
      };
    };
    expect(await readRunnerRegistryFile(file, { open })).toEqual({ ok: false, reason: 'too-large' });
  });

  it('returns invalid-json on malformed JSON', async () => {
    expect(await readRunnerRegistryFile(await place('bad.json', '{nope'))).toEqual({ ok: false, reason: 'invalid-json' });
  });

  it('refuses a FIFO without blocking', async () => {
    const fifo = path.join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    expect(await readRunnerRegistryFile(fifo)).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('refuses blank, non-string, relative, and NUL-bearing paths', async () => {
    for (const p of [undefined, null, 5, '', '  ', 'rel.json', '/a\0b']) {
      expect(await readRunnerRegistryFile(p)).toEqual({ ok: false, reason: 'invalid-entry' });
    }
  });

  it('never echoes file contents in a refusal', async () => {
    const secret = 'SECRET-TOKEN-VALUE';
    const r = await readRunnerRegistryFile(await place('secret.json', `{"${secret}":`));
    expect(JSON.stringify(r)).not.toContain(secret);
  });
});
