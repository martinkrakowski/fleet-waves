/** A brief that leaves work out in its goal: what the reviews of the first round and of a fix round are told. */
import { BRIEF_SCOPE_RULE, briefScopeRuleFor, reservedScopeSections } from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import { originalBriefOf, renderHandoverBrief } from '../../../domain/lane-run-handover.js';
import { reviewReservedScopeOf } from '../../../domain/review-reserved-scope.js';

const LEFT_OUT = 'Add the setting, off by default. Nothing reads it yet.';
const BRIEF = ['# UNIT-1', '', '## Goal', '', LEFT_OUT, '', '## Steps', '', '1. Add the key.', ''].join('\n');
const MANIFEST = { ownedPaths: ['src/a.ts'] };

function handoverOf(originalBrief: string): string {
  const rendered = renderHandoverBrief({
    runId: 'run-01JB0000000000000000000000',
    round: 1,
    branchName: 'feat/setting',
    head12: '0123456789ab',
    source: 'review',
    findings: [{ findingId: 'f-1', severity: 'major', filePath: 'src/a.ts', line: 1, summary: 'nothing reads the setting' }],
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

  it('the brief check of a rendered handover gets the left-out-work rule, and that of the original brief does not', () => {
    const handover = handoverOf(BRIEF);
    expect(briefScopeRuleFor('brief-check', handover)).toBe(BRIEF_SCOPE_RULE);
    expect(briefScopeRuleFor('brief-check', BRIEF)).toBeNull();
    expect(handover).toContain('1. [major] src/a.ts:1 — nothing reads the setting');
    expect(handover.indexOf('1. [major]')).toBeLessThan(handover.indexOf(LEFT_OUT));
  });
});
