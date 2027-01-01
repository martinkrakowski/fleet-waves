export const MERGE_CHECK_CONCLUSIONS = [
  'success', 'failure', 'cancelled', 'skipped', 'timed-out', 'action-required', 'neutral', 'stale', 'pending', 'other',
] as const;

export type MergeCheckConclusion = (typeof MERGE_CHECK_CONCLUSIONS)[number];

export interface MergeCheckFact {
  readonly name: string;
  readonly conclusion: MergeCheckConclusion;
}

export interface MergeChecksInput {
  readonly checks: readonly MergeCheckFact[] | null;
  /** Every name the caller insists on, also those that the branch rules do not list. */
  readonly required: readonly string[];
  /** True for a base branch without required checks of its own. */
  readonly everyFailureBlocks: boolean;
}

export type MergeChecksResult =
  | { readonly outcome: 'undecided'; readonly reason: 'checks-unreadable' | 'no-required-names' | 'unclear-conclusion' }
  | { readonly outcome: 'wait'; readonly pending: readonly string[]; readonly missing: readonly string[] }
  | { readonly outcome: 'blocked'; readonly failed: readonly string[]; readonly restartable: readonly string[] }
  | { readonly outcome: 'proceed'; readonly otherFailed: readonly string[] }
  | { readonly outcome: 'clean' };

type NameVerdict = 'good' | 'skipped' | 'unclear' | 'failed' | 'stopped';

/** The one word for all checks of a name: a real failure, then a stopped check, count before a success of the same name. */
function verdictOf(conclusions: ReadonlySet<MergeCheckConclusion>): NameVerdict {
  const has = (...words: readonly MergeCheckConclusion[]): boolean => words.some((word) => conclusions.has(word));
  if (has('failure', 'action-required')) {
    return 'failed';
  }
  if (has('cancelled', 'timed-out')) {
    return 'stopped';
  }
  if (has('success')) {
    return 'good';
  }
  return [...conclusions].every((word) => word === 'skipped' || word === 'neutral') ? 'skipped' : 'unclear';
}

/** The same order on every host: by code units, never by the language of the machine. */
function byCodeUnits(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

type ByName = ReadonlyMap<string, ReadonlySet<MergeCheckConclusion>>;

function conclusionsByName(checks: readonly MergeCheckFact[]): ByName {
  const byName = new Map<string, Set<MergeCheckConclusion>>();
  for (const { name, conclusion } of checks) {
    byName.set(name, (byName.get(name) ?? new Set<MergeCheckConclusion>()).add(conclusion));
  }
  return byName;
}

/** The answer once no check runs any more. */
function judgeEnded(
  byName: ByName, required: ReadonlySet<string>, missing: readonly string[], everyFailureBlocks: boolean,
): MergeChecksResult {
  const verdicts = [...byName].map(([name, conclusions]) => ({ name, verdict: verdictOf(conclusions) }));
  const namesThat = (test: (verdict: NameVerdict, name: string) => boolean): readonly string[] =>
    verdicts.filter(({ name, verdict }) => test(verdict, name)).map(({ name }) => name).sort(byCodeUnits);
  const counts = (name: string): boolean => everyFailureBlocks || required.has(name);
  const isFailed = (verdict: NameVerdict, name: string): boolean =>
    verdict === 'failed' || verdict === 'stopped' || (verdict === 'skipped' && required.has(name));

  const failed = namesThat((verdict, name) => counts(name) && isFailed(verdict, name));
  if (failed.length > 0) {
    const restartable = namesThat((verdict, name) => required.has(name) && verdict === 'stopped');
    return { outcome: 'blocked', failed, restartable: restartable.length === failed.length ? restartable : [] };
  }
  if (missing.length > 0) {
    return { outcome: 'wait', pending: [], missing };
  }
  if (namesThat((verdict, name) => counts(name) && verdict === 'unclear').length > 0) {
    return { outcome: 'undecided', reason: 'unclear-conclusion' };
  }
  const otherFailed = namesThat((verdict, name) => verdict === 'unclear' || isFailed(verdict, name));
  return otherFailed.length > 0 ? { outcome: 'proceed', otherFailed } : { outcome: 'clean' };
}

/** Sorts the checks of one head. Nothing is judged while any check runs: a later answer could differ. */
export function evaluateMergeChecks(input: MergeChecksInput): MergeChecksResult {
  if (input.checks === null) {
    return { outcome: 'undecided', reason: 'checks-unreadable' };
  }
  const required = new Set(input.required);
  if (required.size === 0) {
    return { outcome: 'undecided', reason: 'no-required-names' };
  }
  const byName = conclusionsByName(input.checks);
  const missing = [...required].filter((name) => !byName.has(name)).sort(byCodeUnits);
  const pending = [...byName].filter(([, conclusions]) => conclusions.has('pending')).map(([name]) => name).sort(byCodeUnits);
  if (pending.length > 0) {
    return { outcome: 'wait', pending, missing };
  }
  return judgeEnded(byName, required, missing, input.everyFailureBlocks);
}
