import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PROJECT_ORDERING_POLICY,
  ORDERING_BOUNDS,
  ORDERING_MAX_PROJECTS,
  ORDERING_MODES,
  readOrderingPolicyBlock,
  resolveOrderingPolicy,
  resolveProjectOrderingPolicy,
} from '../ordering-policy.js';
import { parseInstallation, writeInstallationV2, isFleetInstallationV2 } from '../index.js';

const VALID_ENTRY = {
  mode: 'shadow',
  staleAfterMinutes: 30,
  weights: { relief: 2, criticalPath: 3, unblocks: 1, cost: 1, age: 2 },
  bands: { reliefStep: 1, criticalPathMinutes: 20, unblocksStep: 1, costMinutes: 10, maxWavesPassedOver: 2 },
  throttle: { slowPassSeconds: 60, gateQueueDepth: 3, maxStartsWhenThrottled: 2 },
};

describe('readOrderingPolicyBlock', () => {
  it('accepts a valid block and reports no warnings', () => {
    const read = readOrderingPolicyBlock({ p: VALID_ENTRY });
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.warnings).toEqual([]);
    expect(read.policy.p).toEqual(VALID_ENTRY);
  });

  it('rejects a non-record block without throwing', () => {
    for (const value of [null, undefined, 'x', 7, [], true]) {
      expect(readOrderingPolicyBlock(value)).toEqual({
        ok: false,
        errors: ['policy.ordering: must be an object'],
      });
    }
  });

  it('rejects prototype-polluting, blank, oversized, and secret-shaped project ids without echoing them', () => {
    for (const projectId of ['__proto__', 'constructor', 'prototype', '', '   ', 'a'.repeat(129), 'sk-live-abcdefabcdefabcdef']) {
      const read = readOrderingPolicyBlock({ [projectId]: VALID_ENTRY });
      expect(read.ok).toBe(false);
      if (!read.ok && projectId.length > 0) {
        expect(read.errors.join(' ')).not.toContain(projectId);
      }
    }
  });

  it('rejects more than ORDERING_MAX_PROJECTS entries', () => {
    const many: Record<string, unknown> = {};
    for (let index = 0; index < ORDERING_MAX_PROJECTS + 1; index += 1) {
      many[`p${index}`] = { mode: 'off' };
    }
    expect(readOrderingPolicyBlock(many)).toEqual({
      ok: false,
      errors: ['policy.ordering: at most 64 projects'],
    });
  });

  it('rejects unknown keys and non-record entries', () => {
    expect(readOrderingPolicyBlock({ p: { priority: 1 } })).toEqual({
      ok: false,
      errors: ['policy.ordering.p: unknown key'],
    });
    expect(readOrderingPolicyBlock({ p: 'x' })).toEqual({
      ok: false,
      errors: ['policy.ordering.p: must be an object'],
    });
    expect(readOrderingPolicyBlock({ p: { weights: 'x' } })).toEqual({
      ok: false,
      errors: ['policy.ordering.weights: must be an object'],
    });
  });

  it('rejects non-string mode and out-of-bounds, non-integer, non-finite, and -0 numbers', () => {
    expect(readOrderingPolicyBlock({ p: { mode: 7 } })).toEqual({
      ok: false,
      errors: ['policy.ordering.p.mode: must be a string'],
    });
    expect(readOrderingPolicyBlock({ p: { staleAfterMinutes: 0 } })).toEqual({
      ok: false,
      errors: ['policy.ordering.p.staleAfterMinutes: out of bounds'],
    });
    expect(readOrderingPolicyBlock({ p: { staleAfterMinutes: 1.5 } })).toEqual({
      ok: false,
      errors: ['policy.ordering.p.staleAfterMinutes: out of bounds'],
    });
    expect(readOrderingPolicyBlock({ p: { staleAfterMinutes: Number.NaN } })).toEqual({
      ok: false,
      errors: ['policy.ordering.p.staleAfterMinutes: out of bounds'],
    });
    expect(readOrderingPolicyBlock({ p: { weights: { relief: -0 } } })).toEqual({
      ok: false,
      errors: ['policy.ordering.weights.relief: out of bounds'],
    });
    expect(readOrderingPolicyBlock({ p: { bands: { criticalPathMinutes: 1441 } } })).toEqual({
      ok: false,
      errors: ['policy.ordering.bands.criticalPathMinutes: out of bounds'],
    });
    expect(readOrderingPolicyBlock({ p: { throttle: { gateQueueDepth: 1001 } } })).toEqual({
      ok: false,
      errors: ['policy.ordering.throttle.gateQueueDepth: out of bounds'],
    });
  });

  it('keeps an unknown mode verbatim and warns with a fixed code, never the value', () => {
    const read = readOrderingPolicyBlock({ p: { mode: 'auto' } });
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.warnings).toEqual(['policy.ordering.p.mode: unknown-mode']);
    expect(read.policy.p?.mode).toBe('auto');
    expect(JSON.stringify(read)).not.toContain('auto-mode-echo');
  });
});

