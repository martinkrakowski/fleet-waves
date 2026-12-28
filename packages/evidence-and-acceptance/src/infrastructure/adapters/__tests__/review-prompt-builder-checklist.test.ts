import { describe, expect, it } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import { INPUT_BOUNDARY_RULE } from '../../../domain/untrusted-input.js';
import { buildEmbeddedReviewPrompt } from '../CliReviewTransport.adapter.js';
import { buildReviewPrompt } from '../OcmReviewTransport.adapter.js';
import {
  BRIEF_CHECK_QUESTION,
  BRIEF_VERIFY_CHECKLIST,
  COMPLETE_ANSWER_RULE,
  kindPromptPlanOf,
  reviewChecklist,
} from '../review-prompt-builder.js';

const ADDED_ITEMS = [
  'a record rebuilt from known keys keeps or refuses unknown ones;',
  'a preview or confirmation shows the whole change;',
  'an action cannot be submitted twice;',
  'a result survives a refresh of its parent;',
  'no server path reaches the user;',
  'each test fails without the behaviour its title names;',
] as const;

const MISSING_TEST_TITLES_RULE =
  'Compare the required test titles of the brief with the tests in the change and name every missing one in this one answer.';

const HEADER = 'Check every item below and report each item that fails as a finding:';
const NONCE = 'b'.repeat(32);
const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n';

