/**
 * ADV1 — Pure advisory condition state machine and material-signature projection.
 *
 * Every entry point snapshots its untrusted `unknown` input once with `snapshotPlainData`
 * (bounded pass: at most MAX_NODES = 256 nodes, MAX_KEYS = 24 keys, MAX_ARRAY_LENGTH = 16
 * array items and MAX_STRING_LENGTH = 4096 characters, so work per call is O(1) in the
 * snapshot size and never walks lying-length or oversized inputs) and returns a typed
 * refusal instead of throwing. No node:fs, no node:child_process, no Date.now(), no
 * Math.random(), no console logging, no getOwnPropertyDescriptor, Reflect.ownKeys,
 * getPrototypeOf, Proxy, structuredClone or JSON.parse.
 *
 * Every entry point takes the caller's trusted Proxy detector as a REQUIRED `isProxy`
 * parameter with no default (domain code cannot import `node:util`, so infrastructure
 * injects the real `types.isProxy`). A non-function detector is a malformed call and is
 * refused before any snapshot work; silently defaulting to a lying `() => false` would
 * let a missed Proxy run its traps inside the snapshot, so there is no such default.
 */

import {
  snapshotPlainData,
  containsSecretShape,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataSnapshot,
} from '@fleet/shared';
import { isZonedIsoDateTime } from './conductor-halt.js';
import { type InvariantId } from './invariant-checks.js';
import { bucketDigitRun, computeEvidenceDigest, isBlindDrivenEvidence, isInvariantId } from './invariant-doctor.js';

export { InvariantId };

/**
 * Constants.
 */
export const OPEN_FAIL_STREAK = 3;
export const RECOVER_OK_STREAK = 3;
export const STALE_AFTER_HOURS = 24;
export const STALE_AFTER_MS = 24 * 60 * 60_000;
export const ADVISORY_BACKOFF_HOURS = [1, 4, 24] as const;
export const ADVISORY_BACKOFF_MS = [3_600_000, 14_400_000, 86_400_000] as const;
export const ADVISORY_STATES = ['open', 'acknowledged', 'acting', 'recovered', 'stale'] as const;
export type AdvisoryState = (typeof ADVISORY_STATES)[number];
export const ADVISORY_NOTIFICATIONS = ['open', 'escalate', 'recover'] as const;
export type AdvisoryNotificationKind = (typeof ADVISORY_NOTIFICATIONS)[number];
export const INV11_P50_BUCKETS = ['<=120s', '121-300s', '301-600s', '601s+'] as const;

/** The p50 pass-duration bucket of one advisory cycle. */
export function bucketInv11P50Seconds(seconds: number): string {
  if (seconds <= 120) return '<=120s';
  if (seconds <= 300) return '121-300s';
  if (seconds <= 600) return '301-600s';
  return '601s+';
}

/**
 * Types.
 */
export interface AdvisoryKey {
  readonly projectId: string;
  readonly invariantId: InvariantId;
}

export interface AdvisoryCondition {
  readonly projectId: string;
  readonly invariantId: InvariantId;
  readonly state: AdvisoryState;
  readonly openedAtIso: string;
  readonly lastVerdictAtIso: string;
  readonly lastFailAtIso: string | null;
  readonly consecutiveFails: number;
  readonly consecutiveOk: number;
  readonly materialSignature: string;
  readonly lastAskedAtIso: string | null;
  readonly lastAskedSignature: string | null;
  readonly askCount: number;
  readonly acknowledgedAtIso: string | null;
  readonly actingAtIso: string | null;
  readonly lastPlaybookResult: string | null;
  readonly playbookResultAtIso: string | null;
  readonly recoveredAtIso: string | null;
  readonly staleAtIso: string | null;
}

export type AdvisoryRefusalReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'invalid-project-id'
  | 'invalid-invariant-id'
  | 'invalid-timestamp'
  | 'invalid-verdict'
  | 'invalid-signature'
  | 'invalid-transition'
  | 'invalid-playbook-result';

export type AdvisoryStepResult =
  | { readonly ok: true; readonly condition: AdvisoryCondition | null; readonly notify: AdvisoryNotificationKind | null }
  | { readonly ok: false; readonly reason: AdvisoryRefusalReason };

export type AdvisoryAskDecision =
  | { readonly ok: true; readonly ask: boolean; readonly reason: 'initial-open' | 'signature-changed' | 'backoff-due' | 'playbook-result' | 'not-open' | 'backoff-hold' }
  | { readonly ok: false; readonly reason: AdvisoryRefusalReason };

export type MaterialSignatureResult =
  | { readonly ok: true; readonly signature: string; readonly projectedTokens: readonly string[] }
  | { readonly ok: false; readonly reason: AdvisoryRefusalReason };

/**
 * Input decoding.
 */
const SNAPSHOT_LIMITS: PlainDataLimits = {
  maxDepth: 4,
  maxKeys: 24,
  maxArrayLength: 16,
  maxNodes: 256,
  maxStringLength: 4096,
};

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{16}$/;
const PLAYBOOK_RESULT_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** Map a failed snapshot to a typed refusal: hostile shapes vs merely malformed ones. */
function refusalForSnapshot(snapshot: Extract<PlainDataSnapshot, { ok: false }>): AdvisoryRefusalReason {
  switch (snapshot.reason) {
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
      return 'hostile-input';
    default:
      return 'invalid-input';
  }
}

