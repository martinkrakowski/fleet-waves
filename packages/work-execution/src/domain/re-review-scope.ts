/**
 * The re-review scope (owner decision 2026-12-15). In a conducted run a
 * code-review at round >= 1 (a re-review after a fix round) is asked to tag
 * every finding `[prior]`, `[regression]` or `[new]` (the prompt is rendered
 * by the evidence context). The verdict counts:
 *
 * - `[prior]`  (a previous-round finding still unresolved): blocking;
 * - `[regression]` (introduced by the fix diff): blocking;
 * - `[new]` and severity `major`: a follow-up, recorded and not blocking;
 * - `[new]` and severity `blocker`: blocking. A blocker-severity finding
 *   (security or data loss included) is never excluded, wherever it was found;
 * - no tag, or any other tag: blocking (fail closed: the pre-change rule).
 *
 * `minor`/`nit` findings never block and are not partitioned. Pure: no I/O;
 * the reviewer's summary is untrusted data and only its leading tag is read.
 */

export type ReReviewTag = 'prior' | 'regression' | 'new';

const TAG_PATTERN = /^\s{0,3}\[(prior|regression|new)\]/i;

/** The tag a finding summary starts with, or null (untagged or unknown). */
export function reReviewTagOf(summary: unknown): ReReviewTag | null {
  if (typeof summary !== 'string') {
    return null;
  }
  const match = TAG_PATTERN.exec(summary);
  return match === null ? null : (match[1]!.toLowerCase() as ReReviewTag);
}

export interface ReReviewScopedFinding {
  readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
  readonly summary: string;
}

export interface ReReviewPartition<T extends ReReviewScopedFinding> {
  /** Blocking-severity findings that still fail the verdict. */
  readonly blocking: readonly T[];
  /** `[new]` majors: kept with their severity, marked follow-up, never failing the verdict. */
  readonly followUps: readonly T[];
}

/** Partition the blocking-severity findings of a re-review receipt. Pure; O(findings). */
export function partitionReReviewFindings<T extends ReReviewScopedFinding>(
  findings: readonly T[],
): ReReviewPartition<T> {
  const blocking: T[] = [];
  const followUps: T[] = [];
  for (const finding of findings) {
    if (finding.severity !== 'blocker' && finding.severity !== 'major') {
      continue;
    }
    if (finding.severity === 'major' && reReviewTagOf(finding.summary) === 'new') {
      followUps.push(finding);
    } else {
      blocking.push(finding);
    }
  }
  return { blocking, followUps };
}
