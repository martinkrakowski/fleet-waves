import { describe, expect, it } from 'vitest';

import {
  ACCEPTED_GAPS_HEADING,
  MAX_ACCEPTED_GAP_LENGTH,
  MAX_ACCEPTED_GAPS,
  MAX_RESERVED_LINE_LENGTH,
  MAX_RESERVED_OWNED_PATHS,
  MAX_RESERVED_PARTS,
  MAX_REVIEW_BOUNDED_BYTES_LENGTH,
  MAX_REVIEW_GOAL_LENGTH,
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

  it('carries the input boundary line of the brief, with or without deferred parts', () => {
    const withParts = reviewReservedScopeOf(
      brief('## Deferred', '', '- a part -> UNIT-2', '', 'Input-boundary: yes live, the request object read by the adapter'),
      MANIFEST,
    );
    expect(withParts).toEqual({
      reservedParts: ['a part -> UNIT-2'],
      ownedPaths: ['src/a.ts', 'src/a.test.ts'],
      inputBoundary: 'Input-boundary: yes live, the request object read by the adapter',
    });
    const withoutParts = reviewReservedScopeOf('# UNIT-1\n\nInput-boundary: yes both, the argument vector\n', MANIFEST);
    expect(withoutParts).toEqual({
      reservedParts: [],
      ownedPaths: ['src/a.ts', 'src/a.test.ts'],
      inputBoundary: 'Input-boundary: yes both, the argument vector',
    });
  });

  it('takes no input boundary line that is repeated, too long or inside a code fence', () => {
    const repeated = reviewReservedScopeOf(
      brief('## Deferred', '', '- a part -> UNIT-2', '', 'Input-boundary: yes live, x', 'Input-boundary: no, y'),
      MANIFEST,
    );
    expect(repeated).toEqual({ reservedParts: ['a part -> UNIT-2'], ownedPaths: ['src/a.ts', 'src/a.test.ts'] });
    expect(repeated).not.toHaveProperty('inputBoundary');
    const tooLong = reviewReservedScopeOf(
      brief('## Deferred', '', '- a part -> UNIT-2', '', `Input-boundary: ${'x'.repeat(MAX_RESERVED_LINE_LENGTH)}`),
      MANIFEST,
    );
    expect(tooLong).not.toHaveProperty('inputBoundary');
    expect(JSON.stringify(tooLong)).not.toContain('…');
    const fenced = reviewReservedScopeOf(
      brief('## Deferred', '', '- a part -> UNIT-2', '', '```text', 'Input-boundary: yes live, x', '```'),
      MANIFEST,
    );
    expect(fenced).not.toHaveProperty('inputBoundary');
    const mixedSpelling = reviewReservedScopeOf(brief('## Deferred', '', '- a part -> UNIT-2', '', 'Hostile-input-override: no, y', 'Input-boundary: no, z'), MANIFEST);
    expect(mixedSpelling).not.toHaveProperty('inputBoundary');
  });

  it('gives no scope for a brief with no deferred part and no boundary line', () => {
    expect(reviewReservedScopeOf(brief(), MANIFEST)).toBeUndefined();
    expect(reviewReservedScopeOf(brief('## Deferred', '', '- nothing'), MANIFEST)).toBeUndefined();
  });

  it('reads the input boundary line of a brief with CRLF line endings', () => {
    const prose = ['# UNIT-1', '', 'Hostile-input-override: no, argv (parsed elsewhere)', ''].join('\r\n');
    const scope = reviewReservedScopeOf(prose, MANIFEST);
    expect(scope?.inputBoundary).toBe('Hostile-input-override: no, argv (parsed elsewhere)');
    expect(scope?.inputBoundary).not.toContain('\r');
  });

  it('carries the goal of the brief on one line, without any other section', () => {
    const prose = ['# UNIT-1', '', '## Goal', '', 'Add the setting,', 'off by default.\tNothing reads it yet.', '', '### Why', '', '## Steps', '', '- write it'].join('\n');
    expect(reviewReservedScopeOf(prose, MANIFEST)).toEqual({
      reservedParts: [],
      ownedPaths: ['src/a.ts', 'src/a.test.ts'],
      goal: 'Add the setting, off by default. Nothing reads it yet. ### Why',
    });
  });

  it('carries a goal of exactly the limit and never cuts a longer one', () => {
    const goalOf = (goal: string) => reviewReservedScopeOf(brief('## Goal', '', goal, '', '## Deferred', '', '- a part -> UNIT-2'), MANIFEST);
    expect(goalOf('g'.repeat(MAX_REVIEW_GOAL_LENGTH))?.goal).toHaveLength(MAX_REVIEW_GOAL_LENGTH);
    const longer = goalOf('g'.repeat(MAX_REVIEW_GOAL_LENGTH + 1));
    expect(longer?.reservedParts).toEqual(['a part -> UNIT-2']);
    expect(longer).not.toHaveProperty('goal');
  });

  it.each([
    ['empty', ['## Goal', '']],
    ['repeated', ['## Goal', 'One.', '## Goal', 'Two.']],
    ['inside a code fence', ['```text', '## Goal', 'One.', '```']],
    ['under a longer heading', ['## Goals of later units', 'One.']],
  ])('carries no goal that is %s', (_name, lines) => {
    expect(reviewReservedScopeOf(brief(...lines), MANIFEST)).toBeUndefined();
  });

  describe('the bounded bytes line', () => {
    const LINE = 'Bounded bytes: no new limit is wanted; the file is read whole today.';
    const lineOf = (...lines: string[]) => reviewReservedScopeOf(brief('## Hostile input', '', ...lines), MANIFEST)?.boundedBytes;

    it('is the one bullet of the Hostile input section, and nothing else of that section', () => {
      const prose = brief('## Hostile input', '', 'The file is decoded once.', '', `- ${LINE}`, '- Exact keys: an unknown key is refused.', '', 'Every title matches.');
      expect(reviewReservedScopeOf(prose, MANIFEST)).toEqual({
        reservedParts: [],
        ownedPaths: ['src/a.ts', 'src/a.test.ts'],
        boundedBytes: LINE,
      });
    });

    it('is read with CRLF line endings and before a paragraph or a heading that is not part of the bullet', () => {
      expect(lineOf(`- ${LINE}\r`, '\r', 'Every title matches.\r')).toBe(LINE);
      expect(lineOf(`* ${LINE}`, '### Notes', 'text')).toBe(LINE);
    });

    it('is put on one line, with control characters and runs of spaces made one space', () => {
      expect(lineOf('- Bounded bytes: no\u0007new\u2028limit \t is wanted')).toBe('Bounded bytes: no new limit is wanted');
    });

    it('is carried at exactly the length limit and never cut above it', () => {
      const text = `Bounded bytes: ${'x'.repeat(MAX_REVIEW_BOUNDED_BYTES_LENGTH - 'Bounded bytes: '.length)}`;
      expect(lineOf(`- ${text}`)).toBe(text);
      expect(lineOf(`- ${text}x`)).toBeUndefined();
    });

    it.each([
      ['missing', ['- Exact keys: an unknown key is refused.']],
      ['empty', ['- Bounded bytes:   ']],
      ['repeated', [`- ${LINE}`, `- ${LINE}`]],
      ['repeated with an empty one', [`- ${LINE}`, '- Bounded bytes:']],
      ['repeated in a second section', [`- ${LINE}`, '', '## Hostile input', '', '- Bounded bytes: input over 1 MiB is refused.']],
      ['holding an invisible character', ['- Bounded bytes: no\u200B new limit is wanted.']],
      ['holding a direction override', ['- Bounded bytes: \u202Eno new limit is wanted.']],
      ['inside a code fence', ['```text', `- ${LINE}`, '```']],
      ['in another section', ['', '## Steps', '', `- ${LINE}`]],
      ['a sentence and not a bullet', [LINE]],
      ['continued on an indented line', [`- ${LINE}`, '  Except for the new read, which is limited.']],
      ['continued on a line that is not indented', [`- ${LINE}`, 'Except for the new read, which is limited.']],
      ['continued after an empty line', [`- ${LINE}`, '', '  Except for the new read, which is limited.']],
      ['followed by a nested bullet', [`- ${LINE}`, '  - except for the new read']],
      ['in a brief that was cut', [`- ${LINE}`, '', '[original brief truncated: 120 bytes omitted; read the brief file in the worktree]']],
    ])('is not carried when it is %s', (_name, lines) => {
      expect(reviewReservedScopeOf(brief('## Hostile input', '', ...lines), MANIFEST)).toBeUndefined();
    });

    it.each([
      ['bold on one word', '- **Bounded** bytes: at most 1 MiB.'],
      ['bold on each word', '- **Bounded** **bytes:** at most 1 MiB.'],
      ['bold on both words', '- **Bounded bytes:** at most 1 MiB.'],
      ['underscores', '- _Bounded_ bytes: at most 1 MiB.'],
      ['backticks', '- `Bounded bytes`: at most 1 MiB.'],
      ['a plus sign', '+ Bounded bytes: at most 1 MiB.'],
      ['a tab', '-\tBounded bytes: at most 1 MiB.'],
      ['a number', '1. Bounded bytes: at most 1 MiB.'],
      ['a number in brackets', '(1) Bounded bytes: at most 1 MiB.'],
      ['a letter as its number', 'a) Bounded bytes: at most 1 MiB.'],
      ['a nested bullet', '  - Bounded bytes: at most 1 MiB.'],
      ['a nested bullet with a bold word', '  - Bounded **bytes**: at most 1 MiB.'],
      ['a paragraph line', 'Bounded bytes: at most 1 MiB.'],
      ['other letter case', '- bounded BYTES: at most 1 MiB.'],
      ['other letter case and a hyphen', '- BOUNDED-BYTES: at most 1 MiB.'],
      ['an invisible character', '- Bound\u200Bed bytes: at most 1 MiB.'],
      ['no colon', '- **Bounded** bytes'],
      ['a link', '- [Bounded bytes](limits): a cap is required.'],
      ['more words and no colon', '- Bounded bytes need a cap'],
      ['a second section with closing hashes', '## Hostile input ##\n\n- Bounded bytes: at most 1 MiB.'],
      ['the words in another section', '## Notes\n\nThe read keeps its cap on bounded bytes.'],
      ['the words in the middle of another line', 'The read has a cap, so bounded bytes are required: at most 1 MiB.'],
    ])('is not carried beside a second one written with %s, nor is that one alone', (_name, second) => {
      expect(lineOf(`- ${LINE}`, '- Exact keys: refused.', '', second)).toBeUndefined();
      expect(lineOf(second)).toBeUndefined();
    });
  });

  it('keeps each entry on one line and takes no owned path that is not text', () => {
    const scope = reviewReservedScopeOf(brief('## Deferred', '', '- a\tpart\u0007 -> UNIT-2'), {
      ownedPaths: ['src/a.ts\n- injected', 7, null],
    });
    expect(scope).toEqual({ reservedParts: ['a part -> UNIT-2'], ownedPaths: ['src/a.ts - injected'] });
    expect(reviewReservedScopeOf(brief('## Deferred', '', '- a -> B'), { ownedPaths: 'src' })?.ownedPaths).toEqual([]);
  });

  describe('the accepted gaps of a brief', () => {
    const FIRST_GAP =
      "`remove` and `pruneEntries` still unlink by path with no second read. `remove` is the reader's confirmation. `pruneEntries` drops the oldest paths it just counted. Only `list`'s expiry branch confirms identity.";
    const SECOND_GAP =
      'A crash after a failed directory flush can still lose the directory entry. The answer is `stored` because the name is linked now. The comment says so.';

    it('carries the items of the not-a-finding section in brief order', () => {
      expect(ACCEPTED_GAPS_HEADING).toBe('## Not a finding');
      const prose = brief(
        '## Not a finding',
        '',
        `- ${FIRST_GAP}`,
        `- ${SECOND_GAP}`,
        '- an   item\twith\u0007spaces',
        '  that continues on the next line',
      );
      expect(reviewReservedScopeOf(prose, MANIFEST)).toEqual({
        reservedParts: [],
        ownedPaths: ['src/a.ts', 'src/a.test.ts'],
        acceptedGaps: [FIRST_GAP, SECOND_GAP, 'an item with spaces that continues on the next line'],
      });
    });

    it('leaves out an accepted gap that is too long or holds an invisible character, never cutting it', () => {
      const atLimit = 'a'.repeat(MAX_ACCEPTED_GAP_LENGTH);
      const overLimit = 'b'.repeat(MAX_ACCEPTED_GAP_LENGTH + 1);
      const prose = brief(
        '## Not a finding',
        '',
        '- short one',
        `- ${atLimit}`,
        `- ${overLimit}`,
        '- holds\u200Bone',
        '- direction\u202Eoverride',
        '- after one',
      );
      expect(reviewReservedScopeOf(prose, MANIFEST)?.acceptedGaps).toEqual(['short one', atLimit, 'after one']);
    });

    it('carries all thirty-two decisions of a brief and one of 412 characters', () => {
      const gaps = Array.from({ length: 32 }, (_, index) => `decision ${index}: ${'why '.repeat(index === 16 ? 100 : 30).trim()}`);
      expect(gaps[16]).toHaveLength(412);
      expect(reviewReservedScopeOf(brief('## Not a finding', '', ...gaps.map((gap) => `- ${gap}`)), MANIFEST)?.acceptedGaps).toEqual(gaps);
    });

    it('carries only the first forty accepted gaps', () => {
      expect(MAX_ACCEPTED_GAPS).toBe(40);
      const gaps = Array.from({ length: MAX_ACCEPTED_GAPS + 2 }, (_, index) => `- gap ${index}`);
      const scope = reviewReservedScopeOf(brief('## Not a finding', '', ...gaps), MANIFEST);
      expect(scope?.acceptedGaps).toEqual(Array.from({ length: MAX_ACCEPTED_GAPS }, (_, index) => `gap ${index}`));
    });

    it.each([
      ['nothing', '- nothing'],
      ['None.', '- None.'],
      ['n/a', '- n/a'],
    ])('carries no accepted gap for %s', (_name, item) => {
      expect(reviewReservedScopeOf(brief('## Not a finding', '', item), MANIFEST)).toBeUndefined();
    });

    it('carries no accepted gaps from a repeated section, a code fence or a cut brief', () => {
      const boundary = 'Input-boundary: yes both, the argument vector';
      const cases = [
        brief('## Not a finding', '', '- one accepted gap', '', '## Not a finding', '', '- another accepted gap', '', boundary),
        brief('```text', '## Not a finding', '- a fenced gap', '```', '', boundary),
        brief('## Not a finding', '', '- a gap of a cut brief', '', '[original brief truncated: 120 bytes omitted; read the brief file in the worktree]', '', boundary),
      ];
      for (const prose of cases) {
        const scope = reviewReservedScopeOf(prose, MANIFEST);
        expect(scope).not.toHaveProperty('acceptedGaps');
        expect(scope?.inputBoundary).toBe(boundary);
      }
    });

    it('yields an extract for a brief whose only content is an accepted gap', () => {
      expect(reviewReservedScopeOf('# UNIT-1\n\n## Not a finding\n\n- the only accepted gap\n', MANIFEST)).toEqual({
        reservedParts: [],
        ownedPaths: ['src/a.ts', 'src/a.test.ts'],
        acceptedGaps: ['the only accepted gap'],
      });
    });
  });
});
