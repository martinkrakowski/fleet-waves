/**
 * Pure domain half of the landing shadow comparator: compares the landing
 * port's would-carry / would-park verdicts with the legacy shell train's
 * recorded carry decisions (as paired by `extractShadowShellFacts` from
 * `parseShellTrainEvents`). Ids and closed codes only; no text crosses out.
 * Never throws; every refusal is typed. Cost: O(n) in the capped input.
 *
 * Obligations on the caller (the CLI half): emit ONE landing row per link of
 * a carried chain, because the shell emits one decision per update step; and
 * never map a tier<2 `premerge-reposted` event to a carry.
 */
import { isMergeHex40 } from './merge-queue-records.js';
import { isCalendarDateTime, readBoundedDenseArray, readExactPlainRecord } from './plain-record-reads.js';

export const LAND_SHADOW_BAR_PULL_REQUESTS = 20;
export const LAND_SHADOW_BAR_DAYS = 7;
export const LAND_SHADOW_MAX_ITEMS = 10_000;
export const LAND_SHADOW_UNSAFE_KEYS_MAX = 50;

export const LAND_SHADOW_VERDICTS = ['carry', 'park'] as const;
export type LandShadowVerdict = (typeof LAND_SHADOW_VERDICTS)[number];

export const LAND_SHADOW_REASONS = [
  'none', 'chain-too-long', 'head-not-carryable', 'review-stale', 'evidence-missing', 'other',
] as const;
export type LandShadowReason = (typeof LAND_SHADOW_REASONS)[number];

export const LAND_SHADOW_CLASSES = [
  'agree-carry', 'agree-park', 'safe-disagree', 'unsafe-disagree', 'unpaired-landing-carry',
  'unpaired-landing-park', 'unpaired-shell', 'old-head-mismatch', 'ambiguous-key', 'invalid-item',
] as const;
export type LandShadowClass = (typeof LAND_SHADOW_CLASSES)[number];

export interface LandingCarryVerdict {
  readonly pullRequest: unknown;
  readonly oldHeadOid: unknown;
  readonly newHeadOid: unknown;
  readonly verdict: unknown;
  readonly reason: unknown;
}

export interface LandShadowShellDecision {
  readonly pullRequest: unknown;
  readonly oldHeadOid: unknown;
  readonly newHeadOid: unknown;
  readonly atIso: unknown;
  readonly shellCarry: unknown;
}

export interface LandShadowParseHealth {
  readonly unknownLines: unknown;
  readonly secretShapedLines: unknown;
  readonly anomalyCount: unknown;
}

export interface LandShadowInput {
  readonly landing: unknown;
  readonly shell: unknown;
  readonly parseHealth: unknown;
}

export type LandShadowReport =
  | { readonly ok: false; readonly reason: 'invalid-input' }
  | {
      readonly ok: true;
      readonly pairs: number;
      readonly counts: Readonly<Record<LandShadowClass, number>>;
      readonly reasonCounts: Readonly<Record<LandShadowReason, number>>;
      readonly unsafe: number;
      readonly unsafeKeys: readonly string[];
      readonly truncated: boolean;
      readonly unparsed: { readonly unknownLines: number; readonly secretShapedLines: number; readonly anomalies: number };
      readonly barEvidence: {
        readonly distinctPullRequests: number;
        readonly spanDays: number | null;
        readonly meetsBar: boolean;
      };
    };

interface Landing { readonly pr: number; readonly oldHead: string; readonly newHead: string; readonly verdict: LandShadowVerdict; readonly reason: LandShadowReason }
interface Shell { readonly pr: number; readonly oldHead: string; readonly newHead: string; readonly atMs: number; readonly carried: boolean }

