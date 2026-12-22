/**
 * A pure, versioned list of the test files known to fail in the gate for
 * reasons unrelated to a lane, and the classifiers that answer whether one
 * failing file is on it and whether its entry is still in force.
 *
 * Every entry carries an explicit expiry (`expiresOn`): a quarantine is a
 * deferral, not a permanent excuse. While an entry is in force the classifier
 * marks a failing file for the targeted-rerun path; once the entry has
 * expired the failure is loud instead — the gate consumer names the file and
 * the day its quarantine lapsed, so a flake that is still failing after the
 * horizon can never be silently rerun forever.
 *
 * A quarantined failure is NEVER a pass: the classifiers only mark a failing
 * file; they do not decide the gate result, and an unknown or malformed input
 * is `null` / `false` (not quarantined), never `true`.
 *
 * Pure string handling only: no Node builtins (ADR-0054), no filesystem, and
 * the current date crosses as a plain `YYYY-MM-DD` string the caller reads
 * from its own clock.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

export const GATE_FLAKE_QUARANTINE_SCHEMA_VERSION = 1 as const;

/**
 * An ISO calendar date (`YYYY-MM-DD`, UTC) with fixed width, so two dates
 * compare correctly as plain strings. The last day an entry is in force is
 * the date itself (inclusive).
 */
const ISO_CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The quarantine horizon for this revision of the list, renewed on 2026-12-21
 * after every one of the eighteen entries was checked through `origin/main` at
 * `178e8250f` (2026-12-21). The evidence for each decision is written down
 * here, so that the next reader can check it instead of taking it on trust.
 *
 * Seven entries were dropped, because the change that makes each of them
 * stable has landed on main. The entry, the main commit that carries its fix,
 * and the date that fix landed:
 *
 * - `apps/cli/src/__tests__/conductor-driver-crash-resume.test.ts` — the
 *   three tests no longer depend on the speed of the host (`110152e07`,
 *   2026-12-19).
 * - `apps/cli/src/__tests__/conductor-reap.test.ts` — the flaky tests are
 *   stabilised (`6d56c14e0`, 2026-12-18).
 * - `apps/cli/src/__tests__/e2e/shadow-kill-recovery.e2e.test.ts` — the
 *   clock base is taken again for every test (`f2f294558`, 2026-12-10).
 * - `packages/work-execution/src/infrastructure/adapters/TelemetryDispositionAdapter.test.ts`
 *   — the interleaved-writes test no longer depends on the order of the
 *   writes (`fd7328e59`, 2026-12-11).
 * - `packages/work-execution/src/infrastructure/adapters/__tests__/gate-receipt-reuse-adapter.test.ts`
 *   — the store drops its oldest receipts when it is full (`5c807aaab`,
 *   2026-12-11).
 * - `packages/work-execution/src/infrastructure/adapters/__tests__/lane-diff-check-batched.test.ts`
 *   — the after-all timeouts are raised (`e185f1ee5`, 2026-12-18).
 * - `packages/work-execution/src/infrastructure/adapters/journal-segments/__tests__/segmented-journal.test.ts`
 *   — the concurrent listing test runs with a single writer (`1d9b883e2`,
 *   2026-12-10).
 *
 * The eleven retained entries were checked separately. Each entry names the
 * commit that admitted it and the later path history found through the
 * reviewed main tip. "No later path change" means exactly that; it is not an
 * inference from a test passing once.
 *
 * - `apps/api/test/setup-routes.test.ts` — admitted by `c04f9cc6d`
 *   (2026-12-09); its last direct test change is `033aa6042`
 *   (2026-11-29), and no later main commit changes the test. The later
 *   setup-guard hardening `accdbb04f` (2026-12-10) changes request and
 *   setup-path handling, not this test's flake; renewed.
 * - `packages/work-execution/src/infrastructure/adapters/__tests__/relaunch-plan-repository.test.ts`
 *   — admitted by `c04f9cc6d` (2026-12-09); its last direct test change
 *   is `05ba58ac7` (2026-11-16), and no later main commit changes the test,
 *   its adapter, or its port; renewed.
 * - `packages/work-execution/src/infrastructure/adapters/__tests__/WorktreeProbeBatch.test.ts`
 *   — admitted by `c04f9cc6d` (2026-12-09); its last direct test change
 *   is `86ad60129` (2026-12-02), and no later main commit changes the test
 *   or its helper. The later gate-wide timeout change `05c4606d1`
 *   (2026-12-10) is not a path-specific change; renewed.
 * - `packages/work-execution/test/LaneDiffCommitRange.test.ts` — admitted by
 *   `c04f9cc6d` (2026-12-09); its last direct test change is `bd6d799cf`
 *   (2026-11-24), and no later main commit changes the test. The later
 *   helper export `957cbb3d9` (2026-12-12) changes no range-scan behaviour;
 *   renewed.
 * - `packages/work-execution/src/infrastructure/adapters/__tests__/DetachedGateJobs.list.test.ts`
 *   — admitted by `c04f9cc6d` (2026-12-09); its last direct test change
 *   is `de280dcdf` (2026-12-03), and no later main commit changes the test.
 *   The later detached-job cleanup fix `4b97bfd7d` (2026-12-10) applies to
 *   `GatePredicateAdapter.detached.test.ts`, not this listing suite; renewed.
 * - `packages/work-execution/src/infrastructure/adapters/ExecutionJournalAdapter.segmented.test.ts`
 *   — admitted by `0746a62cb` (2026-12-09); its only later direct change,
 *   `e2ac94733` (2026-12-10), adds versioned-record parser and action
 *   validation rather than stabilising the flaky behaviour. The sequential
 *   writer fix `1d9b883e2` (2026-12-10) applies to the separate
 *   `journal-segments/__tests__/segmented-journal.test.ts`; renewed.
 * - `packages/work-execution/src/infrastructure/adapters/ReleaseStoreAdapter.test.ts`
 *   — admitted by `0746a62cb` (2026-12-09), and no later main commit changes
 *   the test. The later release-claim hardening `6dbf83d2a` (2026-12-10)
 *   adds separate claim-intent coverage and is not recorded as this suite's
 *   flake fix; renewed.
 * - `packages/work-execution/src/infrastructure/adapters/ConductorPassTraceAdapter.test.ts`
 *   — admitted by `0746a62cb` (2026-12-09), and no later main commit changes
 *   the test or its adapter; renewed.
 * - `packages/work-execution/src/infrastructure/adapters/journal-segments/__tests__/migrate-journal.test.ts`
 *   — admitted by `e31ebbf32` (2026-12-10), and no later main commit changes
 *   the test. The later journal-segment changes `d3bc55d32` and `825f89646`
 *   (2026-12-19) replace a sort comparator and resolve static-analysis
 *   findings, not this test's flake; renewed.
 * - `apps/cli/src/daemon.test.ts` — admitted by `e31ebbf32` (2026-12-10),
 *   and no later main commit changes the test. The later daemon-tick bound
 *   `a902ee301` (2026-12-10) changes the work-execution tick use case, while
 *   `44d7aa693` (2026-12-19) only refactors the CLI argument parser; neither
 *   is a recorded fix for this test's flake; renewed.
 * - `packages/work-execution/src/infrastructure/adapters/__tests__/GateFailingFile.test.ts`
 *   — admitted by `e31ebbf32` (2026-12-10); its last direct test and helper
 *   change is `e7a54fb06` (2026-12-09), before admission, and no later main
 *   commit changes the test or helper; renewed.
 *
 * Renewing an entry is an explicit edit of this manifest — it never happens
 * by silence, and a still-failing flake past the horizon fails loudly.
 */
