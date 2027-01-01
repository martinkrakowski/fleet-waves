/**
 * The Invariant Doctor's pure domain (DX1): bounded, redacted evidence bundles,
 * the per-(invariant, evidence digest) debounce, and the schema check of the
 * diagnosis answer against a closed action menu. Suggest-only: nothing here
 * names a way to change run state or a process. Untrusted input is read once
 * through the shared descriptor-based snapshot, so no getter and no Proxy trap
 * ever runs, and no refusal echoes the rejected value. An answer that cannot
 * be parsed, is outside the menu, or carries a secret shape is an escalation,
 * never an action.
 */

import {
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataSnapshot,
} from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { INVARIANT_IDS, type InvariantId } from './invariant-checks.js';

/** The closed menu of actions the diagnosis may suggest. Nothing here executes any of them. */
export const DOCTOR_ACTION_MENU = ['DA-resume', 'DA-gc', 'DA-orphan-label', 'DA-dup-driver', 'DA-inspect-host', 'none'] as const;

export type DoctorSuggestedAction = (typeof DOCTOR_ACTION_MENU)[number];

/**
 * Fixed static checklist shown beside a `DA-inspect-host` suggestion: what a person looks at on the
 * lane host. No host name, path, command line or credential, and nothing here is executed.
 */
export const INSPECT_HOST_CHECKLIST = "Check disk space, memory and swap, the lane server's health, stale locks and clock drift.";

/**
 * What each action is, in the doctor's own words and in the order of the menu. The text is shown to the
 * diagnosis seat; the preconditions are what a later executor must re-check, never what the seat asserts.
 */
export const DOCTOR_ACTION_GLOSSARY: Readonly<Record<DoctorSuggestedAction, { readonly definition: string; readonly preconditions: string }>> =
  Object.freeze({
    'DA-resume': Object.freeze({
      definition: 'Resume one run parked as ambiguous or gate-unknown, once.',
      preconditions: "The decider's retry cap is not reached, no intent is pending and the run's own head is unchanged.",
    }),
    'DA-gc': Object.freeze({
      definition: "Re-run the worktree reaper's sweep (bounded, dry-run first, never forced).",
      preconditions: "The reaper's own guards are unchanged.",
    }),
    'DA-orphan-label': Object.freeze({
      definition: 'Queue removal of the orphan-PR label on a pull request whose run is live again.',
      preconditions: 'The run is live, the pull request is open and the label is present.',
    }),
    'DA-dup-driver': Object.freeze({
      definition: 'Stop a conductor driver that is not the systemd unit, gracefully.',
      preconditions: "The unit is healthy and the target is not the unit's main process.",
    }),
    'DA-inspect-host': Object.freeze({
      definition: 'Ask a person to inspect the lane host (load, gate slots, remote-call latency); nothing is run.',
      preconditions: 'None; a person decides.',
    }),
    none: Object.freeze({
      definition: 'Suggest nothing: the failure needs a person, or no listed action clearly fits.',
      preconditions: 'None.',
    }),
  });

/**
 * One line per invariant of the CODE's numbering (not the planning document's): what it checks and what a
 * failure usually means. The seat is told this so it does not guess what an id stands for.
 */
