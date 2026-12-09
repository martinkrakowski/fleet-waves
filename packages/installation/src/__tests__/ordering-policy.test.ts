import { describe, expect, it } from 'vitest';

import { containsSecretShape } from '@fleet/shared';

import {
  DEFAULT_PROJECT_ORDERING_POLICY,
  ORDERING_BOUNDS,
  ORDERING_MAX_PROJECTS,
  ORDERING_MODES,
  readOrderingPolicyBlock,
  resolveOrderingPolicy,
  resolveProjectOrderingPolicy,
} from '../ordering-policy.js';
import { POLICY_KEYS } from '../keys.js';
import { parseInstallation } from '../parse.js';

const validBlock = {
  'project-a': {
    mode: 'shadow',
    staleAfterMinutes: 30,
    weights: { relief: 2, criticalPath: 3, unblocks: 0, cost: 4, age: 5 },
    bands: { reliefStep: 2, criticalPathMinutes: 20, unblocksStep: 2, costMinutes: 10, maxWavesPassedOver: 0 },
    throttle: { slowPassSeconds: 300, gateQueueDepth: 8, maxStartsWhenThrottled: 2 },
  },
};

/** Creates an own `__proto__` data property, as `JSON.parse` does; a literal would set the prototype instead. */
function withOwnKey(key: string, value: unknown): Record<string, unknown> {
  return JSON.parse(`{"${key}": ${JSON.stringify(value)}}`) as Record<string, unknown>;
}

function deepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return true;
  }
  if (!Object.isFrozen(value)) {
    return false;
  }
  return Object.values(value).every(deepFrozen);
}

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

