import { readFileSync } from 'node:fs';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { PlainDataLimits } from '@fleet/shared';

import {
  CHART_VALUES_ALLOWED_KEYS,
  CHART_VALUES_LIMITS,
  validateChartValues,
} from './chart-values.js';

interface SchemaNode {
  readonly $schema?: string;
  readonly type?: string;
  readonly additionalProperties?: boolean;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly enum?: readonly unknown[];
}

const schema = JSON.parse(
  readFileSync(new URL('../chart/values.schema.json', import.meta.url), 'utf8'),
) as SchemaNode;

function expectClosedObject(node: SchemaNode | undefined, expectedKeys: readonly string[]): void {
  expect(node?.type).toBe('object');
  expect(node?.additionalProperties).toBe(false);
  expect(node?.required).toBeUndefined();
  expect(Object.keys(node?.properties ?? {}).sort()).toEqual([...expectedKeys].sort());
}

/** Every schema path whose node declares a `required` keyword, at any depth. */
function schemaPathsDeclaringRequired(node: SchemaNode): readonly string[] {
  const paths: string[] = [];
  const walk = (current: SchemaNode, path: string): void => {
    if (current.required !== undefined) {
      paths.push(path);
    }
    for (const [key, child] of Object.entries(current.properties ?? {})) {
      walk(child, `${path}.${key}`);
    }
  };
  walk(node, '$');
  return paths;
}

function schemaPropertyNames(node: SchemaNode): readonly string[] {
  const properties = node.properties ?? {};
  return [
    ...Object.keys(properties),
    ...Object.values(properties).flatMap((child) => schemaPropertyNames(child)),
  ];
}

describe('self-host chart values schema', () => {
  it('defines a closed Draft 2020-12 object schema with no required properties', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toBeUndefined();
  });

  it('declares no required keyword at any schema level so no chart tool rejects an empty required array', () => {
    expect(schemaPathsDeclaringRequired(schema)).toEqual([]);
  });

  it('keeps the schema key sets synchronized with the validator allow-list at every object level', () => {
    const root = schema.properties ?? {};
    const resources = root.resources?.properties ?? {};

    expectClosedObject(schema, CHART_VALUES_ALLOWED_KEYS.root);
    expectClosedObject(root.image, CHART_VALUES_ALLOWED_KEYS.image);
    expectClosedObject(root.service, CHART_VALUES_ALLOWED_KEYS.service);
    expectClosedObject(root.api, CHART_VALUES_ALLOWED_KEYS.api);
    expectClosedObject(root.web, CHART_VALUES_ALLOWED_KEYS.web);
    expectClosedObject(root.persistence, CHART_VALUES_ALLOWED_KEYS.persistence);
    expectClosedObject(root.serviceAccount, CHART_VALUES_ALLOWED_KEYS.serviceAccount);
    expectClosedObject(root.resources, CHART_VALUES_ALLOWED_KEYS.resources);
    expectClosedObject(resources.requests, CHART_VALUES_ALLOWED_KEYS['resources.requests']);
    expectClosedObject(resources.limits, CHART_VALUES_ALLOWED_KEYS['resources.limits']);
  });

  it('defines the documented type, range, enum, and non-empty string constraints', () => {
    const root = schema.properties ?? {};
    const image = root.image?.properties ?? {};
    const service = root.service?.properties ?? {};
    const api = root.api?.properties ?? {};
    const web = root.web?.properties ?? {};
    const persistence = root.persistence?.properties ?? {};
    const serviceAccount = root.serviceAccount?.properties ?? {};
    const resources = root.resources?.properties ?? {};
    const requests = resources.requests?.properties ?? {};
    const limits = resources.limits?.properties ?? {};

    expect(root.replicaCount).toMatchObject({ type: 'integer', minimum: 0, maximum: 100 });
    expect(image.repository).toMatchObject({ type: 'string', minLength: 1 });
    expect(image.tag).toMatchObject({ type: 'string', minLength: 1 });
    expect(image.pullPolicy).toMatchObject({ type: 'string' });
    expect(image.pullPolicy?.enum).toEqual(['Always', 'IfNotPresent', 'Never']);
    expect(service.type).toMatchObject({ type: 'string' });
    expect(service.type?.enum).toEqual(['ClusterIP', 'NodePort', 'LoadBalancer']);
    expect(service.port).toMatchObject({ type: 'integer', minimum: 1, maximum: 65535 });
    expect(api.host).toMatchObject({ type: 'string', minLength: 1 });
    expect(api.port).toMatchObject({ type: 'integer', minimum: 1, maximum: 65535 });
    expect(api.allowRemote).toMatchObject({ type: 'boolean' });
    expect(web.apiUrl).toMatchObject({ type: 'string', minLength: 1 });
    expect(persistence.enabled).toMatchObject({ type: 'boolean' });
    expect(persistence.size).toMatchObject({ type: 'string', minLength: 1 });
    expect(persistence.storageClass).toMatchObject({ type: 'string' });
    expect(serviceAccount.create).toMatchObject({ type: 'boolean' });
    expect(serviceAccount.name).toMatchObject({ type: 'string' });
    expect(requests.cpu).toMatchObject({ type: 'string' });
    expect(requests.memory).toMatchObject({ type: 'string' });
    expect(limits.cpu).toMatchObject({ type: 'string' });
    expect(limits.memory).toMatchObject({ type: 'string' });
    expect(root.stateDir).toMatchObject({ type: 'string', minLength: 1 });
  });

  it('contains no hosted-only capability or licence-key property at any schema level', () => {
    const forbiddenKeys = new Set([
      'hosted',
      'hostedApi',
      'cloud',
      'saas',
      'enterprise',
      'billing',
      'multiOrg',
      'multiTenant',
      'licenseKey',
      'licenceKey',
      '@fleet/hosted',
    ]);
    const propertyNames = schemaPropertyNames(schema);

    expect(propertyNames.filter((key) => forbiddenKeys.has(key))).toEqual([]);
    expect(
      propertyNames.filter(
        (key) => key.startsWith('@fleet/hosted') || key.startsWith('fleet-hosted'),
      ),
    ).toEqual([]);
  });
});