/**
 * Snapshot one untrusted input and read it as a plain record with exactly the allowed
 * keys (the required ones present). Cost is bounded by SNAPSHOT_LIMITS in a single pass.
 */
function readSnapshotRecord(
  input: unknown,
  isProxy: IsProxy,
  required: readonly string[],
  optional: readonly string[],
): { readonly ok: true; readonly record: Record<string, unknown> } | { readonly ok: false; readonly reason: AdvisoryRefusalReason } {
  const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  if (!snapshot.ok) return { ok: false, reason: refusalForSnapshot(snapshot) };
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (POLLUTING_KEYS.includes(key)) return { ok: false, reason: 'hostile-input' };
    if (!required.includes(key) && !optional.includes(key)) return { ok: false, reason: 'invalid-input' };
  }
  for (const key of required) {
    if (!keys.includes(key)) return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, record };
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The trusted Proxy detector is required, never defaulted: anything that is not a
 * function is a malformed call and is refused before `snapshotPlainData` runs, so no
 * input is ever snapshotted under a lying detector that could run Proxy traps.
 */
function hasUsableDetector(isProxy: IsProxy): boolean {
  return typeof isProxy === 'function';
}

function isValidTimestampField(value: unknown): boolean {
  return value === null || (typeof value === 'string' && isZonedIsoDateTime(value));
}

/** The exact field set of an AdvisoryCondition. */
const CONDITION_KEYS: readonly string[] = [
  'projectId',
  'invariantId',
  'state',
  'openedAtIso',
  'lastVerdictAtIso',
  'lastFailAtIso',
  'consecutiveFails',
  'consecutiveOk',
  'materialSignature',
  'lastAskedAtIso',
  'lastAskedSignature',
  'askCount',
  'acknowledgedAtIso',
  'actingAtIso',
  'lastPlaybookResult',
  'playbookResultAtIso',
  'recoveredAtIso',
  'staleAtIso',
];

const OPTIONAL_CONDITION_TIMESTAMPS: readonly string[] = [
  'lastFailAtIso',
  'lastAskedAtIso',
  'acknowledgedAtIso',
  'actingAtIso',
  'playbookResultAtIso',
  'recoveredAtIso',
  'staleAtIso',
];

/**
 * Full validation of one nested condition record. Every field is checked: required
 * fields, the state token, the signature shape, the numeric counters and every
 * timestamp. Never throws and never echoes a rejected value.
 */
