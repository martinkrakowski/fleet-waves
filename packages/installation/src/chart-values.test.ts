import { readFileSync } from 'node:fs';
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  CHART_VALUES_ALLOWED_KEYS,
  CHART_VALUES_LIMITS,
  validateChartValues,
  type ChartValues,
} from './chart-values.js';
import { DEFAULT_PLAIN_DATA_LIMITS } from '@fleet/shared';

const isProxy = (value: unknown): boolean => types.isProxy(value);

const throwingDetector = (): boolean => {
  throw new Error('boom');
};

interface SchemaNode {
  properties?: Record<string, unknown>;
}

interface SchemaObject {
  properties: Record<string, SchemaNode>;
}

function readSchema(): SchemaObject {
  return JSON.parse(
    readFileSync(new URL('../chart/values.schema.json', import.meta.url), 'utf8'),
  ) as SchemaObject;
}

const VALID_FULL: Record<string, unknown> = {
  replicaCount: 2,
  image: { repository: 'ghcr.io/fleet/fleet', tag: '1.0.0', pullPolicy: 'IfNotPresent' },
  service: { type: 'ClusterIP', port: 8080 },
  api: { host: '127.0.0.1', port: 3000, allowRemote: false },
  web: { apiUrl: 'http://127.0.0.1:3000' },
  persistence: { enabled: true, size: '10Gi', storageClass: 'standard' },
  serviceAccount: { create: false, name: 'fleet' },
  resources: {
    requests: { cpu: '250m', memory: '512Mi' },
    limits: { cpu: '500m', memory: '1Gi' },
  },
  stateDir: '/var/lib/fleet',
};

function expectRefused(result: ReturnType<typeof validateChartValues>, reason: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toBe(reason);
    expect(result.path).toBeNull();
  }
}