describe('resolveOrderingPolicy', () => {
  it('resolves an empty frozen map for absent, non-record, or malformed input', () => {
    for (const policy of [undefined, null, 'x', 7, [], { ordering: 'x' }, { ordering: { a: 1, b: 2 } }]) {
      const resolved = resolveOrderingPolicy(policy);
      expect(resolved).toEqual({});
      expect(Object.isFrozen(resolved)).toBe(true);
    }
  });

  it('resolves each project with defaults filled in and frozen deeply', () => {
    const resolved = resolveOrderingPolicy({ ordering: { p: { mode: 'live' } } });
    expect(resolved.p).toEqual({
      mode: 'live',
      staleAfterMinutes: 60,
      weights: { relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 },
      bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 },
      throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 },
    });
    expect(Object.isFrozen(resolved.p)).toBe(true);
    expect(Object.isFrozen(resolved.p?.weights)).toBe(true);
  });
});

describe('resolveProjectOrderingPolicy', () => {
  it('is the default for an absent block, absent project, or malformed entry', () => {
    const fallback = {
      mode: 'off',
      staleAfterMinutes: 60,
      weights: { relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 },
      bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 },
      throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 },
    };
    expect(resolveProjectOrderingPolicy(undefined, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({}, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({ ordering: {} }, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({ ordering: 'x' }, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({ ordering: { p: 'x' } }, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({ ordering: { p: { weights: 'x' } } }, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({ ordering: { p: { staleAfterMinutes: 99999 } } }, 'p')).toEqual(fallback);
    for (const key of Object.keys(fallback.weights)) {
      expect(DEFAULT_PROJECT_ORDERING_POLICY.weights[key as keyof typeof fallback.weights]).toBeDefined();
    }
  });

  it('resolves an unknown mode fail-closed to off while keeping the other fields', () => {
    const resolved = resolveProjectOrderingPolicy({ ordering: { p: { mode: 'auto', staleAfterMinutes: 45 } } }, 'p');
    expect(resolved.mode).toBe('off');
    expect(resolved.staleAfterMinutes).toBe(45);
  });

  it('resolves a known mode and bounded fields verbatim', () => {
    const resolved = resolveProjectOrderingPolicy({ ordering: { p: VALID_ENTRY } }, 'p');
    expect(resolved.mode).toBe('shadow');
    expect(resolved.weights.criticalPath).toBe(3);
    expect(resolved.bands.criticalPathMinutes).toBe(20);
    expect(resolved.throttle.slowPassSeconds).toBe(60);
  });

  it('never throws on throwing getters or proxies and never runs them', () => {
    const poisoned = new Proxy(
      {},
      {
        get() {
          throw new Error('getter ran');
        },
        ownKeys() {
          return [];
        },
      },
    );
    expect(() => resolveOrderingPolicy(poisoned)).not.toThrow();
    expect(resolveOrderingPolicy(poisoned)).toEqual({});
    expect(resolveProjectOrderingPolicy(poisoned, 'p').mode).toBe('off');
  });

  it('never throws when a proxy prototype trap throws', () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('prototype trap ran');
        },
      },
    );
    expect(() => resolveOrderingPolicy({ ordering: hostile })).not.toThrow();
    expect(resolveOrderingPolicy({ ordering: hostile })).toEqual({});
    expect(() => resolveProjectOrderingPolicy({ ordering: hostile }, 'p')).not.toThrow();
    expect(resolveProjectOrderingPolicy({ ordering: hostile }, 'p').mode).toBe('off');
    expect(() => resolveProjectOrderingPolicy(hostile, 'p')).not.toThrow();
    expect(resolveProjectOrderingPolicy(hostile, 'p').mode).toBe('off');
  });

  it('fails closed when an entry carries an unknown key or an invalid staleAfterMinutes', () => {
    const fallback = resolveProjectOrderingPolicy({}, 'p');
    expect(resolveProjectOrderingPolicy({ ordering: { p: { ...VALID_ENTRY, extra: 1 } } }, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({ ordering: { p: { mode: 'live', staleAfterMinutes: 0 } } }, 'p')).toEqual(fallback);
    expect(resolveProjectOrderingPolicy({ ordering: { p: { mode: 'live', staleAfterMinutes: Number.POSITIVE_INFINITY } } }, 'p')).toEqual(fallback);
  });

  it('fails closed when the block holds more than ORDERING_MAX_PROJECTS entries, even for a valid target', () => {
    const many: Record<string, unknown> = { p: { mode: 'live' } };
    for (let index = 0; index < ORDERING_MAX_PROJECTS + 1; index += 1) {
      many[`q${index}`] = { mode: 'off' };
    }
    expect(resolveProjectOrderingPolicy({ ordering: many }, 'p').mode).toBe('off');
  });

  it('returns a fresh object each call, never the shared default instance', () => {
    const first = resolveProjectOrderingPolicy({}, 'p');
    const second = resolveProjectOrderingPolicy({}, 'p');
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.weights)).toBe(true);
    expect(Object.isFrozen(first.bands)).toBe(true);
    expect(Object.isFrozen(first.throttle)).toBe(true);
    expect(Object.isFrozen(DEFAULT_PROJECT_ORDERING_POLICY)).toBe(true);
  });
});

