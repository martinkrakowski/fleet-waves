/**
 * Web-local, dependency-free bounded snapshots of untrusted plain data.
 *
 * Every read goes through descriptor reflection, so a getter is never run and a
 * Proxy `get` trap is never consulted. A reflection that throws (a revoked
 * Proxy) returns null. A live transparent Proxy over valid plain data cannot be
 * told apart from the data in client code and is accepted.
 */

export const MAX_RECORD_KEYS = 64;
export const MAX_ARRAY_LENGTH = 1024;

const REFUSED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function snapshotPlainRecord(
  value: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  try {
    if (Array.isArray(value)) {
      return null;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return null;
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_RECORD_KEYS) {
      return null;
    }
    const out: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const key of keys) {
      if (typeof key !== "string") {
        return null;
      }
      if (REFUSED_KEYS.has(key) || !allowedKeys.includes(key)) {
        return null;
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (
        desc === undefined ||
        desc.get !== undefined ||
        desc.set !== undefined
      ) {
        return null;
      }
      out[key] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}

export function snapshotPlainArray(
  value: unknown,
  maxLength: number = MAX_ARRAY_LENGTH,
): readonly unknown[] | null {
  try {
    if (!Array.isArray(value)) {
      return null;
    }
    const lengthDesc = Object.getOwnPropertyDescriptor(value, "length");
    if (
      lengthDesc === undefined ||
      lengthDesc.get !== undefined ||
      lengthDesc.set !== undefined
    ) {
      return null;
    }
    const len: unknown = lengthDesc.value;
    if (
      typeof len !== "number" ||
      !Number.isInteger(len) ||
      len < 0 ||
      len > maxLength
    ) {
      return null;
    }
    // Only the indexes and `length` may be own keys: no extra, symbol or
    // polluting key rides along.
    if (Reflect.ownKeys(value).length !== len + 1) {
      return null;
    }
    const out: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (
        desc === undefined ||
        desc.get !== undefined ||
        desc.set !== undefined
      ) {
        return null;
      }
      out.push(desc.value);
    }
    return out;
  } catch {
    return null;
  }
}
