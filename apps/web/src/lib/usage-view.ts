/**
 * Recorded usage view helpers shared by the lanes rows and the work-order
 * timeline. Pure: imports only types and the shared billing rule
 * (`@fleet/shared`'s `billingOf`), so it is safe on both the client and
 * the server side. Billing follows the recorded runner kind — opencode
 * figures are as opencode recorded them, agy figures are plan-billed
 * estimates (not spend), and any other recorded kind means billing is not
 * recorded.
 */

import { billingOf as billingOfRunnerKind, type SeatBilling } from "@fleet/shared";
import type { RecordedRunner, RecordedUsage } from "./attempt-wire";

export type Billing = SeatBilling;

export interface UsageInput {
  readonly runner: RecordedRunner | null;
  readonly usage: RecordedUsage | null;
}

/**
 * The fan-out budget a usage summary may carry (FANOUT-15). Absent, `"off"`
 * or an invalid budget means no fan-out line at all: the summary then reads
 * exactly as it reads without one.
 */
export interface FanOutUsageBudget {
  readonly fanOut: "off" | "best-of-n";
  readonly fanOutN?: number | null;
  readonly fanOutBudgetUsd?: number | null;
}

/** The most attempt entries one sum reads; a longer list is refused whole. */
export const MAX_USAGE_ITEMS = 10_000;

/** The smallest fan-out multiplier a cost line may name. */
export const FAN_OUT_MIN_N = 2;

/** The largest fan-out multiplier a cost line may name. */
export const FAN_OUT_MAX_N = 3;

const PLAN_BILLED_NOTE = "plan, not spend";

export function billingOf(runner: RecordedRunner | null): Billing {
  return billingOfRunnerKind(runner?.kind);
}

export function seatChipText(runner: RecordedRunner | null): string {
  if (runner === null) {
    return "seat not recorded";
  }
  const parts = [runner.kind];
  if (runner.agent !== null) {
    parts.push(runner.agent);
  }
  if (runner.variant !== null) {
    parts.push(runner.variant);
  }
  return parts.join(" · ");
}

export function modelChipText(input: UsageInput): string {
  if (input.runner !== null && input.runner.model !== null) {
    return input.runner.model;
  }
  if (input.usage !== null && input.usage.model !== null) {
    return input.usage.model;
  }
  return "model not recorded";
}

export interface UsageChip {
  readonly text: string;
  readonly title: string;
  readonly estimate: boolean;
}

export function usageChip(input: UsageInput): UsageChip {
  const usage = input.usage;
  if (usage === null) {
    return {
      text: "not measured",
      title: "usage source: not recorded",
      estimate: false,
    };
  }
  if (usage.source === "unavailable") {
    return {
      text: "not measured",
      title: "usage source: unavailable",
      estimate: false,
    };
  }
  const sourceTitle = `usage source: ${usage.source}`;
  if (usage.costUsd === null) {
    return {
      text: "cost unreadable (not 0)",
      title: sourceTitle,
      estimate: false,
    };
  }
  switch (billingOf(input.runner)) {
    case "plan":
      return {
        text: `est. ${money(usage.costUsd)} · plan`,
        title: `${sourceTitle} · plan-billed seat: an estimate, not spend`,
        estimate: true,
      };
    case "metered":
      return { text: money(usage.costUsd), title: sourceTitle, estimate: false };
    default:
      return {
        text: `${money(usage.costUsd)} · billing not recorded`,
        title: sourceTitle,
        estimate: false,
      };
  }
}

export interface UsageSum {
  readonly attempts: number;
  readonly measured: number;
  readonly notMeasured: number;
  readonly meteredCount: number;
  readonly estimateCount: number;
  readonly unknownBillingCount: number;
  readonly meteredUsd: number;
  readonly estimateUsd: number;
  readonly unknownBillingUsd: number;
}

/**
 * Read one own property without walking the prototype chain and without
 * letting a throwing getter or a Proxy trap escape: a value that cannot be
 * read is simply absent.
 */