function validateCondition(value: unknown): { readonly ok: true; readonly condition: AdvisoryCondition } | { readonly ok: false; readonly reason: AdvisoryRefusalReason } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CONDITION_KEYS.includes(key)) return { ok: false, reason: 'invalid-input' };
  }
  for (const key of CONDITION_KEYS) {
    if (!(key in record)) return { ok: false, reason: 'invalid-input' };
  }
  const projectId = record.projectId;
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
    return { ok: false, reason: 'invalid-project-id' };
  }
  const invariantId = record.invariantId;
  if (!isInvariantId(invariantId)) return { ok: false, reason: 'invalid-invariant-id' };
  const state = record.state;
  if (typeof state !== 'string' || !ADVISORY_STATES.includes(state as AdvisoryState)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (typeof record.openedAtIso !== 'string' || !isZonedIsoDateTime(record.openedAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (typeof record.lastVerdictAtIso !== 'string' || !isZonedIsoDateTime(record.lastVerdictAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  for (const field of OPTIONAL_CONDITION_TIMESTAMPS) {
    if (!isValidTimestampField(record[field])) return { ok: false, reason: 'invalid-timestamp' };
  }
  if (!isNonNegSafeInt(record.consecutiveFails) || !isNonNegSafeInt(record.consecutiveOk) || !isNonNegSafeInt(record.askCount)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (typeof record.materialSignature !== 'string' || !SIGNATURE_PATTERN.test(record.materialSignature)) {
    return { ok: false, reason: 'invalid-signature' };
  }
  const lastAskedSignature = record.lastAskedSignature;
  if (lastAskedSignature !== null && (typeof lastAskedSignature !== 'string' || !SIGNATURE_PATTERN.test(lastAskedSignature))) {
    return { ok: false, reason: 'invalid-signature' };
  }
  const lastPlaybookResult = record.lastPlaybookResult;
  if (
    lastPlaybookResult !== null &&
    (typeof lastPlaybookResult !== 'string' || !PLAYBOOK_RESULT_PATTERN.test(lastPlaybookResult) || containsSecretShape(lastPlaybookResult))
  ) {
    return { ok: false, reason: 'invalid-playbook-result' };
  }
  return { ok: true, condition: record as unknown as AdvisoryCondition };
}

/** Read and fully validate the `condition` field of an entry-point record. The key's
 * presence is decided by the caller's required-key list; a present `null` value is the
 * valid "no condition yet" state, and anything missing is invalid input, never null. */
function readConditionField(
  record: Record<string, unknown>,
): { readonly ok: true; readonly condition: AdvisoryCondition | null } | { readonly ok: false; readonly reason: AdvisoryRefusalReason } {
  const value = record.condition;
  if (value === undefined) return { ok: false, reason: 'invalid-input' };
  if (value === null) return { ok: true, condition: null };
  const read = validateCondition(value);
  if (!read.ok) return read;
  return { ok: true, condition: read.condition };
}

/**
 * Material-signature projection.
 *
 * Each invariant projects its evidence lines onto fixed tokens so a small count or
 * timing shift stays inside one bucket and does not churn the signature, while a
 * material change of the observed facts does.
 */
const SIGNATURE_PROJECTIONS: Readonly<Record<InvariantId, (evidence: readonly string[]) => readonly string[]>> = Object.freeze({
  // `stalled=<n>`, `min=<n>`, `noJob=<n>`, `oldestMin=<n>`: the count bucket and the
  // missing-job flag are material; the oldest age is jitter.
  INV1: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const stalled = line.match(/^stalled=(\d+)$/);
      if (stalled) tokens.push(`stalled${bucketDigitRun(stalled[1] ?? '0')}`);
      const noJob = line.match(/^noJob=(\d+)$/);
      if (noJob && Number(noJob[1]) > 0) tokens.push('noJob>0');
    }
    return tokens;
  },
  // `margin=<n>`, `required=<n>`: the sign band and the magnitude bucket of |margin|.
  INV2: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const margin = line.match(/^margin=(-?\d+(?:\.\d+)?)$/);
      if (margin) {
        const value = Number(margin[1]);
        tokens.push(value > 0 ? 'margin>0' : 'margin<=0');
        tokens.push(`margin${bucketDigitRun(String(Math.floor(Math.abs(value))))}`);
      }
    }
    return tokens;
  },
  // `roots-below-min=<n>`: the count bucket.
  INV3: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^roots-below-min=(\d+)$/);
      if (match) tokens.push(`belowMin${bucketDigitRun(match[1] ?? '0')}`);
    }
    return tokens;
  },
  // `usd=<n>`, `min=<n>`: the zero/positive band and the bucket of the floor; cents jitter stays.
  INV4: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^usd=(\d+(?:\.\d+)?)$/);
      if (match) {
        const value = Number(match[1]);
        tokens.push(value > 0 ? 'usd>0' : 'usd=0');
        tokens.push(`usd${bucketDigitRun(String(Math.floor(value)))}`);
      }
    }
    return tokens;
  },
  // `seatsHigh=<n> seats=<n>`: the count of high-error seats, not the seat identities.
  INV5: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^seatsHigh=(\d+)/);
      if (match) tokens.push(`seatsHigh${bucketDigitRun(match[1] ?? '0')}`);
    }
    return tokens;
  },
  // `restarts=<n>`, `max=<n>`: the count bucket.
  INV6: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^restarts=(\d+)$/);
      if (match) tokens.push(`restarts${bucketDigitRun(match[1] ?? '0')}`);
    }
    return tokens;
  },
  // `present=<bool>`, `lapsed=<bool>`, `activeRuns=<n>`: the two flags are material;
  // the active-run count and the lapse age are jitter.
  INV7: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const present = line.match(/^present=(true|false)$/);
      if (present) tokens.push(`present=${present[1]}`);
      const lapsed = line.match(/^lapsed=(true|false)$/);
      if (lapsed) tokens.push(`lapsed=${lapsed[1]}`);
    }
    return tokens;
  },
  // `state=<token>`: the halt state token itself.
  INV8: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^state=([a-z]+)$/);
      if (match) tokens.push(`state=${match[1]}`);
    }
    return tokens;
  },
  // `corrupt=<n>`: the count bucket. `check=fence-marks-near-limit`: the token itself; the fill is jitter.
  INV9: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^corrupt=(\d+)$/);
      if (match) tokens.push(`corrupt${bucketDigitRun(match[1] ?? '0')}`);
      else if (line === 'check=fence-marks-near-limit') tokens.push('fence-marks-near-limit');
    }
    return tokens;
  },
  // `phantoms=<n>`, `unknown=<n>`, `active=<n>`: the phantom bucket and whether any
  // reading was inconclusive; the active total is jitter.
  INV10: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const phantoms = line.match(/^phantoms=(\d+)$/);
      if (phantoms) tokens.push(`phantoms${bucketDigitRun(phantoms[1] ?? '0')}`);
      const unknown = line.match(/^unknown=(\d+)$/);
      if (unknown && Number(unknown[1]) > 0) tokens.push('unknown>0');
    }
    return tokens;
  },
  // `p50s=<sec> max=<sec>`, `maxs=<sec> limit=<sec>`, `passes=<n>`,
  // `slowestPhase=<phase> calls=<n>`: only the slowest phase and the p50 bucket are
  // material, so pass-to-pass timing jitter and call counts never churn the signature.
  // A missing field projects `none` for it rather than a default bucket, so a dropped
  // timing sample always changes the signature and re-asks the doctor.
  INV11: (evidence) => {
    let phase: string | null = null;
    let p50: number | null = null;
    for (const line of evidence) {
      const phaseMatch = line.match(/^slowestPhase=(\S+)/);
      if (phaseMatch) phase = phaseMatch[1] ?? null;
      const p50Match = line.match(/^p50s=(\d+)/);
      if (p50Match) p50 = Number(p50Match[1]);
    }
    return [
      `phase=${phase ?? 'none'}`,
      `p50=${p50 === null ? 'none' : bucketInv11P50Seconds(p50)}`,
    ];
  },
  // `<role> usable=<n>/<n>[ error ...]`: one sorted distinct status token per failing
  // chain role — an exhausted role is an error, a partly usable one is degraded.
  INV12: (evidence) => {
    const tokens = new Set<string>();
    for (const line of evidence) {
      const match = line.match(/^([a-z][a-z-]{0,31}) usable=(\d+)\/\d+/);
      if (match) tokens.add(`${match[1]}:${Number(match[2]) === 0 ? 'error' : 'degraded'}`);
    }
    return [...tokens].sort((a, b) => Number(a > b) - Number(a < b));
  },
  // `reaper=<state>`: the reaper state token itself.
  INV13: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^reaper=([a-z]+)$/);
      if (match) tokens.push(`reaper=${match[1]}`);
    }
    return tokens;
  },
  // `category=<cat>`: the stall category; the idle age and queue counts are jitter.
  INV14: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^category=([a-z-]+)$/);
      if (match) tokens.push(`category=${match[1]}`);
    }
    return tokens;
  },
  // `stalled=<n>`: the count bucket; the oldest age is jitter.
  INV15: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^stalled=(\d+)$/);
      if (match) tokens.push(`stalled${bucketDigitRun(match[1] ?? '0')}`);
    }
    return tokens;
  },
  // `parked=<n>`: the count bucket; the oldest age is jitter.
  INV16: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const match = line.match(/^parked=(\d+)$/);
      if (match) tokens.push(`parked${bucketDigitRun(match[1] ?? '0')}`);
    }
    return tokens;
  },
  // `branch=<name>`, `head=<sha>`, `state=<state>`: the full branch name is material —
  // two branches that share a long prefix are still different branches — together with
  // the head and the check state.
  INV17: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      if (line.startsWith('branch=')) tokens.push(line);
      else if (line.startsWith('head=')) tokens.push(line);
      else if (line.startsWith('state=')) tokens.push(line);
    }
    return tokens;
  },
  // `sig=<signature> ...`: the signatures; run counts and times are jitter. Above eight failing
  // signatures the shown ones depend on the run counts, so the whole set is one fixed token.
  INV18: (evidence) => {
    if (evidence.some((line) => /^failingSignatures=[0-9]+$/.test(line))) return ['failingSignatures>8'];
    const tokens = evidence.flatMap((line) => line.match(/^sig=[^ ]+/) ?? []);
    return [...new Set(tokens)].sort((a, b) => Number(a > b) - Number(a < b));
  },
  // `state=<state>`: the pending count and the age are jitter.
  INV19: (evidence) => evidence.filter((line) => /^state=[a-z-]+$/.test(line)),
  // `class=<path class>`: the classes of the writes seen under a retired root; the counts and the
  // times are jitter, so only the distinct class names are material.
  INV21: (evidence) => {
    const tokens = evidence.flatMap((line) => line.match(/^class=[a-z][a-z0-9-]{0,31}(?=\s|$)/) ?? []);
    return [...new Set(tokens)].sort((a, b) => Number(a > b) - Number(a < b));
  },
  // `open=<n>` and `acting=<n>`: the two count buckets; the oldest age and the thresholds are jitter.
  INV22: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      const open = line.match(/^open=(\d+)$/);
      if (open) tokens.push(`open${bucketDigitRun(open[1] ?? '0')}`);
      const acting = line.match(/^acting=(\d+)$/);
      if (acting) tokens.push(`acting${bucketDigitRun(acting[1] ?? '0')}`);
    }
    return tokens;
  },
  // The finding lines `<code> <host>/<unit>`; the counts are jitter.
  INV23: (evidence) => evidence.filter((line) => /^[a-z-]+ [a-z0-9-]+\//.test(line)),
  // `stranded=<n>` and `<order id>=<code>`: the count bucket and the distinct codes; never an order id.
  INV24: (evidence) => {
    const counts = evidence.flatMap((line) => {
      const match = line.match(/^stranded=(\d+)$/);
      return match ? [`stranded${bucketDigitRun(match[1] ?? '0')}`] : [];
    });
    const codes = evidence.flatMap((line) => line.match(/(?<==)(?:dead-prerequisite|never-started|start-refused)$/) ?? []);
    return [...counts, ...[...new Set(codes)].sort((a, b) => Number(a > b) - Number(a < b))];
  },
  // `check=reviewer-silence` and `silentSeats=<n>`: the marker and the count bucket; the seat
  // total and the thresholds are jitter, and no seat id is ever echoed.
  INV25: (evidence) => {
    const tokens: string[] = [];
    for (const line of evidence) {
      if (line === 'check=reviewer-silence') tokens.push(line);
      const match = line.match(/^silentSeats=(\d+)$/);
      if (match) tokens.push(`silentSeats${bucketDigitRun(match[1] ?? '0')}`);
    }
    return tokens;
  },
});

