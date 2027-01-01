/**
 * Whether the tests a unit fails on fail on its base as well. The host runs the files; this asks it, judges the answer
 * and ends the wait for it. Anything that is no clear answer is unknown, and nothing here changes a run.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { AdvanceLaneRunDependencies, FailingTestsOnBaseRequest } from '../AdvanceLaneRunUseCase.use-case.js';

/** What the two runs of the failing files say about the unit. */
export type BaseJudgement = 'unrelated' | 'related' | 'unknown' | 'chance' | 'pending';

/** How long a step waits for the host before it goes on without an answer. */
const BASE_ANSWER_LIMIT_MS = 30 * 60_000;

/** Whether the wait that began at `sinceIso` is over. A time that is missing or cannot be read ends it. */
export function waitIsOver(sinceIso: string | null, nowIso: string): boolean {
  return !(Date.parse(nowIso) - Date.parse(sinceIso ?? '') < BASE_ANSWER_LIMIT_MS);
}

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

/** Ask the host about the files and judge its answer. A throw, and an answer that is no plain data, are unknown. */
export async function askTheBase(
  deps: Required<Pick<AdvanceLaneRunDependencies, 'failingTestsOnBase' | 'isProxy'>>, asked: FailingTestsOnBaseRequest,
): Promise<BaseJudgement> {
  try {
    const answer = snapshotPlainData(await deps.failingTestsOnBase.failingTestsOnBase(asked), deps.isProxy);
    return answer.ok ? judgeAgainstBase(asked.failingFiles, answer.value) : 'unknown';
  } catch {
    return 'unknown';
  }
}