describe('policy.ordering block reader', () => {
  it('accepts a full valid block and keeps every written field', () => {
    expect(readOrderingPolicyBlock(validBlock)).toEqual({ ok: true, policy: validBlock, warnings: [] });
  });

  it('accepts an empty block as no configured projects', () => {
    expect(readOrderingPolicyBlock({})).toEqual({ ok: true, policy: {}, warnings: [] });
  });

  it('accepts a null-prototype record as a plain record', () => {
    const block = Object.assign(Object.create(null) as Record<string, unknown>, { 'project-a': { mode: 'live' } });
    expect(readOrderingPolicyBlock(block)).toEqual({ ok: true, policy: { 'project-a': { mode: 'live' } }, warnings: [] });
  });

  it('keeps only the fields that were written', () => {
    expect(readOrderingPolicyBlock({ 'project-a': { mode: 'live' } })).toEqual({
      ok: true,
      policy: { 'project-a': { mode: 'live' } },
      warnings: [],
    });
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an array', []],
    ['a string', 'off'],
    ['a number', 1],
  ])('refuses %s as not an object', (_label, value) => {
    expect(readOrderingPolicyBlock(value)).toEqual({ ok: false, errors: ['policy.ordering: must be an object'] });
  });

  it('refuses a Proxy that throws, without throwing', () => {
    const proxy = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('trap');
      },
    });
    expect(readOrderingPolicyBlock(proxy)).toEqual({ ok: false, errors: ['policy.ordering: must be an object'] });
  });

  it('refuses a project entry whose getter throws, without running the getter', () => {
    const block = {};
    Object.defineProperty(block, 'project-a', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    expect(readOrderingPolicyBlock(block)).toEqual({
      ok: false,
      errors: ['policy.ordering.project-a: must be an object'],
    });
  });

  it.each(['__proto__', 'constructor', 'prototype'])('refuses the reserved project id %s without echoing it', (key) => {
    const result = readOrderingPolicyBlock(withOwnKey(key, { mode: 'live' }));
    expect(result).toEqual({ ok: false, errors: ['policy.ordering: project id is a reserved name'] });
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it('refuses a blank or whitespace-only project id', () => {
    expect(readOrderingPolicyBlock({ '   ': { mode: 'live' } })).toEqual({
      ok: false,
      errors: ['policy.ordering: project id must be non-blank and at most 128 characters'],
    });
  });

  it('refuses a project id longer than 128 characters without echoing it', () => {
    const longId = 'p'.repeat(129);
    const result = readOrderingPolicyBlock({ [longId]: { mode: 'live' } });
    expect(result).toEqual({
      ok: false,
      errors: ['policy.ordering: project id must be non-blank and at most 128 characters'],
    });
    expect(JSON.stringify(result)).not.toContain(longId);
  });

  it('accepts a project id of exactly 128 characters', () => {
    const id = 'p'.repeat(128);
    expect(readOrderingPolicyBlock({ [id]: {} }).ok).toBe(true);
  });

  it('refuses a secret-shaped project id without echoing it', () => {
    const secretId = `ghp_${'a'.repeat(20)}`;
    expect(containsSecretShape(secretId)).toBe(true);
    const result = readOrderingPolicyBlock({ [secretId]: { mode: 'live' } });
    expect(result).toEqual({ ok: false, errors: ['policy.ordering: project id is secret-shaped'] });
    expect(JSON.stringify(result)).not.toContain(secretId);
  });

  it('accepts exactly ORDERING_MAX_PROJECTS projects and refuses one more', () => {
    const projects = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`project-${index}`, {}]));
    expect(ORDERING_MAX_PROJECTS).toBe(64);
    expect(readOrderingPolicyBlock(projects(64)).ok).toBe(true);
    expect(readOrderingPolicyBlock(projects(65))).toEqual({
      ok: false,
      errors: ['policy.ordering: at most 64 projects'],
    });
  });

  it('refuses unknown keys on the project entry and on each nested block', () => {
    const result = readOrderingPolicyBlock({
      'project-a': {
        mode: 'live',
        extra: 1,
        weights: { relief: 1, extra: 1 },
        bands: { extra: 1 },
        throttle: { extra: 1 },
      },
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        'policy.ordering.project-a: unknown key',
        'policy.ordering.project-a.weights: unknown key',
        'policy.ordering.project-a.bands: unknown key',
        'policy.ordering.project-a.throttle: unknown key',
      ],
    });
  });

  it('refuses a nested block that is not an object', () => {
    expect(readOrderingPolicyBlock({ 'project-a': { weights: [1] } })).toEqual({
      ok: false,
      errors: ['policy.ordering.project-a.weights: must be an object'],
    });
  });

  it('refuses a project entry that is not an object', () => {
    expect(readOrderingPolicyBlock({ 'project-a': 'live' })).toEqual({
      ok: false,
      errors: ['policy.ordering.project-a: must be an object'],
    });
  });

  it.each([
    ['staleAfterMinutes', { staleAfterMinutes: 0 }],
    ['staleAfterMinutes', { staleAfterMinutes: 1441 }],
    ['staleAfterMinutes', { staleAfterMinutes: 1.5 }],
    ['staleAfterMinutes', { staleAfterMinutes: Number.NaN }],
    ['staleAfterMinutes', { staleAfterMinutes: Number.POSITIVE_INFINITY }],
    ['staleAfterMinutes', { staleAfterMinutes: -0 }],
    ['staleAfterMinutes', { staleAfterMinutes: '30' }],
    ['weights.relief', { weights: { relief: 101 } }],
    ['weights.relief', { weights: { relief: -1 } }],
    ['weights.cost', { weights: { cost: -0 } }],
    ['bands.reliefStep', { bands: { reliefStep: 0 } }],
    ['bands.criticalPathMinutes', { bands: { criticalPathMinutes: 1441 } }],
    ['bands.maxWavesPassedOver', { bands: { maxWavesPassedOver: -0 } }],
    ['throttle.slowPassSeconds', { throttle: { slowPassSeconds: 0 } }],
    ['throttle.gateQueueDepth', { throttle: { gateQueueDepth: Number.NaN } }],
    ['throttle.maxStartsWhenThrottled', { throttle: { maxStartsWhenThrottled: 65 } }],
  ])('refuses an out-of-bounds or invalid %s (%j)', (path, fields) => {
    const result = readOrderingPolicyBlock({ 'project-a': fields });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const field = path.split('.').pop();
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(new RegExp(`^policy\\.ordering\\.project-a\\.([a-z]+\\.)?${field}: must be an integer from `));
    }
  });

  it('exposes the bounds the reader enforces', () => {
    expect(ORDERING_BOUNDS.staleAfterMinutes).toEqual({ min: 1, max: 1440 });
    expect(ORDERING_BOUNDS.relief).toEqual({ min: 0, max: 100 });
  });

  it('keeps an unknown mode verbatim with a fixed warning that does not echo the value', () => {
    const result = readOrderingPolicyBlock({ 'project-a': { mode: 'auto' } });
    expect(result).toEqual({
      ok: true,
      policy: { 'project-a': { mode: 'auto' } },
      warnings: ['policy.ordering.project-a.mode: unknown-mode'],
    });
  });

  it('refuses a non-string mode without echoing it', () => {
    const result = readOrderingPolicyBlock({ 'project-a': { mode: 987654 } });
    expect(result).toEqual({ ok: false, errors: ['policy.ordering.project-a.mode: must be a string'] });
    expect(JSON.stringify(result)).not.toContain('987654');
  });

  it('refuses an explicitly present undefined mode as a non-string mode', () => {
    const result = readOrderingPolicyBlock({ 'project-a': { mode: undefined } });
    expect(result).toEqual({ ok: false, errors: ['policy.ordering.project-a.mode: must be a string'] });
  });

  it('accepts every declared mode with no warning', () => {
    for (const mode of ORDERING_MODES) {
      expect(readOrderingPolicyBlock({ 'project-a': { mode } })).toEqual({
        ok: true,
        policy: { 'project-a': { mode } },
        warnings: [],
      });
    }
  });

  it('never throws on arbitrary malformed input', () => {
    expect(() => readOrderingPolicyBlock({ 'project-a': { weights: { relief: Symbol('x') } } })).not.toThrow();
  });
});

