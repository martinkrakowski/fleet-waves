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
import { isCalendarDateTime } from './plain-record-reads.js';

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
  | { readonly ok: false; readonly reason: 'invalid-input' | 'too-many-items' }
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

class TooMany extends Error {}

/** A plain object whose own keys are exactly `keys`, all data properties; the values by key, else null. */
function readExact(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      return null;
    }
    out[key] = descriptor.value;
  }
  return out;
}

/** Elements (undefined for a hole or accessor) of a genuine array, capped from the length descriptor first. */
function readList(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    return null;
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length: unknown = descriptor === undefined ? undefined : descriptor.value;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    return null;
  }
  if (length > LAND_SHADOW_MAX_ITEMS) {
    throw new TooMany();
  }
  const out: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const element = Object.getOwnPropertyDescriptor(value, String(index));
    out.push(element !== undefined && 'value' in element ? element.value : undefined);
  }
  return out;
}

function isPr(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= PR_MAX;
}

function readLanding(raw: unknown): Landing | null {
  const r = readExact(raw, LANDING_KEYS);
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
  const r = readExact(raw, SHELL_KEYS);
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
  const r = readExact(raw, HEALTH_KEYS);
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

/** Group valid rows by key, counting invalid ones. Identical rows collapse; differing rows stay as a group. */
function group<T extends { pr: number; oldHead: string; newHead: string }>(
  list: readonly unknown[],
  read: (raw: unknown) => T | null,
  sameRow: (a: T, b: T) => boolean,
): { groups: Map<string, T[]>; invalid: number } {
  const groups = new Map<string, T[]>();
  let invalid = 0;
  for (const raw of list) {
    const row = read(raw);
    if (row === null) {
      invalid += 1;
      continue;
    }
    const key = keyOf(row.pr, row.oldHead, row.newHead);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, [row]);
    } else if (!existing.some((e) => sameRow(e, row))) {
      existing.push(row);
    }
  }
  return { groups, invalid };
}

export function compareLandShadow(input: unknown): LandShadowReport {
  try {
    const root = readExact(input, ['landing', 'shell', 'parseHealth']);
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
  } catch (error) {
    return { ok: false, reason: error instanceof TooMany ? 'too-many-items' : 'invalid-input' };
  }
}

function classify(
  landingList: readonly unknown[],
  shellList: readonly unknown[],
  health: { unknownLines: number; secretShapedLines: number; anomalies: number },
): LandShadowReport {
  const landing = group(landingList, readLanding, (a, b) => a.verdict === b.verdict && a.reason === b.reason);
  const shell = group(shellList, readShell, (a, b) => a.carried === b.carried);
  const counts = emptyCounts();
  const reasonCounts = Object.fromEntries(LAND_SHADOW_REASONS.map((r) => [r, 0])) as Record<LandShadowReason, number>;
  counts['invalid-item'] = landing.invalid + shell.invalid;
  const unsafeKeys: string[] = [];
  const consumedShell = new Set<string>();
  const barPrs = new Set<number>();
  let minAt = Number.POSITIVE_INFINITY;
  let maxAt = Number.NEGATIVE_INFINITY;
  let pairs = 0;

  const shellByNewHead = new Map<string, string[]>();
  for (const [key, rows] of shell.groups) {
    const first = rows[0] as Shell;
    const index = `${first.pr}:${first.newHead}`;
    shellByNewHead.set(index, [...(shellByNewHead.get(index) ?? []), key]);
  }

  const markUnsafe = (key: string, cls: 'unsafe-disagree' | 'unpaired-landing-carry'): void => {
    counts[cls] += 1;
    unsafeKeys.push(key);
  };

  for (const [key, rows] of landing.groups) {
    const first = rows[0] as Landing;
    const shellRows = shell.groups.get(key);
    const hasCarry = rows.some((r) => r.verdict === 'carry');
    if (shellRows === undefined) {
      const sameNew = (shellByNewHead.get(`${first.pr}:${first.newHead}`) ?? []).filter((k) => k !== key);
      if (hasCarry && sameNew.length > 0) {
        counts['old-head-mismatch'] += 1;
        for (const k of sameNew) {
          consumedShell.add(k);
        }
      } else if (hasCarry) {
        markUnsafe(key, 'unpaired-landing-carry');
      } else {
        counts['unpaired-landing-park'] += 1;
      }
      continue;
    }
    consumedShell.add(key);
    const hasNot = shellRows.some((s) => !s.carried);
    if (rows.length > 1 || shellRows.length > 1) {
      if (hasCarry && hasNot) {
        markUnsafe(key, 'unsafe-disagree');
      } else {
        counts['ambiguous-key'] += 1;
      }
      continue;
    }
    const l = first;
    const s = shellRows[0] as Shell;
    const cls: LandShadowClass =
      l.verdict === 'carry' ? (s.carried ? 'agree-carry' : 'unsafe-disagree') : s.carried ? 'safe-disagree' : 'agree-park';
    if (cls === 'unsafe-disagree') {
      markUnsafe(key, 'unsafe-disagree');
      continue;
    }
    counts[cls] += 1;
    pairs += 1;
    reasonCounts[l.reason] += 1;
    barPrs.add(l.pr);
    minAt = Math.min(minAt, s.atMs);
    maxAt = Math.max(maxAt, s.atMs);
  }
  for (const key of shell.groups.keys()) {
    if (!consumedShell.has(key)) {
      counts['unpaired-shell'] += 1;
    }
  }

  const spanDays = pairs === 0 ? null : (maxAt - minAt) / DAY_MS;
  const unsafe = counts['unsafe-disagree'] + counts['unpaired-landing-carry'];
  const clean =
    unsafe === 0 && counts['old-head-mismatch'] === 0 && counts['ambiguous-key'] === 0 && counts['invalid-item'] === 0 &&
    health.unknownLines === 0 && health.secretShapedLines === 0 && health.anomalies === 0;
  const enough = barPrs.size >= LAND_SHADOW_BAR_PULL_REQUESTS || (spanDays !== null && spanDays >= LAND_SHADOW_BAR_DAYS);
  unsafeKeys.sort();
  return {
    ok: true,
    pairs,
    counts,
    reasonCounts,
    unsafe,
    unsafeKeys: unsafeKeys.slice(0, LAND_SHADOW_UNSAFE_KEYS_MAX),
    truncated: unsafeKeys.length > LAND_SHADOW_UNSAFE_KEYS_MAX,
    unparsed: { unknownLines: health.unknownLines, secretShapedLines: health.secretShapedLines, anomalies: health.anomalies },
    barEvidence: { distinctPullRequests: barPrs.size, spanDays, meetsBar: pairs > 0 && clean && enough },
  };
}
