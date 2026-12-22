import { describe, expect, it } from 'vitest';

import { BRIEF_FIX_ROUNDS_INVALID, readBriefFixRounds } from '../brief-header.js';

describe('readBriefFixRounds', () => {
  it('reads the header line, with or without a reason', () => {
    expect(readBriefFixRounds('Tier 2.\nFix-rounds: 1\n\n## Goal\n')).toEqual({ ok: true, limit: 1 });
    expect(readBriefFixRounds('Tier 2.\r\nFix-rounds: 2 because the first round only renames\r\n')).toEqual({ ok: true, limit: 2 });
  });

  it('answers no limit without a header line and never reads the brief body', () => {
    expect(readBriefFixRounds('Tier 2.\n\n## Goal\nFix-rounds: 1\n')).toEqual({ ok: true, limit: undefined });
  });

  it('ends a line at a bare CR too, for the directive and for the heading', () => {
    expect(readBriefFixRounds('Tier 2.\rFix-rounds: 1\r## Goal\r')).toEqual({ ok: true, limit: 1 });
    expect(readBriefFixRounds('Tier 2.\rFix-rounds: 5\r## Goal\r')).toEqual({ ok: false, reason: BRIEF_FIX_ROUNDS_INVALID });
    expect(readBriefFixRounds('Tier 2.\r## Goal\rFix-rounds: 1\r')).toEqual({ ok: true, limit: undefined });
  });

  it.each(['- Fix-rounds: 1', '+ Fix-rounds: 1', '1. Fix-rounds: 1', '- [ ] Fix-rounds: 1', '**Fix-rounds:** 1', '> `Fix-rounds`: 1', '# Fix-rounds: 1', 'Fix rounds: 1', 'fix_rounds : 1', 'Fix-**rounds**: 1', '**Fix** - rounds: 1'])(
    'refuses the decorated line %j with the accepted form',
    (line) => {
      expect(readBriefFixRounds(`Tier 2.\n${line}\n## Goal\n`)).toEqual({ ok: false, reason: BRIEF_FIX_ROUNDS_INVALID });
    },
  );

  it('leaves other header text alone', () => {
    expect(readBriefFixRounds('# Fix rounds of the gate\n- `fixRounds`: a count\nThe fix-rounds: see below\nFix-rounds are few: two\n')).toEqual({ ok: true, limit: undefined });
  });

  it.each(['Fix-rounds: 0', 'Fix-rounds: 3', 'Fix-rounds: 12', 'Fix-rounds:', 'fix-rounds: 1', ' Fix-rounds: 1', 'Fix-rounds: 1\nFix-rounds: 1'])(
    'refuses %j instead of ignoring it',
    (line) => {
      expect(readBriefFixRounds(line + '\n## Goal\n')).toEqual({ ok: false, reason: BRIEF_FIX_ROUNDS_INVALID });
    },
  );
});
