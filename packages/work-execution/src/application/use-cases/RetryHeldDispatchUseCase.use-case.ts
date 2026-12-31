/**
 * RetryHeldDispatchUseCase: re-issues held run start requests once main moves.
 * A held request re-issues with a fresh request id only when its brief still
 * validates against the new main head and no matching run is active. A base
 * mismatch raises one deterministic attention item, never a silent drop.
 * Each pass visits at most MAX_HELD_PER_PASS entries from a rotating offset.
 * Only a hold with the reason `base-moved` is ever ended here.
 *
 * This class cannot prove a single start by itself: another pass or process may act between its read and
 * its request. The dependencies below carry that duty, and whoever wires them has to keep it.
 */

import {
  decideRetryHeldDispatch,
  type HeldDispatchBaseCheck,
  type HeldDispatchEntry,
} from '../../domain/retry-held-dispatch.js';

export const MAX_HELD_PER_PASS = 25;

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

export interface ReissueRequestInput {
  readonly freshRequestId: string;
  readonly previousRequestId: string;
  readonly workOrderId: string;
  readonly baseCommitSha: string;
  readonly briefPath: string;
  readonly projectId: string;
}

export interface RaiseAttentionInput {
  readonly key: string;
  readonly workOrderId: string;
  readonly projectId: string;
  readonly reason: 'base-mismatch';
}

export interface RetryHeldDispatchDependencies {
  /**
   * Every held request with its recorded reason, in an order that stays the same between passes. A store
   * that cannot be read has to throw; an empty list means that nothing is held.
   */
  readonly listHeld: () => Promise<readonly HeldDispatchEntry[]>;
  /** Every unit that is queued, starting or running. Throws when it cannot be read. */
  readonly listActiveWorkOrderIds: () => Promise<ReadonlySet<string>>;
  readonly readCurrentMainSha: () => Promise<string | null>;
  readonly validateBriefOnBase: (entry: HeldDispatchEntry, baseSha: string) => Promise<HeldDispatchBaseCheck>;
  /**
   * Takes the start in one atomic step, keyed by `previousRequestId` and `workOrderId`: a second call for
   * the same held request answers `already-queued` whatever its fresh id is, also when the answer to the
   * first call was lost, and a unit that became active or was held for another reason is `refused`.
   */
  readonly reissueRequest: (input: ReissueRequestInput) => Promise<'queued' | 'already-queued' | 'refused'>;
  /**
   * Raises one item per key, and only while the unit is still held for the moved base; a unit whose hold has
   * another reason by now gets none. Throws when the item was not stored.
   */
  readonly raiseAttention: (input: RaiseAttentionInput) => Promise<void>;
  readonly mintRequestId: () => string;
}

interface Counts {
  readonly reissued: number;
  readonly attentionRaised: number;
  readonly skipped: number;
  readonly failed: number;
  readonly nextOffset: number;
}

export type RetryHeldDispatchResult =
  | ({ readonly outcome: 'ran' } & Counts)
  | ({ readonly outcome: 'skipped'; readonly reason: 'main-head-unknown' } & Counts)
  | ({ readonly outcome: 'refused'; readonly reason: 'state-unreadable' } & Counts);

interface HeldState {
  readonly held: readonly HeldDispatchEntry[];
  readonly active: ReadonlySet<string>;
}

type ReissueOutcome = 'queued' | 'skipped' | 'failed';

function normalizedOffset(input: unknown): number {
  try {
    if (typeof input !== 'object' || input === null) return 0;
    const offset = (input as { offset?: unknown }).offset;
    return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  } catch {
    return 0;
  }
}

function counts(reissued: number, attentionRaised: number, skipped: number, failed: number, nextOffset: number): Counts {
  return { reissued, attentionRaised, skipped, failed, nextOffset };
}

export class RetryHeldDispatchUseCase {
  constructor(private readonly deps: RetryHeldDispatchDependencies) {}

  async execute(input?: { readonly offset?: number }): Promise<RetryHeldDispatchResult> {
    const offset = normalizedOffset(input);
    const mainSha = await this.readMainSha();
    if (mainSha === null) {
      return { outcome: 'skipped', reason: 'main-head-unknown', ...counts(0, 0, 0, 0, offset) };
    }
    const state = await this.readState();
    if (state === null) {
      return { outcome: 'refused', reason: 'state-unreadable', ...counts(0, 0, 0, 0, offset) };
    }
    return this.process(state, mainSha, offset);
  }

