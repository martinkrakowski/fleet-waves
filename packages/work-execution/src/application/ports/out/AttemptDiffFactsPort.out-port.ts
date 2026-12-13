// Outbound contract for the read-only diff facts of one attempt's candidate head.
/**
 * Acceptance and merge rules that depend on the size or the touched paths of
 * a candidate diff read them here, never from a request body or a caller-supplied
 * list. The base is the attempt record's own recorded base commit. A diff that
 * cannot be read completely (an unrecorded base, a git failure, a timeout, an
 * over-bound diff) is `unavailable`: callers treat that as unknown and refuse,
 * never as an empty diff. A real zero-change diff is `read` with zero lines and
 * no files.
 */

export interface ReadAttemptDiffFactsRequest {
  readonly attemptId: string;
  /** The exact candidate head: 40 (or 64) lowercase hex digits. */
  readonly headCommit: string;
}

export type AttemptDiffFactsUnavailableReason = 'unreadable' | 'too-large' | 'not-configured';

export type AttemptDiffFactsResult =
  | {
      readonly outcome: 'read';
      /**
       * Insertions plus deletions. A binary file counts as a fixed conservative
       * weight (200 lines), so a binary-only diff reads as large, never as zero.
       */
      readonly changedLines: number;
      /** Repository-relative POSIX paths, each once, in diff order. */
      readonly files: readonly string[];
    }
  | { readonly outcome: 'unavailable'; readonly reason: AttemptDiffFactsUnavailableReason };

export interface AttemptDiffFactsPort {
  /** Read the changed-line count and changed paths of one attempt's head against its recorded base. */
  readAttemptDiffFacts(request: ReadAttemptDiffFactsRequest): Promise<AttemptDiffFactsResult>;
}
