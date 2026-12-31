import { BRIEF_INPUT_RULE, briefScopeRuleFor, INPUT_BOUNDARY_RULE, UNTRUSTED_INPUT_RULE, wrapUntrusted } from '../../domain/untrusted-input.js';
import { renderReReviewSection } from '../../domain/review-rereview.js';
import { reservedScopeSections } from '../../domain/review-reserved-scope.js';
import { chunkLongLines, longLineNoteFor } from '../../domain/review-input.js';
import type { ReviewKind } from '../../domain/evidence-records.js';
import type { RunIndependentReviewRequest } from '../../application/ports/out/IndependentReviewPort.out-port.js';
import { ReviewTransportError } from './transport-errors.js';

/** The kind prompt's statement that the embedded diff is the whole change. */
export const KIND_PROMPT_DIFF_COMPLETE =
  'The embedded diff above is the complete change between the base and the candidate head.';

/** The kind prompt's tools sentence: read-only tools only, never a shell command. */
export const KIND_PROMPT_TOOLS_ONLY =
  'Inspect the candidate head only with the read-only tools (read, grep, glob, list). ' +
  'Do not run any shell command: a bash or shell call voids this review whatever the command.';

// Lane-written text is a prompt-injection surface: any future embedded
// lane-written text (a full diff, file contents) must go through
// `wrapUntrusted` with a per-prompt nonce, never pasted in directly.
// The 200 characters asked for stay below the parser's `MAX_FINDING_SUMMARY_LENGTH`
// on purpose: a reviewer that runs over a little is still read.
// The contract travels in a prompt with a hard byte cap, next to the diff it
// describes: every word here is paid for by the diff that may be embedded
// beside it, so a rule never repeats what the line above it already says.
export const REVIEW_REPLY_CONTRACT: string =
  'When your review is complete, end your reply with exactly ONE fenced ```json block:\n\n' +
  '```json\n' +
  '{"verdict":"PASS"|"FAIL","findings":[{"severity":"blocker"|"major"|"minor"|"nit","file":"<repo-relative path>","line":<positive int or null>,"summary":"<= 200 chars"}]}\n' +
  '```\n\n' +
  'Rules:\n' +
  '- Put this single ```json block last, with nothing after it and no other ```json block.\n' +
  '- Close it with three backticks on their own line.\n' +
  '- Use "findings":[] when none (at most 100).\n' +
  '- A "FAIL" verdict must list at least one finding of severity "blocker" or "major": write the reason for the failure as such a finding, on the file it concerns, with "line": null when no single line fits. Findings written only in prose do not count.\n' +
  '- Use only these keys: "verdict", "findings", "severity", "file", "line", "summary".\n' +
  '- "file" must be a safe repo-relative path (no leading "/", "-", "~", or "..").\n' +
  '- "summary" must be one non-empty sentence, at most 200 characters, without secrets.\n' +
  '- Do not emit free-text VERDICT: or FINDING: lines; read only the ```json block.';

/**
 * What a review whose prompt carries no brief is told about the brief. It is
 * the only trusted text of such a prompt that may name the brief at all.
 */
export const BRIEF_NOT_JUDGED_NOTE: string =
  'This review carries no brief. Whether the change does what its brief asks, or more than it asks, is judged by the separate brief-check review: ' +
  'do not report that here. This excuses no real defect in the change: report one as usual.';

/**
 * Carried by brief-check, code-review and pre-merge prompts through the kind
 * plan instructions of the opencode and CLI transports; the api transport
 * sends only the kind and its own system text, so it carries neither rule.
 */
export const COMPLETE_ANSWER_RULE: string =
  'Do not stop at the first serious problem: read the whole change and report every blocker and major in this one answer. If a re-review section follows, it still decides what to check, because a re-review keeps its narrow scope.';

