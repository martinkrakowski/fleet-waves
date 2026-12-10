import type { FindingSeverity } from './evidence-records.js';

export const MAX_FINDING_CAUSE_COUNT = 1024;
export const MAX_FINDING_CAUSE_SUMMARY_LENGTH = 16384;

export const FINDING_CAUSE_CODES = [
  'missing-dependent-tests',
  'harness-gap',
  'lint',
  'design-key-mismatch',
  'wrong-source-of-value',
  'id-collision',
  'scope-widening',
  'other',
] as const;
export type FindingCauseCode = (typeof FINDING_CAUSE_CODES)[number];

export type FindingCauseRefusalReason = 'invalid-input' | 'budget-exhausted';

export interface FindingCauseInput {
  readonly severity: FindingSeverity;
  readonly summary: string;
}

export type SeverityCounts = Readonly<Record<FindingSeverity, number>>;

export type ClassifyFindingCausesResult =
  | {
      readonly ok: true;
      readonly causeCodes: readonly FindingCauseCode[];
      readonly severityCounts: SeverityCounts;
    }
  | { readonly ok: false; readonly reason: FindingCauseRefusalReason };

const FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const;

/** Ordered rule table: the first matching rule names the finding's cause. */
const CAUSE_RULES: readonly { readonly code: FindingCauseCode; readonly pattern: RegExp }[] = [
  { code: 'missing-dependent-tests', pattern: /(?:missing|no|absent|without) dependent tests?|dependent tests? (?:missing|not (?:run|executed|added|written))|no tests? (?:cover|for)|missing tests?/i },
  { code: 'harness-gap', pattern: /harness/i },
  { code: 'lint', pattern: /\blint(?:er|ing)?\b|eslint|prettier/i },
  { code: 'design-key-mismatch', pattern: /design[- ]key/i },
  { code: 'wrong-source-of-value', pattern: /wrong source|source of (the )?value/i },
  { code: 'id-collision', pattern: /collid|id collision|duplicate id/i },
  { code: 'scope-widening', pattern: /scope (creep|widen|widening|expansion)/i },
];

function causeOf(summary: string): FindingCauseCode {
  const rule = CAUSE_RULES.find((candidate) => candidate.pattern.test(summary));
  return rule?.code ?? 'other';
}

function isFindingEntry(value: unknown): value is FindingCauseInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as { severity?: unknown; summary?: unknown };
  return (
    typeof entry.summary === 'string' &&
    (FINDING_SEVERITIES as readonly unknown[]).includes(entry.severity)
  );
}

export function classifyFindingCauses(
  findings: readonly FindingCauseInput[],
): ClassifyFindingCausesResult {
  if (!Array.isArray(findings)) return { ok: false, reason: 'invalid-input' };
  if (findings.length > MAX_FINDING_CAUSE_COUNT) return { ok: false, reason: 'budget-exhausted' };

  for (const finding of findings) {
    if (!isFindingEntry(finding)) return { ok: false, reason: 'invalid-input' };
    if (finding.summary.length > MAX_FINDING_CAUSE_SUMMARY_LENGTH) {
      return { ok: false, reason: 'budget-exhausted' };
    }
  }

  const seen = new Set<FindingCauseCode>();
  const severityCounts: Record<FindingSeverity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 };
  for (const finding of findings as readonly FindingCauseInput[]) {
    seen.add(causeOf(finding.summary));
    severityCounts[finding.severity] += 1;
  }

  return {
    ok: true,
    causeCodes: FINDING_CAUSE_CODES.filter((code) => seen.has(code)),
    severityCounts,
  };
}
