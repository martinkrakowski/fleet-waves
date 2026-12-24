import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';
import {
  DEFAULT_SENTINEL_INVARIANTS_POLICY,
  DEFAULT_SENTINEL_POLICY,
  SENTINEL_MIN_FREE_DISK_ROOTS_MAX,
  readSentinelPolicyBlock,
  resolveSentinelPolicy,
} from '../sentinel-policy.js';

/** A minimal valid v2 file: one host with both required roles and a runner. */
const validV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};


function withSentinel(block: unknown): unknown {
  return { ...validV2, policy: { ...validV2.policy, sentinel: block } };
}

describe('policy.sentinel (invariant thresholds)', () => {
  it('resolves the documented defaults when the block is absent', () => {
    const resolved = resolveSentinelPolicy({});
    expect(resolved).toEqual({
      invariants: {
        gatingStallMinutes: 30,
        gatingStallMinCount: 5,
        worktreeMargin: 2,
        minFreeDiskGiB: {},
        creditMinUsd: 5,
        seatErrorRateMax: 0.5,
        driverRestartWindow: 60,
        driverLeaseLapseMinutes: 15,
        seatMinSample: 10,
        missingJobGraceMinutes: 2,
        slowPassP50Seconds: 120,
        slowPassMaxSeconds: 900,
        slowPassWindow: 10,
        blindAfterRuns: 6,
        doctorUnchangedDebounceMinutes: 360,
      },
    });
    expect(DEFAULT_SENTINEL_POLICY.invariants).toEqual(DEFAULT_SENTINEL_INVARIANTS_POLICY);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.invariants)).toBe(true);
    expect(Object.isFrozen(resolved.invariants.minFreeDiskGiB)).toBe(true);
  });

  it('returns a fresh object on every resolve', () => {
    expect(resolveSentinelPolicy(undefined)).not.toBe(resolveSentinelPolicy(undefined));
  });

  it('parses and resolves valid overrides, defaulting the absent fields', () => {
    const block = {
      invariants: {
        gatingStallMinutes: 10,
        minFreeDiskGiB: { '/mnt/pool': 50, '/home/lane': 0 },
        creditMinUsd: 7.5,
        seatErrorRateMax: 0,
      },
    };
    const parsed = parseInstallation(withSentinel(block));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const policy = (parsed.installation as { policy?: unknown }).policy;
    const resolved = resolveSentinelPolicy(policy);
    expect(resolved.invariants).toEqual({
      gatingStallMinutes: 10,
      gatingStallMinCount: 5,
      worktreeMargin: 2,
      minFreeDiskGiB: { '/mnt/pool': 50, '/home/lane': 0 },
      creditMinUsd: 7.5,
      seatErrorRateMax: 0,
      driverRestartWindow: 60,
      driverLeaseLapseMinutes: 15,
      seatMinSample: 10,
      missingJobGraceMinutes: 2,
      slowPassP50Seconds: 120,
      slowPassMaxSeconds: 900,
      slowPassWindow: 10,
      blindAfterRuns: 6,
      doctorUnchangedDebounceMinutes: 360,
    });
  });

  it('resolves a configured doctor unchanged-debounce and defaults it to 6 hours', () => {
    const parsed = parseInstallation(withSentinel({ invariants: { doctorUnchangedDebounceMinutes: 720 } }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const policy = (parsed.installation as { policy?: unknown }).policy;
    expect(resolveSentinelPolicy(policy).invariants.doctorUnchangedDebounceMinutes).toBe(720);
    expect(resolveSentinelPolicy(undefined).invariants.doctorUnchangedDebounceMinutes).toBe(360);
  });

  it('resolves the slow-pass thresholds and bounds them', () => {
    expect(readSentinelPolicyBlock({ invariants: { slowPassP50Seconds: 1, slowPassMaxSeconds: 86_400, slowPassWindow: 32 } }).ok).toBe(true);
    for (const invariants of [
      { slowPassP50Seconds: 0 },
      { slowPassMaxSeconds: 86_401 },
      { slowPassWindow: 33 },
      { slowPassWindow: 0 },
      { slowPassWindow: 2.5 },
      { slowPassP50Seconds: '120' },
    ]) {
      expect(readSentinelPolicyBlock({ invariants }).ok).toBe(false);
    }
    const parsed = parseInstallation(withSentinel({ invariants: { slowPassP50Seconds: 60 } }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const resolved = resolveSentinelPolicy((parsed.installation as { policy?: unknown }).policy).invariants;
    expect(resolved).toMatchObject({ slowPassP50Seconds: 60, slowPassMaxSeconds: 900, slowPassWindow: 10 });
  });

  it('accepts an empty block and an empty invariants block', () => {
    expect(readSentinelPolicyBlock({})).toEqual({ ok: true, policy: {} });
    expect(readSentinelPolicyBlock({ invariants: {} })).toEqual({ ok: true, policy: { invariants: {} } });
  });

  it('accepts bounds inclusively', () => {
    const lo = readSentinelPolicyBlock({
      invariants: { gatingStallMinutes: 1, gatingStallMinCount: 1, worktreeMargin: 0, creditMinUsd: 0, seatErrorRateMax: 0, driverRestartWindow: 1, driverLeaseLapseMinutes: 1, seatMinSample: 1, missingJobGraceMinutes: 0 },
    });
    const hi = readSentinelPolicyBlock({
      invariants: { gatingStallMinutes: 1440, gatingStallMinCount: 1000, worktreeMargin: 1000, creditMinUsd: 1_000_000, seatErrorRateMax: 1, driverRestartWindow: 1440, driverLeaseLapseMinutes: 1440, seatMinSample: 1000, missingJobGraceMinutes: 60 },
    });
    expect(lo.ok).toBe(true);
    expect(hi.ok).toBe(true);
  });

  it.each([
    { block: 'x', expected: ['policy.sentinel: must be an object'] },
    { block: [], expected: ['policy.sentinel: must be an object'] },
    { block: null, expected: ['policy.sentinel: must be an object'] },
    { block: { other: 1 }, expected: ['policy.sentinel: unknown key'] },
    { block: { invariants: 3 }, expected: ['policy.sentinel.invariants: must be an object'] },
    { block: { invariants: { nope: 1 } }, expected: ['policy.sentinel.invariants: unknown key'] },
    { block: { invariants: { gatingStallMinutes: 0 } }, expected: ['policy.sentinel.invariants.gatingStallMinutes: must be an integer from 1 to 1440'] },
    { block: { invariants: { gatingStallMinutes: 1441 } }, expected: ['policy.sentinel.invariants.gatingStallMinutes: must be an integer from 1 to 1440'] },
    { block: { invariants: { gatingStallMinCount: 1.5 } }, expected: ['policy.sentinel.invariants.gatingStallMinCount: must be an integer from 1 to 1000'] },
    { block: { invariants: { worktreeMargin: -1 } }, expected: ['policy.sentinel.invariants.worktreeMargin: must be an integer from 0 to 1000'] },
    { block: { invariants: { doctorUnchangedDebounceMinutes: 29 } }, expected: ['policy.sentinel.invariants.doctorUnchangedDebounceMinutes: must be an integer from 30 to 1440'] },
    { block: { invariants: { doctorUnchangedDebounceMinutes: 1441 } }, expected: ['policy.sentinel.invariants.doctorUnchangedDebounceMinutes: must be an integer from 30 to 1440'] },
    { block: { invariants: { blindAfterRuns: 1 } }, expected: ['policy.sentinel.invariants.blindAfterRuns: must be an integer from 2 to 64'] },
    { block: { invariants: { driverRestartWindow: '60' } }, expected: ['policy.sentinel.invariants.driverRestartWindow: must be an integer from 1 to 1440'] },
    { block: { invariants: { creditMinUsd: -1 } }, expected: ['policy.sentinel.invariants.creditMinUsd: must be a number from 0 to 1000000'] },
    { block: { invariants: { creditMinUsd: Number.POSITIVE_INFINITY } }, expected: ['policy.sentinel.invariants.creditMinUsd: must be a number from 0 to 1000000'] },
    { block: { invariants: { seatErrorRateMax: 1.01 } }, expected: ['policy.sentinel.invariants.seatErrorRateMax: must be a number from 0 to 1'] },
  ])('refuses $block', ({ block, expected }) => {
    const result = parseInstallation(withSentinel(block));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual(expected);
    }
  });

  const DISK_ERROR = ['policy.sentinel.invariants.minFreeDiskGiB: must map at most 32 safe absolute root paths to numbers from 0 to 1000000'];

  it.each([
    { name: 'a relative root', disk: { 'relative/path': 1 } },
    { name: 'a parent traversal', disk: { '/a/../b': 1 } },
    { name: 'a NUL byte', disk: { '/a\u0000b': 1 } },
    { name: 'a negative value', disk: { '/a': -1 } },
    { name: 'a non-finite value', disk: { '/a': Number.NaN } },
    { name: 'a value above the bound', disk: { '/a': 1_000_001 } },
    { name: 'a string value', disk: { '/a': '5' } },
    { name: 'an array', disk: ['/a'] },
    { name: 'a null', disk: null },
  ])('refuses minFreeDiskGiB with $name', ({ disk }) => {
    const result = readSentinelPolicyBlock({ invariants: { minFreeDiskGiB: disk } });
    expect(result).toEqual({ ok: false, errors: DISK_ERROR });
  });

  it('refuses a minFreeDiskGiB root shaped like a secret without echoing it', () => {
    const secretRoot = '/srv/sk-' + 'a'.repeat(40);
    const result = readSentinelPolicyBlock({ invariants: { minFreeDiskGiB: { [secretRoot]: 1 } } });
    expect(result).toEqual({ ok: false, errors: DISK_ERROR });
    expect(JSON.stringify(result)).not.toContain('sk-');
  });

  it('refuses more than the maximum number of roots and accepts exactly the maximum', () => {
    const roots = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/r${i}`, 1]));
    expect(readSentinelPolicyBlock({ invariants: { minFreeDiskGiB: roots(SENTINEL_MIN_FREE_DISK_ROOTS_MAX) } }).ok).toBe(true);
    expect(readSentinelPolicyBlock({ invariants: { minFreeDiskGiB: roots(SENTINEL_MIN_FREE_DISK_ROOTS_MAX + 1) } })).toEqual({
      ok: false,
      errors: DISK_ERROR,
    });
    expect(readSentinelPolicyBlock({ invariants: { minFreeDiskGiB: roots(20_000) } }).ok).toBe(false);
  });

  it('refuses a root path longer than 256 characters', () => {
    expect(readSentinelPolicyBlock({ invariants: { minFreeDiskGiB: { ['/' + 'a'.repeat(256)]: 1 } } }).ok).toBe(false);
  });

  it('refuses prototype-polluting keys and leaves Object.prototype clean', () => {
    const polluted = JSON.parse('{"invariants":{"minFreeDiskGiB":{"__proto__":5}}}');
    expect(readSentinelPolicyBlock(polluted).ok).toBe(false);
    const top = JSON.parse('{"__proto__":{"invariants":{}}}');
    expect(readSentinelPolicyBlock(top).ok).toBe(false);
    expect(({} as Record<string, unknown>).invariants).toBeUndefined();
  });

  it('never runs a getter on the block or its fields', () => {
    let runs = 0;
    const block = {
      get invariants() {
        runs += 1;
        return { gatingStallMinutes: 1 };
      },
    };
    const result = readSentinelPolicyBlock(block);
    expect(runs).toBe(0);
    expect(result).toEqual({ ok: true, policy: {} });
    const inner = {
      invariants: {
        get creditMinUsd() {
          runs += 1;
          return 1;
        },
      },
    };
    expect(readSentinelPolicyBlock(inner).ok).toBe(true);
    expect(runs).toBe(0);
  });

  it('refuses a Proxy block without throwing', () => {
    const proxy = new Proxy({}, { ownKeys() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } });
    expect(readSentinelPolicyBlock(proxy)).toEqual({ ok: false, errors: ['policy.sentinel: must be an object'] });
    expect(resolveSentinelPolicy({ sentinel: proxy })).toEqual(DEFAULT_SENTINEL_POLICY);
  });

  it('resolves the full defaults for a malformed block and for non-record input', () => {
    expect(resolveSentinelPolicy({ sentinel: { invariants: { creditMinUsd: -1 } } })).toEqual(DEFAULT_SENTINEL_POLICY);
    for (const bad of [null, undefined, 7, 'x', []]) {
      expect(resolveSentinelPolicy(bad)).toEqual(DEFAULT_SENTINEL_POLICY);
    }
  });

  it('refuses a non-object policy.sentinel at the parse boundary', () => {
    const result = parseInstallation(withSentinel('nope'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual(['policy.sentinel: must be an object']);
  });

  it('errors never echo a value', () => {
    for (const block of [{ XYZZY_key: 1 }, { invariants: { creditMinUsd: 'XYZZY' } }]) {
      const result = parseInstallation(withSentinel(block));
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain('XYZZY');
    }
  });
});
