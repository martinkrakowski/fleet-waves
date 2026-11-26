import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { CHART_VALUES_ALLOWED_KEYS, validateChartValues } from './chart-values.js';

const SCHEMA_PATH = fileURLToPath(new URL('../chart/values.schema.json', import.meta.url));

const SCHEMA_JSON: unknown = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));

function expectRefused(
  input: unknown,
  reason: string,
  isProxy: (value: unknown) => boolean = types.isProxy,
  limits?: Parameters<typeof validateChartValues>[2],
): void {
  const result = validateChartValues(input, isProxy, limits);
  expect(result).toEqual({ ok: false, reason, path: null });
}

interface SchemaNode {
  properties?: Record<string, SchemaNode>;
  required?: unknown;
  additionalProperties?: unknown;
}

describe('validateChartValues (FC16A self-host chart values)', () => {
  it('accepts valid empty values without any licence key', () => {
    const result = validateChartValues({}, types.isProxy);
    expect(result).toEqual({ ok: true, values: {} });
    const json = JSON.stringify(result);
    expect(json).not.toContain('license');
    expect(json).not.toContain('licence');
  });

  it('accepts valid full documented self-host values and returns frozen normalized data', () => {
    const values = {
      replicaCount: 2,
      image: { repository: 'fleet/fleet', tag: '1.0.0', pullPolicy: 'IfNotPresent' },
      service: { type: 'ClusterIP', port: 8080 },
      api: { host: '127.0.0.1', port: 3000, allowRemote: false },
      web: { apiUrl: 'http://127.0.0.1:3000' },
      persistence: { enabled: true, size: '10Gi', storageClass: 'standard' },
      serviceAccount: { create: true, name: 'fleet' },
      resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1', memory: '512Mi' } },
      stateDir: '/var/lib/fleet',
    };
    const result = validateChartValues(values, types.isProxy);
    if (!result.ok) {
      throw new Error(`expected ok, got ${result.reason}`);
    }
    expect(result.values).toEqual(values);
    expect(Object.isFrozen(result.values)).toBe(true);
    expect(Object.isFrozen(result.values.image)).toBe(true);
    expect(Object.isFrozen(result.values.resources)).toBe(true);
    expect(Object.isFrozen(result.values.resources?.requests)).toBe(true);
  });

  it('accepts values equal to the domain-sized default limits being read once', () => {
    // A string right at the maxStringLength bound passes; the snapshot is the
    // only read of the input.
    const values = { stateDir: 'a'.repeat(4096) };
    const result = validateChartValues(values, types.isProxy);
    expect(result.ok).toBe(true);
    const tooLong = { stateDir: 'a'.repeat(4097) };
    expectRefused(tooLong, 'too-long');
  });

  describe('schema parity', () => {
    it('allow-list key sets equal the schema key sets at root and every nested object level', () => {
      const schema = SCHEMA_JSON as {
        properties: Record<string, SchemaNode>;
      };
      // Derive every object level from the schema: root plus each nested
      // object property, joined with '_' for deeper nesting.
      const levels = new Map<string, ReadonlySet<string>>();
      levels.set('root', new Set(Object.keys(schema.properties)));
      const visit = (properties: Record<string, SchemaNode>, prefix: string): void => {
        for (const [key, node] of Object.entries(properties)) {
          if (node.properties !== undefined) {
            const levelName = prefix === '' ? key : `${prefix}_${key}`;
            levels.set(levelName, new Set(Object.keys(node.properties)));
            visit(node.properties, levelName);
          }
        }
      };
      visit(schema.properties, '');
      expect(new Set(Object.keys(CHART_VALUES_ALLOWED_KEYS))).toEqual(new Set(levels.keys()));
      for (const [levelName, expected] of levels) {
        expect(new Set(CHART_VALUES_ALLOWED_KEYS[levelName] ?? new Set()), levelName).toEqual(expected);
      }
    });
    it('refuses a root key added to the allow-list at runtime after mutation attempts', () => {
      // Freeze-the-container is not enough: `Set` contents stay mutable, so a
      // hostile caller adding a key to `CHART_VALUES_ALLOWED_KEYS.root` would
      // let it pass the allow-list and then fail with a thrown TypeError on
      // `fields[key]` instead of a typed refusal. The sets must be frozen.
      expect(Object.isFrozen(CHART_VALUES_ALLOWED_KEYS.root)).toBe(true);
      expect(Object.isFrozen(CHART_VALUES_ALLOWED_KEYS)).toBe(true);
      // A cast to the mutable type is the exact hostile attempt from the
      // finding: the frozen view exposes no `add`, so it throws instead of
      // growing the backing set.
      expect(() =>
        (CHART_VALUES_ALLOWED_KEYS.root as Set<string>).add('rogue'),
      ).toThrow(TypeError);
      // Even if the mutation went through, it must not change membership.
      expect(CHART_VALUES_ALLOWED_KEYS.root.has('rogue')).toBe(false);
      expect(new Set(CHART_VALUES_ALLOWED_KEYS.root).has('rogue')).toBe(false);
      const hostile = { rogue: 'x' };
      expect(validateChartValues(hostile, types.isProxy)).toEqual({
        ok: false,
        reason: 'unknown-key',
        path: null,
      });
    });
    it('schema requires no key and forbids additional properties at every object level', () => {
      const schema = SCHEMA_JSON as SchemaNode;
      expect(schema.required).toEqual([]);
      expect(schema.additionalProperties).toBe(false);
      const visit = (node: SchemaNode, name: string): void => {
        if (node.properties === undefined) {
          return;
        }
        expect(node.required, name).toEqual([]);
        expect(node.additionalProperties, name).toBe(false);
        for (const [key, property] of Object.entries(node.properties)) {
          visit(property, `${name}.${key}`);
        }
      };
      visit(schema, 'root');
    });

    it('schema contains no licence key and no hosted-only key anywhere', () => {
      const json = JSON.stringify(SCHEMA_JSON);
      for (const hosted of [
        'hosted',
        'cloud',
        'saas',
        'enterprise',
        'billing',
        'multiOrg',
        'multiTenant',
        'licenseKey',
        'licenceKey',
      ]) {
        expect(json.includes(hosted), hosted).toBe(false);
      }
    });
  });

  describe('unknown and hosted-only keys', () => {
    it('refuses unknown key at root and nested objects without echoing key', () => {
      expectRefused({ notADocumentedKey: 'secret-value' }, 'unknown-key');
      expectRefused({ image: { notADocumentedKey: 'secret-value' } }, 'unknown-key');
      expectRefused({ resources: { requests: { notADocumentedKey: 'secret-value' } } }, 'unknown-key');
      const echoed = JSON.stringify(validateChartValues({ notADocumentedKey: 'secret-value' }, types.isProxy));
      expect(echoed).not.toContain('notADocumentedKey');
      expect(echoed).not.toContain('secret-value');
    });

    it('refuses array-like plain object as unknown-key', () => {
      expectRefused({ 0: 'a', length: 1 }, 'unknown-key');
    });

    it('refuses hosted-only and licence-key fields without echoing key', () => {
      for (const hosted of [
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
        expectRefused({ [hosted]: 'HOSTED-SECRET' }, 'hosted-key');
      }
      expectRefused({ '@fleet/hosted': 'HOSTED-SECRET' }, 'hosted-key');
      expectRefused({ 'fleet-hostedFeature': true }, 'hosted-key');
      const echoed = JSON.stringify(validateChartValues({ licenseKey: 'HOSTED-SECRET' }, types.isProxy));
      expect(echoed).not.toContain('licenseKey');
      expect(echoed).not.toContain('HOSTED-SECRET');
    });

    it('refuses hosted-only key before the unknown-key check at nested levels too', () => {
      expectRefused({ image: { billing: 'HOSTED-SECRET' } }, 'hosted-key');
    });
  });

  describe('wrong shapes and types', () => {
    it('refuses null root without echoing', () => {
      expectRefused(null, 'not-object');
    });

    it('refuses undefined root', () => {
      expectRefused(undefined, 'unsupported-type');
    });

    it('refuses primitive root and wrong primitive field types', () => {
      expectRefused(true, 'not-object');
      expectRefused(42, 'not-object');
      expectRefused('values', 'not-object');
      expectRefused(10n, 'unsupported-type');
      expectRefused(Symbol('s'), 'unsupported-type');
      expectRefused(() => 1, 'unsupported-type');
      expectRefused({ replicaCount: 'two' }, 'invalid-type');
      expectRefused({ api: { allowRemote: 'yes' } }, 'invalid-type');
      expectRefused({ api: { host: 127001 } }, 'invalid-type');
      expectRefused({ stateDir: 1234 }, 'invalid-type');
      expectRefused({ service: { type: 5 } }, 'invalid-type');
    });

    it('refuses non-plain object instances', () => {
      expectRefused(new Date(), 'not-plain');
      expectRefused(new Map(), 'not-plain');
      expectRefused(Object.create({ inherited: true }), 'not-plain');
      class Instance {}
      expectRefused(new Instance(), 'not-plain');
    });

    it('refuses array root', () => {
      expectRefused([], 'not-object');
      expectRefused([1], 'not-object');
    });

    it('refuses prototype-polluting keys at root and nested levels', () => {
      // Computed keys create real own properties instead of setting the
      // prototype; the snapshot copies them as data and the walker refuses.
      expectRefused({ ['__proto__']: {} }, 'prototype-polluting-key');
      expectRefused({ ['constructor']: 1 }, 'prototype-polluting-key');
      expectRefused({ ['prototype']: 1 }, 'prototype-polluting-key');
      expectRefused({ image: { ['__proto__']: {} } }, 'prototype-polluting-key');
      expectRefused({ image: { ['constructor']: 1 } }, 'prototype-polluting-key');
      expectRefused({ resources: { requests: { ['prototype']: 1 } } }, 'prototype-polluting-key');
      const echoed = JSON.stringify(validateChartValues({ ['__proto__']: {} }, types.isProxy));
      expect(echoed).not.toContain('__proto__');
    });

    it('refuses array with an extra non-index property', () => {
      const padded: unknown[] = [1];
      (padded as unknown as Record<string, unknown>).extra = 'x';
      expectRefused({ image: padded }, 'not-plain');
      // A non-index own key is the only reachable way a real array carries an
      // extra property: a defineProperty index past `length` would grow the
      // length instead, so the padded-index shape is unreachable for arrays.
    });

    it('refuses nested accessor without invoking it', () => {
      const nested = {};
      Object.defineProperty(nested, 'repository', {
        enumerable: true,
        get() {
          throw new Error('nested getter must never run');
        },
      });
      expectRefused({ image: nested }, 'accessor');
    });

    it('refuses hostile array length descriptor without reading it', () => {
      // A real array's `length` is non-configurable, so the hostile descriptor
      // is served by a Proxy trap; the lying detector keeps the snapshot on the
      // descriptor path, and the hostile `length` descriptor is refused before
      // the getter is ever invoked.
      let traps = 0;
      const hostileLength = new Proxy([1], {
        getOwnPropertyDescriptor(_target, key) {
          traps += 1;
          return key === 'length'
            ? {
                value: undefined,
                writable: true,
                enumerable: true,
                configurable: true,
              }
            : Reflect.getOwnPropertyDescriptor(_target, key);
        },
      });
      expectRefused({ image: hostileLength }, 'hostile', () => false);
      expect(traps).toBe(1);
    });

    it('refuses sparse array with hole', () => {
      const hole: unknown[] = [1];
      hole.length = 2;
      expectRefused({ image: hole as unknown }, 'sparse-array');
    });

    it('refuses getter without invoking it', () => {
      const withGetter = {};
      Object.defineProperty(withGetter, 'replicaCount', {
        enumerable: true,
        get() {
          throw new Error('getter must never run');
        },
      });
      expectRefused(withGetter, 'accessor');
    });

    it('refuses throwing getter without invoking it', () => {
      const throwing = {};
      Object.defineProperty(throwing, 'stateDir', {
        enumerable: true,
        get(): never {
          throw new Error('boom');
        },
      });
      expectRefused(throwing, 'accessor');
    });

    it('refuses setter without reading it', () => {
      const withSetter = {};
      Object.defineProperty(withSetter, 'stateDir', {
        enumerable: true,
        set(): void {
          throw new Error('setter must never run');
        },
        get(): never {
          throw new Error('getter must never run');
        },
      });
      expectRefused(withSetter, 'accessor');
    });

    it('refuses Proxy via injected isProxy detector without running traps', () => {
      let traps = 0;
      const proxy = new Proxy({}, {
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
      });
      expectRefused(proxy, 'proxy');
      expect(traps).toBe(0);
    });

    it('refuses when isProxy detector throws', () => {
      expectRefused({}, 'detector-threw', () => {
        throw new Error('boom');
      });
    });

    it('refuses enormous array length and snapshot bound overflows', () => {
      expectRefused({ image: new Array(100_000).fill('x') }, 'too-many-items');
      const manyKeys: Record<string, number> = {};
      for (let i = 0; i < 33; i += 1) {
        manyKeys[`k${i}`] = i;
      }
      expectRefused(manyKeys, 'too-many-keys');
      const deep: Record<string, unknown> = {};
      let node: Record<string, unknown> = deep;
      for (let i = 0; i < 10; i += 1) {
        node.nested = {};
        node = node.nested as Record<string, unknown>;
      }
      expectRefused(deep, 'too-deep');
      // Wide, not deep: 1 root + 9 subs + 9 children + 9*9 grand-children +
      // 9*9 inner objects = 190 nodes > maxNodes 128, at depth 4.
      const manyNodes: Record<string, unknown> = {};
      for (let i = 0; i < 9; i += 1) {
        const sub: Record<string, unknown> = {};
        for (let j = 0; j < 9; j += 1) {
          sub[`child${j}`] = { inner: { deeper: 1 } };
        }
        manyNodes[`sub${i}`] = sub;
      }
      expectRefused(manyNodes, 'too-many-nodes');
      expectRefused({ stateDir: 'a'.repeat(5000) }, 'too-long');
    });

    it('refuses non-finite numbers and negative zero', () => {
      expectRefused({ service: { port: Number.NaN } }, 'non-finite-number');
      expectRefused({ service: { port: Number.POSITIVE_INFINITY } }, 'non-finite-number');
      expectRefused({ replicaCount: -0 }, 'negative-zero');
    });

    it('refuses cyclic objects and hostile descriptors', () => {
      const cyclic: Record<string, Record<string, unknown>> = { api: {} };
      cyclic.api.self = cyclic as unknown as Record<string, unknown>;
      expectRefused(cyclic, 'cycle');
      const hostile: Record<string, unknown> = {};
      Object.defineProperty(hostile, 'stateDir', { value: 1, enumerable: false });
      expectRefused(hostile, 'not-enumerable');
      const symbolKeyed: Record<string, unknown> = {};
      symbolKeyed[Symbol('s') as unknown as string] = 1;
      expectRefused(symbolKeyed, 'symbol-key');
    });

    it('refuses malformed limits argument', () => {
      expectRefused({}, 'invalid-limits', types.isProxy, { maxNodes: 0 } as never);
      expectRefused({}, 'invalid-limits', types.isProxy, { maxDepth: -1 } as never);
      expectRefused({}, 'invalid-limits', types.isProxy, { unknownBound: 1 } as never);
    });
  });

  describe('value constraints', () => {
    it('refuses out-of-range integers, invalid enums, and empty strings', () => {
      expectRefused({ replicaCount: -1 }, 'invalid-value');
      expectRefused({ replicaCount: 101 }, 'invalid-value');
      expectRefused({ service: { port: 0 } }, 'invalid-value');
      expectRefused({ service: { port: 65536 } }, 'invalid-value');
      expectRefused({ api: { port: 0 } }, 'invalid-value');
      expectRefused({ image: { pullPolicy: 'Sometimes' } }, 'invalid-value');
      expectRefused({ service: { type: 'ExternalName' } }, 'invalid-value');
      expectRefused({ image: { repository: '' } }, 'invalid-value');
      expectRefused({ image: { tag: '' } }, 'invalid-value');
      expectRefused({ api: { host: '' } }, 'invalid-value');
      expectRefused({ web: { apiUrl: '' } }, 'invalid-value');
      expectRefused({ persistence: { size: '' } }, 'invalid-value');
      expectRefused({ stateDir: '' }, 'invalid-value');
      // Boundaries pass.
      expect(validateChartValues({ replicaCount: 0, service: { port: 1 }, api: { port: 65535 } }, types.isProxy).ok).toBe(true);
      expect(validateChartValues({ replicaCount: 100 }, types.isProxy).ok).toBe(true);
    });
  });
});
