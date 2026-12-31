/**
 * Pure receipt policy lookup and head-pinned evaluation. Every unconfigured
 * combination and every unreadable input fails closed.
 */

export type ReviewReceiptKind = 'brief-check' | 'code-review' | 'pre-merge';
export type ReviewSeatClass = 'standard' | 'deep';
export type ReviewTier = 0 | 1 | 2;

export interface RequiredReceiptSpec {
  readonly kind: ReviewReceiptKind;
  readonly seatClass: ReviewSeatClass;
}

export interface ReceiptPolicyRule {
  readonly tier: ReviewTier;
  readonly kind: ReviewReceiptKind;
  readonly isChainHead: boolean;
  readonly required: readonly RequiredReceiptSpec[];
}

export interface ObservedReviewReceipt {
  readonly kind: ReviewReceiptKind;
  readonly seatClass: ReviewSeatClass;
  readonly headSha: string;
  readonly verdict: 'pass' | 'fail' | 'unknown';
}

export type RequiredReceiptsEvaluation =
  | { readonly satisfied: true; readonly missing: readonly [] }
  | {
      readonly satisfied: false;
      readonly missing: readonly RequiredReceiptSpec[];
      readonly reason: 'missing-receipts' | 'failed-receipts' | 'invalid-head' | 'invalid-input';
    };

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;

function rule(
  tier: ReviewTier,
  kind: ReviewReceiptKind,
  isChainHead: boolean,
  required: readonly RequiredReceiptSpec[],
): ReceiptPolicyRule {
  return { tier, kind, isChainHead, required };
}

export const DEFAULT_RECEIPT_POLICY: readonly ReceiptPolicyRule[] = [
  rule(0, 'brief-check', false, []),
  rule(0, 'brief-check', true, []),
  rule(0, 'code-review', false, []),
  rule(0, 'code-review', true, []),
  rule(0, 'pre-merge', false, []),
  rule(0, 'pre-merge', true, []),
  rule(1, 'brief-check', false, [{ kind: 'brief-check', seatClass: 'standard' }]),
  rule(1, 'brief-check', true, [{ kind: 'brief-check', seatClass: 'standard' }]),
  rule(1, 'code-review', false, [{ kind: 'code-review', seatClass: 'standard' }]),
  rule(1, 'code-review', true, [{ kind: 'code-review', seatClass: 'standard' }]),
  rule(1, 'pre-merge', false, [{ kind: 'pre-merge', seatClass: 'standard' }]),
  rule(1, 'pre-merge', true, [{ kind: 'pre-merge', seatClass: 'standard' }]),
  rule(2, 'brief-check', false, [{ kind: 'brief-check', seatClass: 'deep' }]),
  rule(2, 'brief-check', true, [{ kind: 'brief-check', seatClass: 'deep' }]),
  rule(2, 'code-review', false, [{ kind: 'code-review', seatClass: 'standard' }]),
  rule(2, 'code-review', true, [{ kind: 'code-review', seatClass: 'standard' }]),
  rule(2, 'pre-merge', false, [
    { kind: 'pre-merge', seatClass: 'standard' },
    { kind: 'pre-merge', seatClass: 'deep' },
  ]),
  rule(2, 'pre-merge', true, [{ kind: 'pre-merge', seatClass: 'deep' }]),
];

function specKey(spec: RequiredReceiptSpec): string {
  return `${spec.kind}\u0000${spec.seatClass}`;
}