/**
 * Failure-mode checklist of the review kinds that judge the change itself
 * (§3.3). Only a prompt that carries the brief asks about the brief; without
 * it the reviewer gets `BRIEF_NOT_JUDGED_NOTE` and is held to the claims it can see.
 */
export function reviewChecklist(carriesBrief: boolean): string {
  const items = [
    ...(carriesBrief ? ['the change does what the brief asks, nothing more (scope drift);'] : []),
    'claimed checks really pass, or are not claimed' +
      (carriesBrief ? ';' : ' (judge the claims you can see; a claim you were not shown is not a finding);'),
    'imports, APIs and files that do not exist;',
    'state cleared on every exit path;',
    'permissive defaults and fail-open branches;',
    'the architecture rules: the domain is pure, ports live in application, I/O lives in infrastructure;',
    'a record rebuilt from known keys keeps or refuses unknown ones;',
    'a preview or confirmation shows the whole change;',
    'an action cannot be submitted twice;',
    'a result survives a refresh of its parent;',
    'no server path reaches the user;',
    'each test fails without the behaviour its title names;',
    'each finding names a concrete failure scenario.',
  ];
  return [
    ...(carriesBrief ? [] : [BRIEF_NOT_JUDGED_NOTE]),
    COMPLETE_ANSWER_RULE,
    'Check every item below and report each item that fails as a finding:',
    ...items.map((item, index) => `(${'abcdefghijklm'.charAt(index)}) ${item}`),
  ].join('\n');
}

/** The question a brief-check review answers, and how it reads the input-boundary line of the brief. */
export const BRIEF_CHECK_QUESTION: string =
  'Does the change satisfy every work-order item of the brief? Report each item the change does not satisfy as a finding. ' +
  'Compare the required test titles of the brief with the tests in the change and name every missing one in this one answer. ' +
  COMPLETE_ANSWER_RULE +
  '\n\n' +
  INPUT_BOUNDARY_RULE;

/** The checklist of a pre-dispatch brief verification (CO18): the brief is checked against the code, no change exists yet. */
export const BRIEF_VERIFY_CHECKLIST: string = [
  'This is a pre-dispatch verification of the brief itself: no change exists yet, and the candidate head is the base commit the brief was written against.',
  'Check every item below against the repository at the candidate head and report each item that fails as a finding:',
  '(a) the contracts, ports and use-case types the brief names match the code at the base commit;',
  '(b) the keys, request ids, digests and store shapes the brief specifies are deterministic;',
  '(c) the brief keeps the domain pure and makes every refusal fail closed;',
  '(d) every file, symbol, line range and gate command the brief cites exists at the base commit as stated;',
  '(e) the exports and the production composition the brief describes leave no integration gap;',
  '(f) each finding names a concrete defect of the brief, and its "file" is the repository file the brief cites wrongly or would change.',
].join('\n');

/**
 * Known false positives every conductor review prompt (a request with `kind`)
 * carries (RVP1). Trusted, constant text: never interpolated from a request,
 * never placed inside an untrusted block. The CLI and api transports call this
 * one function, so the three transports cannot drift. Without a brief the
 * reviewer cannot know who owns the generated barrel, so that rule does not ask.
 * The rule on the hunk header holds with or without a brief: the text after the
 * closing `@@` is Git's own truncated function-context hint, never code.
 */
