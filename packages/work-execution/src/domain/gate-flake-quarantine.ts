/**
 * A pure, versioned list of the test files known to fail in the gate for
 * reasons unrelated to a lane, and the classifier that answers whether one
 * failing file is on it.
 *
 * A quarantined failure is NEVER a pass: the classifier only marks a failing
 * file for the targeted-rerun path. It does not decide the gate result, and
 * an unknown or malformed input is `false` (not quarantined), never `true`.
 *
 * Pure string handling only: no Node builtins (ADR-0054), no filesystem.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

export const GATE_FLAKE_QUARANTINE_SCHEMA_VERSION = 1 as const;

export interface GateFlakeQuarantineEntry {
  readonly path: string;
  readonly finding: string | null;
}

export interface GateFlakeQuarantineManifest {
  readonly schemaVersion: typeof GATE_FLAKE_QUARANTINE_SCHEMA_VERSION;
  readonly entries: readonly GateFlakeQuarantineEntry[];
}

function entry(path: string, finding: string | null): GateFlakeQuarantineEntry {
  return Object.freeze({ path, finding });
}

export const GATE_FLAKE_QUARANTINE_MANIFEST: GateFlakeQuarantineManifest = Object.freeze({
  schemaVersion: GATE_FLAKE_QUARANTINE_SCHEMA_VERSION,
  entries: Object.freeze([
    entry('apps/api/test/setup-routes.test.ts', 'F230'),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/relaunch-plan-repository.test.ts', 'F231'),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/lane-diff-check-batched.test.ts', 'F235'),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/gate-receipt-reuse-adapter.test.ts', null),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/WorktreeProbeBatch.test.ts', null),
    entry('apps/cli/src/__tests__/conductor-driver-crash-resume.test.ts', null),
    entry('packages/work-execution/test/LaneDiffCommitRange.test.ts', null),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/DetachedGateJobs.list.test.ts', null),
    entry('apps/cli/src/__tests__/conductor-reap.test.ts', null),
  ]),
});

/** The quarantined repo-relative paths, in manifest order. */
export const GATE_FLAKE_QUARANTINE_FILES: readonly string[] = Object.freeze(
  GATE_FLAKE_QUARANTINE_MANIFEST.entries.map((e) => e.path),
);

// Module-private: a `Set` cannot be frozen against `add`, so it is never
// exported; the exported list above is the frozen view of the same paths.
const QUARANTINE_LOOKUP: ReadonlySet<string> = new Set(GATE_FLAKE_QUARANTINE_FILES);

const MAX_PATH_LENGTH = 4096;

/**
 * Snapshot bounds for the one untrusted read. The accepted shape is a single
 * string, so anything with real structure is refused before normalization.
 */
const FAILING_FILE_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 8,
  maxNodes: 32,
  maxStringLength: MAX_PATH_LENGTH,
});

// Fail closed when no detector is injected: an object cannot be proven not to
// be a Proxy, so it is treated as one and refused. Strings never reach it. The
// snapshot also runs the detector on its own limits argument, which is this
// module's frozen constant and so the one object that is trusted.
const REFUSE_ALL_OBJECTS: IsProxy = (value) => value !== FAILING_FILE_LIMITS;

/**
 * Normalizes a relative POSIX path in string form: strips leading `./`
 * segments and collapses duplicate `/`. Returns `null` for anything that is
 * not a plain relative file path (absolute, backslash, drive prefix, `..`
 * segment, trailing slash, or nothing left after normalization).
 */
function normalizeRelativePosixPath(path: string): string | null {
  if (path.trim().length === 0 || path.includes('\0') || path.includes('\\')) {
    return null;
  }
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.endsWith('/')) {
    return null;
  }
  const segments: string[] = [];
  let leading = true;
  for (const segment of path.split('/')) {
    if (segment === '..') {
      return null;
    }
    if (segment === '') {
      continue;
    }
    if (leading && segment === '.') {
      continue;
    }
    leading = false;
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join('/');
}

/**
 * Whether one failing test file is on the quarantine list. The only effect of
 * a `true` is marking the file for the targeted rerun; it is never a pass.
 *
 * `failingFile` is untrusted and read once through `snapshotPlainData`
 * (bounded by `FAILING_FILE_LIMITS`, so cost is O(min(len, 4096))); only a
 * string is accepted. Every other input (null, undefined, wrong primitive,
 * Proxy, accessor, sparse array, oversized or polluted structure) returns
 * `false` and nothing throws. Matching is exact on the normalized path: no
 * prefix, suffix, basename or case folding. `isProxy` is a trusted detector
 * (production: `types.isProxy`); omitted, every object is refused.
 */
export function isQuarantinedGateFailure(
  failingFile: unknown,
  isProxy: IsProxy = REFUSE_ALL_OBJECTS,
): boolean {
  try {
    const snap = snapshotPlainData(failingFile, isProxy, FAILING_FILE_LIMITS);
    if (!snap.ok || typeof snap.value !== 'string') {
      return false;
    }
    const normalized = normalizeRelativePosixPath(snap.value);
    return normalized !== null && QUARANTINE_LOOKUP.has(normalized);
  } catch {
    return false;
  }
}