describe('ordering mode and bounds constants', () => {
  it('lists the modes and bounds', () => {
    expect(ORDERING_MODES).toEqual(['off', 'shadow', 'live']);
    expect(ORDERING_MAX_PROJECTS).toBe(64);
    expect(ORDERING_BOUNDS.staleAfterMinutes.min).toBeGreaterThan(0);
  });
});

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
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

function parseV2Fixture(value: unknown) {
  return parseInstallation(value);
}

describe('parse and write round-trip', () => {
  it('parses policy.ordering with warnings forwarded and serializes it deterministically', () => {
    const document = {
      ...validV2,
      policy: { ordering: { p: { mode: 'auto', staleAfterMinutes: 30 }, q: { mode: 'live' } } },
    };
    const parsed = parseV2Fixture(JSON.parse(JSON.stringify(document)));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || !isFleetInstallationV2(parsed.installation)) {
      throw new Error('expected a v2 installation');
    }
    expect(parsed.warnings ?? []).toEqual(['policy.ordering.p.mode: unknown-mode']);
    const written = JSON.parse(writeInstallationV2(parsed.installation));
    expect(written.policy.ordering).toEqual({
      p: { mode: 'auto', staleAfterMinutes: 30 },
      q: { mode: 'live' },
    });
    expect(Object.keys(written.policy.ordering)).toEqual(['p', 'q']);
    expect(Object.keys(written.policy.ordering.q)).toEqual(['mode']);
  });

  it('reports parse errors for a malformed block and attaches nothing', () => {
    const parsed = parseV2Fixture({ ...validV2, policy: { ordering: { p: { staleAfterMinutes: 0 } } } });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) {
      throw new Error('expected a refusal');
    }
    expect(parsed.errors).toContain('policy.ordering.p.staleAfterMinutes: out of bounds');
  });
});