describe('resolveProjectOrderingPolicy', () => {
  it('resolves an absent block to the default (mode off)', () => {
    expect(resolveProjectOrderingPolicy({}, 'project-a')).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
    expect(DEFAULT_PROJECT_ORDERING_POLICY.mode).toBe('off');
  });

  it('defaults every field the default table names', () => {
    expect(DEFAULT_PROJECT_ORDERING_POLICY).toEqual({
      mode: 'off',
      staleAfterMinutes: 60,
      weights: { relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 },
      bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 },
      throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 },
    });
    expect(deepFrozen(DEFAULT_PROJECT_ORDERING_POLICY)).toBe(true);
  });

  it('fills absent fields of a configured project from the defaults', () => {
    const resolved = resolveProjectOrderingPolicy({ ordering: { 'project-a': { mode: 'live', staleAfterMinutes: 30 } } }, 'project-a');
    expect(resolved).toEqual({
      ...DEFAULT_PROJECT_ORDERING_POLICY,
      mode: 'live',
      staleAfterMinutes: 30,
    });
  });

  it('resolves a fully written project to exactly its written values', () => {
    expect(resolveProjectOrderingPolicy({ ordering: validBlock }, 'project-a')).toEqual({
      mode: 'shadow',
      staleAfterMinutes: 30,
      weights: { relief: 2, criticalPath: 3, unblocks: 0, cost: 4, age: 5 },
      bands: { reliefStep: 2, criticalPathMinutes: 20, unblocksStep: 2, costMinutes: 10, maxWavesPassedOver: 0 },
      throttle: { slowPassSeconds: 300, gateQueueDepth: 8, maxStartsWhenThrottled: 2 },
    });
  });

  it.each(['off', 'shadow', 'live'])('resolves known mode %s', (mode) => {
    expect(resolveProjectOrderingPolicy({ ordering: { 'project-a': { mode } } }, 'project-a').mode).toBe(mode);
  });

  it('resolves an unknown mode fail-closed to off', () => {
    expect(resolveProjectOrderingPolicy({ ordering: { 'project-a': { mode: 'auto' } } }, 'project-a')).toEqual(
      DEFAULT_PROJECT_ORDERING_POLICY,
    );
  });

  it('resolves an unknown mode to the full default policy, dropping every custom field', () => {
    expect(
      resolveProjectOrderingPolicy(
        { ordering: { 'project-a': { mode: 'auto', staleAfterMinutes: 30, weights: { relief: 99 } } } },
        'project-a',
      ),
    ).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
  });

  it('resolves an absent project to the default', () => {
    expect(resolveProjectOrderingPolicy({ ordering: validBlock }, 'project-b')).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an array', []],
    ['a primitive', 'live'],
  ])('resolves a malformed policy block (%s) to the default', (_label, ordering) => {
    expect(resolveProjectOrderingPolicy({ ordering }, 'project-a')).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
  });

  it('resolves a block with any invalid project to the default for every project (fail-closed)', () => {
    const block = { 'project-a': { mode: 'live' }, 'project-b': { staleAfterMinutes: 0 } };
    expect(resolveProjectOrderingPolicy({ ordering: block }, 'project-a')).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
  });

  it.each(['__proto__', 'constructor', 'prototype'])('resolves the reserved id %s to the default', (key) => {
    expect(resolveProjectOrderingPolicy({ ordering: withOwnKey(key, { mode: 'live' }) }, key)).toEqual(
      DEFAULT_PROJECT_ORDERING_POLICY,
    );
  });

  it('resolves a non-plain policy argument to the default without throwing', () => {
    expect(resolveProjectOrderingPolicy(null, 'project-a')).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
    expect(resolveProjectOrderingPolicy(undefined, 'project-a')).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
  });

  it('resolves a throwing Proxy policy to the default without throwing', () => {
    const proxy = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('trap');
      },
    });
    expect(resolveProjectOrderingPolicy(proxy, 'project-a')).toEqual(DEFAULT_PROJECT_ORDERING_POLICY);
  });

  it('returns a fresh deeply frozen object on every call', () => {
    const first = resolveProjectOrderingPolicy({}, 'project-a');
    const second = resolveProjectOrderingPolicy({}, 'project-a');
    expect(first).not.toBe(second);
    expect(deepFrozen(first)).toBe(true);
    expect(deepFrozen(resolveProjectOrderingPolicy({ ordering: validBlock }, 'project-a'))).toBe(true);
  });
});

