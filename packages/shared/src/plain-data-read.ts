/**
 * The own-data reflection primitives that sit beside `plain-data-snapshot.ts`
 * at the runtime-input boundary. Callers that must read a single named own
 * property of an untrusted object without ever invoking a getter use
 * `ownDataProperty`; callers that must distinguish a plain record or a real
 * array from a foreign-prototype object use `isPlainObjectValue` and
 * `isArrayWithArrayPrototype`.
 *
 * Like the snapshot module, these helpers never throw on their own behalf:
 * the single reflection read each performs can still throw on a revoked
 * Proxy whose traps misbehave, so a caller reading untrusted input wraps
 * them in its own refusal path (the same contract
 * `snapshotPlainData` exposes through its `hostile` refusal).
 */

export type OwnDataProperty =
  | { readonly kind: "absent" }
  | { readonly kind: "accessor" }
  | { readonly kind: "data"; readonly value: unknown };

/**
 * Reads one own property through its descriptor. An own accessor is
 * reported as such and never invoked; an inherited property is `absent`.
 * The single descriptor read can throw when the target is a Proxy whose
 * `getOwnPropertyDescriptor` trap throws, so an untrusted target belongs
 * inside the caller's refusal path.
 */
export function ownDataProperty(target: object, key: string | number): OwnDataProperty {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined) return { kind: "absent" };
  if (!("value" in descriptor)) return { kind: "accessor" };
  return { kind: "data", value: descriptor.value };
}

/**
 * True when `value` is a non-array object whose prototype is
 * `Object.prototype` or `null`: a plain record, not a class instance or
 * another foreign-prototype object.
 */
export function isPlainObjectValue(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * True when `value` is a real array whose prototype is exactly
 * `Array.prototype`: not an array-like object, not an array subclass, and
 * not an exotic `Array.prototype`-less exotic array.
 */
export function isArrayWithArrayPrototype(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Array.prototype;
}