/** A minimal request of one kind, with a brief when that kind requires one. */
function requestFor(kind?: RunIndependentReviewRequest['kind']): RunIndependentReviewRequest {
  const request: RunIndependentReviewRequest = {
    attemptId: 'attempt-' + 'a'.repeat(26),
    candidateHeadSha: 'a'.repeat(40),
    implementerModel: 'vendor/implementer',
    reviewerModel: 'vendor/reviewer',
  };
  if (kind === undefined) return request;
  if (kind === 'brief-check' || kind === 'brief-verify') {
    return { ...request, kind, briefText: '1. A required test title.\n' };
  }
  return { ...request, kind };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/** The item lines of one checklist: every line after the fixed header (and the no-brief note). */
function checklistItemLines(carriesBrief: boolean): string[] {
  const lines = reviewChecklist(carriesBrief).split('\n');
  const header = 'Check every item below and report each item that fails as a finding:';
  const headerIndex = lines.indexOf(header);
  expect(headerIndex).toBeGreaterThan(-1);
  return lines.slice(headerIndex + 1);
}

describe('reviewChecklist', () => {
  it('every checklist item has its own letter', () => {
    for (const carriesBrief of [true, false]) {
      const items = checklistItemLines(carriesBrief);
      expect(items.length).toBeGreaterThan(0);
      const letters: string[] = [];
      for (const item of items) {
        const match = /^\(([a-z])\) /.exec(item);
        expect(match, `item without a lettered prefix: ${item}`).not.toBeNull();
        letters.push(match === null ? '' : match[1]);
      }
      expect(new Set(letters).size).toBe(letters.length);
      expect(letters).toEqual([...'abcdefghijklm'.slice(0, letters.length)]);
      for (const letter of letters) {
        expect(letter).toMatch(/^[a-m]$/);
      }
      expect(items[items.length - 1]).toBe(`(${letters[letters.length - 1]}) each finding names a concrete failure scenario.`);
    }
  });

  it('the added text stays under 600 bytes', () => {
    const items = checklistItemLines(true).concat(checklistItemLines(false));
    const addedLines = ADDED_ITEMS.map((added) => {
      const lines = items.filter((item) => item.endsWith(added));
      expect(lines.length, `added item missing from the checklist: ${added}`).toBe(2);
      return lines[0];
    });
    const addedBytes = addedLines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0);
    expect(addedBytes).toBeGreaterThan(0);
    expect(addedBytes).toBeLessThan(600);
  });

  it('the brief check and the check before dispatch carry no checklist item', () => {
    expect(kindPromptPlanOf('brief-check')?.instructions).toBe(BRIEF_CHECK_QUESTION);
    expect(kindPromptPlanOf('brief-verify')?.instructions).toBe(BRIEF_VERIFY_CHECKLIST);
    for (const added of ADDED_ITEMS) {
      expect(BRIEF_CHECK_QUESTION).not.toContain(added);
      expect(BRIEF_VERIFY_CHECKLIST).not.toContain(added);
    }
  });

  it('pins the wording of the brief check question', () => {
    expect(BRIEF_CHECK_QUESTION).toBe(
      'Does the change satisfy every work-order item of the brief? Report each item the change does not satisfy as a finding. ' +
        MISSING_TEST_TITLES_RULE +
        ' ' +
        COMPLETE_ANSWER_RULE +
        '\n\n' +
        INPUT_BOUNDARY_RULE,
    );
  });

  it('pins the wording of the complete answer rule', () => {
    expect(COMPLETE_ANSWER_RULE).toBe(
      'Do not stop at the first serious problem: read the whole change and report every blocker and major in this one answer. ' +
        'If a re-review section follows, it still decides what to check, because a re-review keeps its narrow scope.',
    );
  });

  it('tells a brief check, a code review and a pre-merge review once to report everything serious in one answer', () => {
    for (const kind of ['brief-check', 'code-review', 'pre-merge'] as const) {
      const request = requestFor(kind);
      for (const prompt of [buildReviewPrompt(request, NONCE, DIFF), buildEmbeddedReviewPrompt(request, DIFF, NONCE)]) {
        expect(countOccurrences(prompt, COMPLETE_ANSWER_RULE), kind).toBe(1);
      }
    }
    for (const carriesBrief of [true, false]) {
      const lines = reviewChecklist(carriesBrief).split('\n');
      expect(lines[lines.indexOf(HEADER) - 1]).toBe(COMPLETE_ANSWER_RULE);
      expect(countOccurrences(reviewChecklist(carriesBrief), COMPLETE_ANSWER_RULE)).toBe(1);
    }
    const paragraphs = BRIEF_CHECK_QUESTION.split('\n\n');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[1]).toBe(INPUT_BOUNDARY_RULE);
    expect(paragraphs[0]).toContain(` ${MISSING_TEST_TITLES_RULE} ${COMPLETE_ANSWER_RULE}`);
    expect(countOccurrences(paragraphs[0], COMPLETE_ANSWER_RULE)).toBe(1);
  });

  it('adds the rule to no manual review and to no check before dispatch', () => {
    const manual = requestFor();
    const verify = requestFor('brief-verify');
    for (const prompt of [
      buildReviewPrompt(manual, NONCE, DIFF),
      buildEmbeddedReviewPrompt(manual, DIFF, NONCE),
      buildReviewPrompt(verify, NONCE, DIFF),
      BRIEF_VERIFY_CHECKLIST,
    ]) {
      expect(prompt).not.toContain(COMPLETE_ANSWER_RULE);
    }
    expect(kindPromptPlanOf('brief-verify')?.instructions).toBe(BRIEF_VERIFY_CHECKLIST);
  });

  it('asks only a brief check to name every missing test at once', () => {
    const briefCheck = requestFor('brief-check');
    expect(buildReviewPrompt(briefCheck, NONCE, DIFF)).toContain(MISSING_TEST_TITLES_RULE);
    expect(buildEmbeddedReviewPrompt(briefCheck, DIFF, NONCE)).toContain(MISSING_TEST_TITLES_RULE);
    for (const kind of ['code-review', 'pre-merge', 'brief-verify'] as const) {
      expect(buildReviewPrompt(requestFor(kind), NONCE, DIFF)).not.toContain(MISSING_TEST_TITLES_RULE);
    }
    for (const kind of ['code-review', 'pre-merge'] as const) {
      expect(buildEmbeddedReviewPrompt(requestFor(kind), DIFF, NONCE)).not.toContain(MISSING_TEST_TITLES_RULE);
    }
    expect(buildReviewPrompt(requestFor(), NONCE, DIFF)).not.toContain(MISSING_TEST_TITLES_RULE);
    expect(buildEmbeddedReviewPrompt(requestFor(), DIFF, NONCE)).not.toContain(MISSING_TEST_TITLES_RULE);
    expect(BRIEF_VERIFY_CHECKLIST).not.toContain(MISSING_TEST_TITLES_RULE);
  });

  it('keeps both sentences under their size limits', () => {
    expect(Buffer.byteLength(COMPLETE_ANSWER_RULE, 'utf8')).toBeLessThanOrEqual(240);
    expect(Buffer.byteLength(MISSING_TEST_TITLES_RULE, 'utf8')).toBeLessThanOrEqual(200);
    expect(BRIEF_CHECK_QUESTION).toContain(MISSING_TEST_TITLES_RULE);
    expect(BRIEF_CHECK_QUESTION).toContain(COMPLETE_ANSWER_RULE);
  });
});
