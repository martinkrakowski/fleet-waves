/**
 * Acceptance blocker kinds (auto-merge plan A11). A blocker's kind is data that
 * travels beside its display text, so no caller ever decides by parsing a
 * reason string. Only `ci-pending` means "not yet": every other kind is a
 * standing blocker. Pure: no Node or vendor import.
 */
export const ACCEPTANCE_BLOCKER_KINDS = [
  'ci-pending',
  'ci-failed',
  'threads-unresolved',
  'threads-unreadable',
  'review-missing',
  // CB21: a zero-finding review pass on a large domain/protected diff needs a second review on another reviewer seat.
  'second-review-required',
  'door',
  'stale',
  'other',
] as const;

export type AcceptanceBlockerKind = (typeof ACCEPTANCE_BLOCKER_KINDS)[number];

/** One blocker: its kind and the exact text acceptance has always shown. */
export interface AcceptanceBlocker {
  readonly kind: AcceptanceBlockerKind;
  readonly text: string;
}

export function isAcceptanceBlockerKind(value: unknown): value is AcceptanceBlockerKind {
  return typeof value === 'string' && (ACCEPTANCE_BLOCKER_KINDS as readonly string[]).includes(value);
}

/** A frozen blocker. */
export function acceptanceBlocker(kind: AcceptanceBlockerKind, text: string): AcceptanceBlocker {
  return Object.freeze({ kind, text });
}

/**
 * Fixed codes naming why acceptance did not pass, for a journal that keeps no text. The order is the priority: a
 * refusal with several blockers is named by the first of these it holds. `review-missing` is last, so a refusal
 * named by it holds no other blocker.
 */
export const ACCEPTANCE_BLOCKER_CODES = [
  'door',
  'finding-unresolved',
  'review-failed',
  'check-failed',
  'check-missing',
  'ci-failed',
  'ci-pending',
  'ci-unproven',
  'ci-required',
  'forge-head-unconfirmed',
  'threads-unresolved',
  'threads-unreadable',
  'review-not-independent',
  'review-unparseable',
  'review-diff-unreadable',
  'review-diff-empty',
  'second-review-required',
  'review-not-passed',
  'review-missing',
] as const;

export type AcceptanceBlockerCode = (typeof ACCEPTANCE_BLOCKER_CODES)[number];

/** A blocker that also carries its code. */
export interface CodedAcceptanceBlocker extends AcceptanceBlocker {
  readonly code: AcceptanceBlockerCode;
}

export function codedBlocker(code: AcceptanceBlockerCode, kind: AcceptanceBlockerKind, text: string): CodedAcceptanceBlocker {
  return Object.freeze({ code, kind, text });
}

/** The code that names a refusal holding these blockers, or undefined for none. */
export function namingBlockerCode(blockers: readonly CodedAcceptanceBlocker[]): AcceptanceBlockerCode | undefined {
  return ACCEPTANCE_BLOCKER_CODES.find((code) => blockers.some((blocker) => blocker.code === code));
}
