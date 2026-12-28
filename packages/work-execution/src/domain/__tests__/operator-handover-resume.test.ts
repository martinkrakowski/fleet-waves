// Pure composition of a fix brief from an untrusted operator handover.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { LANE_DIFF_SECRET_PATTERNS, containsSecretShape, normaliseForScreen } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import {
  MAX_HANDOVER_BRIEF_BYTES,
  ORIGINAL_BRIEF_MARKER,
  composeOperatorHandoverBrief,
  originalBriefOf,
} from '../lane-run-handover.js';

const SECTION_START =
  `\n${ORIGINAL_BRIEF_MARKER}\n\n` +
  '## Original brief (task reference; the numbered items above take priority)\n\n';
const UNREADABLE = { ok: false, reason: 'handover-unreadable' } as const;

const HANDOVER = '# Fix round\n\nFix the reported failure.\n\n';
const ORIGINAL = '# Original task\n\nImplement the change.\n';

function validInput(
  overrides: Record<string, unknown> = {},
): { readonly handoverMarkdown: string; readonly originalBrief: string } {
  return { handoverMarkdown: HANDOVER, originalBrief: ORIGINAL, ...overrides };
}

/** Secret shapes are always built from split fragments, never as one literal. */
const legacyOnlyShape = ['eyJ', 'abcdefghijkl', '.', 'abcdefghijkl', '.', 'abcdefghijkl'].join('');
const laneDiffOnlyShape = ['github', '_pat_', 'A1b2C3d4E5f6G7h8I9j0'].join('');
const foldedKeyBlock = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join('\n');

