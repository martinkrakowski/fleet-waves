import { describe, expect, it } from 'vitest';

import { INPUT_BOUNDARY_RULE } from '../../../domain/untrusted-input.js';
import {
  BRIEF_CHECK_QUESTION,
  BRIEF_VERIFY_CHECKLIST,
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

  it('the brief-check prompt is unchanged', () => {
    expect(kindPromptPlanOf('brief-check')?.instructions).toBe(BRIEF_CHECK_QUESTION);
    expect(kindPromptPlanOf('brief-verify')?.instructions).toBe(BRIEF_VERIFY_CHECKLIST);
    for (const added of ADDED_ITEMS) {
      expect(BRIEF_CHECK_QUESTION).not.toContain(added);
      expect(BRIEF_VERIFY_CHECKLIST).not.toContain(added);
    }
  });

  it('pins the wording of the brief check question', () => {
    expect(BRIEF_CHECK_QUESTION).toBe(
      'Does the change satisfy every work-order item of the brief? Report each item the change does not satisfy as a finding.\n\n' +
        INPUT_BOUNDARY_RULE,
    );
  });
});