const PR_MAX = 1_000_000_000;
const DAY_MS = 86_400_000;
const AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const LANDING_KEYS = ['pullRequest', 'oldHeadOid', 'newHeadOid', 'verdict', 'reason'];
const SHELL_KEYS = ['pullRequest', 'oldHeadOid', 'newHeadOid', 'atIso', 'shellCarry'];
const HEALTH_KEYS = ['unknownLines', 'secretShapedLines', 'anomalyCount'];

/** Items of a genuine dense array, read by the shared reader with no property access before it. */
function readList(value: unknown): readonly unknown[] | null {
  const read = readBoundedDenseArray(value, LAND_SHADOW_MAX_ITEMS);
  return read === null ? null : read.array;
}

function isPr(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= PR_MAX;
}

function readLanding(raw: unknown): Landing | null {
  const r = readExactPlainRecord(raw, LANDING_KEYS);
  if (r === null || !isPr(r.pullRequest) || !isMergeHex40(r.oldHeadOid) || !isMergeHex40(r.newHeadOid)) {
    return null;
  }
  if (r.verdict !== 'carry' && r.verdict !== 'park') {
    return null;
  }
  const reason = r.reason === null ? 'none' : r.reason;
  if (typeof reason !== 'string' || !(LAND_SHADOW_REASONS as readonly string[]).includes(reason)) {
    return null;
  }
  return { pr: r.pullRequest, oldHead: r.oldHeadOid, newHead: r.newHeadOid, verdict: r.verdict, reason: reason as LandShadowReason };
}

function readShell(raw: unknown): Shell | null {
  const r = readExactPlainRecord(raw, SHELL_KEYS);
  if (r === null || !isPr(r.pullRequest) || !isMergeHex40(r.oldHeadOid) || !isMergeHex40(r.newHeadOid)) {
    return null;
  }
  if (r.shellCarry !== 'carried' && r.shellCarry !== 'not-carried') {
    return null;
  }
  if (typeof r.atIso !== 'string' || !AT_PATTERN.test(r.atIso) || !isCalendarDateTime(r.atIso)) {
    return null;
  }
  return { pr: r.pullRequest, oldHead: r.oldHeadOid, newHead: r.newHeadOid, atMs: Date.parse(r.atIso), carried: r.shellCarry === 'carried' };
}

function readHealth(raw: unknown): { unknownLines: number; secretShapedLines: number; anomalies: number } | null {
  const r = readExactPlainRecord(raw, HEALTH_KEYS);
  if (r === null) {
    return null;
  }
  const values = HEALTH_KEYS.map((key) => r[key]);
  if (!values.every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
    return null;
  }
  return { unknownLines: values[0] as number, secretShapedLines: values[1] as number, anomalies: values[2] as number };
}

const keyOf = (pr: number, oldHead: string, newHead: string): string => `${pr}:${oldHead}:${newHead}`;

function emptyCounts(): Record<LandShadowClass, number> {
  return Object.fromEntries(LAND_SHADOW_CLASSES.map((c) => [c, 0])) as Record<LandShadowClass, number>;
}

/**
 * Group valid rows by key, counting invalid ones. Rows that `combine` merges collapse into one
 * (deterministically, so row order never changes the result); the rest stay as a conflicting group.
 */
function group<T extends { pr: number; oldHead: string; newHead: string }>(
  list: readonly unknown[],
  read: (raw: unknown) => T | null,
  combine: (a: T, b: T) => T | null,
): { groups: Map<string, T[]>; invalid: number } {
  const groups = new Map<string, T[]>();
  let invalid = 0;
  for (const raw of list) {
    const row = read(raw);
    if (row === null) {
      invalid += 1;
    } else {
      addRow(groups, row, combine);
    }
  }
  return { groups, invalid };
}

function addRow<T extends { pr: number; oldHead: string; newHead: string }>(
  groups: Map<string, T[]>,
  row: T,
  combine: (a: T, b: T) => T | null,
): void {
  const key = keyOf(row.pr, row.oldHead, row.newHead);
  const existing = groups.get(key);
  if (existing === undefined) {
    groups.set(key, [row]);
    return;
  }
  for (let i = 0; i < existing.length; i += 1) {
    const merged = combine(existing[i] as T, row);
    if (merged !== null) {
      existing[i] = merged;
      return;
    }
  }
  existing.push(row);
}

