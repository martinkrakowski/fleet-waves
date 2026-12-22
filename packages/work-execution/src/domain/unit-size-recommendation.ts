/**
 * What size of work unit one model should get in one tier: from the finished runs where there are enough of them,
 * else from the context size declared for its seat, else the budget itself. Always with the reason, never a rule.
 */
import type { LaneRunTier } from './lane-run-records.js';
import type { ResolvedUnitSizeBudget } from './unit-size-budget.js';

/** One finished run: its first model, how many files its work order owned and whether it merged. */
export interface FinishedUnitRun {
  readonly model: string;
  readonly tier: LaneRunTier;
  readonly ownedFiles: number;
  readonly merged: boolean;
}

/** Owned files are counted in these steps; a larger unit says nothing about where the limit should be. */
const FILE_STEPS = [2, 4, 6, 9] as const;
/** Fewer finished runs than this in one step are no evidence. */
export const UNIT_SIZE_MIN_RUNS = 20;
/** A step still counts as good while its merge rate is at least this share of the best step's. */
const KEEP_RATE = 0.75;

/** Half of the context is left free, and a declared size above 200k earns nothing more. */
const CONTEXT_SHARE = 0.5;
const CONTEXT_CEILING_TOKENS = 200_000;
const FIXED_PROMPT_TOKENS = 10_000;
const FIX_HANDOVER_TOKENS = 4_000;
const DEFAULT_BRIEF_TOKENS = 2_500;
const DEFAULT_READ_TOKENS = 30_000;
/** Writing, re-reading and testing one changed line. */
const TOKENS_PER_CHANGED_LINE = 40;

export interface UnitSizeNeeds {
  readonly briefTokens?: number;
  readonly readTokens?: number;
}

export interface UnitSizeRecommendation {
  readonly model: string;
  readonly maxOwnedFiles: number;
  readonly maxChangedLines: number;
  readonly basis: 'measured' | 'context-size' | 'budget';
  /** The finished runs the number rests on; 0 when it is not measured. */
  readonly runs: number;
  readonly why: string;
}

/** The model name without its provider route, so one model reached two ways is counted once. */
export function unitSizeModelKey(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1).toLowerCase();
}

interface FileStep {
  readonly upTo: number;
  readonly runs: number;
  readonly rate: number;
}

function fileSteps(runs: readonly FinishedUnitRun[]): readonly FileStep[] {
  return FILE_STEPS.map((upTo, index) => {
    const from = index === 0 ? 0 : FILE_STEPS[index - 1]!;
    const inStep = runs.filter((run) => run.ownedFiles > from && run.ownedFiles <= upTo);
    const merged = inStep.filter((run) => run.merged).length;
    return { upTo, runs: inStep.length, rate: inStep.length === 0 ? 0 : merged / inStep.length };
  });
}

/** The largest step whose rate holds up, reading upwards from the smallest step with enough runs. */
function measuredStep(runs: readonly FinishedUnitRun[]): { readonly step: FileStep; readonly runs: number } | undefined {
  const steps = fileSteps(runs);
  const first = steps.findIndex((step) => step.runs >= UNIT_SIZE_MIN_RUNS);
  if (first === -1) {
    return undefined;
  }
  const measured = steps.filter((step) => step.runs >= UNIT_SIZE_MIN_RUNS);
  const best = Math.max(...measured.map((step) => step.rate));
  if (best === 0) {
    return undefined;
  }
  const rest = steps.slice(first);
  const stop = rest.findIndex((step) => step.runs < UNIT_SIZE_MIN_RUNS || step.rate < best * KEEP_RATE);
  const kept = stop === -1 ? rest : rest.slice(0, stop);
  return { step: kept.at(-1) ?? rest[0]!, runs: measured.reduce((sum, step) => sum + step.runs, 0) };
}

/** Changed lines that fit beside the prompt, the brief, the read files and one fix handover; never below 50. */
function linesFromContext(contextTokens: number, needs: UnitSizeNeeds): number {
  const usable = Math.min(contextTokens, CONTEXT_CEILING_TOKENS) * CONTEXT_SHARE;
  const taken =
    FIXED_PROMPT_TOKENS + FIX_HANDOVER_TOKENS + (needs.briefTokens ?? DEFAULT_BRIEF_TOKENS) + (needs.readTokens ?? DEFAULT_READ_TOKENS);
  return Math.max(50, Math.floor((usable - taken) / TOKENS_PER_CHANGED_LINE / 10) * 10);
}

export function recommendUnitSize(input: {
  readonly model: string;
  readonly tier: LaneRunTier;
  readonly budget: ResolvedUnitSizeBudget;
  readonly finished: readonly FinishedUnitRun[];
  readonly contextTokens?: number;
  readonly needs?: UnitSizeNeeds;
}): UnitSizeRecommendation {
  const { model, budget, contextTokens } = input;
  const fits = contextTokens === undefined ? undefined : linesFromContext(contextTokens, input.needs ?? {});
  const maxChangedLines = Math.min(budget.maxChangedLines, fits ?? budget.maxChangedLines);
  const key = unitSizeModelKey(model);
  const own = input.finished.filter((run) => run.tier === input.tier && unitSizeModelKey(run.model) === key);
  const measured = measuredStep(own);
  if (measured !== undefined) {
    const rate = Math.round(measured.step.rate * 100);
    return {
      model,
      maxOwnedFiles: measured.step.upTo,
      maxChangedLines,
      basis: 'measured',
      runs: measured.runs,
      why: `files measured on ${measured.runs} runs: ${rate}% merged at this size; lines are not recorded per run, so they come from the ${fits !== undefined && fits < budget.maxChangedLines ? 'context size' : 'budget'}`,
    };
  }
  if (fits === undefined || contextTokens === undefined) {
    return {
      model,
      maxOwnedFiles: budget.maxOwnedFiles,
      maxChangedLines,
      basis: 'budget',
      runs: 0,
      why: `the budget: too few finished runs (${own.length}) and no contextTokens on the seat`,
    };
  }
  const files = Math.floor((maxChangedLines * budget.maxOwnedFiles) / budget.maxChangedLines);
  return {
    model,
    maxOwnedFiles: Math.max(1, files),
    maxChangedLines,
    basis: 'context-size',
    runs: 0,
    why: `from context size: ${contextTokens} tokens leave room for about ${fits} changed lines; too few finished runs (${own.length}) to measure`,
  };
}