export function requiredReceipts(
  tier: ReviewTier,
  kind: ReviewReceiptKind,
  isChainHead: boolean,
  policy: readonly ReceiptPolicyRule[] = DEFAULT_RECEIPT_POLICY,
): readonly RequiredReceiptSpec[] {
  if (!Array.isArray(policy)) {
    return [{ kind, seatClass: 'deep' }];
  }
  const seen = new Set<string>();
  const required: RequiredReceiptSpec[] = [];
  let matched = false;
  for (const entry of policy) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      entry.tier !== tier ||
      entry.kind !== kind ||
      entry.isChainHead !== isChainHead ||
      !Array.isArray(entry.required)
    ) {
      continue;
    }
    matched = true;
    for (const spec of entry.required) {
      const key = specKey(spec);
      if (!seen.has(key)) {
        seen.add(key);
        required.push({ kind: spec.kind, seatClass: spec.seatClass });
      }
    }
  }
  return matched ? required : [{ kind, seatClass: 'deep' }];
}

function isStringRecord(value: unknown, fields: readonly string[]): boolean {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return fields.every((field) => typeof record[field] === 'string');
}

function isStringField(value: unknown): boolean {
  return typeof value === 'string';
}

function specsValid(required: unknown): required is readonly RequiredReceiptSpec[] {
  if (!Array.isArray(required)) {
    return false;
  }
  return required.every((spec) => isStringRecord(spec, ['kind', 'seatClass']));
}

function receiptsValid(receipts: unknown): receipts is readonly ObservedReviewReceipt[] {
  if (!Array.isArray(receipts)) {
    return false;
  }
  return receipts.every((receipt) =>
    isStringRecord(receipt, ['kind', 'seatClass', 'headSha', 'verdict']),
  );
}

function copyMissing(required: unknown): readonly RequiredReceiptSpec[] {
  if (!Array.isArray(required)) {
    return [];
  }
  return required.filter((spec) => isStringRecord(spec, ['kind', 'seatClass'])).map((spec) => {
    const typed = spec as RequiredReceiptSpec;
    return { kind: typed.kind, seatClass: typed.seatClass };
  });
}

function verdictIsFailure(receipt: ObservedReviewReceipt): boolean {
  return receipt.verdict !== 'pass' && receipt.verdict !== 'unknown';
}

interface SpecOutcome {
  readonly missing: boolean;
  readonly failed: boolean;
}

function evaluateSpec(
  spec: RequiredReceiptSpec,
  receipts: readonly ObservedReviewReceipt[],
  expectedHead: string,
): SpecOutcome {
  let passed = false;
  let failed = false;
  for (const receipt of receipts) {
    const sameSpec = receipt.kind === spec.kind && receipt.seatClass === spec.seatClass;
    const sameHead = receipt.headSha.toLowerCase() === expectedHead;
    if (!sameSpec || !sameHead) {
      continue;
    }
    if (verdictIsFailure(receipt)) {
      failed = true;
    } else if (receipt.verdict === 'pass') {
      passed = true;
    }
  }
  if (failed) {
    return { missing: true, failed: true };
  }
  return { missing: !passed, failed: false };
}

export function evaluateRequiredReceipts(
  required: readonly RequiredReceiptSpec[],
  receipts: readonly ObservedReviewReceipt[],
  expectedHeadSha: string,
): RequiredReceiptsEvaluation {
  if (!isStringField(expectedHeadSha) || !HEAD_SHA_PATTERN.test(expectedHeadSha)) {
    return { satisfied: false, missing: copyMissing(required), reason: 'invalid-head' };
  }
  if (!specsValid(required) || !receiptsValid(receipts)) {
    return { satisfied: false, missing: copyMissing(required), reason: 'invalid-input' };
  }
  const expectedHead = expectedHeadSha.toLowerCase();
  const missing: RequiredReceiptSpec[] = [];
  let anyFailed = false;
  for (const spec of required) {
    const outcome = evaluateSpec(spec, receipts, expectedHead);
    if (outcome.missing) {
      missing.push({ kind: spec.kind, seatClass: spec.seatClass });
    }
    if (outcome.failed) {
      anyFailed = true;
    }
  }
  if (missing.length === 0) {
    return { satisfied: true, missing: [] };
  }
  return {
    satisfied: false,
    missing,
    reason: anyFailed ? 'failed-receipts' : 'missing-receipts',
  };
}