/** Identical landing rows collapse. */
const combineLanding = (a: Landing, b: Landing): Landing | null => (a.verdict === b.verdict && a.reason === b.reason ? a : null);
/** Same-verdict shell rows collapse to the EARLIEST timestamp, whatever the row order. */
const combineShell = (a: Shell, b: Shell): Shell | null => (a.carried === b.carried ? (b.atMs < a.atMs ? b : a) : null);

export function compareLandShadow(input: unknown): LandShadowReport {
  try {
    const root = readExactPlainRecord(input, ['landing', 'shell', 'parseHealth']);
    if (root === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    const health = readHealth(root.parseHealth);
    const landingList = readList(root.landing);
    const shellList = readList(root.shell);
    if (health === null || landingList === null || shellList === null) {
      return { ok: false, reason: 'invalid-input' };
    }
    return classify(landingList, shellList, health);
  } catch {
    return { ok: false, reason: 'invalid-input' };
  }
}

interface Tally {
  readonly counts: Record<LandShadowClass, number>;
  readonly reasonCounts: Record<LandShadowReason, number>;
  readonly unsafeKeys: string[];
  readonly consumedShell: Set<string>;
  readonly barPrs: Set<number>;
  minAt: number;
  maxAt: number;
  pairs: number;
  barPairs: number;
}

function markUnsafe(t: Tally, key: string, cls: 'unsafe-disagree' | 'unpaired-landing-carry' | null): void {
  if (cls !== null) {
    t.counts[cls] += 1;
  }
  t.unsafeKeys.push(key);
}

/** Shell group keys by "pr:newHead", so a landing row with another old head can be found. */
function indexShellByNewHead(shell: Map<string, Shell[]>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [key, rows] of shell) {
    const first = rows[0] as Shell;
    const id = `${first.pr}:${first.newHead}`;
    index.set(id, [...(index.get(id) ?? []), key]);
  }
  return index;
}

/** A landing key with no shell row under the same key. */
function classifyUnpaired(
  t: Tally,
  key: string,
  rows: readonly Landing[],
  shell: Map<string, Shell[]>,
  byNewHead: Map<string, string[]>,
): void {
  const first = rows[0] as Landing;
  const hasCarry = rows.some((r) => r.verdict === 'carry');
  if (!hasCarry) {
    t.counts['unpaired-landing-park'] += 1;
    return;
  }
  const sameNew = (byNewHead.get(`${first.pr}:${first.newHead}`) ?? []).filter((k) => k !== key);
  if (sameNew.length === 0) {
    markUnsafe(t, key, 'unpaired-landing-carry');
    return;
  }
  t.counts['old-head-mismatch'] += 1;
  for (const k of sameNew) {
    t.consumedShell.add(k);
  }
  // A carry where the shell refused is unsafe whatever the old head.
  if (sameNew.some((k) => (shell.get(k) ?? []).some((r) => !r.carried))) {
    markUnsafe(t, key, null);
  }
}

/** A landing key with shell rows under the same key. */
function classifyPaired(t: Tally, key: string, rows: readonly Landing[], shellRows: readonly Shell[]): void {
  t.consumedShell.add(key);
  const hasCarry = rows.some((r) => r.verdict === 'carry');
  if (rows.length > 1 || shellRows.length > 1) {
    if (hasCarry && shellRows.some((r) => !r.carried)) {
      t.pairs += 1;
      markUnsafe(t, key, 'unsafe-disagree');
    } else {
      t.counts['ambiguous-key'] += 1;
    }
    return;
  }
  const l = rows[0] as Landing;
  const s = shellRows[0] as Shell;
  t.pairs += 1;
  if (l.verdict === 'carry' && !s.carried) {
    markUnsafe(t, key, 'unsafe-disagree');
    return;
  }
  const cls: LandShadowClass = l.verdict === 'carry' ? 'agree-carry' : s.carried ? 'safe-disagree' : 'agree-park';
  t.counts[cls] += 1;
  t.barPairs += 1;
  t.reasonCounts[l.reason] += 1;
  t.barPrs.add(l.pr);
  t.minAt = Math.min(t.minAt, s.atMs);
  t.maxAt = Math.max(t.maxAt, s.atMs);
}