/**
 * `computeEvidenceDigest` buckets every digit run by magnitude. That is right for count
 * tokens, but wrong for tokens whose digits are labels, not magnitudes: unescaped, it
 * collapses `branch=release-1` and `branch=release-2` (INV17) and the distinct p50
 * buckets `121-300s` and `301-600s` (INV11) onto the same digest text, so a material
 * change between those labels would be missed. The same holds for the line numbers in
 * the signatures of INV18, the unit names of INV23 and the path classes of INV21. For those
 * invariants each digit is therefore escaped as `~` + a letter before digesting. The escape
 * character itself is doubled (`~` → `~~`) so a literal `~` in a label can never read as an
 * escaped digit: the mapping is decodable left to right, hence injective, and label digits
 * keep being compared exactly. The projected tokens themselves stay readable.
 */
function escapeDigestLabelDigits(tokens: readonly string[]): readonly string[] {
  return tokens.map((token) =>
    token.replace(/[~0-9]/g, (c) => (c === '~' ? '~~' : `~${'abcdefghij'[Number(c)]}`)),
  );
}

/**
 * `computeMaterialSignature(input, isProxy)` projects `{ invariantId, evidence }` onto
 * fixed per-invariant tokens and digests them. A blind-driven evidence set (the check
 * cannot see) projects to one stable token pair, so a changing unknown count never
 * churns the signature. Never throws; the input is snapshotted once, bounded.
 */