const QUARANTINE_HORIZON = '2027-03-07';

export interface GateFlakeQuarantineEntry {
  readonly path: string;
  readonly finding: string | null;
  /** The inclusive last UTC calendar date (`YYYY-MM-DD`) the entry is in force. */
  readonly expiresOn: string;
}

export interface GateFlakeQuarantineManifest {
  readonly schemaVersion: typeof GATE_FLAKE_QUARANTINE_SCHEMA_VERSION;
  readonly entries: readonly GateFlakeQuarantineEntry[];
}

function entry(path: string, finding: string | null, expiresOn: string): GateFlakeQuarantineEntry {
  return Object.freeze({ path, finding, expiresOn });
}

export const GATE_FLAKE_QUARANTINE_MANIFEST: GateFlakeQuarantineManifest = Object.freeze({
  schemaVersion: GATE_FLAKE_QUARANTINE_SCHEMA_VERSION,
  entries: Object.freeze([
    entry('apps/api/test/setup-routes.test.ts', 'F230', QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/relaunch-plan-repository.test.ts', 'F231', QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/WorktreeProbeBatch.test.ts', null, QUARANTINE_HORIZON),
    entry('packages/work-execution/test/LaneDiffCommitRange.test.ts', null, QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/DetachedGateJobs.list.test.ts', null, QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/ExecutionJournalAdapter.segmented.test.ts', null, QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/ReleaseStoreAdapter.test.ts', null, QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/ConductorPassTraceAdapter.test.ts', null, QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/journal-segments/__tests__/migrate-journal.test.ts', null, QUARANTINE_HORIZON),
    entry('apps/cli/src/daemon.test.ts', null, QUARANTINE_HORIZON),
    entry('packages/work-execution/src/infrastructure/adapters/__tests__/GateFailingFile.test.ts', null, QUARANTINE_HORIZON),
  ]),
});

/** The quarantined repo-relative paths, in manifest order. */
export const GATE_FLAKE_QUARANTINE_FILES: readonly string[] = Object.freeze(
  GATE_FLAKE_QUARANTINE_MANIFEST.entries.map((e) => e.path),
);

// The quarantine only fails loudly while its own manifest is well formed: a
// path that is not already normalized could never be matched, and an expiry
// that is not a fixed-width ISO calendar date could never lapse. A malformed
// constant is a programmer error, so it is refused at import, never at read
// time (function declarations hoist; the constants above are initialized).
for (const quarantineEntry of GATE_FLAKE_QUARANTINE_MANIFEST.entries) {
  if (normalizeRelativePosixPath(quarantineEntry.path) !== quarantineEntry.path || !ISO_CALENDAR_DATE.test(quarantineEntry.expiresOn)) {
    throw new TypeError(`malformed gate flake quarantine entry: ${JSON.stringify(quarantineEntry.path)}`);
  }
}

// Module-private: membership goes through this expiry map, so the exported
// frozen list above is the manifest's only published view of the same paths.
/** The expiry of each quarantined path, read only through this private map. */
const QUARANTINE_EXPIRY: ReadonlyMap<string, string> = new Map(
  GATE_FLAKE_QUARANTINE_MANIFEST.entries.map((e) => [e.path, e.expiresOn]),
);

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

/** Bounds for the untrusted current-date read: a single short string at most. */
const TODAY_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 8,
  maxNodes: 32,
  maxStringLength: 32,
});