export const INVARIANT_GLOSSARY: Readonly<Record<InvariantId, string>> = Object.freeze({
  INV1: 'Checks runs sitting in the gating phase too long (or with no gate job); a run whose gate is queued for a host gate slot is not counted as stalled, and a run whose newest gate job is running and started inside the stall window is exempt; fails when too many are stalled, usually a wedged gate, a lost job or a full host; a finished, dead or lost job is never exempt.',
  INV2: 'Checks worktree capacity against active runs; fails when the free margin is below the required one, usually leaked or unreaped worktrees.',
  INV3: 'Checks free disk on each configured root; fails when a root is below its minimum, usually build artefacts or worktrees filling the volume.',
  INV4: 'Checks the paid-seat credit balance; fails when it is below the minimum, which only a person can top up.',
  INV5: 'Checks each seat error rate over enough samples; fails when a seat errors too often, usually a provider outage, a quota or a bad key.',
  INV6: 'Checks driver restarts inside the window; fails when there are too many, usually a crash loop or a duplicate supervisor.',
  INV7: 'Checks the driver lease while runs are active; fails when the lease is absent, or has lapsed longer than expected between passes, usually a dead or duplicated driver.',
  INV8: 'Checks the halt marker; fails when it cannot be read, usually a damaged or permission-broken state file (a deliberate halt is not a failure).',
  INV9: 'Checks journal integrity; fails when any record is corrupt, usually a truncated write or a manual edit, or when the fence-mark file of the run journal is three quarters full, usually too many unfinished runs.',
  INV10: 'Checks that each active run (running, gating, collecting, fixing) has its worktree on its recorded host; fails when one is missing, or never recorded past the grace window, usually a reaped or never-created worktree under a run that is still marked active.',
  INV11: 'Checks conductor pass duration; fails when the median of the recent passes, or any one of them, is over its limit; the evidence names the slowest phase and its remote call count, usually per-call ssh probes or a slow forge.',
  INV12: 'Checks that every configured seat chain still has usable seats; fails when a chain names a seat that does not exist, is marked unhealthy or has no declared tool, and is an error when no seat in the chain is usable, usually a retired seat left in the installation file.',
  INV13: 'Checks that the worktree reaper is enabled; fails when the installation has no reaper section or disables it, so finished worktrees are never collected and the volume fills.',
  INV14: 'Checks that the conductor has active runs while work is waiting; fails when no run has been active for the configured minutes while a unit is parked, held or queued, and the evidence names the blocking category (parked-awaiting-rescue, held, queued-not-dispatched or unknown).',
  INV15: 'Checks the Tier 2 runs waiting on the pre-merge review; fails when one has waited longer than the configured minutes, usually a pre-merge seat that never answered or a receipt that was never read.',
  INV16: 'Checks the parked runs; fails when more runs than the configured maximum have been parked longer than the configured minutes, usually runs left parked with no one rescuing them.',
  INV17: 'Checks the base branch head commit against its required checks on the forge; fails when a required check is red, usually a broken commit on the default branch, and is unknown when the forge cannot answer.',
  INV18: 'Checks the recent gate failures; fails when one failure signature appears in at least the configured number of different runs inside the window, usually a test or a check that fails on the lane hosts whatever the change, so fix rounds cannot clear it.',
  INV19: 'Checks the run telemetry export; fails when spans are pending and none was exported for the configured minutes, usually a sender timer that is off, a wrong endpoint or token, or a collector that is down.',
  INV21: 'Checks the writes under a state or config root the installation retired; fails when any path class under such a root was written, usually a tool that still points at the old root, and is unknown while the marker that arms the watch is absent.',
  INV22: 'Checks the stored advisories for one stuck too long in its state; fails when an advisory has been open without acknowledgement for more than the configured minutes, or acting for more than its own limit without recovering, usually a condition no one answered or a playbook run that never settled; acknowledged, recovered and stale advisories never count.',
  INV23: 'Checks the scheduled jobs of the hosts against the list the operator keeps; fails when a job keeps failing, only skips, is on or off against the list, runs without being listed or needs a job that is off, and is unknown when the list cannot be read or a listed host was not checked.',
  INV24: 'Checks the approved work orders that nothing will start; fails at once for one whose prerequisite can never finish or whose start was refused for its brief, and after the configured minutes for one whose prerequisites all merged but that no run picked up, usually a stopped prerequisite with no successor or a start that was missed.',
  INV25: 'Checks the recent review results for reviewer silence; fails when any review-stage reviewer seat — brief-check or code-review, not a pre-merge reviewer — has at least 5 unanswered attempts over at least 15 minutes across at least 2 runs, usually a seat that never picked the review up or a runner that kept returning it busy.',
});

