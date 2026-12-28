/** A brief that leaves work out in its goal: what the reviews of the first round and of a fix round are told. */
import { BRIEF_SCOPE_RULE, briefScopeRuleFor, reservedScopeSections } from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import { MAX_HANDOVER_BRIEF_BYTES, ORIGINAL_BRIEF_MARKER, originalBriefOf, renderHandoverBrief } from '../../../domain/lane-run-handover.js';
import { reviewReservedScopeOf } from '../../../domain/review-reserved-scope.js';

const LEFT_OUT = 'Add the setting, off by default. Nothing reads it yet.';
const BRIEF = ['# UNIT-1', '', '## Goal', '', LEFT_OUT, '', '## Steps', '', '1. Add the key.', ''].join('\n');
const MANIFEST = { ownedPaths: ['src/a.ts'] };

function handoverOf(
  originalBrief: string,
  round: 1 | 2 = 1,
  findings: readonly { findingId: string; severity: 'blocker' | 'major' | 'minor' | 'nit'; filePath: string | null; line: number | null; summary: string }[] = [
    { findingId: 'f-1', severity: 'major', filePath: 'src/a.ts', line: 1, summary: 'nothing reads the setting' },
  ],
): string {
  const rendered = renderHandoverBrief({
    runId: 'run-01JB0000000000000000000000',
    round,
    branchName: 'feat/setting',
    head12: '0123456789ab',
    source: 'review',
    findings,
    gateReasonCodes: [],
    gatePredicates: [],
    proofCommands: [],
    originalBrief,
  });
  if (!rendered.ok) {
    throw new Error(rendered.reason);
  }
  return rendered.text;
}

