/** The text that asks a reviewer for the tags and the rule that reads them live in two contexts; they must agree. */
import { CONVERGING_RE_REVIEW_INSTRUCTIONS } from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import { EARLIER_TAGS, partitionConvergingReview } from './domain/converging-review.js';

const PATH = 'src/a.ts';
const CHANGED = { first: 20, last: 22 };
const TAGS_IN_TEXT = [...CONVERGING_RE_REVIEW_INSTRUCTIONS.matchAll(/"(\[earlier:[^"]*)"/g)].map((match) => match[1] ?? '');

/** How many of the given majors the rule keeps for later. */
function keptForLater(summaries: readonly string[], line = 100): number {
  const { blocking, followUps } = partitionConvergingReview({
    kind: 'code-review',
    findings: summaries.map((summary) => ({ severity: 'major' as const, summary, filePath: PATH, line })),
    prior: [],
    fixFiles: [PATH],
    changedLines: [{ path: PATH, ranges: [CHANGED] }],
    trackedPaths: [PATH],
  });
  expect(blocking.length + followUps.length).toBe(summaries.length);
  return followUps.length;
}

describe('the converging review text and the rule that reads the answer', () => {
  it('the text names exactly the tags the rule reads', () => {
    expect(TAGS_IN_TEXT).toEqual([...EARLIER_TAGS]);
    for (const tag of TAGS_IN_TEXT) {
      expect(keptForLater([`${tag}the retry has no upper bound`])).toBe(1);
    }
  });

  it('a bare tag, a second tag and no tag block, as the text says', () => {
    expect(CONVERGING_RE_REVIEW_INSTRUCTIONS).toContain('A tag with no text after it, a second tag,');
    for (const tag of TAGS_IN_TEXT) {
      expect(keptForLater([tag])).toBe(0);
      expect(keptForLater([`${tag}${tag}the retry has no upper bound`])).toBe(0);
    }
    expect(keptForLater(['the retry has no upper bound'])).toBe(0);
  });

  it('the distance to a changed line in the text is the one the rule uses', () => {
    const stated = Number(/any line within (\d+) lines of it/.exec(CONVERGING_RE_REVIEW_INSTRUCTIONS)?.[1]);
    const summary = `${EARLIER_TAGS[0]}the retry has no upper bound`;
    expect(keptForLater([summary], CHANGED.last + stated)).toBe(0);
    expect(keptForLater([summary], CHANGED.last + stated + 1)).toBe(1);
    expect(keptForLater([summary], CHANGED.first - stated)).toBe(0);
    expect(keptForLater([summary], CHANGED.first - stated - 1)).toBe(1);
  });

  it('a tagged summary that speaks of the harm the text names blocks, also inside an identifier', () => {
    const harms = ['broken contract', 'lost', 'silently wrong data', 'security hole', 'lands', 'continues'];
    for (const harm of harms) {
      expect(CONVERGING_RE_REVIEW_INSTRUCTIONS).toContain(harm);
      expect(keptForLater([`${EARLIER_TAGS[0]}${harm}`])).toBe(0);
    }
    expect(CONVERGING_RE_REVIEW_INSTRUCTIONS).toContain('(also inside an identifier)');
    expect(keptForLater([`${EARLIER_TAGS[0]}mayLoseData has no test`])).toBe(0);
  });

  it('more than three tagged majors all block, as the text says', () => {
    expect(CONVERGING_RE_REVIEW_INSTRUCTIONS).toContain('More than three tagged majors all block');
    const summary = `${EARLIER_TAGS[1]}the empty list has no case`;
    expect(keptForLater([summary, summary, summary])).toBe(3);
    expect(keptForLater([summary, summary, summary, summary])).toBe(0);
  });
});
