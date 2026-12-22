/**
 * Tests for the BRIEFVALID-1 pure brief validity rule. Every call passes
 * `types.isProxy` from `node:util` as the required positional detector.
 * Expected results are written out literally, never derived from the code.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { BRIEF_VALIDITY_REASONS, evaluateBriefValidity } from '../brief-validity.js';

const isProxy = types.isProxy;

const BASE_SHA = 'a'.repeat(40);
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const PATH = 'packages/work-execution/src/domain/brief-validity.ts';
const OTHER_PATH = 'packages/work-execution/src/domain/plain-record-reads.ts';

/** The fixed malformed result every hostile input gives. */
const MALFORMED = { outcome: 'unknown', unreadable: ['input'] };

function range(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { fromLine: 10, toLine: 20, foundAtLines: [10], ...overrides };
}

function file(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    path: PATH,
    isNew: false,
    existsAtTip: true,
    changed: false,
    lineCountAtTip: 100,
    ranges: [],
    ...overrides,
  };
}

function prerequisite(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'dep-1', merged: true, ...overrides };
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recordedBaseSha: BASE_SHA,
    baseExists: true,
    halted: false,
    lintOk: true,
    prerequisites: [],
    files: [],
    ...overrides,
  };
}

function evaluate(value: unknown) {
  return evaluateBriefValidity(value, isProxy);
}

