import {
  BRIEF_AUTHOR_SESSION_UNAVAILABLE,
  type BriefAuthoringPort,
  type BriefAuthorSessionRequest,
  type BriefAuthorSessionUnavailable,
} from '../../application/ports/out/BriefAuthoringPort.out-port.js';

export const DEFAULT_BRIEF_AUTHOR_MAX_CONCURRENT = 2;
export const MAX_BRIEF_AUTHOR_MAX_CONCURRENT = 8;

export interface BriefAuthorSeatSpec {
  readonly seatId: string;
  readonly model: string;
  readonly variant?: string;
  readonly agent?: string;
  readonly port?: Pick<BriefAuthoringPort, 'authorBriefSession'> | null;
}

export interface BriefAuthorSeatAttempt {
  readonly seatId: string;
  readonly outcome: 'answered' | 'unavailable';
  readonly reason: BriefAuthorSessionUnavailable | null;
}

export type BriefAuthorChainResult =
  | { readonly outcome: 'answered'; readonly seatId: string; readonly answer: string; readonly attempts: readonly BriefAuthorSeatAttempt[] }
  | { readonly outcome: 'unavailable'; readonly reason: BriefAuthorSessionUnavailable; readonly attempts: readonly BriefAuthorSeatAttempt[] };

const SEAT_LEVEL_UNAVAILABLE: ReadonlySet<BriefAuthorSessionUnavailable> = new Set([
  'seat-command-not-configured',
  'session-command-invalid',
  'session-failed',
  'session-empty',
  'session-timeout',
  'session-not-supported',
]);

type SeatStep =
  | { readonly kind: 'answered'; readonly answer: string }
  | { readonly kind: 'unavailable'; readonly reason: BriefAuthorSessionUnavailable };

function unavailableStep(reason: BriefAuthorSessionUnavailable): SeatStep {
  return { kind: 'unavailable', reason };
}

function resolveMaxConcurrent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return DEFAULT_BRIEF_AUTHOR_MAX_CONCURRENT;
  }
  return Math.min(value, MAX_BRIEF_AUTHOR_MAX_CONCURRENT);
}

function isKnownUnavailable(reason: unknown): reason is BriefAuthorSessionUnavailable {
  return typeof reason === 'string'
    && (BRIEF_AUTHOR_SESSION_UNAVAILABLE as readonly string[]).includes(reason);
}

function classifyResult(result: unknown): SeatStep {
  if (typeof result !== 'object' || result === null) {
    return unavailableStep('session-failed');
  }
  const record = result as Readonly<Record<string, unknown>>;
  if (record.outcome === 'answered') {
    if (typeof record.answer !== 'string') {
      return unavailableStep('session-failed');
    }
    return record.answer.trim().length === 0
      ? unavailableStep('session-empty')
      : { kind: 'answered', answer: record.answer };
  }
  if (record.outcome === 'unavailable' && isKnownUnavailable(record.reason)) {
    return unavailableStep(record.reason);
  }
  return unavailableStep('session-failed');
}

export class BriefAuthorSeatChain {
  private readonly seats: readonly BriefAuthorSeatSpec[];
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(options: { readonly seats: readonly BriefAuthorSeatSpec[]; readonly maxConcurrent?: number }) {
    this.seats = options.seats;
    this.maxConcurrent = resolveMaxConcurrent(options.maxConcurrent);
  }

  async author(
    request: Omit<BriefAuthorSessionRequest, 'model' | 'variant' | 'agent'>,
  ): Promise<BriefAuthorChainResult> {
    if (this.seats.length === 0) {
      return { outcome: 'unavailable', reason: 'seat-command-not-configured', attempts: [] };
    }
    await this.acquire();
    try {
      return await this.runSeats(request);
    } finally {
      this.release();
    }
  }

  private async runSeats(
    request: Omit<BriefAuthorSessionRequest, 'model' | 'variant' | 'agent'>,
  ): Promise<BriefAuthorChainResult> {
    const attempts: BriefAuthorSeatAttempt[] = [];
    let lastReason: BriefAuthorSessionUnavailable = 'seat-command-not-configured';
    for (const seat of this.seats) {
      const step = await this.trySeat(seat, request);
      if (step.kind === 'answered') {
        attempts.push({ seatId: seat.seatId, outcome: 'answered', reason: null });
        return { outcome: 'answered', seatId: seat.seatId, answer: step.answer, attempts };
      }
      attempts.push({ seatId: seat.seatId, outcome: 'unavailable', reason: step.reason });
      lastReason = step.reason;
      if (!SEAT_LEVEL_UNAVAILABLE.has(step.reason)) {
        return { outcome: 'unavailable', reason: step.reason, attempts };
      }
    }
    return { outcome: 'unavailable', reason: lastReason, attempts };
  }

  private async trySeat(
    seat: BriefAuthorSeatSpec,
    request: Omit<BriefAuthorSessionRequest, 'model' | 'variant' | 'agent'>,
  ): Promise<SeatStep> {
    const port = seat.port;
    if (typeof port?.authorBriefSession !== 'function') {
      return unavailableStep('session-not-supported');
    }
    const seatRequest: BriefAuthorSessionRequest = {
      ...request,
      model: seat.model,
      ...(seat.variant !== undefined ? { variant: seat.variant } : {}),
      ...(seat.agent !== undefined ? { agent: seat.agent } : {}),
    };
    try {
      return classifyResult(await port.authorBriefSession(seatRequest));
    } catch {
      return unavailableStep('session-failed');
    }
  }

  private acquire(): Promise<void> {
    if (this.waiters.length === 0 && this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next !== undefined) {
      this.active += 1;
      next();
    }
  }
}
