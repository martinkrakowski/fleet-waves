/**
 * WUO10: the pre-dispatch lint of a brief read as FACTS (venue, tier, acceptance titles, owned paths, dependencies).
 * Pure: no I/O, no clock, no randomness, never throws, never mutates its input. It reads no brief file and no brief
 * prose; the reader of brief files is a later unit. It is the pre-dispatch half of the optimizer's lint and is
 * separate from `lane/brief-lint.sh`, which stays the dispatch gate.
 *
 * The untrusted input is read exactly once, through `snapshotPlainData`; every later read is of that frozen
 * snapshot. Cost: `O(B * P + D)` after the snapshot, with `B <= 512` briefs, `P <= 256` paths per brief and
 * `D <= 64` dependencies per brief, all bounded up front by the snapshot limits below. Every refusal is the fixed
 * typed result `{ ok: false, reason: 'invalid-input' }`; no input string or key is ever echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

export const BRIEF_LINT_MAX_BRIEFS = 512;
export const BRIEF_LINT_MAX_PATHS = 256;
export const BRIEF_LINT_MAX_DEPS = 64;
export const BRIEF_LINT_MAX_TITLES = 64;
export const BRIEF_LINT_MAX_OWNED_FILES = 15;

export type BriefLintCode =
  | 'merged-dependency'
  | 'missing-acceptance-titles'
  | 'missing-companion-test'
  | 'missing-generated-companion'
  | 'missing-venue'
  | 'over-size'
  | 'unknown-dependency';

export type BriefLintSeverity = 'error' | 'info';

/** One defect of one brief, read as facts. `BriefFactsFinding` because `BriefLintFinding` already names the prose linter's finding. */
export interface BriefFactsFinding {
  readonly unitId: string;
  readonly code: BriefLintCode;
  readonly severity: BriefLintSeverity;
}

export type BriefFactsResult =
  | { readonly ok: true; readonly findings: readonly BriefFactsFinding[] }
  | { readonly ok: false; readonly reason: 'invalid-input' };

export const BRIEF_LINT_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 12,
  maxArrayLength: BRIEF_LINT_MAX_BRIEFS,
  maxNodes: 16_384,
  maxStringLength: 256,
});

const ENVELOPE_KEYS: readonly string[] = [
  'briefs',
  'knownUnitIds',
  'mergedUnitIds',
  'generatedCompanions',
  'limits',
];
const BRIEF_KEYS: readonly string[] = [
  'unitId',
  'venue',
  'tier',
  'acceptanceTitles',
  'ownedPaths',
  'dependsOn',
];
const COMPANION_KEYS: readonly string[] = ['source', 'companion'];
const LIMITS_KEYS: readonly string[] = ['maxOwnedFiles'];

const INVALID: BriefFactsResult = Object.freeze({ ok: false, reason: 'invalid-input' });

interface BriefFacts {
  readonly unitId: string;
  readonly venue: string;
  readonly acceptanceTitles: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly dependsOn: readonly string[];
}

interface CompanionPair {
  readonly source: string;
  readonly companion: string;
}

function asExactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const own = Object.keys(record);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) {
    return null;
  }
  return record;
}

function readStrings(value: unknown, cap: number, allowEmpty: boolean): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  if (items.length > cap) {
    return null;
  }
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' || (!allowEmpty && item.length === 0)) {
      return null;
    }
    out.push(item);
  }
  return out;
}

function readBrief(value: unknown): BriefFacts | null {
  const record = asExactRecord(value, BRIEF_KEYS);
  if (record === null) {
    return null;
  }
  const { unitId, venue, tier } = record;
  if (typeof unitId !== 'string' || unitId.length === 0 || typeof venue !== 'string') {
    return null;
  }
  if (tier !== 0 && tier !== 1 && tier !== 2) {
    return null;
  }
  const acceptanceTitles = readStrings(record.acceptanceTitles, BRIEF_LINT_MAX_TITLES, true);
  const ownedPaths = readStrings(record.ownedPaths, BRIEF_LINT_MAX_PATHS, false);
  const dependsOn = readStrings(record.dependsOn, BRIEF_LINT_MAX_DEPS, false);
  if (acceptanceTitles === null || ownedPaths === null || dependsOn === null) {
    return null;
  }
  return { unitId, venue, acceptanceTitles, ownedPaths, dependsOn };
}

function readBriefs(value: unknown): readonly BriefFacts[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  const seen = new Set<string>();
  const out: BriefFacts[] = [];
  for (const item of items) {
    const brief = readBrief(item);
    if (brief === null || seen.has(brief.unitId)) {
      return null;
    }
    seen.add(brief.unitId);
    out.push(brief);
  }
  return out;
}

function readCompanions(value: unknown): readonly CompanionPair[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  const out: CompanionPair[] = [];
  for (const item of items) {
    const record = asExactRecord(item, COMPANION_KEYS);
    if (record === null) {
      return null;
    }
    const { source, companion } = record;
    if (typeof source !== 'string' || source.length === 0 || typeof companion !== 'string' || companion.length === 0) {
      return null;
    }
    out.push({ source, companion });
  }
  return out;
}