/** What a failure of each check may be answered with. Anything else becomes an escalation. */
export const INVARIANT_ALLOWED_ACTIONS: Readonly<Record<InvariantId, readonly DoctorSuggestedAction[]>> = Object.freeze({
  INV1: Object.freeze(['DA-resume', 'DA-orphan-label', 'DA-inspect-host', 'none'] as const),
  INV2: Object.freeze(['DA-gc', 'none'] as const),
  INV3: Object.freeze(['DA-gc', 'none'] as const),
  INV4: Object.freeze(['none'] as const),
  INV5: Object.freeze(['none'] as const),
  INV6: Object.freeze(['none'] as const),
  INV7: Object.freeze(['DA-dup-driver', 'none'] as const),
  INV8: Object.freeze(['none'] as const),
  INV9: Object.freeze(['none'] as const),
  INV10: Object.freeze(['none'] as const),
  INV11: Object.freeze(['DA-inspect-host', 'none'] as const),
  INV12: Object.freeze(['none'] as const),
  INV13: Object.freeze(['none'] as const),
  INV14: Object.freeze(['none'] as const),
  INV15: Object.freeze(['none'] as const),
  INV16: Object.freeze(['none'] as const),
  INV17: Object.freeze(['none'] as const),
  INV18: Object.freeze(['none'] as const),
  INV19: Object.freeze(['none'] as const),
  INV21: Object.freeze(['none'] as const),
  INV22: Object.freeze(['none'] as const),
  INV23: Object.freeze(['none'] as const),
  INV24: Object.freeze(['none'] as const),
  INV25: Object.freeze(['none'] as const),
});

/** The evidence marker the sentinel puts on a check that has been blind (unknown) for many runs. */
export const PROBE_UNAVAILABLE_MARKER = 'kind:probe-unavailable';

/** True when the failure is "the check cannot see", not "the check saw a problem". */
export function isBlindDrivenEvidence(excerpts: readonly string[]): boolean {
  return excerpts.some((excerpt) => excerpt === PROBE_UNAVAILABLE_MARKER);
}

/** The actions a diagnosis of this failure may name. A blind check allows only `none`: nothing was observed to act on. */
export function allowedDoctorActions(invariantId: InvariantId, blindDriven: boolean): readonly DoctorSuggestedAction[] {
  return blindDriven ? ['none'] : INVARIANT_ALLOWED_ACTIONS[invariantId];
}

/** The closed set of diagnosis categories; the seat must choose one. */
export const DOCTOR_CATEGORIES = [
  'stalled-gate',
  'worktree-capacity',
  'disk-low',
  'credit-low',
  'seat-errors',
  'driver-restarts',
  'driver-lease',
  'halt-marker',
  'journal-corruption',
  'slow-pass',
  'probe-unavailable',
  'premerge-pending-stall',
  'parked-runs-threshold',
  'default-branch-ci',
  'transient',
  'unknown',
] as const;

export type DoctorCategory = (typeof DOCTOR_CATEGORIES)[number];

/** The closed set of read-only checks a person may be pointed at next; the seat must choose one. */
export const DOCTOR_NEXT_CHECKS = [
  'none',
  'check-gate-slots',
  'check-host-load',
  'check-ssh-latency',
  'check-forge-status',
  'check-worktrees',
  'check-driver-lease',
  'check-seat-health',
  'check-disk-space',
] as const;

export type DoctorNextCheck = (typeof DOCTOR_NEXT_CHECKS)[number];

export const MAX_VERDICT_HISTORY = 12;