function safeReadProp(obj: unknown, key: string): unknown {
  try {
    // `Array.isArray` throws on a revoked Proxy, so it sits inside the guard:
    // a value that cannot be interrogated is absent, never an exception.
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      return undefined;
    }
    if (!Object.hasOwn(obj, key)) {
      return undefined;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Read one own numeric property; anything unreadable counts as zero. */
function safeNumber(obj: unknown, key: string): number {
  const value = safeReadProp(obj, key);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The zeroed sum of no attempts at all. */
function zeroUsageSum(): UsageSum {
  return {
    attempts: 0,
    measured: 0,
    notMeasured: 0,
    meteredCount: 0,
    estimateCount: 0,
    unknownBillingCount: 0,
    meteredUsd: 0,
    estimateUsd: 0,
    unknownBillingUsd: 0,
  };
}

export function sumUsage(items: readonly UsageInput[]): UsageSum {
  let length: number;
  try {
    // `Array.isArray` throws on a revoked Proxy, so it sits inside the guard:
    // a list that cannot be interrogated is refused whole, never an exception.
    if (!Array.isArray(items)) {
      return zeroUsageSum();
    }
    length = items.length;
  } catch {
    return zeroUsageSum();
  }
  // Work is bounded at MAX_USAGE_ITEMS entries, but the rest are never
  // dropped: each one beyond the bound is still counted as an attempt and as
  // not measured, so the summary never understates how many attempts there
  // were nor claims they cost nothing.
  const examined = Math.min(length, MAX_USAGE_ITEMS);
  const unexamined = length - examined;
  let attempts = unexamined;
  let measured = 0;
  let notMeasured = unexamined;
  let meteredCount = 0;
  let estimateCount = 0;
  let unknownBillingCount = 0;
  let meteredUsd = 0;
  let estimateUsd = 0;
  let unknownBillingUsd = 0;
  for (let i = 0; i < examined; i += 1) {
    attempts += 1;
    let present = false;
    try {
      present = i in items;
    } catch {
      present = false;
    }
    if (!present) {
      // A hole is an attempt that was never measured.
      notMeasured += 1;
      continue;
    }
    let usage: unknown;
    let runner: unknown;
    try {
      const item = items[i] as UsageInput;
      usage = item.usage;
      runner = item.runner;
    } catch {
      // A getter that throws is an attempt that was never measured.
      notMeasured += 1;
      continue;
    }
    if (typeof usage !== "object" || usage === null) {
      notMeasured += 1;
      continue;
    }
    const source = safeReadProp(usage, "source");
    const costUsd = safeReadProp(usage, "costUsd");
    if (
      source !== "opencode-db" ||
      typeof costUsd !== "number" ||
      !Number.isFinite(costUsd) ||
      costUsd < 0
    ) {
      // An unreadable or nonsensical cost is never counted as zero.
      notMeasured += 1;
      continue;
    }
    // A cost that would push the running total past what a number can hold is
    // not added: the item counts as not measured and the total stays finite.
    if (!Number.isFinite(meteredUsd + estimateUsd + unknownBillingUsd + costUsd)) {
      notMeasured += 1;
      continue;
    }
    measured += 1;
    let billing: Billing = "unknown";
    try {
      billing = billingOf(runner as RecordedRunner | null);
    } catch {
      billing = "unknown";
    }
    switch (billing) {
      case "metered":
        meteredCount += 1;
        meteredUsd += costUsd;
        break;
      case "plan":
        estimateCount += 1;
        estimateUsd += costUsd;
        break;
      default:
        unknownBillingCount += 1;
        unknownBillingUsd += costUsd;
        break;
    }
  }
  return {
    attempts,
    measured,
    notMeasured,
    meteredCount,
    estimateCount,
    unknownBillingCount,
    meteredUsd,
    estimateUsd,
    unknownBillingUsd,
  };
}

/**
 * The best-of-n cost line: `"<N> first passes, cap $<budget>"`. A budget that
 * is absent, off, unreadable or out of range has no line at all, so the
 * caller keeps the plain single-lane summary.
 */
export function fanOutCostLine(
  budget: FanOutUsageBudget | null | undefined,
): string | null {
  if (safeReadProp(budget, "fanOut") !== "best-of-n") {
    return null;
  }
  const n = safeReadProp(budget, "fanOutN");
  if (
    typeof n !== "number" ||
    !Number.isInteger(n) ||
    n < FAN_OUT_MIN_N ||
    n > FAN_OUT_MAX_N
  ) {
    return null;
  }
  const budgetUsd = safeReadProp(budget, "fanOutBudgetUsd");
  if (
    typeof budgetUsd !== "number" ||
    !Number.isFinite(budgetUsd) ||
    budgetUsd <= 0
  ) {
    return null;
  }
  return `${n} first passes, cap ${money(budgetUsd)}`;
}

/** The plain summary text of a sum, without any fan-out cost line. */
function usageSumTextOnly(sum: UsageSum): string {
  const attempts = safeNumber(sum, "attempts");
  const measured = safeNumber(sum, "measured");
  const notMeasured = safeNumber(sum, "notMeasured");
  if (attempts === 0) {
    return "no attempts recorded";
  }
  if (measured === 0) {
    return `not measured on any of ${attempts} ${
      attempts === 1 ? "attempt" : "attempts"
    }`;
  }
  const parts: string[] = [];
  if (safeNumber(sum, "meteredCount") > 0) {
    parts.push(`${money(safeNumber(sum, "meteredUsd"))} metered`);
  }
  if (safeNumber(sum, "estimateCount") > 0) {
    parts.push(
      `est. ${money(safeNumber(sum, "estimateUsd"))} ${PLAN_BILLED_NOTE}`,
    );
  }
  if (safeNumber(sum, "unknownBillingCount") > 0) {
    parts.push(
      `${money(safeNumber(sum, "unknownBillingUsd"))} billing not recorded`,
    );
  }
  parts.push(`over ${measured} of ${attempts} attempts`);
  if (notMeasured > 0) {
    parts.push(`${notMeasured} not measured`);
  }
  return parts.join(" · ");
}

export function usageSumText(
  sum: UsageSum,
  fanOut?: FanOutUsageBudget | null,
): string {
  const text = usageSumTextOnly(sum);
  const line = fanOutCostLine(fanOut);
  return line === null ? text : `${line} · ${text}`;
}

export function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}
