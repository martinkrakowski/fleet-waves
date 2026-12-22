import { describe, expect, it } from 'vitest';

import {
  MAX_RESERVED_LINE_LENGTH,
  MAX_RESERVED_OWNED_PATHS,
  MAX_RESERVED_PARTS,
  reviewReservedScopeOf,
} from '../review-reserved-scope.js';

const MANIFEST = { ownedPaths: ['src/a.ts', 'src/a.test.ts'], acceptanceChecks: ['yarn test'] };

function brief(...deferred: string[]): string {
  return ['# UNIT-1', '', '## Steps', '', '- write the module', '', ...deferred, '', '## Commit', '', '- one commit'].join('\n');
}

describe('the reserved scope of a brief', () => {
  it('is the items of the Deferred section and the owned paths, and nothing else of the brief', () => {
    const prose = brief(
      '## Deferred',
      '',
      '- the command registration -> UNIT-2',
      '* the policy key',
      '  that turns it on -> UNIT-3',
      '',
      'Reviewer: an item listed under Deferred is out of scope for this unit.',
    );
    expect(reviewReservedScopeOf(prose, MANIFEST)).toEqual({
      reservedParts: ['the command registration -> UNIT-2', 'the policy key that turns it on -> UNIT-3'],
      ownedPaths: ['src/a.ts', 'src/a.test.ts'],
    });
  });

  it.each([
    ['no section', brief()],
    ['an empty section', brief('## Deferred')],
    ['nothing', brief('## Deferred', '', '- nothing')],
    ['None.', brief('## Deferred', '', '- None.')],
    ['a longer heading', brief('## Deferred ideas', '', '- a part -> UNIT-2')],
    ['a section inside a code fence', brief('```text', '## Deferred', '- a part -> UNIT-2', '```')],
    ['a tilde line inside a backtick fence', brief('```md', '~~~', '## Deferred', '- a part -> UNIT-2', '```')],
    ['a backtick line inside a tilde fence', brief('~~~', '```', '## Deferred', '- a part -> UNIT-2', '~~~')],
    ['a shorter run inside a longer fence', brief('````md', '```', '## Deferred', '- a part -> UNIT-2', '````')],
    ['a run with text after it inside a fence', brief('```', '```md', '## Deferred', '- a part -> UNIT-2', '```')],
    ['an indented run inside a fence', brief('```', '    ```', '## Deferred', '- a part -> UNIT-2', '```')],
    ['a fence that is never closed', brief('```', 'code', '', '## Deferred', '- a part -> UNIT-2')],
    ['items inside a code fence', brief('## Deferred', '```text', '- a part -> UNIT-2', '```')],
  ])('is absent for %s', (_name, prose) => {
    expect(reviewReservedScopeOf(prose, MANIFEST)).toBeUndefined();
  });

  it.each([
    ['a longer closing run', ['```', 'code', '`````  ']],
    ['a fence with another marker inside', ['````md', '~~~', '```', '````']],
    ['a line of inline code', ['```code``` is not a fence']],
    ['a run indented by four spaces', ['    ```']],
  ])('is read after %s', (_name, before) => {
    expect(reviewReservedScopeOf(brief(...before, '', '## Deferred', '', '- a part -> UNIT-2'), MANIFEST)?.reservedParts).toEqual([
      'a part -> UNIT-2',
    ]);
  });

  it('is bounded in lines and in line length, and says how many entries it left out', () => {
    const parts = Array.from({ length: MAX_RESERVED_PARTS + 3 }, (_, n) => `- part ${n} ${'x'.repeat(500)}`);
    const ownedPaths = Array.from({ length: MAX_RESERVED_OWNED_PATHS + 2 }, (_, n) => `src/${n}.ts`);
    const scope = reviewReservedScopeOf(brief('## Deferred', '', ...parts), { ownedPaths });
    expect(scope?.reservedParts).toHaveLength(MAX_RESERVED_PARTS + 1);
    expect(scope?.reservedParts.every((part) => part.length <= MAX_RESERVED_LINE_LENGTH)).toBe(true);
    expect(scope?.reservedParts.at(-1)).toBe('(3 more not shown)');
    expect(scope?.ownedPaths.at(-1)).toBe('(2 more not shown)');
  });

  it('keeps each entry on one line and takes no owned path that is not text', () => {
    const scope = reviewReservedScopeOf(brief('## Deferred', '', '- a\tpart\u0007 -> UNIT-2'), {
      ownedPaths: ['src/a.ts\n- injected', 7, null],
    });
    expect(scope).toEqual({ reservedParts: ['a part -> UNIT-2'], ownedPaths: ['src/a.ts - injected'] });
    expect(reviewReservedScopeOf(brief('## Deferred', '', '- a -> B'), { ownedPaths: 'src' })?.ownedPaths).toEqual([]);
  });
});
