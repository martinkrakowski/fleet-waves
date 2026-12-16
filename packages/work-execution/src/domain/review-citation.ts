/**
 * CRI C7: the post-review citation check. A blocking finding that cites a file must cite one the
 * reviewed head tracks, and a cited line must lie inside that file. A finding whose citation does not
 * resolve is likely fabricated, so the head gets one automatic re-review (never a silent drop).
 * Fail closed toward "valid": an unreadable tracked-path set or line count, a finding with no file,
 * and an unrecognised path spelling are never reported invalid. Pure: no I/O, never throws.
 */

import { normalisedRepoPathOf } from './review-finding-scope.js';

/** The journal detail of the review result that asked for the re-review. */
export const REVIEW_CITATION_INVALID_DETAIL = 'citation-invalid';
/** The journal detail of a re-review whose invalid citation repeated: the finding stands. */
export const REVIEW_CITATION_STANDS_DETAIL = 'citation-stands';

export interface CitedFinding {
  readonly findingId: string;
  readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
  readonly filePath: string | null;
  readonly line: number | null;
}

/** How the head's file system answers: the tracked paths, and a file's line count (null when unreadable). */
export interface CitationEvidence {
  readonly trackedPaths: readonly string[] | null;
  readonly lineCountOf: (repoPath: string) => Promise<number | null>;
}

/** The blocking findings whose citation provably does not resolve at the head, in receipt order. */
export async function invalidBlockingCitations(
  findings: readonly CitedFinding[],
  worktreePath: string | null,
  evidence: CitationEvidence,
): Promise<readonly string[]> {
  if (evidence.trackedPaths === null) {
    return [];
  }
  const tracked = new Set(evidence.trackedPaths);
  const invalid: string[] = [];
  for (const finding of findings) {
    if ((finding.severity !== 'blocker' && finding.severity !== 'major') || finding.filePath === null) {
      continue;
    }
    const path = normalisedRepoPathOf(finding.filePath, worktreePath);
    if (path === null) {
      continue;
    }
    if (!tracked.has(path)) {
      invalid.push(finding.findingId);
      continue;
    }
    if (finding.line === null) {
      continue;
    }
    const lines = await evidence.lineCountOf(path);
    if (lines !== null && (!Number.isInteger(finding.line) || finding.line < 1 || finding.line > lines)) {
      invalid.push(finding.findingId);
    }
  }
  return invalid;
}