export function computeMaterialSignature(input: unknown, isProxy: IsProxy): MaterialSignatureResult {
  if (!hasUsableDetector(isProxy)) return { ok: false, reason: 'invalid-input' };
  const read = readSnapshotRecord(input, isProxy, ['invariantId', 'evidence'], []);
  if (!read.ok) return read;
  const record = read.record;
  const invariantId = record.invariantId;
  if (!isInvariantId(invariantId)) return { ok: false, reason: 'invalid-invariant-id' };
  const evidence = record.evidence;
  if (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > 16) {
    return { ok: false, reason: 'invalid-input' };
  }
  for (const line of evidence) {
    if (typeof line !== 'string' || line.length > 1024) return { ok: false, reason: 'invalid-input' };
  }
  const lines = evidence as readonly string[];
  const projectedTokens: readonly string[] = isBlindDrivenEvidence(lines)
    ? ['blind', invariantId]
    : SIGNATURE_PROJECTIONS[invariantId](lines);
  // INV11, INV17, INV18, INV21 and INV23 tokens carry label digits, not magnitudes, so they are escaped
  // before digesting (see `escapeDigestLabelDigits`); every other invariant keeps the
  // magnitude bucketing of its count tokens.
  const digestTokens =
    invariantId === 'INV11' ||
    invariantId === 'INV17' ||
    invariantId === 'INV18' ||
    invariantId === 'INV21' ||
    invariantId === 'INV23'
      ? escapeDigestLabelDigits(projectedTokens)
      : projectedTokens;
  const signature = computeEvidenceDigest(invariantId, digestTokens);
  if (!SIGNATURE_PATTERN.test(signature)) return { ok: false, reason: 'invalid-signature' };
  return { ok: true, signature, projectedTokens: Object.freeze([...projectedTokens]) };
}

/**
 * State-machine transitions.
 */
function freshOpenCondition(
  projectId: string,
  invariantId: InvariantId,
  nowIso: string,
  materialSignature: string,
  consecutiveFails: number,
): AdvisoryCondition {
  return {
    projectId,
    invariantId,
    state: 'open',
    openedAtIso: nowIso,
    lastVerdictAtIso: nowIso,
    lastFailAtIso: nowIso,
    consecutiveFails,
    consecutiveOk: 0,
    materialSignature,
    lastAskedAtIso: null,
    lastAskedSignature: null,
    askCount: 0,
    acknowledgedAtIso: null,
    actingAtIso: null,
    lastPlaybookResult: null,
    playbookResultAtIso: null,
    recoveredAtIso: null,
    staleAtIso: null,
  };
}

function isActiveState(state: AdvisoryState): boolean {
  return state === 'open' || state === 'acknowledged' || state === 'acting';
}

/** True when at least `STALE_AFTER_MS` elapsed since the condition's last verdict. */
function hasVerdictGap(condition: AdvisoryCondition, nowIso: string): boolean {
  return Date.parse(nowIso) - Date.parse(condition.lastVerdictAtIso) >= STALE_AFTER_MS;
}

interface VerdictStep {
  readonly projectId: string;
  readonly invariantId: InvariantId;
  readonly verdict: 'ok' | 'fail' | 'unknown';
  readonly nowIso: string;
  readonly materialSignature: string;
  readonly condition: AdvisoryCondition | null;
  readonly priorFailStreak: number;
}

