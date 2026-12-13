/**
 * Which fresh review a stale landing adoption needs (F223B9). Pure: no I/O,
 * no clock. The answer is recorded privately on the adoption and never appears
 * in a comment, a label or an attention summary.
 */

import { LAND_ADOPTION_MAX_PATHS, type LandReReviewKind } from './land-adoption.js';
import { readBoundedDenseArray } from './plain-record-reads.js';

function pathSet(value: unknown): ReadonlySet<string> | null {
  const read = readBoundedDenseArray(value, LAND_ADOPTION_MAX_PATHS);
  if (read === null) {
    return null;
  }
  const out = new Set<string>();
  for (const entry of read.array) {
    if (typeof entry !== 'string' || entry.length === 0) {
      return null;
    }
    out.add(entry);
  }
  return out;
}

/**
 * `luna-recheck` only when both path lists are readable, non-empty and name
 * exactly the same set of paths; every other case (a different set, an empty or
 * unreadable list, a hostile shape) is the stronger `fable-pass`. Never throws.
 */
export function reReviewKindOf(reviewedPaths: unknown, prChangedPaths: unknown): LandReReviewKind {
  try {
    const reviewed = pathSet(reviewedPaths);
    const current = pathSet(prChangedPaths);
    if (reviewed === null || current === null || reviewed.size === 0 || current.size === 0 || reviewed.size !== current.size) {
      return 'fable-pass';
    }
    for (const entry of reviewed) {
      if (!current.has(entry)) {
        return 'fable-pass';
      }
    }
    return 'luna-recheck';
  } catch {
    return 'fable-pass';
  }
}