export const DEFAULT_DOCTOR_DEBOUNCE_MINUTES = 30;
/** How long the same check with an unchanged evidence digest stays quiet (policy; 6 h default, 30 min to 24 h). */
export const DEFAULT_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES = 360;
export const MIN_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES = 30;
export const MAX_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES = 1440;
export const MAX_DOCTOR_DEBOUNCE_MINUTES = 10_080;
export const MAX_EXCERPT_BYTES = 1024;
export const MAX_EXCERPTS = 8;
export const MAX_BUNDLE_BYTES = 8192;
export const MAX_CATEGORY_LENGTH = 64;
export const MAX_SUMMARY_LENGTH = 280;
/** At most this many recent findings are read by the debounce rule. */
export const MAX_RECENT_FINDINGS = 64;
/** At most this many prior finding summaries of the same check are shown to the diagnosis seat. */
export const MAX_PRIOR_FINDINGS = 3;

export type DoctorRefusalReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'invalid-invariant-id'
  | 'invalid-timestamp'
  | 'too-many-excerpts'
  | 'secret-detected'
  | 'out-of-menu-action'
  | 'disallowed-action'
  | 'invalid-confidence'
  | 'invalid-category'
  | 'invalid-next-check'
  | 'invalid-summary'
  | 'invalid-debounce-window';

/** What the diagnosis seat is shown: ids, times and redacted, byte-capped excerpts only. */
export interface DoctorEvidenceBundle {
  readonly invariantId: InvariantId;
  readonly observedAt: string;
  readonly excerpts: readonly string[];
  readonly evidenceDigest: string;
  /** The check's recent verdicts, oldest first, codes only; absent when none were read. */
  readonly verdictHistory?: readonly DoctorVerdictCode[];
  /** Summaries of the check's most recent earlier diagnoses, newest first, redacted; absent when none. */
  readonly priorFindings?: readonly string[];
}

export type DoctorVerdictCode = 'ok' | 'fail' | 'unknown';
const VERDICT_CODES: readonly string[] = ['ok', 'fail', 'unknown'];

export type DoctorEvidenceBundleResult =
  | { readonly ok: true; readonly bundle: DoctorEvidenceBundle }
  | { readonly ok: false; readonly reason: DoctorRefusalReason };

export type DoctorTriggerResult =
  | { readonly ok: true; readonly trigger: boolean; readonly reason: 'due' | 'debounced' }
  | { readonly ok: false; readonly reason: DoctorRefusalReason };

export interface DoctorDiagnosis {
  readonly category: DoctorCategory;
  readonly confidence: number;
  readonly action: DoctorSuggestedAction;
  readonly nextCheck: DoctorNextCheck;
  readonly summary: string;
}

/** What the answer is judged against: the failed check and whether it failed by being blind. */
export interface DoctorAnswerContext {
  readonly invariantId: InvariantId;
  readonly blindDriven: boolean;
}

export type DoctorAnswerResult =
  | { readonly ok: true; readonly diagnosis: DoctorDiagnosis }
  | { readonly ok: false; readonly escalate: true; readonly reason: DoctorRefusalReason };

const ENCODER = new TextEncoder();
const NO_DETECTOR: IsProxy = () => false;