  private async readMainSha(): Promise<string | null> {
    try {
      const value = await this.deps.readCurrentMainSha();
      return typeof value === 'string' && SHA_PATTERN.test(value) ? value : null;
    } catch {
      return null;
    }
  }

  private async readState(): Promise<HeldState | null> {
    try {
      const held = await this.deps.listHeld();
      const active = await this.deps.listActiveWorkOrderIds();
      if (!Array.isArray(held) || !(active instanceof Set)) return null;
      return { held, active };
    } catch {
      return null;
    }
  }

  private async process(state: HeldState, mainSha: string, offset: number): Promise<RetryHeldDispatchResult> {
    const length = state.held.length;
    if (length === 0) {
      return { outcome: 'ran', ...counts(0, 0, 0, 0, 0) };
    }
    const start = offset % length;
    const limit = Math.min(MAX_HELD_PER_PASS, length);
    const localActive = new Set(state.active);
    const tally = { reissued: 0, attentionRaised: 0, skipped: 0, failed: 0 };
    for (let step = 0; step < limit; step += 1) {
      const entry = state.held[(start + step) % length];
      await this.visit(entry, mainSha, localActive, tally);
    }
    const nextOffset = (start + limit) % length;
    return {
      outcome: 'ran',
      ...counts(tally.reissued, tally.attentionRaised, tally.skipped, tally.failed, nextOffset),
    };
  }

  private async visit(
    entry: HeldDispatchEntry,
    mainSha: string,
    localActive: Set<string>,
    tally: { reissued: number; attentionRaised: number; skipped: number; failed: number },
  ): Promise<void> {
    const preliminary = decideRetryHeldDispatch({
      entry,
      currentMainSha: mainSha,
      activeWorkOrderIds: localActive,
      baseCheck: 'unknown',
    });
    if (preliminary.action === 'skip' && preliminary.reason !== 'base-check-unknown') {
      tally.skipped += 1;
      return;
    }
    const baseCheck = await this.checkBrief(entry, mainSha);
    const decision = decideRetryHeldDispatch({
      entry,
      currentMainSha: mainSha,
      activeWorkOrderIds: localActive,
      baseCheck,
    });
    if (decision.action === 'skip') {
      tally.skipped += 1;
      return;
    }
    // One attempt per work order and pass: a second row of the same unit waits, also after a failure.
    localActive.add(entry.workOrderId);
    if (decision.action === 'raise-attention') {
      await this.raise(entry, tally);
      return;
    }
    const outcome = await this.reissue(entry, mainSha);
    if (outcome === 'queued') tally.reissued += 1;
    else if (outcome === 'failed') tally.failed += 1;
    else tally.skipped += 1;
  }

  private async checkBrief(entry: HeldDispatchEntry, mainSha: string): Promise<HeldDispatchBaseCheck> {
    try {
      const answer: unknown = await this.deps.validateBriefOnBase(entry, mainSha);
      if (answer === 'valid' || answer === 'mismatch' || answer === 'unknown') return answer;
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private async raise(
    entry: HeldDispatchEntry,
    tally: { attentionRaised: number; failed: number },
  ): Promise<void> {
    const key = `retry-held-dispatch:${entry.workOrderId}:${entry.baseCommitSha.slice(0, 12).toLowerCase()}`;
    try {
      await this.deps.raiseAttention({
        key,
        workOrderId: entry.workOrderId,
        projectId: entry.projectId,
        reason: 'base-mismatch',
      });
      tally.attentionRaised += 1;
    } catch {
      tally.failed += 1;
    }
  }

  private async reissue(entry: HeldDispatchEntry, mainSha: string): Promise<ReissueOutcome> {
    let fresh: unknown;
    try {
      fresh = this.deps.mintRequestId();
    } catch {
      return 'failed';
    }
    if (typeof fresh !== 'string' || fresh.length === 0 || fresh === entry.requestId) {
      return 'skipped';
    }
    try {
      const answer = await this.deps.reissueRequest({
        freshRequestId: fresh,
        previousRequestId: entry.requestId,
        workOrderId: entry.workOrderId,
        baseCommitSha: mainSha,
        briefPath: entry.briefPath,
        projectId: entry.projectId,
      });
      if (answer === 'queued') return 'queued';
      if (answer === 'already-queued' || answer === 'refused') return 'skipped';
      return 'failed';
    } catch {
      return 'failed';
    }
  }
}
