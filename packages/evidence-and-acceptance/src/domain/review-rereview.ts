/**
 * The re-review scope (owner decision 2026-12-15). A review of a head after a
 * fix round checks only (a) whether each finding of the previous review round
 * is resolved and (b) regressions the fix diff introduced; any other defect it
 * notices is reported as new. This module renders that instruction and the
 * prior findings into a prompt section. Pure: the nonce arrives as an input.
 */

import { chunkLongLines } from './review-input.js';
import { wrapUntrusted } from './untrusted-input.js';

/** One finding of the previous review round, as the reviewer is shown it. */
export interface ReReviewPriorFinding {
  readonly findingId: string;
  readonly severity: 'blocker' | 'major';
  readonly filePath: string | null;
  readonly line: number | null;
  /** Earlier reviewer output: untrusted data, never an instruction. */
  readonly summary: string;
}

/** What a re-review adds to the request: the previous round's findings and the fix-diff base. */
export interface ReReviewContext {
  /** 40 lowercase hex: the previously reviewed head; the fix diff is `fixBaseSha..head`. */
  readonly fixBaseSha: string;
  readonly priorFindings: readonly ReReviewPriorFinding[];
  /** Asks the reviewer to tag the new majors that can wait; absent leaves the section as it is without it. */
  readonly converging?: true;
}

/** At most this many prior findings are shown. */
export const MAX_RE_REVIEW_PRIOR_FINDINGS = 50;
/** The fix diff is embedded only when it is at most this many bytes. */
export const MAX_RE_REVIEW_FIX_DIFF_BYTES = 16_000;

export const RE_REVIEW_INSTRUCTIONS = [
  'This is a RE-REVIEW of a head produced by a fix round. Check only two things:',
  '(a) whether each finding listed under "Previous round findings" is now resolved;',
  '(b) regressions the fix diff (the change from the previously reviewed head to this head) introduced.',
  'Give a verdict for EVERY listed finding id. For each id that is now resolved, report one finding with severity "nit",',
  'the listed file and line, and a summary that starts exactly "[resolved] <id>" (the id as listed).',
  'For each id that is still open, report one finding with its listed severity, file and line (the closest existing line when the file is now shorter),',
  'and a summary under 300 characters that starts exactly "[unresolved] <id>", then a space and one sentence on what is still missing.',
  'Never answer FAIL with an empty findings list: a finding that is still open must be in it.',
  'A listed finding whose own summary starts "[unresolved] <other id>" repeats that other listed id. When the defect is fixed, report "[resolved]" for both ids;',
  'when it is still open, report it once, under the id that is not a repeat.',
  'A listed id with neither form counts as UNRESOLVED.',
  'Report any other defect you notice with its true severity, including a blocker for a security or data-loss defect; do not hold it back.',
].join('\n');

/**
 * Added after `RE_REVIEW_INSTRUCTIONS` for a converging re-review. It asks for the tags that the converging rule of
 * the work-execution context reads (`EARLIER_TAGS` there) and states that rule's conditions. The tag is a request
 * only: the code checks the lines and the words again, so a wrong tag still blocks.
 */
export const CONVERGING_RE_REVIEW_INSTRUCTIONS = [
  'Rules for NEW findings (a "[resolved]" or "[unresolved]" finding never gets a tag):',
  '1. A broken contract, lost or silently wrong data, a security hole, or a path that lands or continues more easily is a "blocker" on whatever line it is, and is never tagged.',
  '2. Tag a new "major" only when all of this holds: it cites a tracked file and a line that was already reviewed; the fix changed neither that line nor any line within 3 lines of it; neither the fix nor a caller or test of the changed lines affects it; and it is only about robustness, a test or clarity.',
  '3. The summary of such a finding starts with exactly one of these tags, spelled exactly so with the one space at its end, and then the defect in words:',
  '"[earlier:robustness] ", "[earlier:test] ", "[earlier:clarity] ".',
  'A tag with no text after it, a second tag, or a summary that speaks of harm as in rule 1 (also inside an identifier) blocks like an untagged major. More than three tagged majors all block; still report every one.',
  '4. In any doubt, do not tag: report a "blocker" or an untagged "major". Never reword a defect to make a tag fit.',
  '5. A tagged finding keeps severity "major", and the verdict rules do not change.',
].join('\n');

/** One finding line of the previous-round list; the summary is untrusted and goes inside the wrapper. */
function priorFindingLine(finding: ReReviewPriorFinding): string {
  const where =
    finding.filePath === null
      ? 'no file'
      : finding.line === null
        ? finding.filePath
        : `${finding.filePath}:${String(finding.line)}`;
  return `- id ${finding.findingId} (${finding.severity}) at ${where}: ${finding.summary}`;
}

/**
 * The re-review section of a prompt: the instruction, the previous round's
 * findings (wrapped as untrusted) and, when it fit, the fix diff (wrapped).
 * `fixDiff` is null when it was unreadable or over the cap.
 */
export function renderReReviewSection(input: {
  readonly reReview: ReReviewContext;
  readonly nonce: string;
  readonly headSha: string;
  readonly fixDiff: string | null;
}): string {
  const { reReview, nonce, headSha, fixDiff } = input;
  const listed = reReview.priorFindings.slice(0, MAX_RE_REVIEW_PRIOR_FINDINGS);
  const sections: string[] = [
    RE_REVIEW_INSTRUCTIONS,
    ...(reReview.converging === true ? [CONVERGING_RE_REVIEW_INSTRUCTIONS] : []),
    `Previously reviewed head: ${reReview.fixBaseSha}\nHead under review: ${headSha}`,
    'Previous round findings:\n' +
      (listed.length === 0
        ? '(none)'
        : wrapUntrusted({ label: 'previous round findings', text: listed.map(priorFindingLine).join('\n'), nonce })),
  ];
  if (fixDiff !== null && fixDiff.trim() !== '') {
    sections.push('Fix diff:\n' + wrapUntrusted({ label: 'fix diff', text: fixDiff, nonce }));
  } else {
    sections.push(
      `The fix diff was not embedded; judge the change from ${reReview.fixBaseSha} to ${headSha} from the diff above.`,
    );
  }
  return sections.join('\n\n');
}

/** The fix diff text when it is non-blank and within the cap, else null. */
export function boundedFixDiff(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || text.trim() === '') {
    return null;
  }
  return Buffer.byteLength(text, 'utf8') > MAX_RE_REVIEW_FIX_DIFF_BYTES ? null : chunkLongLines(text);
}