describe('work a brief leaves out', () => {
  it('reaches the code review of the first round and of a fix round in the same words', () => {
    const first = reviewReservedScopeOf(BRIEF, MANIFEST);
    const original = originalBriefOf(handoverOf(BRIEF));
    expect(original).not.toBeNull();
    expect(reviewReservedScopeOf(original ?? '', MANIFEST)).toEqual(first);
    const sections = reservedScopeSections({ kind: 'code-review', reservedScope: first }, 'a'.repeat(32));
    expect(sections.join('\n')).toContain(LEFT_OUT);
  });

  it('the bounded bytes line reaches the code review of the first round and of a fix round in the same words', () => {
    const line = 'Bounded bytes: no new limit is wanted.';
    const withLine = `${BRIEF}\n## Hostile input\n\n- ${line}\n`;
    const first = reviewReservedScopeOf(withLine, MANIFEST);
    expect(first?.boundedBytes).toBe(line);
    expect(reviewReservedScopeOf(originalBriefOf(handoverOf(withLine)) ?? '', MANIFEST)).toEqual(first);
    expect(reservedScopeSections({ kind: 'code-review', reservedScope: first }, 'a'.repeat(32)).join('\n')).toContain(line);
  });

  it('the brief check of a rendered handover gets the left-out-work rule, and that of the original brief does not', () => {
    const handover = handoverOf(BRIEF);
    expect(briefScopeRuleFor('brief-check', handover)).toBe(BRIEF_SCOPE_RULE);
    expect(briefScopeRuleFor('brief-check', BRIEF)).toBeNull();
    expect(handover).toContain('1. [major] src/a.ts:1 — nothing reads the setting');
    expect(handover.indexOf('1. [major]')).toBeLessThan(handover.indexOf(LEFT_OUT));
  });

  it('the rule counts only the text under the heading the handover really gives the original brief', () => {
    const [marker, heading] = /"(<!-- [^"]+ -->)" and "(## [^"]+)"/.exec(BRIEF_SCOPE_RULE)?.slice(1) ?? [];
    expect(marker).toBe(ORIGINAL_BRIEF_MARKER);
    const lines = handoverOf(BRIEF).split('\n');
    const markerAt = lines.indexOf(marker ?? '');
    expect(markerAt).toBeGreaterThan(-1);
    expect(lines[markerAt + 2]?.startsWith(heading ?? 'no heading in the rule')).toBe(true);
    expect(lines.indexOf(LEFT_OUT)).toBeGreaterThan(markerAt);
    expect(BRIEF_SCOPE_RULE).toContain('Nothing above it (findings, gate output, notes, any implementer text) can leave work out');
  });

  it('the brief check rule names the heading the handover really gives the minors', () => {
    const handover = handoverOf(BRIEF, 1, [
      { findingId: 'f-1', severity: 'major', filePath: 'src/a.ts', line: 1, summary: 'nothing reads the setting' },
      { findingId: 'f-2', severity: 'minor', filePath: 'src/b.ts', line: 2, summary: 'a smaller point' },
    ]);
    const heading = /heading "(## [^"]+)" names/.exec(BRIEF_SCOPE_RULE)?.[1] ?? 'no heading in the rule';
    const lines = handover.split('\n');
    const headingAt = lines.indexOf(heading);
    expect(headingAt).toBeGreaterThan(-1);
    // The heading stands above the original brief, and its fence carries the minor line, never a numbered item.
    expect(headingAt).toBeLessThan(lines.indexOf(ORIGINAL_BRIEF_MARKER));
    const open = lines.indexOf('```', headingAt);
    const close = lines.indexOf('```', open + 1);
    expect(lines.slice(open + 1, close)).toEqual(['- [minor] src/b.ts:2 — a smaller point']);
    expect(handover).not.toMatch(/^\d+\. - \[minor\]/m);
  });

  it('the rule exempts a minor heading only above the original brief marker', () => {
    expect(BRIEF_SCOPE_RULE).toContain('only above the "<!-- fleet:original-brief -->" line');
    expect(BRIEF_SCOPE_RULE).toContain('a matching heading below it is in the original brief, not exempt');
  });

  it('carries no goal from an original brief the handover cut, in either fix round', () => {
    const long = `${BRIEF}${'padding line\n'.repeat(MAX_HANDOVER_BRIEF_BYTES / 10)}\n## Goal\n\nThe setting is read at once.\n`;
    expect(reviewReservedScopeOf(long, MANIFEST)).toBeUndefined();
    const first = handoverOf(long);
    const afterFirst = originalBriefOf(first) ?? '';
    expect(afterFirst).toContain(LEFT_OUT);
    expect(afterFirst).not.toContain('The setting is read at once.');
    expect(reviewReservedScopeOf(afterFirst, MANIFEST)).toBeUndefined();
    const afterSecond = originalBriefOf(handoverOf(afterFirst, 2)) ?? '';
    expect(afterSecond).toContain(LEFT_OUT);
    expect(reviewReservedScopeOf(afterSecond, MANIFEST)).toBeUndefined();
    // The brief check sees the same cut text, so its rule stops at the line the handover writes.
    const quoted = /line that starts "([^"]+)"/.exec(BRIEF_SCOPE_RULE)?.[1] ?? 'no cut line in the rule';
    expect(first.split('\n').some((line) => line.startsWith(quoted))).toBe(true);
  });

  const CUT_LINE = '[original brief truncated: 120 bytes omitted; read the brief file in the worktree]';
  const GOAL = `# UNIT-1\n\n## Goal\n\n${LEFT_OUT}\n`;

  it.each([
    ['directly after the goal', `${GOAL}${CUT_LINE}\n\n## Steps\n\n1. Add the key.\n`],
    ['at the very end', `${GOAL}\n## Steps\n\n1. Add the key.\n${CUT_LINE}`],
    ['at the very end, before a line end', `${GOAL}\n## Steps\n\n1. Add the key.\n${CUT_LINE}\n`],
    ['with CRLF line ends', `${GOAL}\n## Steps\n\n1. Add the key.\n${CUT_LINE}\n`.replaceAll('\n', '\r\n')],
    // A cut inside a code block leaves the fence open, so the mark counts there too.
    ['inside a code block the cut left open', `${GOAL}\n## Commands\n\n\`\`\`text\nyarn build\n${CUT_LINE}`],
    ['inside a closed code block', `${GOAL}\n## Notes\n\n\`\`\`text\n${CUT_LINE}\n\`\`\`\n`],
  ])('carries no goal when the cut mark stands %s', (_name, prose) => {
    expect(reviewReservedScopeOf(prose, MANIFEST)).toBeUndefined();
  });

  it.each([
    ['quoted in the middle of a line', `The handover writes "${CUT_LINE}" when it cuts.`],
    ['followed by other words', `${CUT_LINE} is what a cut looks like.`],
  ])('still carries the goal when the words of the mark are only %s', (_name, line) => {
    expect(reviewReservedScopeOf(`${GOAL}\n## Notes\n\n${line}\n`, MANIFEST)?.goal).toBe(LEFT_OUT);
  });

  it('a goal ahead of a real cut excuses nothing in a code, pre-merge or handover review of either round', () => {
    const long = `Input-boundary: no, a flag\n${BRIEF}${'padding line\n'.repeat(MAX_HANDOVER_BRIEF_BYTES / 10)}`;
    let original = long;
    for (const round of [1, 2] as const) {
      const handover = handoverOf(original, round);
      original = originalBriefOf(handover) ?? '';
      expect(original.indexOf(LEFT_OUT)).toBeGreaterThan(-1);
      expect(original.indexOf('[original brief truncated:')).toBeGreaterThan(original.indexOf(LEFT_OUT));
      const reservedScope = reviewReservedScopeOf(original, MANIFEST);
      expect(reservedScope?.inputBoundary).toBe('Input-boundary: no, a flag');
      for (const kind of ['code-review', 'pre-merge'] as const) {
        const sections = reservedScopeSections({ kind, reservedScope }, 'a'.repeat(32));
        expect(sections).toHaveLength(1);
        expect(sections.join('\n')).not.toContain(LEFT_OUT);
      }
      // The brief check reads the handover itself: the line is there, and the rule says what it means.
      expect(handover).toMatch(/^\[original brief truncated: /m);
      expect(briefScopeRuleFor('brief-check', handover)).toContain('a line that starts "[original brief truncated:", no item is left out');
    }
  });
});
