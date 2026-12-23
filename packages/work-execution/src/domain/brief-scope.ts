/**
 * Whether the paths a brief owns and lists to change stay inside the path prefixes a lane may touch.
 * Pure: no I/O, no clock, never throws, never mutates its input. The argument is read once through
 * `snapshotPlainData`; every later read is of that frozen snapshot, whose limits bound the cost at
 * `O(P * A)` with `P <= 128` paths and `A <= 64` prefixes.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

export const BRIEF_SCOPE_MAX_ENTRIES = 64;
export const BRIEF_SCOPE_MAX_PATH_LENGTH = 512;

export interface BriefScopeOutsidePath {
  readonly source: 'owned' | 'listed';
  readonly path: string;
}

export type BriefScopeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'outside-allowed'; readonly outside: readonly BriefScopeOutsidePath[] }
  | { readonly ok: false; readonly reason: 'allowed-empty' }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 3,
  maxArrayLength: BRIEF_SCOPE_MAX_ENTRIES,
  maxNodes: 256,
  maxStringLength: BRIEF_SCOPE_MAX_PATH_LENGTH,
});

const INVALID: BriefScopeResult = Object.freeze({ ok: false, reason: 'invalid-input' });
const ALLOWED_EMPTY: BriefScopeResult = Object.freeze({ ok: false, reason: 'allowed-empty' });
const INSIDE: BriefScopeResult = Object.freeze({ ok: true });

/** A relative path with no drive letter, no backslash, no control character and no `.` or `..` segment. */
function isTreePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('/')) {
    return false;
  }
  if (/^[A-Za-z]:/.test(value) || value.includes('\\') || /\p{Cc}/u.test(value)) {
    return false;
  }
  return value.split('/').every((segment) => segment !== '.' && segment !== '..');
}

function readPaths(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  return items.every(isTreePath) ? items : null;
}

function isUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function outsidePaths(
  owned: readonly string[],
  listed: readonly string[],
  allowed: readonly string[],
): readonly BriefScopeOutsidePath[] {
  const prefixes = allowed.map((prefix) => (prefix.endsWith('/') ? prefix.slice(0, -1) : prefix));
  const seen = new Set<string>();
  const outside: BriefScopeOutsidePath[] = [];
  const collect = (source: BriefScopeOutsidePath['source'], paths: readonly string[]): void => {
    for (const path of paths) {
      if (!seen.has(path) && !prefixes.some((prefix) => isUnder(path, prefix))) {
        outside.push(Object.freeze({ source, path }));
      }
      seen.add(path);
    }
  };
  collect('owned', owned);
  collect('listed', listed);
  return Object.freeze(outside);
}

/**
 * `input` is exactly `{ owned, listed, allowed }`: the owned paths, the files listed to change and the allowed
 * path prefixes, at most 64 each. A path is under a prefix when it equals it or starts with it followed by `/`;
 * one trailing `/` on a prefix is ignored; there is no case folding and no globbing. Anything else than that
 * shape is `invalid-input`, with no echo. `isProxy` is the detector (production: `types.isProxy`).
 */
export function checkBriefScope(input: unknown, isProxy: IsProxy): BriefScopeResult {
  const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null) {
    return INVALID;
  }
  const record = snapshot.value as Record<string, unknown>;
  const owned = readPaths(record.owned);
  const listed = readPaths(record.listed);
  const allowed = readPaths(record.allowed);
  // The snapshot holds at most 3 keys, so three lists that read mean there is no other key.
  if (owned === null || listed === null || allowed === null) {
    return INVALID;
  }
  if (allowed.length === 0) {
    return ALLOWED_EMPTY;
  }
  const outside = outsidePaths(owned, listed, allowed);
  return outside.length === 0 ? INSIDE : Object.freeze({ ok: false, reason: 'outside-allowed', outside });
}
