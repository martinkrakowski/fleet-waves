import { types } from 'node:util';

const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Accepts only a plain object whose own keys are strings and none is a
 * prototype-polluting key. Proxies, arrays and other shapes are refused before
 * any trap or getter can run.
 */
export function ownRecord(value: unknown): object | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return undefined;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || RESERVED_KEYS.has(key)) return undefined;
  }
  return value;
}

/** Reads one own data property without invoking getters; absent or accessor properties read undefined. */
export function ownValue(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined || !('value' in descriptor)) return undefined;
  return descriptor.value;
}

/**
 * A dense array of at most `max` own-data strings. Sparse holes, extra own
 * properties, array-likes, proxies and non-string elements are refused.
 */
export function readOwnStringArray(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value) || types.isProxy(value)) return undefined;
  const length = ownValue(value, 'length');
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > max) return undefined;
  if (Reflect.ownKeys(value).length !== length + 1) return undefined;
  const items: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const item = ownValue(value, String(index));
    if (typeof item !== 'string') return undefined;
    items.push(item);
  }
  return items;
}
