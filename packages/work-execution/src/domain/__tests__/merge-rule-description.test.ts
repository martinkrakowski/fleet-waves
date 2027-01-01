import { describe, expect, it } from 'vitest';

import {
  evaluateDescriptionPhrases,
  evaluateDocsChange,
} from '../merge-rule-description.js';

describe('evaluateDescriptionPhrases', () => {
  it('passes a public description without a configured phrase', () => {
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'A red widget and item-x.',
        phrases: ['blue widget', 'item-#'],
      }),
    ).toEqual({ outcome: 'pass' });
  });

  it('refuses a whole phrase in any case, as a plural and with digits, and returns only the count', () => {
    const phrases = ['blue widget', 'item-#'];
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'Two Blue Widgets.',
        phrases,
      }),
    ).toEqual({ outcome: 'refuse', reason: 'phrase-found', count: 1 });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'see ITEM-12',
        phrases,
      }),
    ).toEqual({ outcome: 'refuse', reason: 'phrase-found', count: 1 });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'blue widget, blue widget\n(item-7)',
        phrases,
      }),
    ).toEqual({ outcome: 'refuse', reason: 'phrase-found', count: 2 });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'blue widget',
        phrases: ['blue widget', 'blue widget'],
      }),
    ).toEqual({ outcome: 'refuse', reason: 'phrase-found', count: 1 });
  });

  it('passes a phrase that is only part of a longer word or is broken over two lines', () => {
    const phrases = ['blue widget', 'item-#'];
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'blue widgetry, skyblue widget, item-12b',
        phrases,
      }),
    ).toEqual({ outcome: 'pass' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'blue\nwidget',
        phrases,
      }),
    ).toEqual({ outcome: 'pass' });
  });

  it('passes a private repository whatever the description holds', () => {
    expect(
      evaluateDescriptionPhrases({
        visibility: 'private',
        description: 'blue widget',
        phrases: ['blue widget', 'item-#'],
      }),
    ).toEqual({ outcome: 'pass' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'private',
        description: null,
        phrases: null,
      }),
    ).toEqual({ outcome: 'pass' });
  });

  it('is undecided for each fact that could not be read', () => {
    expect(
      evaluateDescriptionPhrases({
        visibility: 'unknown',
        description: 'text',
        phrases: ['blue widget'],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'visibility-unknown' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: null,
        phrases: ['blue widget'],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'description-unreadable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: '',
        phrases: ['blue widget'],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'description-unreadable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: null,
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: [],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: ['a'],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: ['a.b'],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: ['Blue'],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: ['a'.repeat(81)],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: ['ok', ''],
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: Array(201).fill('ok'),
      }),
    ).toEqual({ outcome: 'undecided', reason: 'phrases-unusable' });
    expect(
      evaluateDescriptionPhrases({
        visibility: 'public',
        description: 'text',
        phrases: Array(200).fill('ok'),
      }),
    ).toEqual({ outcome: 'pass' });
  });
});

describe('evaluateDocsChange', () => {
  it('refuses a behaviour change in a documented package without a docs change or a docs line', () => {
    const packagesWithDocs = new Set(['packages/a', 'apps/b']);
    expect(
      evaluateDocsChange({
        changedPaths: [
          'packages/a/src/x.ts',
          'apps/b/run.sh',
          'packages/a/src/y.py',
          'packages/c/src/x.ts',
        ],
        packagesWithDocs,
        description: '',
      }),
    ).toEqual({
      outcome: 'refuse',
      reason: 'docs-not-updated',
      packages: ['apps/b', 'packages/a'],
    });
    expect(
      evaluateDocsChange({
        changedPaths: [
          'packages/a/src/x.test.helper.ts',
          'packages/c/README.md',
          'packages/a/src/README.md',
        ],
        packagesWithDocs,
        description: '',
      }),
    ).toEqual({
      outcome: 'refuse',
      reason: 'docs-not-updated',
      packages: ['packages/a'],
    });
  });

  it('passes when the same package changed its README or its docs folder', () => {
    const packagesWithDocs = new Set(['packages/a', 'apps/b']);
    expect(
      evaluateDocsChange({
        changedPaths: ['packages/a/src/x.ts', 'packages/a/README.md'],
        packagesWithDocs,
        description: '',
      }),
    ).toEqual({ outcome: 'pass' });
    expect(
      evaluateDocsChange({
        changedPaths: ['apps/b/src/x.ts', 'apps/b/docs/how.md'],
        packagesWithDocs,
        description: '',
      }),
    ).toEqual({ outcome: 'pass' });
  });

  it('asks for no docs change when only tests or documentation changed', () => {
    const packagesWithDocs = new Set(['packages/a', 'tools/a']);
    const only = (suffix: string) =>
      evaluateDocsChange({
        changedPaths: [`packages/a/${suffix}`],
        packagesWithDocs,
        description: '',
      });
    for (const suffix of [
      'src/__tests__/x.ts',
      'test/x.ts',
      'src/tests/x.ts',
      'fixture/x.ts',
      'src/fixtures/x.ts',
      'dist/x.js',
      'node_modules/x.js',
      'src/docs/x.ts',
      'src/x.test.ts',
      'src/x.spec.js',
      'package.json',
    ]) {
      expect(only(suffix)).toEqual({ outcome: 'pass' });
    }
    expect(
      evaluateDocsChange({
        changedPaths: ['tools/a/x.ts'],
        packagesWithDocs,
        description: '',
      }),
    ).toEqual({ outcome: 'pass' });
  });

  it('accepts a docs line only with a reason of three words on the same line', () => {
    const base = {
      changedPaths: ['packages/a/src/x.ts'],
      packagesWithDocs: new Set(['packages/a']),
    };
    expect(
      evaluateDocsChange({
        ...base,
        description: 'Some change\n- Docs: unchanged because nothing visible changed',
      }),
    ).toEqual({ outcome: 'pass' });
    expect(
      evaluateDocsChange({
        ...base,
        description: 'docs: unchanged because internal only',
      }),
    ).toEqual({
      outcome: 'refuse',
      reason: 'docs-not-updated',
      packages: ['packages/a'],
    });
    expect(
      evaluateDocsChange({
        ...base,
        description: 'docs: unchanged because internal only\nthanks',
      }),
    ).toEqual({
      outcome: 'refuse',
      reason: 'docs-not-updated',
      packages: ['packages/a'],
    });
  });

  it('is undecided for each docs fact that could not be read', () => {
    expect(
      evaluateDocsChange({
        changedPaths: null,
        packagesWithDocs: new Set(['packages/a']),
        description: '',
      }),
    ).toEqual({ outcome: 'undecided', reason: 'paths-unreadable' });
    expect(
      evaluateDocsChange({
        changedPaths: ['packages/a/src/x.ts'],
        packagesWithDocs: null,
        description: '',
      }),
    ).toEqual({ outcome: 'undecided', reason: 'packages-unreadable' });
    expect(
      evaluateDocsChange({
        changedPaths: ['packages/a/src/x.ts'],
        packagesWithDocs: new Set(['packages/a']),
        description: null,
      }),
    ).toEqual({ outcome: 'undecided', reason: 'description-unreadable' });
  });
});