describe('evaluateBriefValidity', () => {
  it('exports the eight reasons in the listed order', () => {
    expect(BRIEF_VALIDITY_REASONS).toEqual([
      'no-recorded-base',
      'base-missing',
      'prerequisite-unmerged',
      'file-missing',
      'file-changed',
      'range-invalid',
      'lint-failed',
      'halted',
    ]);
  });

  // --- the table, row by row -------------------------------------------------

  it('accepts a brief whose files did not change', () => {
    const result = evaluate(input({ files: [file({ ranges: [range()] })] }));
    expect(result).toEqual({ outcome: 'valid', refreshed: [], changedElsewhere: [] });
  });

  it('reports no-recorded-base and skips the base and file rows', () => {
    const result = evaluate(
      input({
        recordedBaseSha: null,
        baseExists: null,
        files: [file({ changed: true, existsAtTip: null, lineCountAtTip: null })],
      }),
    );
    // The base row would be unread (baseExists is null) and the file row would
    // be file-changed, but both are skipped, so only the one reason remains.
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'no-recorded-base', subject: null }],
    });
  });

  it('reports base-missing and skips the file rows', () => {
    const result = evaluate(
      input({
        baseExists: false,
        files: [file({ changed: true, existsAtTip: null, lineCountAtTip: null })],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'base-missing', subject: null }],
    });
  });

  it('reports prerequisite-unmerged for each unmerged prerequisite in input order', () => {
    const result = evaluate(
      input({
        prerequisites: [
          prerequisite({ id: 'dep-a', merged: false }),
          prerequisite({ id: 'dep-b', merged: true }),
          prerequisite({ id: 'dep-c', merged: false }),
        ],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [
        { reason: 'prerequisite-unmerged', subject: 'dep-a' },
        { reason: 'prerequisite-unmerged', subject: 'dep-c' },
      ],
    });
  });

  it('reports file-missing and skips its other rows', () => {
    const result = evaluate(
      input({
        files: [
          file({
            existsAtTip: false,
            changed: null,
            lineCountAtTip: null,
            ranges: [range({ foundAtLines: null })],
          }),
        ],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'file-missing', subject: PATH }],
    });
  });

  it('reports file-changed for a changed file with no cited range', () => {
    const result = evaluate(input({ files: [file({ changed: true, ranges: [] })] }));
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'file-changed', subject: PATH }],
    });
  });

  it('accepts a change on unrelated lines and names the file', () => {
    const result = evaluate(
      input({
        files: [file({ changed: true, ranges: [range({ fromLine: 10, toLine: 20, foundAtLines: [10] })] })],
      }),
    );
    expect(result).toEqual({ outcome: 'valid', refreshed: [], changedElsewhere: [PATH] });
  });

  it('rejects an out-of-bounds changed range whose text remains at fromLine', () => {
    const result = evaluate(
      input({
        files: [
          file({
            changed: true,
            lineCountAtTip: 5,
            ranges: [range({ fromLine: 10, toLine: 20, foundAtLines: [10] })],
          }),
        ],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'range-invalid', subject: PATH }],
    });
  });

  it('refreshes a range whose text moved to exactly one other place', () => {
    const result = evaluate(
      input({
        files: [
          file({
            changed: true,
            lineCountAtTip: 100,
            ranges: [range({ fromLine: 10, toLine: 12, foundAtLines: [40] })],
          }),
        ],
      }),
    );
    expect(result).toEqual({
      outcome: 'valid',
      refreshed: [{ path: PATH, fromLine: 10, toLine: 12, newFromLine: 40, newToLine: 42 }],
      changedElsewhere: [],
    });
  });

  it('reports file-changed when the cited text is found at two other places', () => {
    const result = evaluate(
      input({
        files: [file({ changed: true, ranges: [range({ fromLine: 10, foundAtLines: [30, 60] })] })],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'file-changed', subject: PATH }],
    });
  });

  it('reports range-invalid when the text is gone and toLine is beyond the tip', () => {
    const result = evaluate(
      input({
        files: [
          file({ changed: true, lineCountAtTip: 50, ranges: [range({ fromLine: 10, toLine: 60, foundAtLines: [] })] }),
        ],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'range-invalid', subject: PATH }],
    });
  });

  it('reports file-changed when the text is gone and toLine is within the tip', () => {
    const result = evaluate(
      input({
        files: [
          file({ changed: true, lineCountAtTip: 100, ranges: [range({ fromLine: 10, toLine: 60, foundAtLines: [] })] }),
        ],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'file-changed', subject: PATH }],
    });
  });

  it('reports range-invalid for a range of an unchanged file beyond the tip', () => {
    const result = evaluate(
      input({
        files: [
          file({
            changed: false,
            lineCountAtTip: 50,
            ranges: [range({ fromLine: 10, toLine: 60, foundAtLines: null })],
          }),
        ],
      }),
    );
    // foundAtLines is not needed for an unchanged file.
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'range-invalid', subject: PATH }],
    });
  });

  it('reports lint-failed', () => {
    expect(evaluate(input({ lintOk: false }))).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'lint-failed', subject: null }],
    });
  });

  it('reports halted', () => {
    expect(evaluate(input({ halted: true }))).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'halted', subject: null }],
    });
  });

  it('accepts a new file that did not change without reading its existence', () => {
    const result = evaluate(
      input({ files: [file({ isNew: true, existsAtTip: null, changed: false, ranges: [range()] })] }),
    );
    expect(result).toEqual({ outcome: 'valid', refreshed: [], changedElsewhere: [] });
  });

  it('treats a refresh beyond the tip or beyond the safe integers as range-invalid', () => {
    const beyondCount = evaluate(
      input({
        files: [
          file({ changed: true, lineCountAtTip: 41, ranges: [range({ fromLine: 10, toLine: 12, foundAtLines: [40] })] }),
        ],
      }),
    );
    expect(beyondCount).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'range-invalid', subject: PATH }],
    });
    const beyondSafeInteger = evaluate(
      input({
        files: [
          file({
            changed: true,
            lineCountAtTip: null,
            ranges: [range({ fromLine: 1, toLine: 2, foundAtLines: [Number.MAX_SAFE_INTEGER] })],
          }),
        ],
      }),
    );
    expect(beyondSafeInteger).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'range-invalid', subject: PATH }],
    });
  });

  it('keeps two reasons from one file and repeats neither', () => {
    const result = evaluate(
      input({
        files: [
          file({
            changed: true,
            lineCountAtTip: 100,
            ranges: [
              range({ fromLine: 10, toLine: 20, foundAtLines: [30, 40] }),
              range({ fromLine: 10, toLine: 20, foundAtLines: [50, 60] }),
              range({ fromLine: 10, toLine: 200, foundAtLines: [] }),
            ],
          }),
        ],
      }),
    );
    expect(result).toEqual({
      outcome: 'invalid',
      reasons: [
        { reason: 'file-changed', subject: PATH },
        { reason: 'range-invalid', subject: PATH },
      ],
    });
  });

  it('reports every reason, in the fixed order', () => {
    const allFromFiles = evaluate(
      input({
        prerequisites: [prerequisite({ id: 'dep-a', merged: false })],
        lintOk: false,
        halted: true,
        files: [
          file({ path: OTHER_PATH, changed: true, lineCountAtTip: 50, ranges: [range({ toLine: 60, foundAtLines: [] })] }),
          file({ path: PATH, changed: true, ranges: [range({ foundAtLines: [30, 40] })] }),
          file({ path: 'docs/brief.md', existsAtTip: false }),
        ],
      }),
    );
    expect(allFromFiles).toEqual({
      outcome: 'invalid',
      reasons: [
        { reason: 'prerequisite-unmerged', subject: 'dep-a' },
        { reason: 'file-missing', subject: 'docs/brief.md' },
        { reason: 'file-changed', subject: PATH },
        { reason: 'range-invalid', subject: OTHER_PATH },
        { reason: 'lint-failed', subject: null },
        { reason: 'halted', subject: null },
      ],
    });
    const noBase = evaluate(
      input({
        recordedBaseSha: null,
        prerequisites: [prerequisite({ id: 'dep-a', merged: false })],
        lintOk: false,
        halted: true,
      }),
    );
    expect(noBase).toEqual({
      outcome: 'invalid',
      reasons: [
        { reason: 'no-recorded-base', subject: null },
        { reason: 'prerequisite-unmerged', subject: 'dep-a' },
        { reason: 'lint-failed', subject: null },
        { reason: 'halted', subject: null },
      ],
    });
    const noBaseAtTip = evaluate(input({ baseExists: false, lintOk: false }));
    expect(noBaseAtTip).toEqual({
      outcome: 'invalid',
      reasons: [
        { reason: 'base-missing', subject: null },
        { reason: 'lint-failed', subject: null },
      ],
    });
  });

  // --- unread facts ---------------------------------------------------------

  it('an unread fact is unknown, never valid', () => {
    expect(evaluate(input({ lintOk: null }))).toEqual({
      outcome: 'unknown',
      unreadable: ['lintOk'],
    });
  });

  it('an invalid reason wins over an unread fact', () => {
    expect(evaluate(input({ halted: null, lintOk: false }))).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'lint-failed', subject: null }],
    });
    expect(
      evaluate(input({ baseExists: null, files: [file({ changed: true, ranges: [] })] })),
    ).toEqual({
      outcome: 'invalid',
      reasons: [{ reason: 'file-changed', subject: PATH }],
    });
  });

  it('lists every unread fact once, in the contract order', () => {
    const result = evaluate(
      input({
        baseExists: null,
        halted: null,
        lintOk: null,
        prerequisites: [
          prerequisite({ id: 'dep-b', merged: null }),
          prerequisite({ id: 'dep-b', merged: null }),
          prerequisite({ id: 'dep-a', merged: null }),
        ],
        files: [file({ path: OTHER_PATH, changed: null }), file({ path: PATH, changed: null })],
      }),
    );
    expect(result).toEqual({
      outcome: 'unknown',
      unreadable: [
        'baseExists',
        'halted',
        'lintOk',
        'prerequisite:dep-b',
        'prerequisite:dep-a',
        'file:packages/work-execution/src/domain/plain-record-reads.ts',
        'file:packages/work-execution/src/domain/brief-validity.ts',
      ],
    });
  });

  it('an unread existsAtTip or changed is one unread file', () => {
    expect(evaluate(input({ files: [file({ existsAtTip: null })] }))).toEqual({
      outcome: 'unknown',
      unreadable: [`file:${PATH}`],
    });
    expect(evaluate(input({ files: [file({ changed: null })] }))).toEqual({
      outcome: 'unknown',
      unreadable: [`file:${PATH}`],
    });
    expect(
      evaluate(input({ files: [file({ existsAtTip: null, changed: null })] })),
    ).toEqual({ outcome: 'unknown', unreadable: [`file:${PATH}`] });
  });

  it('an unread foundAtLines of a changed range is unknown', () => {
    expect(
      evaluate(input({ files: [file({ changed: true, ranges: [range({ foundAtLines: null })] })] })),
    ).toEqual({ outcome: 'unknown', unreadable: [`file:${PATH}`] });
  });

  it('an unread lineCountAtTip is unknown only where the table compares with it', () => {
    expect(
      evaluate(input({ files: [file({ changed: false, lineCountAtTip: null, ranges: [range()] })] })),
    ).toEqual({ outcome: 'unknown', unreadable: [`file:${PATH}`] });
    expect(
      evaluate(
        input({
          files: [
            file({ changed: true, lineCountAtTip: null, ranges: [range({ foundAtLines: [] })] }),
          ],
        }),
      ),
    ).toEqual({ outcome: 'unknown', unreadable: [`file:${PATH}`] });
    // A range whose text remains at fromLine still has to fit the tip.
    expect(
      evaluate(
        input({
          files: [
            file({ changed: true, lineCountAtTip: null, ranges: [range({ foundAtLines: [10] })] }),
          ],
        }),
      ),
    ).toEqual({ outcome: 'unknown', unreadable: [`file:${PATH}`] });
    // A refresh does not compare with the tip count when it was not read.
    expect(
      evaluate(
        input({
          files: [
            file({
              changed: true,
              lineCountAtTip: null,
              ranges: [range({ fromLine: 10, toLine: 12, foundAtLines: [30] })],
            }),
          ],
        }),
      ),
    ).toEqual({
      outcome: 'valid',
      refreshed: [{ path: PATH, fromLine: 10, toLine: 12, newFromLine: 30, newToLine: 32 }],
      changedElsewhere: [],
    });
  });

  // --- limits ---------------------------------------------------------------

  it('accepts 64 files and 32 ranges, and refuses one more', () => {
    const files = Array.from({ length: 64 }, (_, index) => file({ path: `docs/file-${index}.md` }));
    expect(evaluate(input({ files }))).toEqual({
      outcome: 'valid',
      refreshed: [],
      changedElsewhere: [],
    });
    expect(evaluate(input({ files: [...files, file({ path: 'docs/one-more.md' })] }))).toEqual(MALFORMED);

    const ranges = Array.from({ length: 32 }, () => range({ fromLine: 1, toLine: 2 }));
    expect(evaluate(input({ files: [file({ ranges })] }))).toEqual({
      outcome: 'valid',
      refreshed: [],
      changedElsewhere: [],
    });
    expect(evaluate(input({ files: [file({ ranges: [...ranges, range()] })] }))).toEqual(MALFORMED);
  });

  it('accepts 8 found start lines, and refuses one more', () => {
    const foundAtLines = [1, 2, 3, 4, 5, 6, 7, 10];
    expect(
      evaluate(input({ files: [file({ changed: true, ranges: [range({ foundAtLines })] })] })),
    ).toEqual({ outcome: 'valid', refreshed: [], changedElsewhere: [PATH] });
    expect(
      evaluate(
        input({ files: [file({ changed: true, ranges: [range({ foundAtLines: [...foundAtLines, 11] })] })] }),
      ),
    ).toEqual(MALFORMED);
  });

  // --- hostile input --------------------------------------------------------

  it('refuses null as input', () => {
    expect(evaluate(null)).toEqual(MALFORMED);
  });

  it('refuses undefined as input', () => {
    expect(evaluate(undefined)).toEqual(MALFORMED);
  });

  it('refuses a wrong primitive type: a number, a string and a boolean', () => {
    for (const value of [42, 'brief', true]) {
      expect(evaluate(value)).toEqual(MALFORMED);
    }
  });

  it('refuses a non-iterable value and a non-plain object', () => {
    class Facts {
      recordedBaseSha = BASE_SHA;
    }
    for (const value of [{}, new Map(), new Date(), new Facts()]) {
      expect(evaluate(value)).toEqual(MALFORMED);
    }
  });

  it('refuses an array-like object where the file list belongs', () => {
    expect(evaluate(input({ files: { 0: file(), length: 1 } }))).toEqual(MALFORMED);
  });

  it('refuses a sparse file list (an array hole)', () => {
    const holey = [file()];
    delete holey[0];
    expect(evaluate(input({ files: holey }))).toEqual(MALFORMED);
  });

  it('refuses an array with an enormous length', () => {
    expect(evaluate(input({ files: new Array(2 ** 32 - 1) }))).toEqual(MALFORMED);
  });

  it('refuses an enumerable getter without running it', () => {
    let getterRuns = 0;
    const withGetter = input();
    Object.defineProperty(withGetter, 'halted', {
      enumerable: true,
      configurable: true,
      get() {
        getterRuns += 1;
        return false;
      },
    });
    expect(evaluate(withGetter)).toEqual(MALFORMED);
    expect(getterRuns).toBe(0);
  });

  it('refuses a non-enumerable or symbol key', () => {
    const hidden = input();
    Object.defineProperty(hidden, 'hidden', { value: 1, enumerable: false });
    expect(evaluate(hidden)).toEqual(MALFORMED);
    const withSymbol = input();
    (withSymbol as unknown as Record<symbol, unknown>)[Symbol('k')] = 1;
    expect(evaluate(withSymbol)).toEqual(MALFORMED);
  });

  it('rejects a Proxy without running a trap', () => {
    let traps = 0;
    const proxy = new Proxy(input(), {
      get() {
        traps += 1;
        return undefined;
      },
      ownKeys() {
        traps += 1;
        return [];
      },
      getOwnPropertyDescriptor() {
        traps += 1;
        return undefined;
      },
      getPrototypeOf() {
        traps += 1;
        return null;
      },
    });
    expect(evaluate(proxy)).toEqual(MALFORMED);
    expect(traps).toBe(0);
  });

  it('refuses a revoked Proxy', () => {
    const revocable = Proxy.revocable(input(), {});
    revocable.revoke();
    expect(evaluate(revocable.proxy)).toEqual(MALFORMED);
  });

  it('refuses an extra key', () => {
    expect(evaluate(input({ extra: 1 }))).toEqual(MALFORMED);
  });

  it('refuses the __proto__ key', () => {
    const withProto = input();
    Object.defineProperty(withProto, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(evaluate(withProto)).toEqual(MALFORMED);
  });

  it('refuses the constructor and prototype keys', () => {
    expect(evaluate({ ...input(), constructor: true })).toEqual(MALFORMED);
    expect(evaluate({ ...input(), prototype: true })).toEqual(MALFORMED);
  });

  it('refuses a recorded base sha that is not 40 to 64 lowercase hex characters', () => {
    for (const recordedBaseSha of ['A'.repeat(40), 'a'.repeat(39), 'g'.repeat(40), 'a'.repeat(65), 7]) {
      expect(evaluate(input({ recordedBaseSha }))).toEqual(MALFORMED);
    }
    expect(evaluate(input({ recordedBaseSha: OTHER_SHA }))).toEqual({
      outcome: 'valid',
      refreshed: [],
      changedElsewhere: [],
    });
    expect(evaluate(input({ recordedBaseSha: 'a'.repeat(64) }))).toEqual({
      outcome: 'valid',
      refreshed: [],
      changedElsewhere: [],
    });
  });

  it('refuses a prerequisite id that is empty or longer than 256 characters', () => {
    for (const id of ['', 'x'.repeat(257), 7]) {
      expect(evaluate(input({ prerequisites: [{ id, merged: true }] }))).toEqual(MALFORMED);
    }
    expect(evaluate(input({ prerequisites: [{ id: 'x'.repeat(256), merged: true }] }))).toEqual({
      outcome: 'valid',
      refreshed: [],
      changedElsewhere: [],
    });
  });

  it('refuses a malformed prerequisite record', () => {
    for (const bad of [null, [], { id: 'dep-1' }, { id: 'dep-1', merged: 'yes' }, { id: 'dep-1', merged: true, extra: 1 }]) {
      expect(evaluate(input({ prerequisites: [bad] }))).toEqual(MALFORMED);
    }
  });

  it('refuses a path that is empty, too long, absolute, or holds a control character, a backslash or a .. segment', () => {
    const badPaths = [
      '',
      'x'.repeat(513),
      '/etc/passwd',
      'C:/etc/passwd',
      'c:/etc/passwd',
      'docs/\u0000brief.md',
      'docs\\brief.md',
      'docs/../brief.md',
      7,
    ];
    for (const path of badPaths) {
      expect(evaluate(input({ files: [file({ path })] }))).toEqual(MALFORMED);
    }
    expect(evaluate(input({ files: [file({ path: `docs/${'x'.repeat(507)}` })] }))).toEqual({
      outcome: 'valid',
      refreshed: [],
      changedElsewhere: [],
    });
  });

  it('refuses a path listed twice', () => {
    expect(
      evaluate(input({ files: [file({ path: PATH }), file({ path: PATH })] })),
    ).toEqual(MALFORMED);
  });

  it('refuses a malformed file record', () => {
    const bad = [
      null,
      [],
      { ...file(), isNew: 'yes' },
      { ...file(), extra: 1 },
      { ...file(), existsAtTip: 'yes' },
      { ...file(), changed: 0 },
      { ...file(), lineCountAtTip: -1 },
      { ...file(), lineCountAtTip: 1.5 },
      { ...file(), ranges: 'none' },
    ];
    for (const item of bad) {
      expect(evaluate(input({ files: [item] }))).toEqual(MALFORMED);
    }
  });

  it('refuses line numbers that are not positive safe integers, or fromLine after toLine', () => {
    for (const bad of [
      { fromLine: 0, toLine: 5 },
      { fromLine: 1, toLine: 0 },
      { fromLine: 5, toLine: 4 },
      { fromLine: 1.5, toLine: 2 },
      { fromLine: 1, toLine: Number.POSITIVE_INFINITY },
    ]) {
      expect(evaluate(input({ files: [file({ ranges: [range(bad)] })] }))).toEqual(MALFORMED);
    }
  });

  it('refuses foundAtLines that is not ascending, repeats a line, or is over 8', () => {
    for (const foundAtLines of [[3, 2], [2, 2], [0], [1, 2, 3, 4, 5, 6, 7, 8, 9]]) {
      expect(
        evaluate(input({ files: [file({ changed: true, ranges: [range({ foundAtLines })] })] })),
      ).toEqual(MALFORMED);
    }
  });

  it('refuses a malformed range record', () => {
    for (const item of [null, [], { fromLine: 1, toLine: 2 }, { fromLine: 1, toLine: 2, foundAtLines: [1], extra: 1 }]) {
      expect(evaluate(input({ files: [file({ ranges: [item] })] }))).toEqual(MALFORMED);
    }
  });
});
