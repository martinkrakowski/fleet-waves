// Infrastructure adapter for CL2.
/**
 * SpendBudgetAdapter implements SpendBudgetPort over the spend ledger and an
 * operator-declared budget list. A provider with no configured budget is
 * allowed immediately without calling the ledger. With a budget, the
 * UTC month of `nowIso` selects the ledger file; the month's rows are read
 * inside a `try / catch`, summarised with `summariseSpendMonth` and decided
 * with `decideProviderBudget`. A ledger that has `hasGap` is asked after the
 * read, and the rows decided on are those of a second read. Any thrown error,
 * `unreadable` ledger result, gap answer other than `false`,
 * malformed ledger response, or invalid input returns
 * `{ allowed: false, reason: 'budget-unknown' }`, never `allowed`. The
 * decision never kills running work: a caller applies it at its own dispatch
 * boundary before a first pass starts. The adapter never logs or throws.
 */

import { types } from 'node:util';

import {
  decideProviderBudget,
  monthKeyOf,
  summariseSpendMonth,
  type ProviderBudget,
  type ProviderBudgetDecision,
} from '../../domain/spend-ledger.js';
import type { SpendLedgerPort } from '../../application/ports/out/SpendLedgerPort.out-port.js';
import type { SpendBudgetCheckInput, SpendBudgetPort } from '../../application/ports/out/SpendBudgetPort.out-port.js';

/** One configured provider cap: an id and a positive monthly USD number. */
export interface SpendBudgetProviderConfig {
  readonly provider: string;
  readonly monthlyUsd: number;
}

export interface SpendBudgetAdapterOptions {
  readonly ledger: SpendLedgerPort;
  /** The operator-declared caps; a provider absent here has no cap. */
  readonly budgets: readonly SpendBudgetProviderConfig[];
}

/** An identifier a budget's provider must carry; never free text, never a secret shape. */
const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * Validate the ledger's response envelope before any property is read: a
 * non-Proxy plain object whose own data properties (never accessors) are
 * `outcome === 'read'` and `rows`, a non-Proxy dense array of at most
 * `MAX_ENVELOPE_ROWS` entries. Anything else yields null (budget-unknown).
 * Cost: O(rows), bounded by the row cap.
 */
const MAX_ENVELOPE_ROWS = 20_000;

function ownData(target: object, key: string): { readonly value: unknown } | null {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined || !('value' in descriptor)) {
    return null;
  }
  return { value: descriptor.value };
}

function readEnvelopeRows(read: unknown): readonly never[] | null {
  if (typeof read !== 'object' || read === null || types.isProxy(read) || Array.isArray(read)) {
    return null;
  }
  const proto = Object.getPrototypeOf(read);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  const outcome = ownData(read, 'outcome');
  const rows = ownData(read, 'rows');
  if (outcome === null || outcome.value !== 'read' || rows === null) {
    return null;
  }
  const list = rows.value;
  if (!Array.isArray(list) || types.isProxy(list) || list.length > MAX_ENVELOPE_ROWS) {
    return null;
  }
  for (let i = 0; i < list.length; i += 1) {
    if (ownData(list, String(i)) === null) {
      return null;
    }
  }
  return list as unknown as readonly never[];
}

/** The string `attemptId` own data of each row; any other row adds none. */
function attemptIdsOf(rows: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || types.isProxy(row)) {
      continue;
    }
    const id = ownData(row, 'attemptId')?.value;
    if (typeof id === 'string') {
      ids.push(id);
    }
  }
  return ids;
}

export class SpendBudgetAdapter implements SpendBudgetPort {
  private readonly ledger: SpendLedgerPort;
  private readonly budgets: ReadonlyMap<string, number>;

  constructor(options: SpendBudgetAdapterOptions) {
    this.ledger = options.ledger;
    const budgets = new Map<string, number>();
    for (const budget of options.budgets) {
      if (
        typeof budget === 'object' && budget !== null &&
        typeof budget.provider === 'string' && PROVIDER_PATTERN.test(budget.provider) &&
        typeof budget.monthlyUsd === 'number' && Number.isFinite(budget.monthlyUsd) && budget.monthlyUsd > 0
      ) {
        budgets.set(budget.provider, budget.monthlyUsd);
      }
    }
    this.budgets = budgets;
  }

  async checkProvider(input: SpendBudgetCheckInput): Promise<ProviderBudgetDecision> {
    const unknown: ProviderBudgetDecision = { allowed: false, reason: 'budget-unknown' };
    try {
      if (typeof input !== 'object' || input === null) {
        return unknown;
      }
      const { provider, nowIso } = input as SpendBudgetCheckInput;
      if (typeof provider !== 'string' || !PROVIDER_PATTERN.test(provider)) {
        return unknown;
      }
      // An invalid instant is refused whether or not a cap exists.
      const month = monthKeyOf(nowIso);
      if (month === null) {
        return unknown;
      }
      const monthlyUsd = this.budgets.get(provider);
      // No configured cap: allowed without touching the ledger at all.
      if (monthlyUsd === undefined) {
        return { allowed: true };
      }
      const rows = await this.readRowsWithoutGap(month);
      if (rows === null) {
        return unknown;
      }
      const summary = summariseSpendMonth(rows, month, types.isProxy);
      const budget: ProviderBudget = { provider, monthlyUsd };
      return decideProviderBudget({ budget, summary, isProxy: types.isProxy });
    } catch {
      return unknown;
    }
  }

  /** The month's rows, or null when the read throws or is not readable. */
  private async readRows(month: string): Promise<readonly never[] | null> {
    try {
      return readEnvelopeRows(await this.ledger.readMonth(month));
    } catch {
      return null;
    }
  }

  /** The rows to decide on, or null when they cannot be shown to be complete. */
  private async readRowsWithoutGap(month: string): Promise<readonly never[] | null> {
    const rows = await this.readRows(month);
    if (rows === null) {
      return null;
    }
    const ledger = this.ledger;
    const hasGap = ledger.hasGap;
    if (hasGap === undefined) {
      return rows;
    }
    if ((await hasGap.call(ledger, month, attemptIdsOf(rows))) !== false) {
      return null;
    }
    // A row can be stored and its marker removed between the first read and the
    // gap question, so the decision uses a second read. An append that arms
    // after the markers were listed is later than this check; no lock is taken.
    return await this.readRows(month);
  }
}