const BUNDLE_LIMITS = { maxDepth: 4, maxKeys: 16, maxArrayLength: 16, maxNodes: 256, maxStringLength: 16_384 } as const;
const TRIGGER_LIMITS = { maxDepth: 4, maxKeys: 16, maxArrayLength: 64, maxNodes: 1024, maxStringLength: 256 } as const;
const ANSWER_LIMITS = { maxDepth: 3, maxKeys: 8, maxArrayLength: 8, maxNodes: 64, maxStringLength: 4096 } as const;

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const DIGEST_PATTERN = /^[0-9a-f]{16}$/;
// eslint-disable-next-line no-control-regex -- the cleaner's job is replacing control characters
const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f]+/g;
// eslint-disable-next-line no-control-regex -- the screen's job is detecting control characters
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const DIFF_HEADER = /^(?:diff --git |--- [ab]\/|\+\+\+ [ab]\/|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m;
const FENCED_CODE_BLOCK = /```|~~~/;
const WORKTREE_SEGMENT = /(?:^|[^A-Za-z0-9._-])\.worktrees\/|(?:^|[^A-Za-z0-9._-])worktrees\/[A-Za-z0-9._-]+/;

const CLIENT_CONTENT_MARKER = '[withheld: client-content]';

function refusalFor(snapshot: Extract<PlainDataSnapshot, { ok: false }>): DoctorRefusalReason {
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

/** A frozen plain record snapshot with exactly the allowed keys (the required ones present). */
function readRecord(
  input: unknown,
  isProxy: IsProxy | undefined,
  limits: Partial<PlainDataLimits>,
  required: readonly string[],
  optional: readonly string[],
): { readonly ok: true; readonly record: Record<string, unknown> } | { readonly ok: false; readonly reason: DoctorRefusalReason } {
  const snapshot = snapshotPlainData(input, isProxy ?? NO_DETECTOR, limits);
  if (!snapshot.ok) {
    return { ok: false, reason: refusalFor(snapshot) };
  }
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (POLLUTING_KEYS.includes(key)) {
      return { ok: false, reason: 'hostile-input' };
    }
    if (!required.includes(key) && !optional.includes(key)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }
  for (const key of required) {
    if (!keys.includes(key)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }
  return { ok: true, record };
}

export function isInvariantId(value: unknown): value is InvariantId {
  return typeof value === 'string' && (INVARIANT_IDS as readonly string[]).includes(value);
}

/** The name of the first secret rule matching `text`, or null. Never returns matched text. */
function secretRuleName(text: string): string | null {
  const squeezed = text.replace(/\s+/g, '');
  for (const rule of LANE_DIFF_SECRET_PATTERNS) {
    if (rule.regex.test(text) || rule.regex.test(squeezed)) {
      return rule.name;
    }
  }
  return containsSecretShape(text) || containsSecretShape(squeezed) ? 'secret-shape' : null;
}

function hasClientContent(text: string): boolean {
  return DIFF_HEADER.test(text) || FENCED_CODE_BLOCK.test(text) || WORKTREE_SEGMENT.test(text);
}

/** The longest prefix of `text` that fits `maxBytes` of UTF-8, cut on a code-point boundary. */
function cutToBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const char of text) {
    const size = ENCODER.encode(char).length;
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    out += char;
  }
  return out;
}

function byteLength(text: string): number {
  return ENCODER.encode(text).length;
}

/**
 * Redacts and byte-caps one prior finding summary for direct adapter input: client content and
 * secret shapes are replaced by a marker, never echoed, before the value can reach a prompt.
 */
export function sanitizePriorFindingSummary(raw: string): string {
  return cutToBytes(redactExcerpt(raw), MAX_SUMMARY_LENGTH);
}

/** Redacts one excerpt: client content and secret shapes are replaced by a marker, never echoed. */
function redactExcerpt(raw: string): string {
  if (hasClientContent(raw)) {
    return CLIENT_CONTENT_MARKER;
  }
  const rule = secretRuleName(raw);
  if (rule !== null) {
    return `[withheld: secret-shaped (${rule})]`;
  }
  const cleaned = raw.replace(CONTROL_RUN, ' ').trim();
  // The cut can only shorten a clean string, so it cannot introduce a pattern.
  return cutToBytes(cleaned, MAX_EXCERPT_BYTES);
}

/** 32-bit FNV-1a over UTF-16 code units from the given offset basis. */
function fnv1a32(text: string, basis: number): number {
  let hash = basis >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * The magnitude bucket of one run of digits: `#0`, `#1-4`, `#5-19`, `#20-99` or `#100+`. A small count shift
 * stays in its bucket, so it does not defeat the debounce, while an order-of-magnitude change does.
 */
export function bucketDigitRun(digits: string): string {
  const value = Number(digits);
  if (value === 0) {
    return '#0';
  }
  if (value <= 4) {
    return '#1-4';
  }
  if (value <= 19) {
    return '#5-19';
  }
  if (value <= 99) {
    return '#20-99';
  }
  return '#100+';
}

/**
 * A deterministic 16-hex digest of the invariant id and the redacted excerpts. Digit runs are
 * bucketed by magnitude so a changing time or a small count does not defeat the debounce.
 */
export function computeEvidenceDigest(invariantId: string, excerpts: readonly string[]): string {
  const material = [invariantId, ...excerpts.map((excerpt) => excerpt.replace(/[0-9]+/g, bucketDigitRun))].join('\u0000');
  const high = fnv1a32(material, 0x811c9dc5).toString(16).padStart(8, '0');
  const low = fnv1a32(material, 0x9e3779b9).toString(16).padStart(8, '0');
  return `${high}${low}`;
}

/**
 * Builds the bundle the diagnosis seat may see. `input` is `{ id, observedAt, evidence }`.
 * Every excerpt is screened for client content and secret shapes, control characters are
 * stripped, each excerpt is cut to `MAX_EXCERPT_BYTES` and the redacted total is held to
 * `MAX_BUNDLE_BYTES`. Never throws.
 */
export function buildDoctorEvidenceBundle(input: unknown, isProxy?: IsProxy): DoctorEvidenceBundleResult {
  try {
    const read = readRecord(input, isProxy, BUNDLE_LIMITS, ['id', 'observedAt', 'evidence'], ['verdictHistory', 'priorFindings']);
    if (!read.ok) {
      return read;
    }
    const { id, observedAt, evidence } = read.record;
    const history = Object.hasOwn(read.record, 'verdictHistory') ? read.record.verdictHistory : undefined;
    if (
      history !== undefined &&
      (!Array.isArray(history) ||
        history.length > MAX_VERDICT_HISTORY ||
        !history.every((verdict) => typeof verdict === 'string' && VERDICT_CODES.includes(verdict)))
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    const priors = Object.hasOwn(read.record, 'priorFindings') ? read.record.priorFindings : undefined;
    if (
      priors !== undefined &&
      (!Array.isArray(priors) ||
        priors.length > MAX_PRIOR_FINDINGS ||
        !priors.every((summary) => typeof summary === 'string'))
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (!isInvariantId(id)) {
      return { ok: false, reason: 'invalid-invariant-id' };
    }
    if (!isZonedIsoDateTime(observedAt)) {
      return { ok: false, reason: 'invalid-timestamp' };
    }
    if (!Array.isArray(evidence)) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (evidence.length > MAX_EXCERPTS) {
      return { ok: false, reason: 'too-many-excerpts' };
    }
    const excerpts: string[] = [];
    for (const item of evidence) {
      if (typeof item !== 'string') {
        return { ok: false, reason: 'invalid-input' };
      }
      excerpts.push(redactExcerpt(item));
    }
    const priorFindings = ((priors ?? []) as readonly string[]).map((summary) => cutToBytes(redactExcerpt(summary), MAX_SUMMARY_LENGTH));
    let total = 0;
    for (const excerpt of [...excerpts, ...priorFindings]) {
      total += byteLength(excerpt);
    }
    if (total > MAX_BUNDLE_BYTES) {
      return { ok: false, reason: 'too-many-excerpts' };
    }
    return {
      ok: true,
      bundle: Object.freeze({
        invariantId: id,
        observedAt,
        excerpts: Object.freeze(excerpts),
        evidenceDigest: computeEvidenceDigest(id, excerpts),
        ...(history === undefined || history.length === 0
          ? {}
          : { verdictHistory: Object.freeze([...(history as readonly DoctorVerdictCode[])]) }),
        ...(priorFindings.length === 0 ? {} : { priorFindings: Object.freeze(priorFindings) }),
      }),
    };
  } catch {
    return { ok: false, reason: 'hostile-input' };
  }
}

/**
 * The debounce rule, per invariant. A finding with the SAME evidence digest keeps the check quiet for
 * `unchangedDebounceMinutes` (long: nothing changed, so a repeat diagnosis adds nothing); a finding with a
 * DIFFERENT digest never holds it back: a changed digest triggers at once. `params` is
 * `{ invariantId, evidenceDigest, nowIso, debounceMinutes?, unchangedDebounceMinutes?, recentFindings }`
 * and `recentFindings` holds this invariant's findings of any digest. Never throws.
 */
export function shouldTriggerDoctorDiagnosis(params: unknown, isProxy?: IsProxy): DoctorTriggerResult {
  try {
    const read = readRecord(
      params,
      isProxy,
      TRIGGER_LIMITS,
      ['invariantId', 'evidenceDigest', 'nowIso', 'recentFindings'],
      ['debounceMinutes', 'unchangedDebounceMinutes'],
    );
    if (!read.ok) {
      return read;
    }
    const { invariantId, evidenceDigest, nowIso, recentFindings } = read.record;
    const debounceMinutes = Object.hasOwn(read.record, 'debounceMinutes')
      ? read.record.debounceMinutes
      : DEFAULT_DOCTOR_DEBOUNCE_MINUTES;
    const unchangedMinutes = Object.hasOwn(read.record, 'unchangedDebounceMinutes')
      ? read.record.unchangedDebounceMinutes
      : DEFAULT_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES;
    if (!isInvariantId(invariantId)) {
      return { ok: false, reason: 'invalid-invariant-id' };
    }
    if (
      typeof unchangedMinutes !== 'number' ||
      !Number.isSafeInteger(unchangedMinutes) ||
      unchangedMinutes < MIN_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES ||
      unchangedMinutes > MAX_DOCTOR_UNCHANGED_DEBOUNCE_MINUTES
    ) {
      return { ok: false, reason: 'invalid-debounce-window' };
    }
    if (typeof evidenceDigest !== 'string' || !DIGEST_PATTERN.test(evidenceDigest)) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (!isZonedIsoDateTime(nowIso)) {
      return { ok: false, reason: 'invalid-timestamp' };
    }
    if (
      typeof debounceMinutes !== 'number' ||
      !Number.isSafeInteger(debounceMinutes) ||
      debounceMinutes < 0 ||
      debounceMinutes > MAX_DOCTOR_DEBOUNCE_MINUTES
    ) {
      return { ok: false, reason: 'invalid-debounce-window' };
    }
    if (!Array.isArray(recentFindings) || recentFindings.length > MAX_RECENT_FINDINGS) {
      return { ok: false, reason: 'invalid-input' };
    }
    const nowMs = Date.parse(nowIso);
    const unchangedWindowMs = Math.max(unchangedMinutes, debounceMinutes) * 60_000;
    let debounced = false;
    for (const entry of recentFindings) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return { ok: false, reason: 'invalid-input' };
      }
      const finding = entry as Record<string, unknown>;
      const keys = Object.keys(finding);
      if (
        keys.length !== 3 ||
        !keys.every((key) => key === 'invariantId' || key === 'evidenceDigest' || key === 'recordedAtIso')
      ) {
        return { ok: false, reason: 'invalid-input' };
      }
      if (!isInvariantId(finding.invariantId) || typeof finding.evidenceDigest !== 'string') {
        return { ok: false, reason: 'invalid-input' };
      }
      if (!isZonedIsoDateTime(finding.recordedAtIso)) {
        return { ok: false, reason: 'invalid-timestamp' };
      }
      if (finding.invariantId !== invariantId) {
        continue;
      }
      if (finding.evidenceDigest !== evidenceDigest) {
        continue;
      }
      const age = nowMs - Date.parse(finding.recordedAtIso);
      if (age >= 0 && age < unchangedWindowMs) {
        debounced = true;
      }
    }
    return debounced ? { ok: true, trigger: false, reason: 'debounced' } : { ok: true, trigger: true, reason: 'due' };
  } catch {
    return { ok: false, reason: 'hostile-input' };
  }
}

/** Screens a model-written string: 'secret', 'client' or null. */
function screenText(text: string): 'secret' | 'client' | null {
  if (secretRuleName(text) !== null) {
    return 'secret';
  }
  return hasClientContent(text) ? 'client' : null;
}

/**
 * Validates the diagnosis answer against the schema and the closed menu. An answer that is
 * unreadable, hostile, outside the menu or secret-bearing is an escalation, never an action.
 * Never throws and never echoes the answer.
 */
export function parseDoctorDiagnosisAnswer(
  rawAnswer: unknown,
  context: DoctorAnswerContext,
  isProxy?: IsProxy,
): DoctorAnswerResult {
  try {
    const read = readRecord(rawAnswer, isProxy, ANSWER_LIMITS, ['category', 'confidence', 'action', 'summary'], ['nextCheck']);
    if (!read.ok) {
      return { ok: false, escalate: true, reason: read.reason };
    }
    const { category, confidence, action, summary, nextCheck } = read.record;
    if (
      typeof category !== 'string' ||
      category.length === 0 ||
      category.length > MAX_CATEGORY_LENGTH ||
      HAS_CONTROL.test(category)
    ) {
      return { ok: false, escalate: true, reason: 'invalid-category' };
    }
    const categoryScreen = screenText(category);
    if (categoryScreen === 'secret') {
      return { ok: false, escalate: true, reason: 'secret-detected' };
    }
    if (categoryScreen === 'client') {
      return { ok: false, escalate: true, reason: 'invalid-category' };
    }
    if (!(DOCTOR_CATEGORIES as readonly string[]).includes(category)) {
      return { ok: false, escalate: true, reason: 'invalid-category' };
    }
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return { ok: false, escalate: true, reason: 'invalid-confidence' };
    }
    if (typeof action !== 'string' || !(DOCTOR_ACTION_MENU as readonly string[]).includes(action)) {
      return { ok: false, escalate: true, reason: 'out-of-menu-action' };
    }
    if (!isInvariantId(context?.invariantId)) {
      return { ok: false, escalate: true, reason: 'invalid-invariant-id' };
    }
    if (!allowedDoctorActions(context.invariantId, context.blindDriven === true).includes(action as DoctorSuggestedAction)) {
      return { ok: false, escalate: true, reason: 'disallowed-action' };
    }
    if (typeof nextCheck !== 'string' || !(DOCTOR_NEXT_CHECKS as readonly string[]).includes(nextCheck)) {
      return { ok: false, escalate: true, reason: 'invalid-next-check' };
    }
    if (context.blindDriven === true && category !== 'probe-unavailable') {
      return { ok: false, escalate: true, reason: 'invalid-category' };
    }
    if (typeof summary !== 'string') {
      return { ok: false, escalate: true, reason: 'invalid-summary' };
    }
    const summaryScreen = screenText(summary);
    if (summaryScreen === 'secret') {
      return { ok: false, escalate: true, reason: 'secret-detected' };
    }
    if (summaryScreen === 'client') {
      return { ok: false, escalate: true, reason: 'invalid-summary' };
    }
    const cleanSummary = summary.replace(CONTROL_RUN, ' ').trim();
    if (cleanSummary.length === 0 || cleanSummary.length > MAX_SUMMARY_LENGTH) {
      return { ok: false, escalate: true, reason: 'invalid-summary' };
    }
    return {
      ok: true,
      diagnosis: Object.freeze({
        category: category as DoctorCategory,
        confidence,
        action: action as DoctorSuggestedAction,
        nextCheck: nextCheck as DoctorNextCheck,
        summary: cleanSummary,
      }),
    };
  } catch {
    return { ok: false, escalate: true, reason: 'hostile-input' };
  }
}