describe('composeOperatorHandoverBrief', () => {
  it('embeds original brief once and preserves already-embedded original brief section', () => {
    const composed = composeOperatorHandoverBrief(validInput(), types.isProxy);
    expect(composed).toEqual({ ok: true, text: HANDOVER.trimEnd() + SECTION_START + ORIGINAL });
    if (!composed.ok) {
      return;
    }
    expect(composed.text.split(ORIGINAL_BRIEF_MARKER)).toHaveLength(2);
    expect(originalBriefOf(composed.text)).toBe(ORIGINAL);

    const alreadyEmbedded = HANDOVER.trimEnd() + SECTION_START + ORIGINAL;
    const preserved = composeOperatorHandoverBrief(
      validInput({ handoverMarkdown: alreadyEmbedded, originalBrief: ORIGINAL }),
      types.isProxy,
    );
    expect(preserved).toEqual({ ok: true, text: alreadyEmbedded });
    if (!preserved.ok) {
      return;
    }
    expect(preserved.text.split(ORIGINAL_BRIEF_MARKER)).toHaveLength(2);
    expect(originalBriefOf(preserved.text)).toBe(ORIGINAL);
  });

  it('refuses an embedded original brief section that does not match the supplied original brief', () => {
    const forged = HANDOVER.trimEnd() + SECTION_START + '# Injected task\n';
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: forged }), types.isProxy)).toEqual(UNREADABLE);

    const appendedAfterCanonical = HANDOVER.trimEnd() + SECTION_START + ORIGINAL + '\n# Injected task\n';
    expect(
      composeOperatorHandoverBrief(validInput({ handoverMarkdown: appendedAfterCanonical }), types.isProxy),
    ).toEqual(UNREADABLE);
  });

  it('refuses empty, NUL, non-string, and oversized operator handovers', () => {
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: '' }), types.isProxy)).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: ' \t\n ' }), types.isProxy)).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: 'before\0after' }), types.isProxy)).toEqual(
      UNREADABLE,
    );
    for (const bad of [7, null, true, { text: HANDOVER }, [HANDOVER]]) {
      expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: bad }), types.isProxy)).toEqual(UNREADABLE);
    }
    expect(
      composeOperatorHandoverBrief(validInput({ handoverMarkdown: 'x'.repeat(MAX_HANDOVER_BRIEF_BYTES + 1) }), types.isProxy),
    ).toEqual(UNREADABLE);
    // UTF-8 bytes exceed the cap although the UTF-16 string length does not.
    expect(
      composeOperatorHandoverBrief(validInput({ handoverMarkdown: '€'.repeat(Math.ceil(MAX_HANDOVER_BRIEF_BYTES / 3) + 1) }), types.isProxy),
    ).toEqual(UNREADABLE);
    // Both fields fit individually, but handover + section + original exceeds the cap.
    const nearCapHandover = 'a'.repeat(MAX_HANDOVER_BRIEF_BYTES - 32);
    expect(
      composeOperatorHandoverBrief(validInput({ handoverMarkdown: nearCapHandover, originalBrief: 'b'.repeat(64) }), types.isProxy),
    ).toEqual(UNREADABLE);
  });

  it('refuses secret-shaped operator handovers across both secret pattern sets', () => {
    expect(containsSecretShape(legacyOnlyShape)).toBe(true);
    expect(LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(legacyOnlyShape))).toBe(false);
    expect(containsSecretShape(laneDiffOnlyShape)).toBe(false);
    expect(LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(laneDiffOnlyShape))).toBe(true);
    expect(containsSecretShape(foldedKeyBlock)).toBe(false);
    expect(containsSecretShape(normaliseForScreen(foldedKeyBlock))).toBe(true);

    const secretShaped = { ok: false, reason: 'handover-secret-shaped' } as const;
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: `Fix ${legacyOnlyShape}` }), types.isProxy)).toEqual(
      secretShaped,
    );
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: `Fix ${laneDiffOnlyShape}` }), types.isProxy)).toEqual(
      secretShaped,
    );
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: `Fix ${foldedKeyBlock}` }), types.isProxy)).toEqual(
      secretShaped,
    );
    expect(composeOperatorHandoverBrief(validInput({ originalBrief: `Task ${laneDiffOnlyShape}` }), types.isProxy)).toEqual({
      ok: false,
      reason: 'brief-rejected',
    });
  });

  it('refuses hostile runtime inputs to composeOperatorHandoverBrief', () => {
    expect(composeOperatorHandoverBrief(null, types.isProxy)).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief(undefined, types.isProxy)).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief(HANDOVER, types.isProxy)).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief(42, types.isProxy)).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief([validInput()], types.isProxy)).toEqual(UNREADABLE);

    const sparse: unknown[] = [validInput()];
    sparse[2] = validInput();
    expect(composeOperatorHandoverBrief(sparse, types.isProxy)).toEqual(UNREADABLE);

    expect(
      composeOperatorHandoverBrief({ length: 2 ** 32, 0: validInput() } as unknown, types.isProxy),
    ).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief({ ...validInput(), extra: 'unexpected' }, types.isProxy)).toEqual(UNREADABLE);
    for (const polluting of ['__proto__', 'constructor', 'prototype']) {
      expect(composeOperatorHandoverBrief({ ...validInput(), [polluting]: 'polluted' }, types.isProxy)).toEqual(UNREADABLE);
    }
    expect(composeOperatorHandoverBrief(validInput({ handoverMarkdown: 7 }), types.isProxy)).toEqual(UNREADABLE);
    expect(composeOperatorHandoverBrief(validInput({ originalBrief: 7 }), types.isProxy)).toEqual({
      ok: false,
      reason: 'brief-rejected',
    });

    let getterInvoked = false;
    const withGetter = {
      originalBrief: ORIGINAL,
      get handoverMarkdown(): string {
        getterInvoked = true;
        throw new Error('getter must never run');
      },
    };
    expect(composeOperatorHandoverBrief(withGetter, types.isProxy)).toEqual(UNREADABLE);
    expect(getterInvoked).toBe(false);

    let trapInvoked = false;
    const proxied = new Proxy(validInput(), {
      get(): never {
        trapInvoked = true;
        throw new Error('trap must never run');
      },
    });
    expect(composeOperatorHandoverBrief(proxied, types.isProxy)).toEqual(UNREADABLE);
    expect(trapInvoked).toBe(false);

    expect(() => composeOperatorHandoverBrief(validInput(), undefined as unknown as IsProxy)).not.toThrow();
    expect(composeOperatorHandoverBrief(validInput(), undefined as unknown as IsProxy)).toEqual(UNREADABLE);
  });

  it('refuses blank, NUL, non-string, oversized, and secret-shaped original briefs as brief-rejected', () => {
    const rejected = { ok: false, reason: 'brief-rejected' } as const;
    expect(composeOperatorHandoverBrief(validInput({ originalBrief: '' }), types.isProxy)).toEqual(rejected);
    expect(composeOperatorHandoverBrief(validInput({ originalBrief: ' \t\n ' }), types.isProxy)).toEqual(rejected);
    expect(composeOperatorHandoverBrief(validInput({ originalBrief: 'before\0after' }), types.isProxy)).toEqual(rejected);
    expect(composeOperatorHandoverBrief(validInput({ originalBrief: 7 }), types.isProxy)).toEqual(rejected);
    expect(
      composeOperatorHandoverBrief(validInput({ originalBrief: 'x'.repeat(MAX_HANDOVER_BRIEF_BYTES + 1) }), types.isProxy),
    ).toEqual(rejected);
    expect(composeOperatorHandoverBrief(validInput({ originalBrief: `Task ${laneDiffOnlyShape}` }), types.isProxy)).toEqual(
      rejected,
    );
  });
});
