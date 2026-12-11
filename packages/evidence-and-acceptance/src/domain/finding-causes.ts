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
  { code: 'missing-dependent-tests', pattern: /(?:missing|no|absent|without)[- ]dependent[- ]tests?|dependent tests? (?:missing|not (?:run|executed|added|written))|no tests? (?:cover|for)|missing[- ]tests?/i },
  { code: 'harness-gap', pattern: /harness/i },
  { code: 'lint', pattern: /\blint(?:er|ing)?\b|\beslint(?:rc)?\b|\bprettier(?:rc)?\b/i },
  { code: 'design-key-mismatch', pattern: /design[- ]key/i },
  { code: 'wrong-source-of-value', pattern: /wrong[- ]source|source[- ]of[- ](?:the[- ])?value/i },
  { code: 'id-collision', pattern: /collid|collision|duplicate[- ]id/i },
  { code: 'scope-widening', pattern: /scope[- ](?:creep|widen|widening|expansion)/i },
];

function causeOf(summary: string): FindingCauseCode {
  const rule = CAUSE_RULES.find((candidate) => candidate.pattern.test(summary));
  return rule?.code ?? 'other';
}

/** Reads `findings.length`, each element and each field once; every later use is of the local. */
export function classifyFindingCauses(
  findings: readonly FindingCauseInput[],
): ClassifyFindingCausesResult {
  try {
    if (!Array.isArray(findings)) return { ok: false, reason: 'invalid-input' };
    const count: unknown = findings.length;
    if (typeof count !== 'number' || Number.isNaN(count) || count < 0) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (count > MAX_FINDING_CAUSE_COUNT) return { ok: false, reason: 'budget-exhausted' };
    if (!Number.isInteger(count)) return { ok: false, reason: 'invalid-input' };

    const seen = new Set<FindingCauseCode>();
    const severityCounts: Record<FindingSeverity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 };
    for (let i = 0; i < count; i += 1) {
      const raw: unknown = findings[i];
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return { ok: false, reason: 'invalid-input' };
      }
      const summary: unknown = (raw as { summary?: unknown }).summary;
      const severity: unknown = (raw as { severity?: unknown }).severity;
      if (
        typeof summary !== 'string' ||
        !(FINDING_SEVERITIES as readonly unknown[]).includes(severity)
      ) {
        return { ok: false, reason: 'invalid-input' };
      }
      if (summary.length > MAX_FINDING_CAUSE_SUMMARY_LENGTH) {
        return { ok: false, reason: 'budget-exhausted' };
      }
      seen.add(causeOf(summary));
      severityCounts[severity as FindingSeverity] += 1;
    }

    return {
      ok: true,
      causeCodes: FINDING_CAUSE_CODES.filter((code) => seen.has(code)),
      severityCounts,
    };
  } catch {
    return { ok: false, reason: 'invalid-input' };
  }
}