function isClean(t: Tally, health: { unknownLines: number; secretShapedLines: number; anomalies: number }): boolean {
  return (
    t.unsafeKeys.length === 0 && t.counts['old-head-mismatch'] === 0 && t.counts['ambiguous-key'] === 0 &&
    t.counts['invalid-item'] === 0 && health.unknownLines === 0 && health.secretShapedLines === 0 && health.anomalies === 0
  );
}

/** Shell keys with no landing row: conflicting duplicates are ambiguous (bar-blocking), the rest unpaired. */
function countShellOnly(t: Tally, shell: Map<string, Shell[]>, landing: Map<string, Landing[]>): void {
  for (const [key, rows] of shell) {
    if (landing.has(key)) {
      continue;
    }
    if (rows.length > 1) {
      t.counts['ambiguous-key'] += 1;
    } else if (!t.consumedShell.has(key)) {
      t.counts['unpaired-shell'] += 1;
    }
  }
}

function classify(
  landingList: readonly unknown[],
  shellList: readonly unknown[],
  health: { unknownLines: number; secretShapedLines: number; anomalies: number },
): LandShadowReport {
  const landing = group(landingList, readLanding, combineLanding);
  const shell = group(shellList, readShell, combineShell);
  const t: Tally = {
    counts: emptyCounts(),
    reasonCounts: Object.fromEntries(LAND_SHADOW_REASONS.map((r) => [r, 0])) as Record<LandShadowReason, number>,
    unsafeKeys: [],
    consumedShell: new Set<string>(),
    barPrs: new Set<number>(),
    minAt: Number.POSITIVE_INFINITY,
    maxAt: Number.NEGATIVE_INFINITY,
    pairs: 0,
    barPairs: 0,
  };
  t.counts['invalid-item'] = landing.invalid + shell.invalid;
  const byNewHead = indexShellByNewHead(shell.groups);
  for (const [key, rows] of landing.groups) {
    const shellRows = shell.groups.get(key);
    if (shellRows === undefined) {
      classifyUnpaired(t, key, rows, shell.groups, byNewHead);
    } else {
      classifyPaired(t, key, rows, shellRows);
    }
  }
  countShellOnly(t, shell.groups, landing.groups);
  const spanDays = t.barPairs === 0 ? null : (t.maxAt - t.minAt) / DAY_MS;
  const enough = t.barPrs.size >= LAND_SHADOW_BAR_PULL_REQUESTS || (spanDays !== null && spanDays >= LAND_SHADOW_BAR_DAYS);
  t.unsafeKeys.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return {
    ok: true,
    pairs: t.pairs,
    counts: t.counts,
    reasonCounts: t.reasonCounts,
    unsafe: t.unsafeKeys.length,
    unsafeKeys: t.unsafeKeys.slice(0, LAND_SHADOW_UNSAFE_KEYS_MAX),
    truncated: t.unsafeKeys.length > LAND_SHADOW_UNSAFE_KEYS_MAX,
    unparsed: { unknownLines: health.unknownLines, secretShapedLines: health.secretShapedLines, anomalies: health.anomalies },
    barEvidence: { distinctPullRequests: t.barPrs.size, spanDays, meetsBar: t.barPairs > 0 && isClean(t, health) && enough },
  };
}
