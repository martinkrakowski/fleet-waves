import { types } from 'node:util';

/** True for a non-negative integer no larger than `Number.MAX_SAFE_INTEGER`. */
export function isNonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

/** A trusted `types.isProxy` adapted to the domain's `IsProxy` signature. */
export function isProxy(value: unknown): boolean {
  return types.isProxy(value as object);
}
