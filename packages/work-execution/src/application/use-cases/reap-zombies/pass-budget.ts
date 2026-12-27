/** The deadline-guard error: the call ran past the remaining pass budget. */
export class BudgetExceededError extends Error {}

/** Race one promise against a timer; a timeout rejects with `BudgetExceededError` when the budget bound it. */
export async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, budgetOnTimeout: boolean): Promise<T> {
  if (timeoutMs <= 0) {
    return Promise.reject(new BudgetExceededError());
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(budgetOnTimeout ? new BudgetExceededError() : new Error('store call exceeded its timeout')),
      timeoutMs,
    );
  });
  try {
    // The `await` matters: without it the non-async function returns the race
    // promise immediately and the `finally` would clear the timer before either
    // promise settles, so no call would ever time out.
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** The outcome of one deadline-guarded outbound call. */
export type BoundedCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly budget: boolean };

/** One clean-up pass's wall-clock budget, owned by the pass rather than the use case. */
export interface PassBudgetOptions {
  /** The clock behind the pass budget; defaults to `Date.now` at the caller. */
  readonly clockMs: () => number;
  /** The whole pass budget in ms. */
  readonly budgetMs: number;
  /** One outbound call's wall-clock budget. */
  readonly storeCallTimeoutMs: number;
}

export class PassBudget {
  private readonly deadlineMs: number;
  private readonly clockMs: () => number;
  private readonly storeCallTimeoutMs: number;

  constructor(options: PassBudgetOptions) {
    this.clockMs = options.clockMs;
    this.deadlineMs = this.clockMs() + options.budgetMs;
    this.storeCallTimeoutMs = options.storeCallTimeoutMs;
  }

  /** The wall-clock ms left before the pass deadline; <= 0 means the budget is spent. */
  remainingMs(): number {
    return this.deadlineMs - this.clockMs();
  }

  /**
   * Run one outbound call under the pass deadline and the per-call store
   * timeout. `{ ok: false, budget: true }` means the pass budget was spent
   * (or the call ran past it); `budget: false` means the call itself threw or
   * hit its store timeout.
   */
  async boundedCall<T>(call: () => Promise<T>): Promise<BoundedCallResult<T>> {
    const budget = this.remainingMs();
    if (budget <= 0) {
      return { ok: false, budget: true };
    }
    const timeoutMs = Math.min(this.storeCallTimeoutMs, budget);
    const budgetOnTimeout = budget <= this.storeCallTimeoutMs;
    try {
      const value = await raceWithTimeout(call(), timeoutMs, budgetOnTimeout);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, budget: error instanceof BudgetExceededError };
    }
  }
}