/** Validate and decode the entry-point record of `applyAdvisoryVerdict`. */
function readVerdictStep(
  record: Record<string, unknown>,
): { readonly ok: true; readonly step: VerdictStep } | { readonly ok: false; readonly reason: AdvisoryRefusalReason } {
  const projectId = record.projectId;
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
    return { ok: false, reason: 'invalid-project-id' };
  }
  const invariantId = record.invariantId;
  if (!isInvariantId(invariantId)) return { ok: false, reason: 'invalid-invariant-id' };
  const verdict = record.verdict;
  if (verdict !== 'ok' && verdict !== 'fail' && verdict !== 'unknown') {
    return { ok: false, reason: 'invalid-verdict' };
  }
  const nowIso = record.nowIso;
  if (typeof nowIso !== 'string' || !isZonedIsoDateTime(nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const materialSignature = record.materialSignature;
  if (typeof materialSignature !== 'string' || !SIGNATURE_PATTERN.test(materialSignature)) {
    return { ok: false, reason: 'invalid-signature' };
  }
  const conditionRead = readConditionField(record);
  if (!conditionRead.ok) return conditionRead;
  const condition = conditionRead.condition;
  const priorFailStreak = record.priorFailStreak === undefined ? 0 : record.priorFailStreak;
  if (!isNonNegSafeInt(priorFailStreak) || priorFailStreak > 2) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (condition !== null && (condition.projectId !== projectId || condition.invariantId !== invariantId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (condition !== null && Date.parse(nowIso) < Date.parse(condition.lastVerdictAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  return { ok: true, step: { projectId, invariantId, verdict, nowIso, materialSignature, condition, priorFailStreak } };
}

/** The `fail` verdict transition. */
function applyFailVerdict(step: VerdictStep): AdvisoryStepResult {
  const { projectId, invariantId, nowIso, materialSignature, condition, priorFailStreak } = step;
  if (condition === null) {
    const nextFails = priorFailStreak + 1;
    if (nextFails < OPEN_FAIL_STREAK) return { ok: true, condition: null, notify: null };
    return {
      ok: true,
      condition: freshOpenCondition(projectId, invariantId, nowIso, materialSignature, nextFails),
      notify: 'open',
    };
  }
  // A verdict arriving at or after the staleness threshold starts a fresh streak;
  // only a fail strictly inside the threshold carries the persisted streak forward.
  const baseFails = hasVerdictGap(condition, nowIso) ? 0 : condition.consecutiveFails;
  const nextFails = baseFails + 1;
  if (!isActiveState(condition.state)) {
    // A stale or recovered condition keeps its persisted fail streak when no verdict
    // gap intervened, and reopens once the carried streak reaches the open threshold.
    if (nextFails >= OPEN_FAIL_STREAK) {
      return {
        ok: true,
        condition: freshOpenCondition(condition.projectId, condition.invariantId, nowIso, materialSignature, nextFails),
        notify: 'open',
      };
    }
    return {
      ok: true,
      condition: {
        ...condition,
        consecutiveFails: nextFails,
        consecutiveOk: 0,
        lastVerdictAtIso: nowIso,
        lastFailAtIso: nowIso,
        materialSignature,
      },
      notify: null,
    };
  }
  return {
    ok: true,
    condition: {
      ...condition,
      consecutiveFails: nextFails,
      consecutiveOk: 0,
      lastVerdictAtIso: nowIso,
      lastFailAtIso: nowIso,
      materialSignature,
    },
    notify: null,
  };
}

/** The `ok` and `unknown` verdict transitions. */
function applyNonFailVerdict(step: VerdictStep): AdvisoryStepResult {
  const { verdict, nowIso, condition } = step;
  // verdict 'ok' | 'unknown'
  if (condition === null) {
    // No condition exists and neither an ok nor an unknown verdict may fabricate one.
    return { ok: true, condition: null, notify: null };
  }
  if (verdict === 'unknown') {
    // An unknown verdict is neither a pass nor a failure: it breaks both streaks,
    // never recovers and never notifies.
    return {
      ok: true,
      condition: { ...condition, consecutiveFails: 0, consecutiveOk: 0, lastVerdictAtIso: nowIso },
      notify: null,
    };
  }
  const baseOk = hasVerdictGap(condition, nowIso) ? 0 : condition.consecutiveOk;
  const nextOk = baseOk + 1;
  if (isActiveState(condition.state) && nextOk >= RECOVER_OK_STREAK) {
    return {
      ok: true,
      condition: {
        ...condition,
        state: 'recovered',
        consecutiveFails: 0,
        consecutiveOk: nextOk,
        lastVerdictAtIso: nowIso,
        recoveredAtIso: nowIso,
      },
      notify: 'recover',
    };
  }
  return {
    ok: true,
    condition: { ...condition, consecutiveFails: 0, consecutiveOk: nextOk, lastVerdictAtIso: nowIso },
    notify: null,
  };
}

/**
 * `applyAdvisoryVerdict(input, isProxy)` advances one advisory condition by one
 * verdict. Input is `{ condition, projectId, invariantId, verdict, materialSignature,
 * nowIso, priorFailStreak? }`; the `condition` key is required and its `null` value is
 * the valid "no condition yet" state. Opens on the third consecutive fail, recovers on
 * the third consecutive ok, carries a stale or recovered condition's persisted fail
 * streak into the next fail (`consecutiveFails + 1`) when no verdict gap intervened,
 * resets either streak to `1` at or after `STALE_AFTER_MS`, and never opens or
 * fabricates a condition for a null one on an ok or unknown verdict. Never throws.
 */
export function applyAdvisoryVerdict(input: unknown, isProxy: IsProxy): AdvisoryStepResult {
  if (!hasUsableDetector(isProxy)) return { ok: false, reason: 'invalid-input' };
  // `condition` is a REQUIRED key (its `null` value is the valid "no condition yet"
  // state): an omitted condition must be refused as invalid input, never read as null,
  // or a pre-open fail streak could silently open a condition from a malformed call.
  const read = readSnapshotRecord(
    input,
    isProxy,
    ['condition', 'projectId', 'invariantId', 'verdict', 'materialSignature', 'nowIso'],
    ['priorFailStreak'],
  );
  if (!read.ok) return read;
  const decoded = readVerdictStep(read.record);
  if (!decoded.ok) return decoded;
  return decoded.step.verdict === 'fail' ? applyFailVerdict(decoded.step) : applyNonFailVerdict(decoded.step);
}

/**
 * `evaluateAdvisoryStaleness(input, isProxy)` marks an active condition stale after
 * 24 hours with no verdict. Input is `{ condition, nowIso }`; only `open`,
 * `acknowledged` and `acting` conditions may go stale. Never throws.
 */
export function evaluateAdvisoryStaleness(input: unknown, isProxy: IsProxy): AdvisoryStepResult {
  if (!hasUsableDetector(isProxy)) return { ok: false, reason: 'invalid-input' };
  const read = readSnapshotRecord(input, isProxy, ['condition', 'nowIso'], []);
  if (!read.ok) return read;
  const record = read.record;
  const nowIso = record.nowIso;
  if (typeof nowIso !== 'string' || !isZonedIsoDateTime(nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const conditionRead = readConditionField(record);
  if (!conditionRead.ok) return conditionRead;
  const condition = conditionRead.condition;
  if (condition === null) return { ok: false, reason: 'invalid-input' };
  if (Date.parse(nowIso) < Date.parse(condition.lastVerdictAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (isActiveState(condition.state) && Date.parse(nowIso) - Date.parse(condition.lastVerdictAtIso) >= STALE_AFTER_MS) {
    return {
      ok: true,
      // Staleness changes only the state: the verdict counters keep their values, so
      // a fail inside the staleness threshold carries the persisted streak forward.
      condition: { ...condition, state: 'stale', staleAtIso: nowIso },
      notify: null,
    };
  }
  return { ok: true, condition, notify: null };
}

/**
 * `acknowledgeAdvisory(input, isProxy)` moves an `open` condition to `acknowledged`.
 * Input is `{ condition, nowIso }`. Never throws.
 */
export function acknowledgeAdvisory(input: unknown, isProxy: IsProxy): AdvisoryStepResult {
  if (!hasUsableDetector(isProxy)) return { ok: false, reason: 'invalid-input' };
  const read = readSnapshotRecord(input, isProxy, ['condition', 'nowIso'], []);
  if (!read.ok) return read;
  const record = read.record;
  const nowIso = record.nowIso;
  if (typeof nowIso !== 'string' || !isZonedIsoDateTime(nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const conditionRead = readConditionField(record);
  if (!conditionRead.ok) return conditionRead;
  const condition = conditionRead.condition;
  if (condition === null) return { ok: false, reason: 'invalid-input' };
  if (Date.parse(nowIso) < Date.parse(condition.openedAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (condition.state !== 'open') return { ok: false, reason: 'invalid-transition' };
  return {
    ok: true,
    condition: { ...condition, state: 'acknowledged', acknowledgedAtIso: nowIso },
    notify: null,
  };
}

/**
 * `recordAdvisoryPlaybookResult(input, isProxy)` records a playbook run and moves an
 * active condition to `acting`. Input is `{ condition, resultCode, nowIso }`. Never
 * throws.
 */
export function recordAdvisoryPlaybookResult(input: unknown, isProxy: IsProxy): AdvisoryStepResult {
  if (!hasUsableDetector(isProxy)) return { ok: false, reason: 'invalid-input' };
  const read = readSnapshotRecord(input, isProxy, ['condition', 'resultCode', 'nowIso'], []);
  if (!read.ok) return read;
  const record = read.record;
  const resultCode = record.resultCode;
  if (typeof resultCode !== 'string' || !PLAYBOOK_RESULT_PATTERN.test(resultCode) || containsSecretShape(resultCode)) {
    return { ok: false, reason: 'invalid-playbook-result' };
  }
  const nowIso = record.nowIso;
  if (typeof nowIso !== 'string' || !isZonedIsoDateTime(nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const conditionRead = readConditionField(record);
  if (!conditionRead.ok) return conditionRead;
  const condition = conditionRead.condition;
  if (condition === null) return { ok: false, reason: 'invalid-input' };
  if (Date.parse(nowIso) < Date.parse(condition.lastVerdictAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (!isActiveState(condition.state)) return { ok: false, reason: 'invalid-transition' };
  // An out-of-order replay must not erase a newer stored playbook result: keep the
  // newest result as the re-ask trigger, recording the incoming one only when it is
  // at or after what is already stored.
  const newerResultStored =
    condition.playbookResultAtIso !== null && Date.parse(nowIso) < Date.parse(condition.playbookResultAtIso);
  return {
    ok: true,
    condition: {
      ...condition,
      state: 'acting',
      actingAtIso: condition.actingAtIso ?? nowIso,
      lastPlaybookResult: newerResultStored ? condition.lastPlaybookResult : resultCode,
      playbookResultAtIso: newerResultStored ? condition.playbookResultAtIso : nowIso,
    },
    notify: null,
  };
}

/**
 * `recordAdvisoryDoctorAsk(input, isProxy)` records one doctor ask against an active
 * condition. Input is `{ condition, askedSignature, nowIso, escalated? }`. Never throws.
 */
export function recordAdvisoryDoctorAsk(input: unknown, isProxy: IsProxy): AdvisoryStepResult {
  if (!hasUsableDetector(isProxy)) return { ok: false, reason: 'invalid-input' };
  const read = readSnapshotRecord(input, isProxy, ['condition', 'askedSignature', 'nowIso'], ['escalated']);
  if (!read.ok) return read;
  const record = read.record;
  const askedSignature = record.askedSignature;
  if (typeof askedSignature !== 'string' || !SIGNATURE_PATTERN.test(askedSignature)) {
    return { ok: false, reason: 'invalid-signature' };
  }
  const nowIso = record.nowIso;
  if (typeof nowIso !== 'string' || !isZonedIsoDateTime(nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const escalated = record.escalated === undefined ? false : record.escalated;
  if (typeof escalated !== 'boolean') return { ok: false, reason: 'invalid-input' };
  const conditionRead = readConditionField(record);
  if (!conditionRead.ok) return conditionRead;
  const condition = conditionRead.condition;
  if (condition === null) return { ok: false, reason: 'invalid-input' };
  if (Date.parse(nowIso) < Date.parse(condition.lastVerdictAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  // A replay of an older ask must not rewind the backoff anchor: refuse an ask dated
  // before the stored one so the 1h / 4h / 24h hold keeps its original endpoint.
  if (condition.lastAskedAtIso !== null && Date.parse(nowIso) < Date.parse(condition.lastAskedAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (!isActiveState(condition.state)) return { ok: false, reason: 'invalid-transition' };
  return {
    ok: true,
    condition: {
      ...condition,
      askCount: condition.askCount + 1,
      lastAskedAtIso: nowIso,
      lastAskedSignature: askedSignature,
    },
    notify: escalated ? 'escalate' : null,
  };
}

/**
 * `shouldAskDoctorForAdvisory(input, isProxy)` decides whether a doctor model call is
 * due: on the initial opening, on a material-signature change, when the 1h / 4h / 24h
 * backoff has elapsed, or when a new playbook result was recorded since the last ask.
 * Input is `{ condition, currentSignature, nowIso }`. Never throws.
 */
export function shouldAskDoctorForAdvisory(input: unknown, isProxy: IsProxy): AdvisoryAskDecision {
  if (!hasUsableDetector(isProxy)) return { ok: false, reason: 'invalid-input' };
  const read = readSnapshotRecord(input, isProxy, ['condition', 'currentSignature', 'nowIso'], []);
  if (!read.ok) return read;
  const record = read.record;
  const currentSignature = record.currentSignature;
  if (typeof currentSignature !== 'string' || !SIGNATURE_PATTERN.test(currentSignature)) {
    return { ok: false, reason: 'invalid-signature' };
  }
  const nowIso = record.nowIso;
  if (typeof nowIso !== 'string' || !isZonedIsoDateTime(nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const conditionRead = readConditionField(record);
  if (!conditionRead.ok) return conditionRead;
  const condition = conditionRead.condition;
  if (condition === null || !isActiveState(condition.state)) {
    return { ok: true, ask: false, reason: 'not-open' };
  }
  if (Date.parse(nowIso) < Date.parse(condition.lastVerdictAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (condition.lastAskedAtIso !== null && Date.parse(nowIso) < Date.parse(condition.lastAskedAtIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  if (condition.lastAskedAtIso === null || condition.askCount === 0) {
    return { ok: true, ask: true, reason: 'initial-open' };
  }
  if (currentSignature !== condition.lastAskedSignature) {
    return { ok: true, ask: true, reason: 'signature-changed' };
  }
  if (
    condition.playbookResultAtIso !== null &&
    condition.lastAskedAtIso !== null &&
    Date.parse(condition.playbookResultAtIso) > Date.parse(condition.lastAskedAtIso)
  ) {
    return { ok: true, ask: true, reason: 'playbook-result' };
  }
  const backoffMs = condition.askCount <= 1
    ? ADVISORY_BACKOFF_MS[0]
    : condition.askCount === 2
      ? ADVISORY_BACKOFF_MS[1]
      : ADVISORY_BACKOFF_MS[2];
  if (condition.lastAskedAtIso !== null && Date.parse(nowIso) - Date.parse(condition.lastAskedAtIso) >= backoffMs) {
    return { ok: true, ask: true, reason: 'backoff-due' };
  }
  return { ok: true, ask: false, reason: 'backoff-hold' };
}