export function reviewKnownFalsePositives(carriesBrief: boolean): string {
  return [
    'Known false positive (a fixed reviewer rule, not part of the change under review):',
    'In JavaScript, `$` without the `m` flag matches only at the very end of the input. It does not match before a final newline: /^a$/.test("a\\n") is false. (Python and PCRE differ; with the `m` flag `$` does match before a newline.)',
    'So never report that an exact end-anchored literal pattern, such as /^a$/ or /^foo$/, accepts a trailing newline merely for lacking the `m` flag: that one claim is false. Do report a pattern whose own quantifier or character class consumes the newline before `$`, such as /^[^/]+$/.test("name\\n") or /^[\\s\\S]+$/.test("a\\n") (both true without `m`): state the exact input string and the flags that prove it.',
    "In a unified diff, any text after the closing `@@` of a hunk header is Git's truncated function-context hint, never code on that line: do not report syntax errors, missing braces, or truncated identifiers from it.",
    carriesBrief
      ? 'An `index.ts` that starts with `// @generated` needs no owner: never report a missing re-export there, nor an added export of a file this change adds. Report any other edit to it. Never report a missing `.architecture/manifest.yaml` entry unless the brief owns that file.'
      : 'A generated barrel (an `index.ts` that starts with `// @generated`) may be wired by the orchestrator: never report a missing re-export there, nor the mere fact that the change edits it. Do report a defect inside such an edit.',
  ].join('\n');
}

/** The fixed reason a kind with no prompt plan is refused; it never carries the kind value. */
export const UNSUPPORTED_REVIEW_KIND_REASON = 'unsupported review kind';

/**
 * The fixed reason a brief-verify review whose candidate head is not the
 * brief's base commit is refused; it carries no request text.
 */
export const BRIEF_VERIFY_HEAD_BASE_MISMATCH_REASON =
  'a pre-dispatch brief verification requires the candidate head to be the base commit the brief was written against';

/**
 * The fixed reason a brief-verify review with no known base commit is refused;
 * it carries no request text. Without a base commit the head/base comparison
 * cannot run, so the prompt's claim that the candidate head is the brief's
 * base cannot be verified and the review can never pass.
 */
export const BRIEF_VERIFY_BASE_UNKNOWN_REASON =
  'a pre-dispatch brief verification requires a known base commit';

/**
 * What one review kind's prompt needs: the brief, the base..head diff, and its
 * instruction text. `brief` also selects the wording of the checklist and of the
 * known false positives, so no prompt asks about a brief it does not carry.
 */
export interface KindPromptPlan {
  readonly brief: boolean;
  readonly diff: boolean;
  /**
   * Whether the kind's review checks the repository at the candidate head, so
   * the head must be the base commit the brief was written against; a
   * different head, or an unknown base commit, is refused before any read or
   * spawn.
   */
  readonly headIsBase: boolean;
  readonly instructions: string;
}

/** The plan of a kind that judges the change itself: its checklist follows its brief flag. */
function changeReviewPlan(brief: boolean): KindPromptPlan {
  return { brief, diff: true, headIsBase: false, instructions: reviewChecklist(brief) };
}

// `Record<ReviewKind, ...>`: adding a kind to REVIEW_KINDS fails the build here until it gets its own plan.
const KIND_PROMPT_PLANS: Readonly<Record<ReviewKind, KindPromptPlan>> = {
  'brief-check': { brief: true, diff: true, headIsBase: false, instructions: BRIEF_CHECK_QUESTION },
  'brief-verify': { brief: true, diff: false, headIsBase: true, instructions: BRIEF_VERIFY_CHECKLIST },
  'code-review': changeReviewPlan(false),
  'pre-merge': changeReviewPlan(false),
};

/** The plan of a kind, or `null` for anything that is not one of the four kinds (own keys only). */
export function kindPromptPlanOf(kind: unknown): KindPromptPlan | null {
  if (typeof kind !== 'string' || !Object.hasOwn(KIND_PROMPT_PLANS, kind)) {
    return null;
  }
  return KIND_PROMPT_PLANS[kind as ReviewKind];
}

/** The plan of a kind, or the typed refusal: an unknown kind never gets another kind's prompt. */
export function requireKindPromptPlan(kind: unknown): KindPromptPlan {
  const plan = kindPromptPlanOf(kind);
  if (plan === null) {
    throw new ReviewTransportError(UNSUPPORTED_REVIEW_KIND_REASON, 'transport-failed');
  }
  return plan;
}

/** Byte cap for the diff embedded in a kind review prompt, leaving room for the prompt framing below MAX_OCM_PROMPT_BYTES. */
export const MAX_OCM_EMBEDDED_DIFF_BYTES = 118_500;

