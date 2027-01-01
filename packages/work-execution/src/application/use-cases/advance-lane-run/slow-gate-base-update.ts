/**
 * Whether the tests that failed in the slow checks of the accept are the unit's: judged from a run of the same files on
 * the base and on the head, because a list of files cannot show which change broke a test.
 */

/** What the two runs of the failing files say about the unit. */
export type BaseJudgement = 'unrelated' | 'related' | 'unknown' | 'chance' | 'pending';

function isTestList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((test) => typeof test === 'string' && test.length > 0);
}

/** The word of one file's two lists. A side that is no list of test names is unknown, whatever the other side says. */
function judgeFile(row: { readonly onBase?: unknown; readonly onHead?: unknown }): Exclude<BaseJudgement, 'pending'> {
  const { onBase, onHead } = row;
  if (!isTestList(onHead) || (onBase !== 'absent' && !isTestList(onBase))) {
    return 'unknown';
  }
  if (onHead.length === 0) {
    return 'chance';
  }
  return onBase !== 'absent' && onHead.every((test) => onBase.includes(test)) ? 'unrelated' : 'related';
}

/**
 * Judge a plain copy of the answer of `failingTestsOnBase` for the `asked` files (each once). A test that passes on
 * the base and fails on the head is the unit's, whichever file it is in. `unrelated` only when every file is; else the
 * first of `related`, `unknown`, `chance` that any file has. A missing, repeated or foreign row is unknown.
 */
export function judgeAgainstBase(asked: readonly string[], answer: unknown): BaseJudgement {
  const { state, files } = (answer ?? {}) as { readonly state?: unknown; readonly files?: unknown };
  if (state === 'pending') {
    return 'pending';
  }
  if (state !== 'judged' || !Array.isArray(files) || asked.length === 0) {
    return 'unknown';
  }
  const words = asked.map((file) => {
    const rows = files.filter((row: { readonly file?: unknown } | null) => row?.file === file);
    return rows.length === 1 ? judgeFile(rows[0]) : 'unknown';
  });
  if (files.length !== asked.length) {
    words.push('unknown');
  }
  return (['related', 'unknown', 'chance'] as const).find((word) => words.includes(word)) ?? 'unrelated';
}
