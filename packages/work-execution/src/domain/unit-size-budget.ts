/**
 * How large one work unit should be: a budget of owned files and changed lines per tier. Three layers, each field
 * on its own and the closest to the work order first: the brief's header line, the installation's setting, the
 * shipped default. The budget only advises; a developer raises or lowers it for one work order with a reason.
 */
import { briefHeaderLines } from './brief-header.js';
import type { LaneRunTier } from './lane-run-records.js';
import type { WorkOrderRisk } from './execution-records.js';

export interface UnitSizeBudget {
  readonly maxOwnedFiles: number;
  readonly maxChangedLines: number;
}

/** The shipped default for both tiers; `policy.unitSize` replaces it per tier and field. */
export const DEFAULT_UNIT_SIZE_BUDGET: UnitSizeBudget = Object.freeze({ maxOwnedFiles: 6, maxChangedLines: 450 });

/** `policy.unitSize` as the installation gives it. */
export interface UnitSizeSetting {
  readonly tier1?: Partial<UnitSizeBudget>;
  readonly tier2?: Partial<UnitSizeBudget>;
}

/** The brief's own budget line; `reason` says why this unit differs. */
export interface BriefSizeBudget extends Partial<UnitSizeBudget> {
  readonly reason: string;
}

export type UnitSizeLayer = 'brief' | 'installation' | 'default';

export interface ResolvedUnitSizeBudget extends UnitSizeBudget {
  /** Which layer set each field. */
  readonly from: { readonly maxOwnedFiles: UnitSizeLayer; readonly maxChangedLines: UnitSizeLayer };
  /** The brief's reason; absent when the brief sets nothing. */
  readonly reason?: string;
}

/** The size tier of a work order: high risk is Tier 2, as in the brief tools. */
export function unitSizeTierOfRisk(risk: WorkOrderRisk): LaneRunTier {
  return risk === 'high' ? 2 : 1;
}

export function resolveUnitSizeBudget(
  tier: LaneRunTier,
  setting?: UnitSizeSetting,
  brief?: BriefSizeBudget,
): ResolvedUnitSizeBudget {
  const installation = tier === 1 ? setting?.tier1 : setting?.tier2;
  const pick = (field: keyof UnitSizeBudget): { readonly value: number; readonly layer: UnitSizeLayer } => {
    if (brief?.[field] !== undefined) {
      return { value: brief[field], layer: 'brief' };
    }
    return installation?.[field] === undefined
      ? { value: DEFAULT_UNIT_SIZE_BUDGET[field], layer: 'default' }
      : { value: installation[field], layer: 'installation' };
  };
  const files = pick('maxOwnedFiles');
  const lines = pick('maxChangedLines');
  return {
    maxOwnedFiles: files.value,
    maxChangedLines: lines.value,
    from: { maxOwnedFiles: files.layer, maxChangedLines: lines.layer },
    ...(brief === undefined ? {} : { reason: brief.reason }),
  };
}

export const BRIEF_SIZE_BUDGET_INVALID =
  "the brief header must hold at most one line 'Size-budget: files=<n> lines=<n> because <reason>' (either number may be left out)";

const SIZE_BUDGET_LINE = /^Size-budget:(?: files=([1-9]\d{0,2}))?(?: lines=([1-9]\d{0,4}))? because (\S.{0,299})$/u;

/** The header line `Size-budget:`; none answers `undefined`, a repeated or unreadable one is refused, never ignored. */
export function readBriefSizeBudget(
  proseMarkdown: string,
): { readonly ok: true; readonly budget: BriefSizeBudget | undefined } | { readonly ok: false; readonly reason: string } {
  const lines = briefHeaderLines(proseMarkdown).filter((line) => /^\s*size-budget\s*:/iu.test(line));
  if (lines.length === 0) {
    return { ok: true, budget: undefined };
  }
  const [, files, changed, reason] = SIZE_BUDGET_LINE.exec(lines[0]!) ?? [];
  if (lines.length > 1 || reason === undefined || (files === undefined && changed === undefined)) {
    return { ok: false, reason: BRIEF_SIZE_BUDGET_INVALID };
  }
  return {
    ok: true,
    budget: {
      ...(files === undefined ? {} : { maxOwnedFiles: Number(files) }),
      ...(changed === undefined ? {} : { maxChangedLines: Number(changed) }),
      reason,
    },
  };
}

/** One plain sentence per budget field the unit is over; empty when it fits. */
export function unitSizeWarnings(
  budget: ResolvedUnitSizeBudget,
  unit: { readonly ownedFiles: number; readonly changedLines?: number },
): readonly string[] {
  const over = (count: number | undefined, limit: number, what: string, layer: UnitSizeLayer): readonly string[] =>
    count !== undefined && count > limit
      ? [`${count} ${what}, over the budget of ${limit} (${layer}); cut the unit smaller, or keep it and say why`]
      : [];
  return [
    ...over(unit.ownedFiles, budget.maxOwnedFiles, 'owned files', budget.from.maxOwnedFiles),
    ...over(unit.changedLines, budget.maxChangedLines, 'changed lines', budget.from.maxChangedLines),
  ];
}