describe('validateChartValues', () => {
  it('accepts empty values with no licence key and no required keys', () => {
    const result = validateChartValues({}, isProxy);
    expect(result).toEqual({ ok: true, values: {} });
  });

  it('accepts full documented self-host values and returns frozen normalized data', () => {
    const result = validateChartValues(VALID_FULL, isProxy);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const values: ChartValues = result.values;
      expect(values).toEqual(VALID_FULL);
      expect(Object.isFrozen(values)).toBe(true);
      expect(Object.isFrozen(values.image)).toBe(true);
      expect(Object.isFrozen(values.resources)).toBe(true);
      expect(Object.isFrozen(values.resources?.limits)).toBe(true);
    }
  });

  it('allow-list equals the schema key sets at root and every nested level', () => {
    const schema = readSchema();
    const rootProps = Object.keys(schema.properties).sort();
    expect([...(CHART_VALUES_ALLOWED_KEYS[''] as ReadonlySet<string>)].sort()).toEqual(
      rootProps,
    );
    for (const [key, props] of Object.entries(schema.properties)) {
      const nested = props.properties as Record<string, unknown> | undefined;
      if (nested === undefined) {
        // Scalar root keys have no nested object level.
        expect(CHART_VALUES_ALLOWED_KEYS[key]).toBeUndefined();
        continue;
      }
      const set = CHART_VALUES_ALLOWED_KEYS[key];
      expect(set, `allow-list level ${key}`).toBeDefined();
      expect([...(set as ReadonlySet<string>)].sort()).toEqual(
        Object.keys(nested).sort(),
      );
      for (const [subKey, subProps] of Object.entries(
        (props as { properties?: Record<string, SchemaNode> }).properties as Record<string, SchemaNode>,
      )) {
        const subNested = subProps.properties as Record<string, unknown> | undefined;
        if (subNested === undefined) {
          continue;
        }
        const subSet = CHART_VALUES_ALLOWED_KEYS[`${key}.${subKey}`];
        expect(subSet, `allow-list level ${key}.${subKey}`).toBeDefined();
        expect([...(subSet as ReadonlySet<string>)].sort()).toEqual(
          Object.keys(subNested).sort(),
        );
      }
    }
    // Every object level present in the schema is covered, and no extra
    // level exists beyond the two resource sub-levels.
    const objectLevels = Object.keys(schema.properties).filter(
      (key) => schema.properties[key]?.properties !== undefined,
    );
    expect(Object.keys(CHART_VALUES_ALLOWED_KEYS).sort()).toEqual(
      ['', ...objectLevels, 'resources.requests', 'resources.limits'].sort(),
    );
  });

  it('refuses unknown key at root and nested objects without echoing the key', () => {
    const hostile = JSON.parse('{"SENTINEL_SECRET_KEY":"sensitive-value"}');
    const root = validateChartValues(hostile, isProxy);
    expectRefused(root, 'unknown-key');
    const nested = validateChartValues({ image: { SENTINEL_SECRET_KEY: 'sensitive-value' } }, isProxy);
    expectRefused(nested, 'unknown-key');
  });

  it('refuses array-like plain object as unknown-key, not not-plain', () => {
    expectRefused(validateChartValues({ 0: 'a', length: 1 }, isProxy), 'unknown-key');
  });

  it('refuses hosted-only and licence-key fields without echoing the key', () => {
    for (const key of [
      'hosted',
      'cloud',
      'saas',
      'enterprise',
      'billing',
      'multiOrg',
      'multiTenant',
      'licenseKey',
      'licenceKey',
      'hostedApi',
    ]) {
      const input = JSON.parse(`{"${key}":"sensitive-value"}`);
      expectRefused(validateChartValues(input, isProxy), 'hosted-key');
    }
    expectRefused(
      validateChartValues({ image: { '@fleet/hostedX': 'sensitive-value' } }, isProxy),
      'hosted-key',
    );
    expectRefused(
      validateChartValues({ image: { 'fleet-hosted-thing': true } }, isProxy),
      'hosted-key',
    );
  });

  it('refuses null root without echoing', () => {
    expectRefused(validateChartValues(null, isProxy), 'not-object');
  });

  it('refuses undefined root', () => {
    expectRefused(validateChartValues(undefined, isProxy), 'unsupported-type');
  });

  it('refuses primitive root and wrong primitive field types', () => {
    expectRefused(validateChartValues(true, isProxy), 'not-object');
    expectRefused(validateChartValues(7, isProxy), 'not-object');
    expectRefused(validateChartValues('x', isProxy), 'not-object');
    expectRefused(validateChartValues({ stateDir: 5 }, isProxy), 'invalid-type');
    expectRefused(validateChartValues({ api: { allowRemote: 'yes' } }, isProxy), 'invalid-type');
    expectRefused(validateChartValues({ image: 'not-an-object' }, isProxy), 'invalid-type');
  });

  it('refuses bigint, symbol and function roots as unsupported-type', () => {
    expectRefused(validateChartValues(1n, isProxy), 'unsupported-type');
    expectRefused(validateChartValues(Symbol('s'), isProxy), 'unsupported-type');
    expectRefused(validateChartValues(() => {}, isProxy), 'unsupported-type');
  });

  it('refuses non-plain object instances', () => {
    expectRefused(validateChartValues(new Date(), isProxy), 'not-plain');
    expectRefused(validateChartValues(new Map(), isProxy), 'not-plain');
    expectRefused(validateChartValues(new (class {})(), isProxy), 'not-plain');
  });

  it('refuses array root', () => {
    expectRefused(validateChartValues([], isProxy), 'not-object');
    expectRefused(validateChartValues([1], isProxy), 'not-object');
  });

  it('refuses sparse array with hole', () => {
    const sparse: unknown[] = new Array(2);
    sparse[1] = { cpu: '1' };
    expectRefused(validateChartValues({ resources: { requests: sparse } }, isProxy), 'sparse-array');
  });

  it('refuses getter without invoking it', () => {
    let invoked = false;
    const input: Record<string, unknown> = {};
    Object.defineProperty(input, 'stateDir', {
      enumerable: true,
      get() {
        invoked = true;
        return '/var/lib/fleet';
      },
    });
    expectRefused(validateChartValues(input, isProxy), 'accessor');
    expect(invoked).toBe(false);
  });

  it('refuses throwing getter without invoking it', () => {
    const input: Record<string, unknown> = {};
    Object.defineProperty(input, 'replicaCount', {
      enumerable: true,
      get() {
        throw new Error('must never run');
      },
    });
    expectRefused(validateChartValues(input, isProxy), 'accessor');
  });

  it('refuses Proxy via injected isProxy detector without running traps', () => {
    let traps = 0;
    const proxy = new Proxy(
      {},
      {
        get() {
          traps += 1;
          return undefined;
        },
        has() {
          traps += 1;
          return false;
        },
        ownKeys() {
          traps += 1;
          return [];
        },
      },
    );
    expectRefused(validateChartValues(proxy, isProxy), 'proxy');
    expect(traps).toBe(0);
  });

  it('refuses when isProxy detector throws', () => {
    expectRefused(validateChartValues({}, throwingDetector), 'detector-threw');
  });

  it('refuses enormous array length and snapshot bound overflows', () => {
    const huge: string[] = [];
    Object.defineProperty(huge, 'length', { value: 10_000_000 });
    expectRefused(validateChartValues({ resources: { requests: huge } }, isProxy), 'too-many-items');
    const manyKeys: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) {
      manyKeys[`key${i}`] = 1;
    }
    expectRefused(validateChartValues(manyKeys, isProxy), 'too-many-keys');
    expectRefused(validateChartValues(manyKeys, isProxy, { maxKeys: 16 }), 'too-many-keys');
    const deep: Record<string, unknown> = { resources: { requests: { cpu: '1' } } };
    expectRefused(validateChartValues(deep, isProxy, { maxDepth: 2 }), 'too-deep');
    expectRefused(
      validateChartValues({ stateDir: 'x'.repeat(5000) }, isProxy, { maxStringLength: 100 }),
      'too-long',
    );
    expect(CHART_VALUES_LIMITS).toEqual({
      maxDepth: 8,
      maxKeys: 32,
      maxArrayLength: 64,
      maxNodes: 128,
      maxStringLength: 4096,
    });
    expect(CHART_VALUES_LIMITS).not.toEqual(DEFAULT_PLAIN_DATA_LIMITS);
  });

  it('refuses prototype-polluting keys at root and nested levels', () => {
    expectRefused(
      validateChartValues(JSON.parse('{"__proto__":{}}'), isProxy),
      'prototype-polluting-key',
    );
    expectRefused(
      validateChartValues(JSON.parse('{"constructor":"x"}'), isProxy),
      'prototype-polluting-key',
    );
    expectRefused(
      validateChartValues(JSON.parse('{"image":{"prototype":"x"}}'), isProxy),
      'prototype-polluting-key',
    );
  });

  it('refuses out-of-range integers, invalid enums, and empty strings', () => {
    expectRefused(validateChartValues({ replicaCount: -1 }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ replicaCount: 101 }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ replicaCount: 1.5 }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ service: { port: 0 } }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ service: { port: 65536 } }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ api: { port: 70000 } }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ image: { pullPolicy: 'Sometimes' } }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ service: { type: 'Mesh' } }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ stateDir: '' }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ image: { repository: '' } }, isProxy), 'invalid-value');
    expectRefused(validateChartValues({ web: { apiUrl: '' } }, isProxy), 'invalid-value');
  });

  it('refuses non-finite numbers and negative zero', () => {
    expectRefused(validateChartValues({ replicaCount: Number.NaN }, isProxy), 'non-finite-number');
    expectRefused(validateChartValues({ replicaCount: Number.POSITIVE_INFINITY }, isProxy), 'non-finite-number');
    expectRefused(validateChartValues({ replicaCount: -0 }, isProxy), 'negative-zero');
  });

  it('refuses cyclic objects and hostile descriptors', () => {
    const cyclic: Record<string, unknown> = { stateDir: 'x' };
    cyclic['self'] = cyclic;
    expectRefused(validateChartValues(cyclic, isProxy), 'cycle');
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'stateDir', {
      enumerable: false,
      value: '/var/lib/fleet',
      writable: true,
      configurable: true,
    });
    expectRefused(validateChartValues(hostile, isProxy), 'not-enumerable');
  });

  it('refuses malformed limits argument', () => {
    expectRefused(validateChartValues({}, isProxy, 'nope' as unknown as Record<string, number>), 'invalid-limits');
    expectRefused(validateChartValues({}, isProxy, { maxKeys: -1 }), 'invalid-limits');
    expectRefused(validateChartValues({}, isProxy, { bogus: 1 } as unknown as Record<string, number>), 'invalid-limits');
  });
});