// Fail closed when no detector is injected: an object cannot be proven not to
// be a Proxy, so it is treated as one and refused. Strings never reach it. The
// snapshot also runs the detector on its own limits argument, which is this
// module's frozen constant and so the one object that is trusted.
const REFUSE_ALL_OBJECTS: IsProxy = (value) => value !== FAILING_FILE_LIMITS && value !== TODAY_LIMITS;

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

/** The quarantined entry one failing file names, or null when none does. */
function quarantineHit(
  failingFile: unknown,
  isProxy: IsProxy,
): { readonly path: string; readonly expiresOn: string } | null {
  try {
    const snap = snapshotPlainData(failingFile, isProxy, FAILING_FILE_LIMITS);
    if (!snap.ok || typeof snap.value !== 'string') {
      return null;
    }
    const normalized = normalizeRelativePosixPath(snap.value);
    if (normalized === null) {
      return null;
    }
    const expiresOn = QUARANTINE_EXPIRY.get(normalized);
    return expiresOn === undefined ? null : { path: normalized, expiresOn };
  } catch {
    return null;
  }
}

/** The current date as a fixed-width ISO calendar string, or null when refused. */
function readIsoCalendarDate(todayIso: unknown, isProxy: IsProxy): string | null {
  try {
    const snap = snapshotPlainData(todayIso, isProxy, TODAY_LIMITS);
    if (!snap.ok || typeof snap.value !== 'string' || !ISO_CALENDAR_DATE.test(snap.value)) {
      return null;
    }
    const y = Number(snap.value.slice(0, 4));
    const m = Number(snap.value.slice(5, 7));
    const d = Number(snap.value.slice(8, 10));
    const t = new Date(Date.UTC(y, m - 1, d));
    if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) {
      return null;
    }
    return snap.value;
  } catch {
    return null;
  }
}

/**
 * Whether one failing test file is on the quarantine list at all, independent
 * of expiry. The only effect of a `true` is that
 * `classifyQuarantinedGateFailure` — the classifier the gate consumes —
 * refines it with the entry's expiry rule. It is never a pass.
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
  return quarantineHit(failingFile, isProxy) !== null;
}

/** What the gate does with one quarantined failing file: rerun it while the entry is in force, or fail loudly once it lapsed. */
export type GateFlakeQuarantineClassification =
  | { readonly outcome: 'active'; readonly path: string; readonly expiresOn: string }
  | { readonly outcome: 'expired'; readonly path: string; readonly expiresOn: string };

/**
 * The gate's quarantine rule for one failing test file: `active` while the
 * entry is in force (the inclusive `expiresOn` day itself counts as in
 * force), `expired` afterwards. A quarantined failure is never a pass in
 * either outcome, and `null` means the file is not on the list.
 *
 * `failingFile` and `todayIso` are untrusted and each read once through
 * `snapshotPlainData`; both accept only a single string and refuse everything
 * else (wrong primitive, Proxy, accessor, sparse array, oversized or polluted
 * structure) without invoking getters or traps. Dates compare as fixed-width
 * ISO calendar strings, so the comparison is exact and pure. Fail-safe: an
 * unreadable or malformed `todayIso` reads as `expired`, never as an
 * indefinitely renewed quarantine — the loud outcome, not the silent one.
 */
export function classifyQuarantinedGateFailure(
  failingFile: unknown,
  todayIso: unknown,
  isProxy: IsProxy = REFUSE_ALL_OBJECTS,
): GateFlakeQuarantineClassification | null {
  const hit = quarantineHit(failingFile, isProxy);
  if (hit === null) {
    return null;
  }
  const today = readIsoCalendarDate(todayIso, isProxy);
  if (today === null || today > hit.expiresOn) {
    return { outcome: 'expired', path: hit.path, expiresOn: hit.expiresOn };
  }
  return { outcome: 'active', path: hit.path, expiresOn: hit.expiresOn };
}
