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
export const DOCTOR_ACTION_MENU = ['DA-resume', 'DA-gc', 'DA-orphan-label', 'DA-dup-driver', 'none'] as const;

export type DoctorSuggestedAction = (typeof DOCTOR_ACTION_MENU)[number];

export const DEFAULT_DOCTOR_DEBOUNCE_MINUTES = 30;
export const MAX_DOCTOR_DEBOUNCE_MINUTES = 10_080;
export const MAX_EXCERPT_BYTES = 1024;
export const MAX_EXCERPTS = 8;
export const MAX_BUNDLE_BYTES = 8192;
export const MAX_CATEGORY_LENGTH = 64;
export const MAX_SUMMARY_LENGTH = 280;
/** At most this many recent findings are read by the debounce rule. */
export const MAX_RECENT_FINDINGS = 64;

export type DoctorRefusalReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'invalid-invariant-id'
  | 'invalid-timestamp'
  | 'too-many-excerpts'
  | 'secret-detected'
  | 'out-of-menu-action'
  | 'invalid-confidence'
  | 'invalid-category'
  | 'invalid-summary'
  | 'invalid-debounce-window';

/** What the diagnosis seat is shown: ids, times and redacted, byte-capped excerpts only. */
export interface DoctorEvidenceBundle {
  readonly invariantId: InvariantId;
  readonly observedAt: string;
  readonly excerpts: readonly string[];
  readonly evidenceDigest: string;
}

export type DoctorEvidenceBundleResult =
  | { readonly ok: true; readonly bundle: DoctorEvidenceBundle }
  | { readonly ok: false; readonly reason: DoctorRefusalReason };

export type DoctorTriggerResult =
  | { readonly ok: true; readonly trigger: boolean; readonly reason: 'due' | 'debounced' }
  | { readonly ok: false; readonly reason: DoctorRefusalReason };

export interface DoctorDiagnosis {
  readonly category: string;
  readonly confidence: number;
  readonly action: DoctorSuggestedAction;
  readonly summary: string;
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
 * A deterministic 16-hex digest of the invariant id and the redacted excerpts. Digit runs are
 * normalised so a changing time or count does not defeat the debounce.
 */
export function computeEvidenceDigest(invariantId: string, excerpts: readonly string[]): string {
  const material = [invariantId, ...excerpts.map((excerpt) => excerpt.replace(/[0-9]+/g, '#'))].join('\u0000');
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
    const read = readRecord(input, isProxy, BUNDLE_LIMITS, ['id', 'observedAt', 'evidence'], []);
    if (!read.ok) {
      return read;
    }
    const { id, observedAt, evidence } = read.record;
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
    let total = 0;
    for (const excerpt of excerpts) {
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
      }),
    };
  } catch {
    return { ok: false, reason: 'hostile-input' };
  }
}

/**
 * The debounce rule: the same invariant with the same evidence digest does not trigger again
 * inside `debounceMinutes` of its last recorded finding. `params` is
 * `{ invariantId, evidenceDigest, nowIso, debounceMinutes?, recentFindings }`. Never throws.
 */
export function shouldTriggerDoctorDiagnosis(params: unknown, isProxy?: IsProxy): DoctorTriggerResult {
  try {
    const read = readRecord(
      params,
      isProxy,
      TRIGGER_LIMITS,
      ['invariantId', 'evidenceDigest', 'nowIso', 'recentFindings'],
      ['debounceMinutes'],
    );
    if (!read.ok) {
      return read;
    }
    const { invariantId, evidenceDigest, nowIso, recentFindings } = read.record;
    const debounceMinutes = Object.hasOwn(read.record, 'debounceMinutes')
      ? read.record.debounceMinutes
      : DEFAULT_DOCTOR_DEBOUNCE_MINUTES;
    if (!isInvariantId(invariantId)) {
      return { ok: false, reason: 'invalid-invariant-id' };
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
    const windowMs = debounceMinutes * 60_000;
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
      if (finding.invariantId !== invariantId || finding.evidenceDigest !== evidenceDigest) {
        continue;
      }
      const age = nowMs - Date.parse(finding.recordedAtIso);
      if (age >= 0 && age < windowMs) {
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
export function parseDoctorDiagnosisAnswer(rawAnswer: unknown, isProxy?: IsProxy): DoctorAnswerResult {
  try {
    const read = readRecord(rawAnswer, isProxy, ANSWER_LIMITS, ['category', 'confidence', 'action', 'summary'], []);
    if (!read.ok) {
      return { ok: false, escalate: true, reason: read.reason };
    }
    const { category, confidence, action, summary } = read.record;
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
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return { ok: false, escalate: true, reason: 'invalid-confidence' };
    }
    if (typeof action !== 'string' || !(DOCTOR_ACTION_MENU as readonly string[]).includes(action)) {
      return { ok: false, escalate: true, reason: 'out-of-menu-action' };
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
        category,
        confidence,
        action: action as DoctorSuggestedAction,
        summary: cleanSummary,
      }),
    };
  } catch {
    return { ok: false, escalate: true, reason: 'hostile-input' };
  }
}
