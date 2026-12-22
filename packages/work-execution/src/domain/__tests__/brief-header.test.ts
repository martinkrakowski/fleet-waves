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

  it.each(['Fix-rounds: 0', 'Fix-rounds: 3', 'Fix-rounds: 12', 'Fix-rounds:', 'fix-rounds: 1', ' Fix-rounds: 1', 'Fix-rounds: 1\nFix-rounds: 1'])(
    'refuses %j instead of ignoring it',
    (line) => {
      expect(readBriefFixRounds(line + '\n## Goal\n')).toEqual({ ok: false, reason: BRIEF_FIX_ROUNDS_INVALID });
    },
  );
});