describe('resolveOrderingPolicy', () => {
  it('resolves an absent block to an empty frozen map', () => {
    const resolved = resolveOrderingPolicy({});
    expect(resolved).toEqual({});
    expect(Object.isFrozen(resolved)).toBe(true);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a primitive', 1],
  ])('resolves a non-plain policy block (%s) to an empty frozen map', (_label, ordering) => {
    const resolved = resolveOrderingPolicy({ ordering });
    expect(resolved).toEqual({});
    expect(Object.isFrozen(resolved)).toBe(true);
  });

  it('resolves a malformed block to an empty frozen map', () => {
    expect(resolveOrderingPolicy({ ordering: { 'project-a': { staleAfterMinutes: 0 } } })).toEqual({});
  });

  it('resolves every configured project and freezes the map', () => {
    const resolved = resolveOrderingPolicy({ ordering: validBlock });
    expect(Object.keys(resolved)).toEqual(['project-a']);
    expect(resolved['project-a'].mode).toBe('shadow');
    expect(deepFrozen(resolved)).toBe(true);
  });

  it('resolves a non-plain policy argument to an empty frozen map without throwing', () => {
    expect(resolveOrderingPolicy(null)).toEqual({});
    expect(resolveOrderingPolicy(undefined)).toEqual({});
  });
});

describe('parseInstallation policy.ordering integration', () => {
  it('attaches a valid ordering block to the parsed policy', () => {
    const result = parseInstallation({ ...validV2, policy: { ordering: validBlock } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.installation.policy?.ordering).toEqual(validBlock);
      expect(result.warnings).toBeUndefined();
    }
  });

  it('forwards the unknown-mode warning and keeps the written mode', () => {
    const result = parseInstallation({
      ...validV2,
      policy: { ordering: { 'project-a': { mode: 'auto' } } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.warnings).toEqual(['policy.ordering.project-a.mode: unknown-mode']);
      expect(result.installation.policy?.ordering).toEqual({ 'project-a': { mode: 'auto' } });
    }
  });

  it('forwards ordering errors and does not echo rejected values', () => {
    const result = parseInstallation({
      ...validV2,
      policy: { ordering: { 'project-a': { staleAfterMinutes: 987654 } } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual(['policy.ordering.project-a.staleAfterMinutes: must be an integer from 1 to 1440']);
      expect(JSON.stringify(result.errors)).not.toContain('987654');
    }
  });

  it('leaves ordering absent when the block is absent', () => {
    const result = parseInstallation({ ...validV2, policy: { useFreeSeats: true } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.installation.policy?.ordering).toBeUndefined();
    }
  });

  it('lists ordering among the policy keys', () => {
    expect(POLICY_KEYS).toContain('ordering');
  });
});