describe('validateChartValues', () => {
  it('accepts empty chart values without requiring a licence key', () => {
    const result = validateChartValues({}, types.isProxy);

    expect(result).toEqual({ ok: true, values: {} });
    if (result.ok) {
      expect(Object.isFrozen(result.values)).toBe(true);
    }
  });

  it('accepts full documented self-host values and returns frozen normalized data', () => {
    const values = {
      replicaCount: 2,
      image: {
        repository: 'registry.example/fleet',
        tag: '1.2.3',
        pullPolicy: 'IfNotPresent',
      },
      service: {
        type: 'ClusterIP',
        port: 8443,
      },
      api: {
        host: '127.0.0.1',
        port: 3000,
        allowRemote: false,
      },
      web: {
        apiUrl: 'http://127.0.0.1:3000',
      },
      persistence: {
        enabled: true,
        size: '10Gi',
        storageClass: 'local-path',
      },
      serviceAccount: {
        create: true,
        name: 'fleet',
      },
      resources: {
        requests: {
          cpu: '100m',
          memory: '128Mi',
        },
        limits: {
          cpu: '1',
          memory: '512Mi',
        },
      },
      stateDir: '/var/lib/fleet',
    } as const;

    const result = validateChartValues(values, types.isProxy);

    expect(result).toEqual({ ok: true, values });
    if (result.ok) {
      expect(Object.isFrozen(result.values)).toBe(true);
      expect(Object.isFrozen(result.values.image)).toBe(true);
      const resources = result.values.resources;
      expect(resources).toBeDefined();
      if (resources !== undefined) {
        expect(Object.isFrozen(resources)).toBe(true);
        expect(Object.isFrozen(resources.requests)).toBe(true);
      }
    }
  });

  it('accepts documented empty strings where the schema requires only a string', () => {
    const values = {
      persistence: { storageClass: '' },
      serviceAccount: { name: '' },
      resources: {
        requests: { cpu: '', memory: '' },
        limits: { cpu: '', memory: '' },
      },
    } as const;
    const result = validateChartValues(values, types.isProxy);

    expect(result).toEqual({ ok: true, values });
    if (result.ok) {
      expect(Object.isFrozen(result.values)).toBe(true);
      expect(Object.isFrozen(result.values.persistence)).toBe(true);
      expect(Object.isFrozen(result.values.serviceAccount)).toBe(true);
      expect(Object.isFrozen(result.values.resources?.requests)).toBe(true);
      expect(Object.isFrozen(result.values.resources?.limits)).toBe(true);
    }
  });

  it('refuses unknown key at root and nested objects without echoing key', () => {
    const rootResult = validateChartValues({ unexpectedRoot: 'root-secret' }, types.isProxy);
    expect(rootResult).toStrictEqual({ ok: false, reason: 'unknown-key', path: null });
    expect(JSON.stringify(rootResult)).not.toContain('unexpectedRoot');
    expect(JSON.stringify(rootResult)).not.toContain('root-secret');

    const nestedResult = validateChartValues(
      { image: { unexpectedNested: 'nested-secret' } },
      types.isProxy,
    );
    expect(nestedResult).toStrictEqual({ ok: false, reason: 'unknown-key', path: null });
    expect(JSON.stringify(nestedResult)).not.toContain('unexpectedNested');
    expect(JSON.stringify(nestedResult)).not.toContain('nested-secret');
  });

  it('refuses array-like plain object as unknown-key', () => {
    const result = validateChartValues({ 0: 'a', length: 1 }, types.isProxy);

    expect(result).toStrictEqual({ ok: false, reason: 'unknown-key', path: null });
  });

  it('refuses hosted-only and licence-key fields without echoing key', () => {
    const hostedKeys = [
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
      '@fleet/hosted',
      'fleet-hosted-api',
    ] as const;

    for (const key of hostedKeys) {
      const result = validateChartValues({ [key]: 'hosted-secret' }, types.isProxy);

      expect(result).toStrictEqual({ ok: false, reason: 'hosted-key', path: null });
      expect(JSON.stringify(result)).not.toContain(JSON.stringify(key));
      expect(JSON.stringify(result)).not.toContain('hosted-secret');
    }

    const nestedResult = validateChartValues(
      { api: { hostedApi: 'nested-hosted-secret' } },
      types.isProxy,
    );
    expect(nestedResult).toStrictEqual({ ok: false, reason: 'hosted-key', path: null });
    expect(JSON.stringify(nestedResult)).not.toContain('hostedApi');
    expect(JSON.stringify(nestedResult)).not.toContain('nested-hosted-secret');

    const unknownParentResult = validateChartValues(
      { unexpected: { hosted: 'nested-hosted-secret' } },
      types.isProxy,
    );
    expect(unknownParentResult).toStrictEqual({
      ok: false,
      reason: 'hosted-key',
      path: null,
    });
    expect(JSON.stringify(unknownParentResult)).not.toContain('unexpected');
    expect(JSON.stringify(unknownParentResult)).not.toContain('nested-hosted-secret');
  });

  it('refuses null root without echoing', () => {
    const result = validateChartValues(null, types.isProxy);

    expect(result).toStrictEqual({ ok: false, reason: 'not-object', path: null });
  });

  it('refuses undefined root', () => {
    const result = validateChartValues(undefined, types.isProxy);

    expect(result).toStrictEqual({ ok: false, reason: 'unsupported-type', path: null });
  });

  it('refuses primitive root and wrong primitive field types', () => {
    for (const value of [true, 1, 'root']) {
      expect(validateChartValues(value, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'not-object',
        path: null,
      });
    }

    for (const value of [1n, Symbol('field'), () => undefined]) {
      expect(validateChartValues(value, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'unsupported-type',
        path: null,
      });
    }

    for (const value of ['1', true]) {
      expect(validateChartValues({ replicaCount: value }, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'invalid-type',
        path: null,
      });
    }

    for (const value of [undefined, 1n, Symbol('field'), () => undefined]) {
      expect(validateChartValues({ replicaCount: value }, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'unsupported-type',
        path: null,
      });
    }
  });

  it('refuses non-plain object instances', () => {
    class HostileInstance {}

    const arrayWithExtraProperty: number[] & { extra?: string } = [1];
    arrayWithExtraProperty.extra = 'extra';

    for (const value of [new Date(), new Map(), new HostileInstance(), arrayWithExtraProperty]) {
      expect(validateChartValues(value, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'not-plain',
        path: null,
      });
    }
  });

  it('refuses array root', () => {
    for (const value of [[], [1]]) {
      expect(validateChartValues(value, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'not-object',
        path: null,
      });
    }
  });

  it('refuses sparse array with hole', () => {
    const sparse = new Array(1);

    const result = validateChartValues({ image: sparse }, types.isProxy);

    expect(result).toStrictEqual({ ok: false, reason: 'sparse-array', path: null });
  });

  it('refuses symbol keys and non-enumerable properties', () => {
    const symbolKey = Symbol('hostile-symbol');
    const withSymbolKey = { [symbolKey]: 'symbol-secret' };
    expect(validateChartValues(withSymbolKey, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'symbol-key',
      path: null,
    });

    const withHiddenProperty = {};
    Object.defineProperty(withHiddenProperty, 'stateDir', {
      enumerable: false,
      value: 'hidden-secret',
    });
    expect(validateChartValues(withHiddenProperty, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'not-enumerable',
      path: null,
    });
  });

  it('refuses getter without invoking it', () => {
    let rootGetterInvoked = false;
    const root = {};
    Object.defineProperty(root, 'image', {
      enumerable: true,
      get: () => {
        rootGetterInvoked = true;
        return {};
      },
    });

    const rootResult = validateChartValues(root, types.isProxy);
    expect(rootResult).toStrictEqual({ ok: false, reason: 'accessor', path: null });
    expect(rootGetterInvoked).toBe(false);

    let nestedGetterInvoked = false;
    const nested = {};
    Object.defineProperty(nested, 'repository', {
      enumerable: true,
      get: () => {
        nestedGetterInvoked = true;
        return 'repository';
      },
    });

    const nestedResult = validateChartValues({ image: nested }, types.isProxy);
    expect(nestedResult).toStrictEqual({ ok: false, reason: 'accessor', path: null });
    expect(nestedGetterInvoked).toBe(false);
  });

  it('refuses setter without invoking it', () => {
    let setterInvoked = false;
    const input = {};
    Object.defineProperty(input, 'image', {
      enumerable: true,
      set: () => {
        setterInvoked = true;
      },
    });

    const result = validateChartValues(input, types.isProxy);

    expect(result).toStrictEqual({ ok: false, reason: 'accessor', path: null });
    expect(setterInvoked).toBe(false);
  });

  it('refuses throwing getter without invoking it', () => {
    let getterInvoked = false;
    const input = {};
    Object.defineProperty(input, 'stateDir', {
      enumerable: true,
      get: () => {
        getterInvoked = true;
        throw new Error('getter must not run');
      },
    });

    const result = validateChartValues(input, types.isProxy);

    expect(result).toStrictEqual({ ok: false, reason: 'accessor', path: null });
    expect(getterInvoked).toBe(false);
  });

  it('refuses Proxy via injected isProxy detector without running traps', () => {
    let trapInvoked = false;
    const input = new Proxy(
      {},
      {
        get: () => {
          trapInvoked = true;
          return undefined;
        },
        getOwnPropertyDescriptor: () => {
          trapInvoked = true;
          return undefined;
        },
        ownKeys: () => {
          trapInvoked = true;
          return [];
        },
      },
    );

    const result = validateChartValues(input, types.isProxy);

    expect(result).toStrictEqual({ ok: false, reason: 'proxy', path: null });
    expect(trapInvoked).toBe(false);
  });

  it('refuses when isProxy detector throws', () => {
    const result = validateChartValues({}, () => {
      throw new Error('boom');
    });

    expect(result).toStrictEqual({ ok: false, reason: 'detector-threw', path: null });
  });

  it('refuses enormous array length and snapshot bound overflows', () => {
    const enormousArray = new Array(4_294_967_295);
    expect(validateChartValues({ image: enormousArray }, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'too-many-items',
      path: null,
    });

    const tooManyKeys = Object.fromEntries(
      Array.from({ length: CHART_VALUES_LIMITS.maxKeys + 1 }, (_, index) => [`key-${index}`, index]),
    );
    expect(validateChartValues(tooManyKeys, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'too-many-keys',
      path: null,
    });

    const tooManyNodes = Object.fromEntries(
      Array.from({ length: 31 }, (_, index) => [
        `key-${index}`,
        { first: 'a', second: 'b', third: 'c', fourth: 'd' },
      ]),
    );
    expect(validateChartValues(tooManyNodes, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'too-many-nodes',
      path: null,
    });

    let tooDeep: Readonly<Record<string, unknown>> = { leaf: 'value' };
    for (let index = 0; index < 8; index += 1) {
      tooDeep = { nested: tooDeep };
    }
    expect(validateChartValues(tooDeep, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'too-deep',
      path: null,
    });

    expect(
      validateChartValues(
        { stateDir: 'x'.repeat(CHART_VALUES_LIMITS.maxStringLength + 1) },
        types.isProxy,
      ),
    ).toStrictEqual({
      ok: false,
      reason: 'too-long',
      path: null,
    });
  });

  it('refuses prototype-polluting keys at root and nested levels', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const root: Record<string, unknown> = {};
      Object.defineProperty(root, key, {
        configurable: true,
        enumerable: true,
        value: 'pollution-secret',
        writable: true,
      });

      const rootResult = validateChartValues(root, types.isProxy);
      expect(rootResult).toStrictEqual({
        ok: false,
        reason: 'prototype-polluting-key',
        path: null,
      });
      expect(JSON.stringify(rootResult)).not.toContain('pollution-secret');

      const nested: Record<string, unknown> = {};
      Object.defineProperty(nested, key, {
        configurable: true,
        enumerable: true,
        value: 'pollution-secret',
        writable: true,
      });

      const nestedResult = validateChartValues({ image: nested }, types.isProxy);
      expect(nestedResult).toStrictEqual({
        ok: false,
        reason: 'prototype-polluting-key',
        path: null,
      });
      expect(JSON.stringify(nestedResult)).not.toContain('pollution-secret');

      const unknownParentResult = validateChartValues({ unexpected: nested }, types.isProxy);
      expect(unknownParentResult).toStrictEqual({
        ok: false,
        reason: 'prototype-polluting-key',
        path: null,
      });
      expect(JSON.stringify(unknownParentResult)).not.toContain('unexpected');
      expect(JSON.stringify(unknownParentResult)).not.toContain('pollution-secret');
    }
  });

  it('refuses out-of-range integers, invalid enums, and empty strings', () => {
    const invalidValues: readonly Readonly<Record<string, unknown>>[] = [
      { replicaCount: -1 },
      { replicaCount: 101 },
      { replicaCount: 1.5 },
      { service: { port: 0 } },
      { service: { port: 65_536 } },
      { service: { port: 1.5 } },
      { api: { port: 0 } },
      { api: { port: 65_536 } },
      { image: { pullPolicy: 'sometimes' } },
      { service: { type: 'ExternalName' } },
      { image: { repository: '' } },
      { image: { tag: '' } },
      { api: { host: '' } },
      { web: { apiUrl: '' } },
      { persistence: { size: '' } },
      { stateDir: '' },
    ];

    for (const values of invalidValues) {
      expect(validateChartValues(values, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'invalid-value',
        path: null,
      });
    }
  });

  // A JSON schema cannot tell -0 from 0, so the schema accepts a value the validator refuses: the validator is the stricter of the two.
  it('refuses non-finite numbers and negative zero', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateChartValues({ replicaCount: value }, types.isProxy)).toStrictEqual({
        ok: false,
        reason: 'non-finite-number',
        path: null,
      });
    }

    expect(validateChartValues({ replicaCount: -0 }, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'negative-zero',
      path: null,
    });
  });

  it('refuses cyclic objects and hostile descriptors', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;

    expect(validateChartValues(cyclic, types.isProxy)).toStrictEqual({
      ok: false,
      reason: 'cycle',
      path: null,
    });

    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('hostile descriptor');
        },
      },
    );
    expect(validateChartValues(hostile, () => false)).toStrictEqual({
      ok: false,
      reason: 'hostile',
      path: null,
    });
  });

  it('refuses malformed limits argument', () => {
    const malformedLimits = [
      { maxDepth: -1 },
      { maxKeys: 1.5 },
      { maxNodes: 0 },
      { unexpected: 1 },
      [],
    ] as unknown as readonly Partial<PlainDataLimits>[];

    for (const limits of malformedLimits) {
      expect(validateChartValues({}, types.isProxy, limits)).toStrictEqual({
        ok: false,
        reason: 'invalid-limits',
        path: null,
      });
    }
  });
});