function readMaxOwnedFiles(value: unknown): number | null {
  const record = asExactRecord(value, LIMITS_KEYS);
  if (record === null) {
    return null;
  }
  const max = record.maxOwnedFiles;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > BRIEF_LINT_MAX_OWNED_FILES) {
    return null;
  }
  return max;
}

function isBlank(text: string): boolean {
  return text.trim().length === 0;
}

/** Whether an owned `.ts` file under a `src` directory needs a test: not `index.ts`, not a test, not a declaration file. */
function needsCompanionTest(segments: readonly string[]): boolean {
  const name = segments[segments.length - 1] ?? '';
  const directories = segments.slice(0, -1);
  if (!name.endsWith('.ts') || name === 'index.ts' || name.endsWith('.test.ts') || name.endsWith('.d.ts')) {
    return false;
  }
  return directories.includes('src') && !directories.includes('__tests__');
}

function hasOwnedCompanionTest(path: string, owned: ReadonlySet<string>): boolean {
  const slash = path.lastIndexOf('/');
  const directory = slash === -1 ? '' : path.slice(0, slash + 1);
  const stem = path.slice(slash + 1, -'.ts'.length);
  return owned.has(`${directory}${stem}.test.ts`) || owned.has(`${directory}__tests__/${stem}.test.ts`);
}

function lacksCompanionTest(paths: readonly string[], owned: ReadonlySet<string>): boolean {
  return paths.some((path) => needsCompanionTest(path.split('/')) && !hasOwnedCompanionTest(path, owned));
}

function lintBrief(
  brief: BriefFacts,
  maxOwnedFiles: number,
  known: ReadonlySet<string>,
  merged: ReadonlySet<string>,
  companions: readonly CompanionPair[],
): readonly BriefFactsFinding[] {
  const owned = new Set(brief.ownedPaths);
  const codes = new Set<BriefLintCode>();
  if (isBlank(brief.venue)) {
    codes.add('missing-venue');
  }
  if (brief.acceptanceTitles.every(isBlank)) {
    codes.add('missing-acceptance-titles');
  }
  if (brief.ownedPaths.length > maxOwnedFiles) {
    codes.add('over-size');
  }
  if (lacksCompanionTest(brief.ownedPaths, owned)) {
    codes.add('missing-companion-test');
  }
  if (companions.some((pair) => owned.has(pair.source) && !owned.has(pair.companion))) {
    codes.add('missing-generated-companion');
  }
  for (const dependency of brief.dependsOn) {
    if (merged.has(dependency)) {
      codes.add('merged-dependency');
    } else if (!known.has(dependency)) {
      codes.add('unknown-dependency');
    }
  }
  return Array.from(codes, (code) => ({
    unitId: brief.unitId,
    code,
    severity: code === 'merged-dependency' ? ('info' as const) : ('error' as const),
  }));
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/**
 * The findings of `input`, sorted by `unitId` then code; a clean brief has none. A brief with a defect is a
 * finding, never a refusal. Refuses with `{ ok: false, reason: 'invalid-input' }`: a non-record envelope, a
 * hostile or oversized value (Proxy, accessor, hole, symbol or hidden key, prototype-polluting or other
 * undeclared key, a lying or enormous array length, over-bound size), a wrong primitive type, a `tier` outside
 * 0..2, a duplicate `unitId`, a `generatedCompanions` entry without `source` and `companion`, and a
 * `maxOwnedFiles` that is not an integer in 1..15.
 *
 * `isProxy` is the detector (production: `types.isProxy` from `node:util`, injected because the domain may not
 * import it). A Proxy is invalid input, and the zero-trap guarantee holds only with an accurate detector:
 * omitted, nothing could vouch that the input is not a Proxy, so the one-argument call refuses instead of
 * walking it; a value that is present but not a function, or a detector that throws, is also a refusal.
 */
export function lintBriefFacts(input: unknown, isProxy?: IsProxy): BriefFactsResult {
  if (isProxy === undefined || typeof isProxy !== 'function') {
    return INVALID;
  }
  const snapshot = snapshotPlainData(input, isProxy, BRIEF_LINT_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return INVALID;
  }
  const envelope = asExactRecord(snapshot.value, ENVELOPE_KEYS);
  if (envelope === null) {
    return INVALID;
  }
  const briefs = readBriefs(envelope.briefs);
  const knownIds = readStrings(envelope.knownUnitIds, BRIEF_LINT_MAX_BRIEFS, false);
  const mergedIds = readStrings(envelope.mergedUnitIds, BRIEF_LINT_MAX_BRIEFS, false);
  const companions = readCompanions(envelope.generatedCompanions);
  const maxOwnedFiles = readMaxOwnedFiles(envelope.limits);
  if (briefs === null || knownIds === null || mergedIds === null || companions === null || maxOwnedFiles === null) {
    return INVALID;
  }
  const known = new Set(knownIds);
  const merged = new Set(mergedIds);
  const findings = briefs.flatMap((brief) => lintBrief(brief, maxOwnedFiles, known, merged, companions));
  findings.sort((left, right) => compareText(left.unitId, right.unitId) || compareText(left.code, right.code));
  return Object.freeze({ ok: true, findings: Object.freeze(findings.map((finding) => Object.freeze(finding))) });
}