/** The fixed reason a review is refused because the diff under review could not be read. */
export const DIFF_UNAVAILABLE_REASON = 'diff-unavailable';
/** The fixed reason a review is refused because the diff under review exceeded the embedding limit. */
export const DIFF_TRUNCATED_REASON = 'diff-truncated';

/**
 * Byte cap for the whole review prompt (instructions + brief + diff) before it
 * travels as a single `argv` element to `ocm-run` / `opencode run`; no step on
 * the way quotes it or puts it into a longer string. Linux caps one argv element
 * at 131,072 bytes including its final NUL, so 4,071 bytes stay free. A test
 * hands an argument of exactly this size to a real process.
 */
export const MAX_OCM_PROMPT_BYTES = 127_000;

/** The fixed reason a review is refused because the built prompt exceeded the single-argument limit. */
export const PROMPT_TOO_LARGE_REASON = 'prompt-too-large';

export type DiffEmbedding =
  | { readonly kind: 'embedded'; readonly diff: string }
  | { readonly kind: 'refused'; readonly reason: string };

/**
 * Pure classification of a read diff before a review is sent. A throw, a
 * null, a non-string or a blank read means the change could not be seen; a
 * diff over the embedding cap means the review would judge only part of the
 * change. Either way the review is refused (`unknown`), never sent.
 */
export function classifyDiffForEmbedding(diff: string | null): DiffEmbedding {
  if (typeof diff !== 'string' || diff.trim() === '') {
    return { kind: 'refused', reason: DIFF_UNAVAILABLE_REASON };
  }
  if (Buffer.byteLength(diff, 'utf8') > MAX_OCM_EMBEDDED_DIFF_BYTES) {
    return { kind: 'refused', reason: DIFF_TRUNCATED_REASON };
  }
  return { kind: 'embedded', diff };
}

export function buildReviewPrompt(
  request: RunIndependentReviewRequest,
  nonce: string,
  embeddedDiff?: string | null,
  diffUnavailable?: boolean,
  fixDiff: string | null = null,
  withScopeRule = true,
): string {
  if (request.kind === undefined) {
    return buildManualReviewPrompt(request, nonce);
  }
  return buildKindReviewPrompt(request, nonce, embeddedDiff, diffUnavailable, fixDiff, withScopeRule);
}

/** The prompt a manual review (no kind) receives; byte-for-byte the pre-kind text. */
function buildManualReviewPrompt(request: RunIndependentReviewRequest, nonce: string): string {
  const sections: string[] = [
    `Independent read-only code review for attempt "${request.attemptId}" at candidate head "${request.candidateHeadSha}".`,
    'This review session is strictly read-only. Do not edit, create, delete, or modify any files.',
    UNTRUSTED_INPUT_RULE,
  ];

  if (typeof request.diffSummary === 'string' && request.diffSummary.trim() !== '') {
    const wrappedDiffSummary = wrapUntrusted({
      label: 'diff summary',
      text: request.diffSummary.trim(),
      nonce,
    });
    sections.push(`Diff summary:\n${wrappedDiffSummary}`);
  }

  sections.push('Inspect the code changes and candidate head using read-only tools (read, grep, glob, list).\n' + REVIEW_REPLY_CONTRACT);

  return sections.join('\n\n');
}

/** The brief block of a kind that carries the brief; a missing or blank brief is refused. */
export function briefInstructions(request: RunIndependentReviewRequest, nonce: string, instructions: string): string {
  if (typeof request.briefText !== 'string' || request.briefText.trim() === '') {
    throw new ReviewTransportError(`a ${request.kind} review requires the brief text`, 'review-input-unreadable');
  }
  const wrappedBrief = wrapUntrusted({ label: 'brief', text: request.briefText, nonce });
  return `${BRIEF_INPUT_RULE}\n\nBrief:\n${wrappedBrief}\n\n${instructions}`;
}

/**
 * What one kind review is asked, for the opencode and the CLI prompt alike: the
 * kind's instructions with its brief, the left-out-work rule of a handover, the
 * re-review scope and the reserved scope.
 */
export function kindInstructionSections(
  request: RunIndependentReviewRequest,
  nonce: string,
  plan: KindPromptPlan,
  fixDiff: string | null,
  withScopeRule: boolean,
): readonly string[] {
  const scopeRule = withScopeRule ? briefScopeRuleFor(request.kind, request.briefText) : null;
  return [
    plan.brief ? briefInstructions(request, nonce, plan.instructions) : plan.instructions,
    ...(scopeRule !== null ? [scopeRule] : []),
    ...(request.kind === 'code-review' && request.reReview !== undefined
      ? [renderReReviewSection({ reReview: request.reReview, nonce, headSha: request.candidateHeadSha, fixDiff })]
      : []),
    ...reservedScopeSections(request, nonce),
  ];
}

/**
 * The prompt a conductor review (a request with `kind`) receives: the header
 * names the kind, the instructions come from the kind's plan, and a kind with
 * no plan is refused. `brief-check` and `brief-verify` carry the frozen brief
 * wrapped as untrusted; `brief-verify` never carries a diff, even when a
 * caller offers one — the worktree sits at the base commit, so there is no
 * change to embed.
 */
function buildKindReviewPrompt(
  request: RunIndependentReviewRequest,
  nonce: string,
  embeddedDiff?: string | null,
  diffUnavailable?: boolean,
  fixDiff: string | null = null,
  withScopeRule = true,
): string {
  const plan = requireKindPromptPlan(request.kind);
  const sections: string[] = [
    `Independent read-only ${request.kind} review for attempt "${request.attemptId}" at candidate head "${request.candidateHeadSha}".`,
    'This review session is strictly read-only. Do not edit, create, delete, or modify any files.',
    UNTRUSTED_INPUT_RULE,
    reviewKnownFalsePositives(plan.brief),
  ];

  if (typeof request.diffSummary === 'string' && request.diffSummary.trim() !== '') {
    const wrappedDiffSummary = wrapUntrusted({
      label: 'diff summary',
      text: request.diffSummary.trim(),
      nonce,
    });
    sections.push(`Diff summary:\n${wrappedDiffSummary}`);
  }

  sections.push(...kindInstructionSections(request, nonce, plan, fixDiff, withScopeRule));
  const offeredDiff = plan.diff ? embeddedDiff : null;

  let diffEmbedded = false;
  if (typeof offeredDiff === 'string' && offeredDiff.trim() !== '') {
    if (Buffer.byteLength(offeredDiff, 'utf8') > MAX_OCM_EMBEDDED_DIFF_BYTES) {
      sections.push('The diff was too large to embed; the read-only tools still work against the candidate head.');
    } else {
      const wrappedDiff = wrapUntrusted({
        label: 'diff',
        text: chunkLongLines(offeredDiff),
        nonce,
      });
      const lineNote = longLineNoteFor(offeredDiff, chunkLongLines(offeredDiff));
      sections.push(`Diff:\n${wrappedDiff}` + (lineNote === '' ? '' : `\n${lineNote}`));
      diffEmbedded = true;
    }
  } else if (plan.diff && diffUnavailable === true) {
    sections.push('The diff was not available; the read-only tools still work against the candidate head.');
  }

  // KF-14f: the prompt never invites the shell. A reviewer that ran one anyway
  // voided its proof on any flag outside the grammar (the first forge-github
  // run parked twice on `not-read-only`); the grammar stays as the safety net.
  sections.push(
    (diffEmbedded ? KIND_PROMPT_DIFF_COMPLETE + ' ' : '') +
      KIND_PROMPT_TOOLS_ONLY + '\n' + REVIEW_REPLY_CONTRACT,
  );

  return sections.join('\n\n');
}
